use crate::auth::{
    compute_peer_client_proof, compute_peer_server_proof, generate_nonce, is_valid_hex64,
    verify_hmac_proof, BRIDGE_PROTOCOL_VERSION,
};
use crate::errors::{BridgeError, ErrorCode};
use crate::hub::build_remote_error;
use crate::ws::{connect_ws_client, WsClientEvent, WsHandle};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

#[derive(Debug)]
#[allow(dead_code)]
pub struct HealthResult {
    pub ok: bool,
    pub service: Option<String>,
    pub protocol: Option<u64>,
}

fn is_chunked_header(head: &str) -> bool {
    head.lines().any(|line| {
        if let Some((name, val)) = line.split_once(':') {
            name.trim().eq_ignore_ascii_case("transfer-encoding")
                && val.to_ascii_lowercase().contains("chunked")
        } else {
            false
        }
    })
}

pub fn decode_http_body(head: &str, body: &str) -> String {
    if !is_chunked_header(head) {
        return body.trim().to_string();
    }
    let bytes = body.as_bytes();
    let mut i = 0;
    let mut out = Vec::new();
    while i < bytes.len() {
        let Some(rel_end) = bytes[i..].windows(2).position(|w| w == b"\r\n") else {
            break;
        };
        let size_line = std::str::from_utf8(&bytes[i..i + rel_end]).unwrap_or("");
        let hex_part = size_line.split(';').next().unwrap_or("").trim();
        let Ok(chunk_len) = usize::from_str_radix(hex_part, 16) else {
            break;
        };
        i += rel_end + 2;
        if chunk_len == 0 {
            break;
        }
        if i + chunk_len > bytes.len() {
            out.extend_from_slice(&bytes[i..]);
            break;
        }
        out.extend_from_slice(&bytes[i..i + chunk_len]);
        i += chunk_len;
        if i + 2 <= bytes.len() && &bytes[i..i + 2] == b"\r\n" {
            i += 2;
        }
    }
    String::from_utf8_lossy(&out).trim().to_string()
}

pub fn check_hub_health(host: &str, port: u16, timeout_ms: u64) -> HealthResult {
    let Ok(addr) = format!("{host}:{port}").parse::<std::net::SocketAddr>() else {
        return HealthResult {
            ok: false,
            service: None,
            protocol: None,
        };
    };
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(timeout_ms)) else {
        return HealthResult {
            ok: false,
            service: None,
            protocol: None,
        };
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(timeout_ms)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(timeout_ms)));
    let req = format!("GET / HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\n\r\n");
    if stream.write_all(req.as_bytes()).is_err() {
        return HealthResult {
            ok: false,
            service: None,
            protocol: None,
        };
    }
    let mut raw = Vec::new();
    let _ = stream.read_to_end(&mut raw);
    let text = String::from_utf8_lossy(&raw);
    let Some((head, body)) = text.split_once("\r\n\r\n").or_else(|| text.split_once("\n\n")) else {
        return HealthResult {
            ok: false,
            service: None,
            protocol: None,
        };
    };
    if !head.starts_with("HTTP/1.") || !head.contains(" 200 ") {
        return HealthResult {
            ok: false,
            service: None,
            protocol: None,
        };
    }
    let decoded = decode_http_body(head, body);
    if let Ok(parsed) = serde_json::from_str::<Value>(&decoded) {
        if parsed.get("ok").and_then(|v| v.as_bool()) == Some(true)
            && parsed.get("service").and_then(|v| v.as_str()) == Some("cdpdeck")
        {
            return HealthResult {
                ok: true,
                service: Some("cdpdeck".to_string()),
                protocol: parsed.get("protocol").and_then(|v| v.as_u64()),
            };
        }
    }
    HealthResult {
        ok: false,
        service: None,
        protocol: None,
    }
}

pub struct PeerClient {
    host: String,
    port: u16,
    handle: WsHandle,
    inflight: Arc<Mutex<HashMap<String, mpsc::Sender<Result<Value, BridgeError>>>>>,
    req_seq: AtomicU64,
}

impl PeerClient {
    pub fn connect(host: &str, port: u16, token: &str, auth_timeout_ms: u64) -> Result<Self, BridgeError> {
        if token.is_empty() {
            return Err(BridgeError::new(
                ErrorCode::UNAUTHORIZED,
                "Missing CDPDeck pairing token.",
            ));
        }

        let inflight: Arc<Mutex<HashMap<String, mpsc::Sender<Result<Value, BridgeError>>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let (auth_tx, auth_rx) = mpsc::channel::<Result<(), BridgeError>>();

        let expected_server_proof = Arc::new(Mutex::new(String::new()));
        let challenge_handled = Arc::new(Mutex::new(false));
        let peer_ready = Arc::new(Mutex::new(false));

        let inflight_cb = Arc::clone(&inflight);
        let exp_proof_cb = Arc::clone(&expected_server_proof);
        let chal_cb = Arc::clone(&challenge_handled);
        let ready_cb = Arc::clone(&peer_ready);
        let token_owned = token.to_string();
        let host_owned = host.to_string();

        let ws = connect_ws_client(host, port, "/peer", auth_timeout_ms, move |handle, ev| match ev {
            WsClientEvent::Text(raw) => {
                let Ok(msg) = serde_json::from_str::<Value>(&raw) else {
                    return;
                };
                if !msg.is_object() {
                    return;
                }
                let is_ready = *ready_cb.lock().unwrap();
                let msg_type = msg.get("type").and_then(|v| v.as_str()).unwrap_or("");

                if !is_ready && msg_type == "challenge" {
                    {
                        let mut ch = chal_cb.lock().unwrap();
                        if *ch {
                            return;
                        }
                        *ch = true;
                    }
                    let nonce = msg.get("nonce").and_then(|v| v.as_str()).unwrap_or("");
                    let role = msg.get("role").and_then(|v| v.as_str()).unwrap_or("");
                    let proto = msg.get("protocol").and_then(|v| v.as_u64()).unwrap_or(0);
                    if role != "leader" || proto != BRIDGE_PROTOCOL_VERSION || !is_valid_hex64(nonce) {
                        let _ = auth_tx.send(Err(BridgeError::new(
                            ErrorCode::PORT_CONFLICT,
                            format!("Port {port} returned an invalid CDPDeck challenge."),
                        )));
                        handle.close(4001, "");
                        return;
                    }
                    let client_nonce = generate_nonce();
                    let client_proof = compute_peer_client_proof(&token_owned, nonce, &client_nonce);
                    *exp_proof_cb.lock().unwrap() = compute_peer_server_proof(&token_owned, nonce, &client_nonce);
                    handle.send_text(
                        &json!({
                            "type": "auth",
                            "role": "peer",
                            "protocol": BRIDGE_PROTOCOL_VERSION,
                            "clientNonce": client_nonce,
                            "proof": client_proof
                        })
                        .to_string(),
                    );
                    return;
                }

                if !is_ready && msg_type == "auth_ok" {
                    let proto = msg.get("protocol").and_then(|v| v.as_u64()).unwrap_or(0);
                    let proof = msg.get("proof").and_then(|v| v.as_str()).unwrap_or("");
                    let exp = exp_proof_cb.lock().unwrap().clone();
                    if proto != BRIDGE_PROTOCOL_VERSION || exp.is_empty() || !verify_hmac_proof(proof, &exp) {
                        let _ = auth_tx.send(Err(BridgeError::new(
                            ErrorCode::PORT_CONFLICT,
                            format!("Port {port} failed CDPDeck server proof verification."),
                        )));
                        handle.close(4001, "");
                        return;
                    }
                    *ready_cb.lock().unwrap() = true;
                    let _ = auth_tx.send(Ok(()));
                    return;
                }

                if !is_ready {
                    return;
                }

                if msg_type == "ping" {
                    handle.send_text("{\"type\":\"pong\"}");
                    return;
                }
                if msg_type == "pong" {
                    return;
                }

                if msg_type == "response" {
                    let id_str = match msg.get("id") {
                        Some(Value::String(s)) => s.clone(),
                        Some(Value::Number(n)) => n.to_string(),
                        _ => return,
                    };
                    let waiter = inflight_cb.lock().unwrap().remove(&id_str);
                    if let Some(tx) = waiter {
                        let ok = msg.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
                        if ok {
                            let _ = tx.send(Ok(msg.get("result").cloned().unwrap_or(json!({}))));
                        } else {
                            let _ = tx.send(Err(build_remote_error(msg.get("error"))));
                        }
                    }
                }
            }
            WsClientEvent::Closed(code) => {
                let err_code = if code == 4001 {
                    ErrorCode::UNAUTHORIZED
                } else {
                    ErrorCode::PEER_NOT_READY
                };
                if !*ready_cb.lock().unwrap() {
                    let _ = auth_tx.send(Err(BridgeError::new(
                        err_code,
                        format!("Failed to connect to ws://{host_owned}:{port}/peer (close={code})."),
                    )));
                }
                let waiters: Vec<mpsc::Sender<Result<Value, BridgeError>>> =
                    inflight_cb.lock().unwrap().drain().map(|(_, v)| v).collect();
                for tx in waiters {
                    let _ = tx.send(Err(BridgeError::new(
                        ErrorCode::PEER_NOT_READY,
                        format!("Peer bridge on ws://{host_owned}:{port}/peer closed (code={code})."),
                    )));
                }
            }
        })
        .map_err(|e| BridgeError::new(ErrorCode::PEER_NOT_READY, e))?;

        match auth_rx.recv_timeout(Duration::from_millis(auth_timeout_ms)) {
            Ok(Ok(())) => Ok(Self {
                host: host.to_string(),
                port,
                handle: ws,
                inflight,
                req_seq: AtomicU64::new(1),
            }),
            Ok(Err(e)) => {
                ws.close(1000, "");
                Err(e)
            }
            Err(_) => {
                ws.close(1000, "");
                Err(BridgeError::new(
                    ErrorCode::PORT_CONFLICT,
                    format!("Port {port} did not complete CDPDeck peer authentication within {auth_timeout_ms}ms."),
                ))
            }
        }
    }

    pub fn request(
        &self,
        method: &str,
        params: Value,
        timeout_ms: u64,
        deadline: u64,
    ) -> Result<Value, BridgeError> {
        if self.handle.is_closed() {
            return Err(BridgeError::new(
                ErrorCode::PEER_NOT_READY,
                format!("Peer bridge on ws://{}:{}/peer is not connected.", self.host, self.port),
            ));
        }
        let id = format!("cli-{}-{}", std::process::id(), self.req_seq.fetch_add(1, Ordering::SeqCst));
        let mut req_params = params.as_object().cloned().unwrap_or_default();
        req_params.insert("__deadline".into(), json!(deadline));
        let payload = json!({
            "type": "request",
            "id": id,
            "method": method,
            "params": Value::Object(req_params)
        })
        .to_string();

        let (tx, rx) = mpsc::channel();
        self.inflight.lock().unwrap().insert(id.clone(), tx);

        if !self.handle.send_text(&payload) {
            self.inflight.lock().unwrap().remove(&id);
            return Err(BridgeError::new(
                ErrorCode::PEER_NOT_READY,
                "Failed to send request to hub.",
            ));
        }

        match rx.recv_timeout(Duration::from_millis(timeout_ms)) {
            Ok(res) => res,
            Err(_) => {
                self.inflight.lock().unwrap().remove(&id);
                if !self.handle.is_closed() {
                    self.handle.send_text(&json!({ "type": "cancel", "id": id }).to_string());
                }
                Err(BridgeError::new(
                    ErrorCode::TIMEOUT,
                    format!("Timed out waiting for CDPDeck hub ({method})"),
                ))
            }
        }
    }

    pub fn close(&self) {
        self.handle.close(1000, "done");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_plain_and_chunked_health_bodies() {
        let plain_head = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 44";
        let plain_body = "{\"ok\":true,\"service\":\"cdpdeck\",\"protocol\":2}";
        assert_eq!(decode_http_body(plain_head, plain_body), plain_body);

        let chunked_head = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked";
        let chunked_body = "2c\r\n{\"ok\":true,\"service\":\"cdpdeck\",\"protocol\":2}\r\n0\r\n\r\n";
        assert_eq!(decode_http_body(chunked_head, chunked_body), plain_body);

        let multi_head = "HTTP/1.1 200 OK\r\ntransfer-encoding: gzip, chunked";
        let multi_body = "15;ext=1\r\n{\"ok\":true,\"service\":\r\n17\r\n\"cdpdeck\",\"protocol\":2}\r\n0\r\n\r\n";
        assert_eq!(decode_http_body(multi_head, multi_body), plain_body);
    }
}
