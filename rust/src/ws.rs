use crate::auth::{verify_upgrade, BRIDGE_PROTOCOL_VERSION};
use crate::crypto::{constant_time_hex_eq, sha1};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use rand::rngs::OsRng;
use rand::RngCore;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const WS_MAGIC: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
pub const MAX_MESSAGE_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_FRAGMENTS: usize = 1024;
pub const MAX_CONNECTIONS: usize = 32;

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub fn is_valid_close_code(code: u16) -> bool {
    if (1000..=1014).contains(&code) {
        return code != 1004 && code != 1005 && code != 1006;
    }
    (3000..=4999).contains(&code)
}

fn is_valid_sec_key(key: &str) -> bool {
    let b = key.as_bytes();
    if b.len() != 24 || &b[22..] != b"==" {
        return false;
    }
    b[..22]
        .iter()
        .all(|c| c.is_ascii_alphanumeric() || *c == b'+' || *c == b'/')
}

fn write_http_error(stream: &mut TcpStream, status: u16, reason: &str) {
    let resp = format!("HTTP/1.1 {status} {reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.shutdown(Shutdown::Both);
}

#[derive(Clone)]
pub struct WsHandle {
    pub id: u64,
    pub path: String,
    pub origin: String,
    stream: Arc<Mutex<TcpStream>>,
    closed: Arc<AtomicBool>,
    last_seen_ms: Arc<AtomicU64>,
    client_mask: bool,
}

impl WsHandle {
    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    pub fn last_seen_ms(&self) -> u64 {
        self.last_seen_ms.load(Ordering::SeqCst)
    }

    pub fn mark_seen(&self) {
        self.last_seen_ms.store(now_ms(), Ordering::SeqCst);
    }

    fn send_frame(&self, opcode: u8, payload: &[u8]) -> bool {
        if self.is_closed() {
            return false;
        }
        let len = payload.len();
        let mut frame = Vec::with_capacity(14 + len);
        frame.push(0x80 | opcode);
        let mask_bit = if self.client_mask { 0x80 } else { 0x00 };
        if len < 126 {
            frame.push(mask_bit | (len as u8));
        } else if len < 65536 {
            frame.push(mask_bit | 126);
            frame.extend_from_slice(&(len as u16).to_be_bytes());
        } else {
            frame.push(mask_bit | 127);
            frame.extend_from_slice(&(len as u64).to_be_bytes());
        }

        if self.client_mask {
            let mut mask = [0u8; 4];
            OsRng.fill_bytes(&mut mask);
            frame.extend_from_slice(&mask);
            for (i, &b) in payload.iter().enumerate() {
                frame.push(b ^ mask[i & 3]);
            }
        } else {
            frame.extend_from_slice(payload);
        }

        let mut guard = match self.stream.lock() {
            Ok(g) => g,
            Err(_) => return false,
        };
        if guard.write_all(&frame).is_err() || guard.flush().is_err() {
            drop(guard);
            self.terminate();
            return false;
        }
        true
    }

    pub fn send_text(&self, text: &str) -> bool {
        self.send_frame(0x1, text.as_bytes())
    }

    pub fn send_ping(&self) -> bool {
        self.send_frame(0x9, &[])
    }

    pub fn close(&self, code: u16, reason: &str) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        let valid_code = if is_valid_close_code(code) { code } else { 1000 };
        let reason_bytes = reason.as_bytes();
        let take = reason_bytes.len().min(120);
        let mut payload = Vec::with_capacity(2 + take);
        payload.extend_from_slice(&valid_code.to_be_bytes());
        payload.extend_from_slice(&reason_bytes[..take]);
        // Send frame directly bypassing closed guard once
        let mut frame = Vec::with_capacity(8 + payload.len());
        frame.push(0x88);
        let mask_bit = if self.client_mask { 0x80 } else { 0x00 };
        frame.push(mask_bit | (payload.len() as u8));
        if self.client_mask {
            let mut mask = [0u8; 4];
            OsRng.fill_bytes(&mut mask);
            frame.extend_from_slice(&mask);
            for (i, &b) in payload.iter().enumerate() {
                frame.push(b ^ mask[i & 3]);
            }
        } else {
            frame.extend_from_slice(&payload);
        }
        if let Ok(mut guard) = self.stream.lock() {
            let _ = guard.write_all(&frame);
            let _ = guard.flush();
            let _ = guard.shutdown(Shutdown::Both);
        }
    }

    pub fn terminate(&self) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        if let Ok(guard) = self.stream.lock() {
            let _ = guard.shutdown(Shutdown::Both);
        }
    }
}

pub enum WsServerEvent {
    Connected(WsHandle),
    Message { conn_id: u64, text: String },
    Closed { conn_id: u64 },
}

pub struct WsServer {
    listener_addr: std::net::SocketAddr,
    shutdown: Arc<AtomicBool>,
    connections: Arc<Mutex<HashMap<u64, WsHandle>>>,
}

impl WsServer {
    pub fn bind<F>(host: &str, port: u16, allowed_extension_ids: Vec<String>, on_event: F) -> std::io::Result<Self>
    where
        F: Fn(WsServerEvent) + Send + Sync + 'static,
    {
        let listener = TcpListener::bind((host, port))?;
        let listener_addr = listener.local_addr()?;
        let bound_port = listener_addr.port();
        listener.set_nonblocking(true)?;

        let shutdown = Arc::new(AtomicBool::new(false));
        let connections: Arc<Mutex<HashMap<u64, WsHandle>>> = Arc::new(Mutex::new(HashMap::new()));
        let on_event: Arc<dyn Fn(WsServerEvent) + Send + Sync> = Arc::new(on_event);
        let next_id = Arc::new(AtomicU64::new(1));

        let sh_clone = Arc::clone(&shutdown);
        let conns_clone = Arc::clone(&connections);
        let ext_ids = Arc::new(allowed_extension_ids);

        thread::spawn(move || {
            while !sh_clone.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((stream, _addr)) => {
                        let _ = stream.set_nonblocking(false);
                        let _ = stream.set_nodelay(true);
                        let conns = Arc::clone(&conns_clone);
                        let ev_cb = Arc::clone(&on_event);
                        let ids = Arc::clone(&ext_ids);
                        let cid = next_id.fetch_add(1, Ordering::SeqCst);
                        thread::spawn(move || {
                            handle_incoming_socket(stream, cid, bound_port, &ids, &conns, &ev_cb);
                        });
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(15));
                    }
                    Err(_) => break,
                }
            }
        });

        Ok(Self {
            listener_addr,
            shutdown,
            connections,
        })
    }

    pub fn local_port(&self) -> u16 {
        self.listener_addr.port()
    }

    pub fn close_all(&self) {
        self.shutdown.store(true, Ordering::SeqCst);
        let handles: Vec<WsHandle> = self
            .connections
            .lock()
            .map(|mut m| {
                let list: Vec<WsHandle> = m.values().cloned().collect();
                m.clear();
                list
            })
            .unwrap_or_default();
        for h in handles {
            h.terminate();
        }
    }
}

impl Drop for WsServer {
    fn drop(&mut self) {
        self.close_all();
    }
}

fn handle_incoming_socket(
    stream: TcpStream,
    conn_id: u64,
    port: u16,
    allowed_extension_ids: &[String],
    connections: &Arc<Mutex<HashMap<u64, WsHandle>>>,
    on_event: &Arc<dyn Fn(WsServerEvent) + Send + Sync>,
) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut reader = BufReader::new(stream);
    let mut req_line = String::new();
    if reader.read_line(&mut req_line).unwrap_or(0) == 0 {
        return;
    }
    let parts: Vec<&str> = req_line.trim_end().split_whitespace().collect();
    if parts.len() < 2 {
        write_http_error(reader.get_mut(), 400, "Bad Request");
        return;
    }
    let method = parts[0];
    let raw_url = parts[1];

    let mut headers: HashMap<String, String> = HashMap::new();
    let mut header_bytes = 0usize;
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).unwrap_or(0);
        if n == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        header_bytes += n;
        if header_bytes > 16 * 1024 {
            write_http_error(reader.get_mut(), 400, "Bad Request");
            return;
        }
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    let is_upgrade = headers
        .get("upgrade")
        .map(|v| v.eq_ignore_ascii_case("websocket"))
        .unwrap_or(false);

    if method == "GET" && !is_upgrade && !headers.contains_key("sec-websocket-key") {
        let body = format!("{{\"ok\":true,\"service\":\"cdpdeck\",\"protocol\":{BRIDGE_PROTOCOL_VERSION}}}");
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        let s = reader.get_mut();
        let _ = s.write_all(resp.as_bytes());
        let _ = s.flush();
        let _ = s.shutdown(Shutdown::Both);
        return;
    }

    let ws_ver = headers.get("sec-websocket-version").map(|s| s.as_str()).unwrap_or("");
    let sec_key = headers.get("sec-websocket-key").map(|s| s.as_str()).unwrap_or("");
    if !is_upgrade || ws_ver != "13" || !is_valid_sec_key(sec_key) {
        write_http_error(reader.get_mut(), 400, "Bad Request");
        return;
    }

    let host_hdr = headers.get("host").map(|s| s.as_str());
    let origin_hdr = headers.get("origin").map(|s| s.as_str());
    let verdict = verify_upgrade(host_hdr, raw_url, origin_hdr, port, allowed_extension_ids);
    if !verdict.ok {
        write_http_error(reader.get_mut(), verdict.status, "Forbidden");
        return;
    }

    if let Ok(guard) = connections.lock() {
        if guard.len() >= MAX_CONNECTIONS {
            write_http_error(reader.get_mut(), 503, "Service Unavailable");
            return;
        }
    }

    let accept_src = format!("{sec_key}{WS_MAGIC}");
    let accept = B64.encode(sha1(accept_src.as_bytes()));
    let handshake = format!(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
    );
    {
        let s = reader.get_mut();
        if s.write_all(handshake.as_bytes()).is_err() || s.flush().is_err() {
            return;
        }
        let _ = s.set_read_timeout(None);
    }

    // Preserve any already-buffered bytes in BufReader before extracting TcpStream
    let buffered = reader.buffer().to_vec();
    let stream = reader.into_inner();
    let write_stream = match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    };

    let handle = WsHandle {
        id: conn_id,
        path: verdict.pathname,
        origin: origin_hdr.unwrap_or("").to_string(),
        stream: Arc::new(Mutex::new(write_stream)),
        closed: Arc::new(AtomicBool::new(false)),
        last_seen_ms: Arc::new(AtomicU64::new(now_ms())),
        client_mask: false,
    };

    if let Ok(mut guard) = connections.lock() {
        guard.insert(conn_id, handle.clone());
    }
    on_event(WsServerEvent::Connected(handle.clone()));

    let mut frame_reader = PrefixedReader::new(stream, buffered);
    let mut frag_active = false;
    let mut frag_buf: Vec<u8> = Vec::new();
    let mut frag_count = 0usize;

    while !handle.is_closed() {
        let Some((fin, opcode, payload)) = read_frame(&mut frame_reader, &handle, true) else {
            break;
        };
        handle.mark_seen();

        if opcode == 0x8 {
            if payload.len() == 1 {
                handle.close(1002, "Invalid 1-byte close payload");
                break;
            }
            let mut close_code = 1000u16;
            if payload.len() >= 2 {
                close_code = u16::from_be_bytes([payload[0], payload[1]]);
                if !is_valid_close_code(close_code) {
                    handle.close(1002, "Invalid close code");
                    break;
                }
                if payload.len() > 2 && std::str::from_utf8(&payload[2..]).is_err() {
                    handle.close(1007, "Invalid close reason UTF-8");
                    break;
                }
            }
            handle.close(close_code, "");
            break;
        }
        if opcode == 0x9 {
            handle.send_frame(0xa, &payload);
            continue;
        }
        if opcode == 0xa {
            continue;
        }

        if opcode == 0x2 {
            if frag_active {
                handle.close(1002, "Unexpected data frame during fragmentation");
            } else {
                handle.close(1003, "Binary frames are not supported");
            }
            break;
        }

        if opcode == 0x1 {
            if frag_active {
                handle.close(1002, "New frame started before previous fragment completed");
                break;
            }
            frag_active = true;
            frag_buf = payload;
            frag_count = 1;
        } else if opcode == 0x0 {
            if !frag_active {
                handle.close(1002, "Unexpected continuation frame");
                break;
            }
            frag_count += 1;
            if frag_count > MAX_FRAGMENTS {
                handle.close(1009, "Too many fragments");
                break;
            }
            if frag_buf.len().saturating_add(payload.len()) > MAX_MESSAGE_BYTES {
                handle.close(1009, "Fragmented message exceeds max message size");
                break;
            }
            frag_buf.extend_from_slice(&payload);
        }

        if fin && frag_active {
            frag_active = false;
            let raw = std::mem::take(&mut frag_buf);
            frag_count = 0;
            match String::from_utf8(raw) {
                Ok(text) => on_event(WsServerEvent::Message { conn_id, text }),
                Err(_) => {
                    handle.close(1007, "Invalid UTF-8 payload");
                    break;
                }
            }
        }
    }

    handle.terminate();
    if let Ok(mut guard) = connections.lock() {
        guard.remove(&conn_id);
    }
    on_event(WsServerEvent::Closed { conn_id });
}

struct PrefixedReader {
    stream: TcpStream,
    prefix: Vec<u8>,
    pos: usize,
}

impl PrefixedReader {
    fn new(stream: TcpStream, prefix: Vec<u8>) -> Self {
        Self { stream, prefix, pos: 0 }
    }
}

impl Read for PrefixedReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.pos < self.prefix.len() {
            let avail = self.prefix.len() - self.pos;
            let n = avail.min(buf.len());
            buf[..n].copy_from_slice(&self.prefix[self.pos..self.pos + n]);
            self.pos += n;
            return Ok(n);
        }
        self.stream.read(buf)
    }
}

fn read_frame<R: Read>(reader: &mut R, handle: &WsHandle, expect_masked: bool) -> Option<(bool, u8, Vec<u8>)> {
    let mut hdr = [0u8; 2];
    if reader.read_exact(&mut hdr).is_err() {
        return None;
    }
    let b0 = hdr[0];
    let b1 = hdr[1];
    let fin = (b0 & 0x80) != 0;
    let rsv = b0 & 0x70;
    let opcode = b0 & 0x0f;
    let masked = (b1 & 0x80) != 0;
    let len7 = b1 & 0x7f;

    if rsv != 0 {
        handle.close(1002, "Non-zero RSV bits");
        return None;
    }
    if expect_masked && !masked {
        handle.close(1002, "Unmasked client frame");
        return None;
    }
    if !matches!(opcode, 0x0 | 0x1 | 0x2 | 0x8 | 0x9 | 0xa) {
        handle.close(1002, "Unsupported opcode");
        return None;
    }
    let is_control = (opcode & 0x8) != 0;
    if is_control && (!fin || len7 >= 126) {
        handle.close(1002, "Invalid control frame");
        return None;
    }

    let payload_len: usize = if len7 < 126 {
        len7 as usize
    } else if len7 == 126 {
        let mut ext = [0u8; 2];
        if reader.read_exact(&mut ext).is_err() {
            return None;
        }
        let n = u16::from_be_bytes(ext) as usize;
        if n < 126 {
            handle.close(1002, "Non-minimal 16-bit length encoding");
            return None;
        }
        n
    } else {
        let mut ext = [0u8; 8];
        if reader.read_exact(&mut ext).is_err() {
            return None;
        }
        let big = u64::from_be_bytes(ext);
        if big < 65536 {
            handle.close(1002, "Non-minimal 64-bit length encoding");
            return None;
        }
        if big > MAX_MESSAGE_BYTES as u64 {
            handle.close(1009, "Frame exceeds max message size");
            return None;
        }
        big as usize
    };

    if payload_len > MAX_MESSAGE_BYTES {
        handle.close(1009, "Frame exceeds max message size");
        return None;
    }

    let mask_key = if masked {
        let mut m = [0u8; 4];
        if reader.read_exact(&mut m).is_err() {
            return None;
        }
        Some(m)
    } else {
        None
    };

    let mut payload = vec![0u8; payload_len];
    if payload_len > 0 && reader.read_exact(&mut payload).is_err() {
        return None;
    }
    if let Some(m) = mask_key {
        for (i, b) in payload.iter_mut().enumerate() {
            *b ^= m[i & 3];
        }
    }

    Some((fin, opcode, payload))
}

// Client WebSocket connector (RFC 6455) used by peer.rs / mcp.rs
#[derive(Debug)]
pub enum WsClientEvent {
    Text(String),
    Closed(u16),
}

pub fn connect_ws_client<F>(
    host: &str,
    port: u16,
    ws_path: &str,
    timeout_ms: u64,
    on_event: F,
) -> Result<WsHandle, String>
where
    F: Fn(&WsHandle, WsClientEvent) + Send + Sync + 'static,
{
    let addr: std::net::SocketAddr = format!("{host}:{port}")
        .parse()
        .map_err(|e| format!("Invalid address {host}:{port}: {e}"))?;
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(timeout_ms))
        .map_err(|e| format!("Connect failed to {host}:{port}: {e}"))?;
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(Duration::from_millis(timeout_ms)));

    let mut nonce_raw = [0u8; 16];
    OsRng.fill_bytes(&mut nonce_raw);
    let sec_key = B64.encode(nonce_raw);
    let expected_accept = B64.encode(sha1(format!("{sec_key}{WS_MAGIC}").as_bytes()));

    let req = format!(
        "GET {ws_path} HTTP/1.1\r\nHost: {host}:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {sec_key}\r\nSec-WebSocket-Version: 13\r\n\r\n"
    );
    stream
        .write_all(req.as_bytes())
        .and_then(|_| stream.flush())
        .map_err(|e| format!("Failed sending WebSocket upgrade: {e}"))?;

    let mut reader = BufReader::new(stream);
    let mut status_line = String::new();
    if reader.read_line(&mut status_line).unwrap_or(0) == 0 {
        return Err("Unexpected EOF during WebSocket upgrade response".to_string());
    }
    if !status_line.contains(" 101 ") {
        return Err(format!("WebSocket upgrade rejected: {}", status_line.trim()));
    }
    let mut accept_hdr = String::new();
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).unwrap_or(0);
        if n == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("sec-websocket-accept") {
                accept_hdr = v.trim().to_string();
            }
        }
    }
    if !constant_time_hex_eq(&accept_hdr, &expected_accept) && accept_hdr != expected_accept {
        return Err("Invalid Sec-WebSocket-Accept from server".to_string());
    }

    let buffered = reader.buffer().to_vec();
    let stream = reader.into_inner();
    let _ = stream.set_read_timeout(None);
    let write_stream = stream
        .try_clone()
        .map_err(|e| format!("Failed cloning socket: {e}"))?;

    let handle = WsHandle {
        id: 0,
        path: ws_path.to_string(),
        origin: String::new(),
        stream: Arc::new(Mutex::new(write_stream)),
        closed: Arc::new(AtomicBool::new(false)),
        last_seen_ms: Arc::new(AtomicU64::new(now_ms())),
        client_mask: true,
    };

    let h_clone = handle.clone();
    thread::spawn(move || {
        let mut fr = PrefixedReader::new(stream, buffered);
        let mut frag_active = false;
        let mut frag_buf: Vec<u8> = Vec::new();
        let mut close_code = 1006u16;

        while !h_clone.is_closed() {
            let Some((fin, opcode, payload)) = read_frame(&mut fr, &h_clone, false) else {
                break;
            };
            h_clone.mark_seen();

            if opcode == 0x8 {
                if payload.len() >= 2 {
                    close_code = u16::from_be_bytes([payload[0], payload[1]]);
                }
                h_clone.close(1000, "");
                break;
            }
            if opcode == 0x9 {
                h_clone.send_frame(0xa, &payload);
                continue;
            }
            if opcode == 0xa {
                continue;
            }
            if opcode == 0x1 {
                frag_active = true;
                frag_buf = payload;
            } else if opcode == 0x0 && frag_active {
                if frag_buf.len().saturating_add(payload.len()) > MAX_MESSAGE_BYTES {
                    h_clone.close(1009, "Too big");
                    break;
                }
                frag_buf.extend_from_slice(&payload);
            }
            if fin && frag_active {
                frag_active = false;
                let raw = std::mem::take(&mut frag_buf);
                if let Ok(text) = String::from_utf8(raw) {
                    on_event(&h_clone, WsClientEvent::Text(text));
                }
            }
        }
        h_clone.terminate();
        on_event(&h_clone, WsClientEvent::Closed(close_code));
    });

    Ok(handle)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    fn read_ws_frame_raw(stream: &mut TcpStream) -> Option<(u8, Vec<u8>)> {
        let mut hdr = [0u8; 2];
        stream.read_exact(&mut hdr).ok()?;
        let opcode = hdr[0] & 0x0f;
        let len7 = hdr[1] & 0x7f;
        let len = if len7 < 126 {
            len7 as usize
        } else if len7 == 126 {
            let mut ext = [0u8; 2];
            stream.read_exact(&mut ext).ok()?;
            u16::from_be_bytes(ext) as usize
        } else {
            let mut ext = [0u8; 8];
            stream.read_exact(&mut ext).ok()?;
            u64::from_be_bytes(ext) as usize
        };
        let mut payload = vec![0u8; len];
        if len > 0 {
            stream.read_exact(&mut payload).ok()?;
        }
        Some((opcode, payload))
    }

    fn upgrade_raw_ws(port: u16, path: &str) -> TcpStream {
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let req = format!(
            "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
        );
        s.write_all(req.as_bytes()).unwrap();
        let mut resp = [0u8; 1024];
        let n = s.read(&mut resp).unwrap();
        let text = String::from_utf8_lossy(&resp[..n]);
        assert!(text.contains("101 Switching Protocols"), "unexpected upgrade: {text}");
        s
    }

    fn masked_frame(fin: bool, rsv: u8, opcode: u8, payload: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        out.push((if fin { 0x80 } else { 0 }) | (rsv & 0x70) | (opcode & 0x0f));
        let len = payload.len();
        if len < 126 {
            out.push(0x80 | (len as u8));
        } else {
            out.push(0x80 | 126);
            out.extend_from_slice(&(len as u16).to_be_bytes());
        }
        let mask = [0x11u8, 0x22, 0x33, 0x44];
        out.extend_from_slice(&mask);
        for (i, &b) in payload.iter().enumerate() {
            out.push(b ^ mask[i & 3]);
        }
        out
    }

    #[test]
    fn ws_server_rfc6455_hardening() {
        let (tx, rx) = mpsc::channel::<String>();
        let srv = WsServer::bind("127.0.0.1", 0, vec![], move |ev| {
            if let WsServerEvent::Message { text, .. } = ev {
                let _ = tx.send(text);
            }
        })
        .unwrap();
        let port = srv.local_port();

        // 1. Invalid handshake headers -> 400
        let mut bad = TcpStream::connect(("127.0.0.1", port)).unwrap();
        bad.write_all(b"GET /peer HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 12\r\nSec-WebSocket-Key: bad\r\n\r\n").unwrap();
        let mut buf = [0u8; 256];
        let n = bad.read(&mut buf).unwrap();
        assert!(String::from_utf8_lossy(&buf[..n]).contains("400 Bad Request"));

        // 2. Unmasked client frame -> 1002
        let mut s2 = upgrade_raw_ws(port, "/peer");
        s2.write_all(&[0x81, 0x02, b'h', b'i']).unwrap();
        let (op, pl) = read_ws_frame_raw(&mut s2).unwrap();
        assert_eq!(op, 0x8);
        assert_eq!(u16::from_be_bytes([pl[0], pl[1]]), 1002);

        // 3. Non-zero RSV -> 1002
        let mut s3 = upgrade_raw_ws(port, "/peer");
        s3.write_all(&masked_frame(true, 0x40, 0x1, b"hi")).unwrap();
        let (op, pl) = read_ws_frame_raw(&mut s3).unwrap();
        assert_eq!(op, 0x8);
        assert_eq!(u16::from_be_bytes([pl[0], pl[1]]), 1002);

        // 4. Control frame > 125 bytes -> 1002
        let mut s4 = upgrade_raw_ws(port, "/peer");
        let big_ctrl = vec![b'x'; 126];
        s4.write_all(&masked_frame(true, 0, 0x9, &big_ctrl)).unwrap();
        let (op, pl) = read_ws_frame_raw(&mut s4).unwrap();
        assert_eq!(op, 0x8);
        assert_eq!(u16::from_be_bytes([pl[0], pl[1]]), 1002);

        // 5. Invalid UTF-8 -> 1007
        let mut s5 = upgrade_raw_ws(port, "/peer");
        s5.write_all(&masked_frame(true, 0, 0x1, &[0xff, 0xfe])).unwrap();
        let (op, pl) = read_ws_frame_raw(&mut s5).unwrap();
        assert_eq!(op, 0x8);
        assert_eq!(u16::from_be_bytes([pl[0], pl[1]]), 1007);

        // 6. Binary frame -> 1003
        let mut s6 = upgrade_raw_ws(port, "/peer");
        s6.write_all(&masked_frame(true, 0, 0x2, b"\x01\x02")).unwrap();
        let (op, pl) = read_ws_frame_raw(&mut s6).unwrap();
        assert_eq!(op, 0x8);
        assert_eq!(u16::from_be_bytes([pl[0], pl[1]]), 1003);

        // 7. Non-minimal 16-bit length encoding -> 1002
        let mut s7 = upgrade_raw_ws(port, "/peer");
        s7.write_all(&[0x81, 0x80 | 126, 0x00, 0x10, 0, 0, 0, 0]).unwrap();
        let (op, pl) = read_ws_frame_raw(&mut s7).unwrap();
        assert_eq!(op, 0x8);
        assert_eq!(u16::from_be_bytes([pl[0], pl[1]]), 1002);

        // 8. Fragmented text reassembly + ping/pong
        let mut s8 = upgrade_raw_ws(port, "/peer");
        s8.write_all(&masked_frame(false, 0, 0x1, b"hello ")).unwrap();
        s8.write_all(&masked_frame(true, 0, 0x9, b"ping!")).unwrap();
        let (pop, ppl) = read_ws_frame_raw(&mut s8).unwrap();
        assert_eq!(pop, 0xa);
        assert_eq!(ppl, b"ping!");
        s8.write_all(&masked_frame(true, 0, 0x0, b"world")).unwrap();
        assert_eq!(rx.recv_timeout(Duration::from_secs(1)).unwrap(), "hello world");

        srv.close_all();
    }
}
