use crate::auth::{
    compute_extension_client_proof, compute_extension_server_proof, compute_peer_client_proof,
    compute_peer_server_proof, generate_nonce, is_valid_hex64, verify_hmac_proof, ServerConfig,
    BRIDGE_PROTOCOL_VERSION,
};
use crate::errors::{BridgeError, ErrorCode};
use crate::logger::Logger;
use crate::protocol::{is_valid_bridge_method, is_valid_control_method};
use crate::recorder::RecorderManager;
use crate::ws::{now_ms, WsHandle, WsServer, WsServerEvent};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::Duration;

const MAX_IN_FLIGHT_PER_CONN: usize = 32;
const MAX_WS_PAYLOAD_BYTES: usize = 15 * 1024 * 1024;

pub fn build_remote_error(err_val: Option<&Value>) -> BridgeError {
    if let Some(obj) = err_val.and_then(|v| v.as_object()) {
        if let Some(code_str) = obj.get("code").and_then(|v| v.as_str()) {
            let code = ErrorCode::from_str_code(code_str);
            let msg = obj
                .get("message")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or(code_str);
            let retryable = obj
                .get("retryable")
                .and_then(|v| v.as_bool())
                .unwrap_or_else(|| code.is_retryable());
            return BridgeError::with_retryable(code, msg, retryable);
        }
    }
    if let Some(s) = err_val.and_then(|v| v.as_str()) {
        if !s.is_empty() {
            return BridgeError::new(ErrorCode::INTERNAL, s);
        }
    }
    BridgeError::new(ErrorCode::INTERNAL, "Extension error")
}

#[derive(Clone)]
struct PendingReq {
    conn_id: u64,
    tx: mpsc::Sender<Result<Value, BridgeError>>,
}

struct ExtConnMeta {
    handle: WsHandle,
    extension_id: String,
    version: Option<String>,
}

struct PeerConnState {
    handle: WsHandle,
    authenticated: bool,
    server_nonce: String,
    in_flight: usize,
    forwarded_ids: HashMap<String, String>, // peer_req_id -> leader_bridge_id
}

struct UnauthExtState {
    handle: WsHandle,
    server_nonce: String,
}

struct HubState {
    unauth_ext: HashMap<u64, UnauthExtState>,
    extension: Option<ExtConnMeta>,
    peers: HashMap<u64, PeerConnState>,
    pending: HashMap<String, PendingReq>,
}

pub type ShutdownCb = Arc<dyn Fn() + Send + Sync>;
pub type ActivityCb = Arc<dyn Fn() + Send + Sync>;

#[derive(Clone)]
pub struct BridgeHub {
    cfg: ServerConfig,
    logger: Logger,
    recorder: RecorderManager,
    state: Arc<Mutex<HubState>>,
    req_seq: Arc<AtomicU64>,
    stopped: Arc<AtomicBool>,
    started_at: Arc<AtomicU64>,
    ws_server: Arc<Mutex<Option<WsServer>>>,
    on_shutdown: Option<ShutdownCb>,
    on_activity: Option<ActivityCb>,
}

impl BridgeHub {
    pub fn new(
        cfg: ServerConfig,
        logger: Logger,
        on_shutdown: Option<ShutdownCb>,
        on_activity: Option<ActivityCb>,
    ) -> Self {
        let state = Arc::new(Mutex::new(HubState {
            unauth_ext: HashMap::new(),
            extension: None,
            peers: HashMap::new(),
            pending: HashMap::new(),
        }));
        let req_seq = Arc::new(AtomicU64::new(1));
        let stopped = Arc::new(AtomicBool::new(false));
        let started_at = Arc::new(AtomicU64::new(0));
        let ws_server = Arc::new(Mutex::new(None));

        // Temporary placeholder without auto_stop, then wire weak-like clone
        let temp = Self {
            cfg: cfg.clone(),
            logger: logger.clone(),
            recorder: RecorderManager::new(&cfg.recordings_dir, None, Some(logger.clone()), None),
            state,
            req_seq,
            stopped,
            started_at,
            ws_server,
            on_shutdown,
            on_activity,
        };
        let hub_for_auto = temp.clone();
        let auto_cb: Arc<dyn Fn(String, Option<u64>, String) + Send + Sync> =
            Arc::new(move |rec_id, tab_id, reason| {
                hub_for_auto.stop_recording_from_leader(&rec_id, tab_id, &reason);
            });
        let recorder = RecorderManager::new(&cfg.recordings_dir, None, Some(logger), Some(auto_cb));

        Self {
            recorder,
            ..temp
        }
    }

    fn touch_activity(&self) {
        if let Some(ref cb) = self.on_activity {
            cb();
        }
    }

    pub fn local_port(&self) -> u16 {
        self.ws_server
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|s| s.local_port()))
            .unwrap_or(self.cfg.port)
    }

    pub fn start(&self) -> std::io::Result<()> {
        if self.stopped.load(Ordering::SeqCst) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Other,
                "Hub has been stopped",
            ));
        }

        let hub = self.clone();
        let srv = WsServer::bind(
            &self.cfg.host,
            self.cfg.port,
            self.cfg.allowed_extension_ids.clone(),
            move |ev| match ev {
                WsServerEvent::Connected(handle) => hub.on_connected(handle),
                WsServerEvent::Message { conn_id, text } => hub.on_message(conn_id, &text),
                WsServerEvent::Closed { conn_id } => hub.on_closed(conn_id),
            },
        )?;

        {
            let mut g = self.ws_server.lock().unwrap();
            *g = Some(srv);
        }
        self.started_at.store(now_ms(), Ordering::SeqCst);
        self.start_heartbeat_loop();
        self.logger.info(&format!(
            "Leader WebSocket hub listening on ws://{}:{} (protocol={BRIDGE_PROTOCOL_VERSION})",
            self.cfg.host,
            self.local_port()
        ));
        Ok(())
    }

    pub fn stop(&self) {
        if self.stopped.swap(true, Ordering::SeqCst) {
            return;
        }
        self.recorder.handle_extension_disconnect();

        let pending_list: Vec<PendingReq> = {
            let mut st = self.state.lock().unwrap();
            let list: Vec<PendingReq> = st.pending.drain().map(|(_, v)| v).collect();
            st.extension = None;
            st.unauth_ext.clear();
            st.peers.clear();
            list
        };
        for p in pending_list {
            let _ = p.tx.send(Err(BridgeError::new(
                ErrorCode::EXTENSION_DISCONNECTED,
                "Hub shutting down.",
            )));
        }

        if let Ok(mut g) = self.ws_server.lock() {
            if let Some(srv) = g.take() {
                srv.close_all();
            }
        }
    }

    fn start_heartbeat_loop(&self) {
        let hub = self.clone();
        thread::spawn(move || {
            let step = Duration::from_millis(hub.cfg.heartbeat_ms);
            while !hub.stopped.load(Ordering::SeqCst) {
                thread::sleep(step);
                if hub.stopped.load(Ordering::SeqCst) {
                    break;
                }
                let now = now_ms();
                let dead_ms = hub.cfg.dead_ms;
                let (ext_opt, peer_handles) = {
                    let st = hub.state.lock().unwrap();
                    let ext = st.extension.as_ref().map(|e| e.handle.clone());
                    let peers: Vec<WsHandle> = st.peers.values().map(|p| p.handle.clone()).collect();
                    (ext, peers)
                };

                if let Some(ext) = ext_opt {
                    if !ext.is_closed() {
                        if now.saturating_sub(ext.last_seen_ms()) > dead_ms {
                            hub.logger.info("Extension heartbeat timed out; terminating dead connection.");
                            ext.terminate();
                        } else {
                            ext.send_ping();
                            ext.send_text("{\"type\":\"ping\"}");
                        }
                    }
                }
                for p in peer_handles {
                    if p.is_closed() {
                        continue;
                    }
                    if now.saturating_sub(p.last_seen_ms()) > dead_ms {
                        hub.logger.info("Peer heartbeat timed out; terminating dead connection.");
                        p.terminate();
                    } else {
                        p.send_ping();
                        p.send_text("{\"type\":\"ping\"}");
                    }
                }
            }
        });
    }

    fn on_connected(&self, handle: WsHandle) {
        let server_nonce = generate_nonce();
        let conn_id = handle.id;
        let path = handle.path.clone();

        {
            let mut st = self.state.lock().unwrap();
            if path == "/extension" {
                st.unauth_ext.insert(
                    conn_id,
                    UnauthExtState {
                        handle: handle.clone(),
                        server_nonce: server_nonce.clone(),
                    },
                );
            } else if path == "/peer" {
                st.peers.insert(
                    conn_id,
                    PeerConnState {
                        handle: handle.clone(),
                        authenticated: false,
                        server_nonce: server_nonce.clone(),
                        in_flight: 0,
                        forwarded_ids: HashMap::new(),
                    },
                );
            } else {
                drop(st);
                handle.close(4003, "Invalid path");
                return;
            }
        }

        handle.send_text(
            &json!({
                "type": "challenge",
                "role": "leader",
                "nonce": server_nonce,
                "protocol": BRIDGE_PROTOCOL_VERSION
            })
            .to_string(),
        );

        let auth_timeout = Duration::from_millis(self.cfg.auth_timeout_ms);
        let state_arc = Arc::clone(&self.state);
        let logger = self.logger.clone();
        thread::spawn(move || {
            thread::sleep(auth_timeout);
            let mut st = state_arc.lock().unwrap();
            if let Some(u) = st.unauth_ext.remove(&conn_id) {
                drop(st);
                if !u.handle.is_closed() {
                    logger.info("Auth timeout on /extension; closing 4001.");
                    u.handle.close(4001, "Authentication timeout");
                }
                return;
            }
            if let Some(p) = st.peers.get(&conn_id) {
                if !p.authenticated && !p.handle.is_closed() {
                    let h = p.handle.clone();
                    drop(st);
                    logger.info("Auth timeout on /peer; closing 4001.");
                    h.close(4001, "Authentication timeout");
                }
            }
        });
    }

    fn on_message(&self, conn_id: u64, raw: &str) {
        let Ok(msg) = serde_json::from_str::<Value>(raw) else {
            return;
        };
        if !msg.is_object() {
            return;
        }

        // Determine whether this connection is unauth_ext, active extension, or peer
        enum Route {
            UnauthExt(WsHandle, String),
            ActiveExt(WsHandle),
            Peer(WsHandle, bool, String),
            Unknown,
        }
        let route = {
            let st = self.state.lock().unwrap();
            if let Some(u) = st.unauth_ext.get(&conn_id) {
                Route::UnauthExt(u.handle.clone(), u.server_nonce.clone())
            } else if st.extension.as_ref().map(|e| e.handle.id == conn_id).unwrap_or(false) {
                Route::ActiveExt(st.extension.as_ref().unwrap().handle.clone())
            } else if let Some(p) = st.peers.get(&conn_id) {
                Route::Peer(p.handle.clone(), p.authenticated, p.server_nonce.clone())
            } else {
                Route::Unknown
            }
        };

        match route {
            Route::UnauthExt(handle, server_nonce) => {
                self.handle_extension_auth(conn_id, handle, &server_nonce, &msg);
            }
            Route::ActiveExt(handle) => {
                self.handle_extension_msg(conn_id, handle, &msg);
            }
            Route::Peer(handle, authed, server_nonce) => {
                if !authed {
                    self.handle_peer_auth(conn_id, handle, &server_nonce, &msg);
                } else {
                    self.handle_peer_msg(conn_id, handle, &msg);
                }
            }
            Route::Unknown => {}
        }
    }

    fn handle_extension_auth(&self, conn_id: u64, handle: WsHandle, server_nonce: &str, msg: &Value) {
        let msg_type = msg.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let proto = msg.get("protocol").and_then(|v| v.as_u64()).unwrap_or(0);
        if msg_type != "hello" || proto != BRIDGE_PROTOCOL_VERSION {
            {
                let mut st = self.state.lock().unwrap();
                st.unauth_ext.remove(&conn_id);
            }
            self.logger.info(&format!(
                "PROTOCOL_MISMATCH on /extension: type={msg_type} protocol={proto}"
            ));
            handle.close(4002, "PROTOCOL_MISMATCH");
            return;
        }

        let ext_id = msg.get("extensionId").and_then(|v| v.as_str()).unwrap_or("");
        let expected_origin = format!("chrome-extension://{ext_id}");
        let client_nonce = msg.get("clientNonce").and_then(|v| v.as_str()).unwrap_or("");
        let proof = msg.get("proof").and_then(|v| v.as_str()).unwrap_or("");
        let role = msg.get("role").and_then(|v| v.as_str()).unwrap_or("");

        let valid = role == "extension"
            && !ext_id.is_empty()
            && handle.origin == expected_origin
            && self.cfg.allowed_extension_ids.iter().any(|x| x == ext_id)
            && is_valid_hex64(client_nonce)
            && verify_hmac_proof(
                proof,
                &compute_extension_client_proof(&self.cfg.token, ext_id, server_nonce, client_nonce),
            );

        if !valid {
            {
                let mut st = self.state.lock().unwrap();
                st.unauth_ext.remove(&conn_id);
            }
            self.logger.info(&format!(
                "UNAUTHORIZED /extension auth attempt (id={ext_id}); closing 4001."
            ));
            handle.close(4001, "UNAUTHORIZED");
            return;
        }

        let ext_version = msg
            .get("version")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string());

        let (prev_handle, prev_pending) = {
            let mut st = self.state.lock().unwrap();
            if st.unauth_ext.remove(&conn_id).is_none() {
                return;
            }
            let prev = st.extension.take();
            let prev_id = prev.as_ref().map(|e| e.handle.id);
            let mut rejected = Vec::new();
            if let Some(pid) = prev_id {
                let keys: Vec<String> = st
                    .pending
                    .iter()
                    .filter_map(|(k, v)| if v.conn_id == pid { Some(k.clone()) } else { None })
                    .collect();
                for k in keys {
                    if let Some(entry) = st.pending.remove(&k) {
                        rejected.push(entry);
                    }
                }
            }
            st.extension = Some(ExtConnMeta {
                handle: handle.clone(),
                extension_id: ext_id.to_string(),
                version: ext_version.clone(),
            });
            (prev.map(|e| e.handle), rejected)
        };

        for p in prev_pending {
            let _ = p.tx.send(Err(BridgeError::new(
                ErrorCode::EXTENSION_DISCONNECTED,
                "Extension connection replaced.",
            )));
        }
        if let Some(ph) = prev_handle {
            if ph.id != conn_id && !ph.is_closed() {
                self.logger.info("Replacing existing authenticated Chrome extension connection.");
                ph.close(1000, "Replaced by newer connection");
            }
        }

        let server_proof = compute_extension_server_proof(&self.cfg.token, ext_id, server_nonce, client_nonce);
        handle.send_text(
            &json!({
                "type": "hello_ok",
                "protocol": BRIDGE_PROTOCOL_VERSION,
                "proof": server_proof
            })
            .to_string(),
        );
        self.logger.info(&format!(
            "Chrome extension mutually authenticated (id={}, v={}, protocol={}).",
            ext_id,
            ext_version.as_deref().unwrap_or("?"),
            BRIDGE_PROTOCOL_VERSION
        ));
    }

    fn handle_extension_msg(&self, conn_id: u64, handle: WsHandle, msg: &Value) {
        let msg_type = msg.get("type").and_then(|v| v.as_str()).unwrap_or("");
        match msg_type {
            "ping" => {
                handle.send_text("{\"type\":\"pong\"}");
            }
            "pong" | "hello" => {}
            "screencast_frame" => {
                self.touch_activity();
                let ack = self.recorder.handle_frame(msg);
                let should_stop = ack.orphan || ack.stop_reason.is_some();
                let mut ack_msg = json!({
                    "type": "screencast_frame_ack",
                    "recordingId": msg.get("recordingId").cloned().unwrap_or(Value::Null),
                    "tabId": msg.get("tabId").cloned().unwrap_or(Value::Null),
                    "cdpSessionId": msg.get("cdpSessionId").cloned().unwrap_or(Value::Null)
                });
                if should_stop {
                    ack_msg["stop"] = Value::Bool(true);
                }
                handle.send_text(&ack_msg.to_string());
                if let Some(reason) = ack.stop_reason {
                    let rec_id = msg.get("recordingId").and_then(|v| v.as_str()).unwrap_or("").to_string();
                    let tab_id = msg.get("tabId").and_then(|v| v.as_u64());
                    let hub = self.clone();
                    thread::spawn(move || {
                        hub.stop_recording_from_leader(&rec_id, tab_id, &reason);
                    });
                }
            }
            "recording_ended" => {
                self.touch_activity();
                if let Some(rec_id) = msg.get("recordingId").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                    let reason = msg.get("reason").and_then(|v| v.as_str()).unwrap_or("ended").to_string();
                    let rec_mgr = self.recorder.clone();
                    let rid = rec_id.to_string();
                    thread::spawn(move || {
                        let _ = rec_mgr.finalize_session(&rid, &reason, true);
                    });
                }
            }
            "response" => {
                let id_str = match msg.get("id") {
                    Some(Value::String(s)) => s.clone(),
                    Some(Value::Number(n)) => n.to_string(),
                    _ => return,
                };
                let entry_opt = {
                    let mut st = self.state.lock().unwrap();
                    if st.pending.get(&id_str).map(|p| p.conn_id == conn_id).unwrap_or(false) {
                        st.pending.remove(&id_str)
                    } else {
                        None
                    }
                };
                if let Some(entry) = entry_opt {
                    let ok = msg.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
                    if ok {
                        let res = msg.get("result").cloned().unwrap_or(json!({}));
                        let _ = entry.tx.send(Ok(res));
                    } else {
                        let _ = entry.tx.send(Err(build_remote_error(msg.get("error"))));
                    }
                }
            }
            _ => {}
        }
    }

    fn handle_peer_auth(&self, conn_id: u64, handle: WsHandle, server_nonce: &str, msg: &Value) {
        let valid = msg.get("type").and_then(|v| v.as_str()) == Some("auth")
            && msg.get("role").and_then(|v| v.as_str()) == Some("peer")
            && msg.get("protocol").and_then(|v| v.as_u64()) == Some(BRIDGE_PROTOCOL_VERSION)
            && {
                let cn = msg.get("clientNonce").and_then(|v| v.as_str()).unwrap_or("");
                let pr = msg.get("proof").and_then(|v| v.as_str()).unwrap_or("");
                is_valid_hex64(cn)
                    && verify_hmac_proof(
                        pr,
                        &compute_peer_client_proof(&self.cfg.token, server_nonce, cn),
                    )
            };

        if !valid {
            {
                let mut st = self.state.lock().unwrap();
                st.peers.remove(&conn_id);
            }
            self.logger.info("UNAUTHORIZED peer auth attempt; closing 4001.");
            handle.close(4001, "UNAUTHORIZED");
            return;
        }

        let client_nonce = msg.get("clientNonce").and_then(|v| v.as_str()).unwrap_or("");
        {
            let mut st = self.state.lock().unwrap();
            let Some(p) = st.peers.get_mut(&conn_id) else {
                return;
            };
            p.authenticated = true;
        }
        let server_proof = compute_peer_server_proof(&self.cfg.token, server_nonce, client_nonce);
        handle.send_text(
            &json!({
                "type": "auth_ok",
                "protocol": BRIDGE_PROTOCOL_VERSION,
                "proof": server_proof
            })
            .to_string(),
        );
        self.logger.info("Peer client mutually authenticated.");
    }

    fn handle_peer_msg(&self, conn_id: u64, handle: WsHandle, msg: &Value) {
        let msg_type = msg.get("type").and_then(|v| v.as_str()).unwrap_or("");
        if msg_type == "ping" {
            handle.send_text("{\"type\":\"pong\"}");
            return;
        }
        if msg_type == "pong" {
            return;
        }

        let raw_id_val = msg.get("id").cloned();
        let id_key = match &raw_id_val {
            Some(Value::String(s)) => s.clone(),
            Some(Value::Number(n)) => n.to_string(),
            _ => return,
        };

        if msg_type == "cancel" {
            let ext_and_bid = {
                let st = self.state.lock().unwrap();
                let bid = st
                    .peers
                    .get(&conn_id)
                    .and_then(|p| p.forwarded_ids.get(&id_key).cloned());
                let ext = st.extension.as_ref().map(|e| e.handle.clone());
                (ext, bid)
            };
            if let (Some(ext), Some(bid)) = ext_and_bid {
                if !ext.is_closed() {
                    ext.send_text(&json!({ "type": "cancel", "id": bid }).to_string());
                }
            }
            return;
        }

        if msg_type != "request" {
            return;
        }

        self.touch_activity();
        let id_json = raw_id_val.unwrap();
        let leader_bridge_id = format!("fwd-{conn_id}-{}", self.req_seq.fetch_add(1, Ordering::SeqCst));

        {
            let mut st = self.state.lock().unwrap();
            let Some(p) = st.peers.get_mut(&conn_id) else {
                return;
            };
            if p.forwarded_ids.contains_key(&id_key) {
                drop(st);
                let err = BridgeError::new(ErrorCode::INVALID_PARAMS, "Duplicate in-flight request id on peer connection.");
                handle.send_text(&json!({ "type": "response", "id": id_json, "ok": false, "error": err.to_payload() }).to_string());
                return;
            }
            if p.in_flight >= MAX_IN_FLIGHT_PER_CONN {
                drop(st);
                let err = BridgeError::new(ErrorCode::TOO_MANY_REQUESTS, "Too many in-flight requests on peer connection.");
                handle.send_text(&json!({ "type": "response", "id": id_json, "ok": false, "error": err.to_payload() }).to_string());
                return;
            }
            p.in_flight += 1;
            p.forwarded_ids.insert(id_key.clone(), leader_bridge_id.clone());
        }

        let method = msg.get("method").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let params = msg.get("params").cloned().unwrap_or(json!({}));
        let hub = self.clone();

        thread::spawn(move || {
            let t0 = now_ms();
            let is_known = is_valid_bridge_method(&method) || is_valid_control_method(&method);
            let safe_method = if is_known { method.as_str() } else { "invalid_tool" };
            let raw_dl = params.get("__deadline").and_then(|v| v.as_u64());
            let now = now_ms();
            let remaining = raw_dl
                .map(|d| d.saturating_sub(now).clamp(1_000, 65_000))
                .unwrap_or(15_000);
            let ext_deadline = raw_dl.unwrap_or(now + remaining);

            let res = if !is_known {
                Err(BridgeError::new(
                    ErrorCode::INVALID_PARAMS,
                    format!("Unknown bridge method: {method}"),
                ))
            } else {
                hub.execute_local(
                    &method,
                    params,
                    &leader_bridge_id,
                    remaining + 3_000,
                    ext_deadline,
                )
            };

            let dur = (now_ms().saturating_sub(t0)) as u128;
            match res {
                Ok(result) => {
                    hub.logger.event(&leader_bridge_id, "leader-fwd", safe_method, Some(dur), "OK");
                    if !handle.is_closed() {
                        handle.send_text(&json!({ "type": "response", "id": id_json, "ok": true, "result": result }).to_string());
                    }
                    if method == "daemon_shutdown" {
                        if let Some(ref cb) = hub.on_shutdown {
                            let cb_clone = Arc::clone(cb);
                            thread::spawn(move || {
                                thread::sleep(Duration::from_millis(25));
                                cb_clone();
                            });
                        }
                    }
                }
                Err(err) => {
                    let payload = err.to_payload();
                    hub.logger
                        .event(&leader_bridge_id, "leader-fwd", safe_method, Some(dur), &payload.code);
                    if !handle.is_closed() {
                        handle.send_text(&json!({ "type": "response", "id": id_json, "ok": false, "error": payload }).to_string());
                    }
                }
            }

            let mut st = hub.state.lock().unwrap();
            if let Some(p) = st.peers.get_mut(&conn_id) {
                p.forwarded_ids.remove(&id_key);
                p.in_flight = p.in_flight.saturating_sub(1);
            }
        });
    }

    fn on_closed(&self, conn_id: u64) {
        let (was_ext, pending_rejects, ext_cancel_ids) = {
            let mut st = self.state.lock().unwrap();
            st.unauth_ext.remove(&conn_id);

            let is_active_ext = st.extension.as_ref().map(|e| e.handle.id == conn_id).unwrap_or(false);
            let mut rej = Vec::new();
            if is_active_ext {
                st.extension = None;
                let keys: Vec<String> = st
                    .pending
                    .iter()
                    .filter_map(|(k, v)| if v.conn_id == conn_id { Some(k.clone()) } else { None })
                    .collect();
                for k in keys {
                    if let Some(entry) = st.pending.remove(&k) {
                        rej.push(entry);
                    }
                }
            }

            let cancel_ids: Vec<String> = st
                .peers
                .remove(&conn_id)
                .map(|p| p.forwarded_ids.into_values().collect())
                .unwrap_or_default();

            (is_active_ext, rej, cancel_ids)
        };

        for p in pending_rejects {
            let _ = p.tx.send(Err(BridgeError::new(
                ErrorCode::EXTENSION_DISCONNECTED,
                format!(
                    "Chrome extension \"CDPDeck\" disconnected from ws://{}:{}.",
                    self.cfg.host,
                    self.local_port()
                ),
            )));
        }

        if was_ext {
            self.logger.info("Chrome extension disconnected.");
            self.recorder.handle_extension_disconnect();
        } else if !ext_cancel_ids.is_empty() {
            let ext_opt = self.state.lock().unwrap().extension.as_ref().map(|e| e.handle.clone());
            if let Some(ext) = ext_opt {
                if !ext.is_closed() {
                    for bid in ext_cancel_ids {
                        ext.send_text(&json!({ "type": "cancel", "id": bid }).to_string());
                    }
                }
            }
        }
    }

    pub fn get_status(&self) -> Value {
        let recs = self.recorder.get_status(None, None);
        let st = self.state.lock().unwrap();
        let ext = st.extension.as_ref();
        let sa = self.started_at.load(Ordering::SeqCst);
        json!({
            "ok": true,
            "running": !self.stopped.load(Ordering::SeqCst),
            "pid": std::process::id(),
            "version": self.cfg.version,
            "protocol": BRIDGE_PROTOCOL_VERSION,
            "host": self.cfg.host,
            "port": self.local_port(),
            "startedAt": sa,
            "uptimeSec": if sa > 0 { now_ms().saturating_sub(sa) / 1000 } else { 0 },
            "extensionConnected": ext.map(|e| !e.handle.is_closed()).unwrap_or(false),
            "extensionId": ext.map(|e| e.extension_id.clone()),
            "extensionVersion": ext.and_then(|e| e.version.clone()),
            "peerCount": st.peers.len(),
            "activeRecordings": recs["recordings"]
        })
    }

    pub fn send_to_extension(
        &self,
        method: &str,
        params: Value,
        bridge_id: &str,
        outer_timeout_ms: u64,
        extension_deadline: u64,
    ) -> Result<Value, BridgeError> {
        self.touch_activity();
        let mut req_params = params.as_object().cloned().unwrap_or_default();
        req_params.insert("__deadline".to_string(), json!(extension_deadline));
        let payload = json!({
            "type": "request",
            "id": bridge_id,
            "method": method,
            "params": Value::Object(req_params)
        })
        .to_string();
        if payload.len() > MAX_WS_PAYLOAD_BYTES {
            return Err(BridgeError::new(
                ErrorCode::INVALID_PARAMS,
                "Serialized request exceeds maximum bridge message size (15 MiB).",
            ));
        }

        let (tx, rx) = mpsc::channel();
        let ext_handle = {
            let mut st = self.state.lock().unwrap();
            let Some(ref ext) = st.extension else {
                return Err(BridgeError::new(
                    ErrorCode::EXTENSION_DISCONNECTED,
                    format!(
                        "Chrome extension \"CDPDeck\" is not connected on ws://{}:{}.",
                        self.cfg.host,
                        self.local_port()
                    ),
                ));
            };
            if ext.handle.is_closed() {
                return Err(BridgeError::new(
                    ErrorCode::EXTENSION_DISCONNECTED,
                    format!(
                        "Chrome extension \"CDPDeck\" is not connected on ws://{}:{}.",
                        self.cfg.host,
                        self.local_port()
                    ),
                ));
            }
            let cid = ext.handle.id;
            let count = st.pending.values().filter(|p| p.conn_id == cid).count();
            if count >= MAX_IN_FLIGHT_PER_CONN {
                return Err(BridgeError::new(
                    ErrorCode::TOO_MANY_REQUESTS,
                    "Too many in-flight requests to extension.",
                ));
            }
            let h = ext.handle.clone();
            st.pending.insert(bridge_id.to_string(), PendingReq { conn_id: cid, tx });
            h
        };

        if !ext_handle.send_text(&payload) {
            self.state.lock().unwrap().pending.remove(bridge_id);
            return Err(BridgeError::new(
                ErrorCode::EXTENSION_DISCONNECTED,
                "Failed to send request to extension.",
            ));
        }

        match rx.recv_timeout(Duration::from_millis(outer_timeout_ms)) {
            Ok(res) => res,
            Err(_) => {
                self.state.lock().unwrap().pending.remove(bridge_id);
                if !ext_handle.is_closed() {
                    ext_handle.send_text(&json!({ "type": "cancel", "id": bridge_id }).to_string());
                }
                Err(BridgeError::new(
                    ErrorCode::TIMEOUT,
                    format!("Timed out waiting for Chrome extension ({method})"),
                ))
            }
        }
    }

    fn stop_extension_recording_best_effort(
        &self,
        session_id: &str,
        tab_id: Option<u64>,
        prefix: &str,
        max_attempts: usize,
    ) -> Option<String> {
        let mut last_err: Option<String> = None;
        for attempt in 1..=max_attempts {
            let ext_ready = self
                .state
                .lock()
                .unwrap()
                .extension
                .as_ref()
                .map(|e| !e.handle.is_closed())
                .unwrap_or(false);
            if !ext_ready {
                return None;
            }
            let mut p = serde_json::Map::new();
            p.insert("sessionId".into(), json!(session_id));
            if let Some(tid) = tab_id {
                p.insert("tabId".into(), json!(tid));
            }
            let bid = format!("{prefix}-ext-{attempt}-{}", self.req_seq.fetch_add(1, Ordering::SeqCst));
            match self.send_to_extension("record_stop", Value::Object(p), &bid, 3000, now_ms() + 2500) {
                Ok(_) => return None,
                Err(e) if e.code == ErrorCode::NOT_RECORDING => return None,
                Err(e) => last_err = Some(e.message),
            }
        }
        last_err
    }

    fn stop_recording_from_leader(&self, recording_id: &str, tab_id: Option<u64>, reason: &str) {
        let recs = self.recorder.get_status(None, None);
        if let Some(arr) = recs.get("recordings").and_then(|v| v.as_array()) {
            if let Some(active_entry) = arr
                .iter()
                .find(|r| r.get("recordingId").and_then(|v| v.as_str()) == Some(recording_id))
            {
                if let Some(sid) = active_entry.get("sessionId").and_then(|v| v.as_str()) {
                    let _ = self.stop_extension_recording_best_effort(sid, tab_id, "recautostop", 2);
                }
            }
        }
        let _ = self.recorder.finalize_session(recording_id, reason, true);
    }

    pub fn cancel_local(&self, bridge_id: &str) {
        let ext_opt = self.state.lock().unwrap().extension.as_ref().map(|e| e.handle.clone());
        if let Some(ext) = ext_opt {
            if !ext.is_closed() {
                ext.send_text(&json!({ "type": "cancel", "id": bridge_id }).to_string());
            }
        }
    }

    pub fn execute_local(
        &self,
        method: &str,
        params: Value,
        bridge_id: &str,
        outer_timeout_ms: u64,
        extension_deadline: u64,
    ) -> Result<Value, BridgeError> {
        self.touch_activity();
        match method {
            "daemon_status" => Ok(self.get_status()),
            "daemon_shutdown" => Ok(json!({ "ok": true, "shuttingDown": true, "pid": std::process::id() })),
            "record_start" => {
                let sess = self.recorder.prepare_session(&params)?;
                let mut ext_params = params.as_object().cloned().unwrap_or_default();
                ext_params.insert("recordingId".into(), json!(sess.recording_id));
                let ext_res = match self.send_to_extension(
                    "record_start",
                    Value::Object(ext_params),
                    bridge_id,
                    outer_timeout_ms,
                    extension_deadline,
                ) {
                    Ok(r) => r,
                    Err(e) => {
                        self.recorder.discard_session(&sess.recording_id);
                        return Err(e);
                    }
                };

                let tab_id = ext_res
                    .get("tabId")
                    .and_then(|v| v.as_u64())
                    .ok_or_else(|| BridgeError::new(ErrorCode::INTERNAL, "Extension did not return tabId"))?;
                let url = ext_res.get("url").and_then(|v| v.as_str()).unwrap_or("");
                let title = ext_res.get("title").and_then(|v| v.as_str()).unwrap_or("");
                let started_at = ext_res
                    .get("startedAt")
                    .and_then(|v| v.as_u64())
                    .unwrap_or_else(now_ms);

                if let Err(err) = self
                    .recorder
                    .activate_session(&sess.recording_id, tab_id, url, title, started_at)
                {
                    let _ = self.stop_extension_recording_best_effort(&sess.session_id, Some(tab_id), "recrollback", 1);
                    self.recorder.discard_session(&sess.recording_id);
                    return Err(err);
                }

                Ok(json!({
                    "ok": true,
                    "recordingId": sess.recording_id,
                    "sessionId": sess.session_id,
                    "tabId": tab_id,
                    "format": sess.format,
                    "maxDurationSec": sess.max_duration_sec,
                    "startedAt": started_at,
                    "url": url,
                    "title": title
                }))
            }
            "record_stop" => {
                let sid = params.get("sessionId").and_then(|v| v.as_str()).unwrap_or("");
                let req_tab = params.get("tabId").and_then(|v| v.as_u64());
                let Some(active_sess) = self.recorder.find_active_for_session(sid, req_tab) else {
                    if let Some(recent) = self.recorder.consume_recent_finalized(sid, req_tab) {
                        return Ok(recent);
                    }
                    return Err(BridgeError::new(
                        ErrorCode::NOT_RECORDING,
                        format!("No active recording found for session {sid}."),
                    ));
                };
                let stop_warn = self.stop_extension_recording_best_effort(
                    sid,
                    active_sess.tab_id,
                    bridge_id,
                    2,
                );
                let mut final_res = self
                    .recorder
                    .finalize_session(&active_sess.recording_id, "stopped", false)?
                    .ok_or_else(|| BridgeError::new(ErrorCode::NOT_RECORDING, "Recording already finalized."))?;
                if let Some(w) = stop_warn {
                    final_res["extensionStopWarning"] = Value::String(w);
                }
                Ok(final_res)
            }
            "record_status" => {
                let sid = params.get("sessionId").and_then(|v| v.as_str());
                let req_tab = params.get("tabId").and_then(|v| v.as_u64());
                Ok(self.recorder.get_status(sid, req_tab))
            }
            _ => self.send_to_extension(method, params, bridge_id, outer_timeout_ms, extension_deadline),
        }
    }
}
