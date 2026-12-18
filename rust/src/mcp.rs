use crate::auth::{
    compute_peer_client_proof, compute_peer_server_proof, generate_nonce, is_valid_hex64,
    verify_hmac_proof, ServerConfig, BRIDGE_PROTOCOL_VERSION,
};
use crate::errors::{BridgeError, ErrorCode};
use crate::hub::{build_remote_error, BridgeHub};
use crate::logger::Logger;
use crate::protocol::{budget_for, negotiate_protocol_version, resolve_bridge_method, tools_list_json, validate_tool_args};
use crate::ws::{connect_ws_client, now_ms, WsClientEvent, WsHandle};
use rand::Rng;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{self, BufRead, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::Duration;

const MAX_IN_FLIGHT_PER_CONN: usize = 32;

struct PeerTransport {
    ws: WsHandle,
    ready: bool,
    last_seen: u64,
    port_conflict: bool,
    inflight: HashMap<String, mpsc::Sender<Result<Value, BridgeError>>>,
}

enum TransportMode {
    None,
    Leader(BridgeHub),
    Peer(PeerTransport),
}

struct McpState {
    cfg: ServerConfig,
    logger: Logger,
    mode: Mutex<TransportMode>,
    rpc_to_bridge: Mutex<HashMap<String, String>>,
    req_seq: AtomicU64,
    shutting_down: AtomicBool,
    stdout_lock: Mutex<()>,
}

impl McpState {
    fn write_rpc(&self, val: &Value) {
        let _g = self.stdout_lock.lock().unwrap();
        let line = val.to_string();
        let mut out = io::stdout().lock();
        let _ = out.write_all(line.as_bytes());
        let _ = out.write_all(b"\n");
        let _ = out.flush();
    }

    fn format_error_result(&self, id: Option<&Value>, err: &BridgeError) -> String {
        let payload = err.to_payload();
        let code_str = payload.code.clone();
        if let Some(id_val) = id {
            self.write_rpc(&json!({
                "jsonrpc": "2.0",
                "id": id_val,
                "result": {
                    "isError": true,
                    "content": [{ "type": "text", "text": serde_json::to_string(&payload).unwrap_or_default() }]
                }
            }));
        }
        code_str
    }

    fn start_transport(self: &Arc<Self>) {
        if self.shutting_down.load(Ordering::SeqCst) {
            return;
        }
        let hub = BridgeHub::new(self.cfg.clone(), self.logger.clone(), None, None);
        match hub.start() {
            Ok(()) => {
                let mut m = self.mode.lock().unwrap();
                *m = TransportMode::Leader(hub);
            }
            Err(e) if e.kind() == io::ErrorKind::AddrInUse => {
                self.logger.info(&format!(
                    "Port {} in use — authenticating as peer client.",
                    self.cfg.port
                ));
                self.connect_as_peer();
            }
            Err(e) => {
                self.logger.info(&format!("Failed to start WebSocket hub: {e}"));
            }
        }
    }

    fn connect_as_peer(self: &Arc<Self>) {
        if self.shutting_down.load(Ordering::SeqCst) {
            return;
        }
        let host = self.cfg.host.clone();
        let port = self.cfg.port;
        let token = self.cfg.token.clone();
        let auth_timeout_ms = self.cfg.auth_timeout_ms;

        let expected_server_proof = Arc::new(Mutex::new(String::new()));
        let challenge_handled = Arc::new(Mutex::new(false));
        let state_cb = Arc::clone(self);
        let exp_cb = Arc::clone(&expected_server_proof);
        let chal_cb = Arc::clone(&challenge_handled);
        let tok_cb = token.clone();
        let host_cb = host.clone();

        let ws_res = connect_ws_client(&host, port, "/peer", 3000, move |handle, ev| match ev {
            WsClientEvent::Text(raw) => {
                let Ok(msg) = serde_json::from_str::<Value>(&raw) else {
                    return;
                };
                if !msg.is_object() {
                    return;
                }
                let msg_type = msg.get("type").and_then(|v| v.as_str()).unwrap_or("");
                let is_ready = {
                    let mut m = state_cb.mode.lock().unwrap();
                    match &mut *m {
                        TransportMode::Peer(pt) if pt.ws.id == handle.id || !pt.ws.is_closed() => {
                            pt.last_seen = now_ms();
                            pt.ready
                        }
                        _ => false,
                    }
                };

                if !is_ready && msg_type == "challenge" {
                    {
                        let mut ch = chal_cb.lock().unwrap();
                        if *ch {
                            return;
                        }
                        *ch = true;
                    }
                    let role = msg.get("role").and_then(|v| v.as_str()).unwrap_or("");
                    let proto = msg.get("protocol").and_then(|v| v.as_u64()).unwrap_or(0);
                    let nonce = msg.get("nonce").and_then(|v| v.as_str()).unwrap_or("");
                    if role != "leader" || proto != BRIDGE_PROTOCOL_VERSION || !is_valid_hex64(nonce) || tok_cb.is_empty() {
                        if let TransportMode::Peer(ref mut pt) = *state_cb.mode.lock().unwrap() {
                            pt.port_conflict = true;
                        }
                        handle.close(4001, "");
                        return;
                    }
                    let client_nonce = generate_nonce();
                    let client_proof = compute_peer_client_proof(&tok_cb, nonce, &client_nonce);
                    *exp_cb.lock().unwrap() = compute_peer_server_proof(&tok_cb, nonce, &client_nonce);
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
                    let exp = exp_cb.lock().unwrap().clone();
                    if proto != BRIDGE_PROTOCOL_VERSION || exp.is_empty() || !verify_hmac_proof(proof, &exp) {
                        if let TransportMode::Peer(ref mut pt) = *state_cb.mode.lock().unwrap() {
                            pt.port_conflict = true;
                        }
                        handle.close(4001, "");
                        return;
                    }
                    {
                        let mut m = state_cb.mode.lock().unwrap();
                        if let TransportMode::Peer(ref mut pt) = *m {
                            pt.ready = true;
                            pt.port_conflict = false;
                            pt.last_seen = now_ms();
                        }
                    }
                    state_cb.logger.info("Mutually authenticated with leader hub as peer.");
                    let hb_state = Arc::clone(&state_cb);
                    let hb_handle = handle.clone();
                    thread::spawn(move || {
                        let step = Duration::from_millis(hb_state.cfg.heartbeat_ms);
                        while !hb_state.shutting_down.load(Ordering::SeqCst) && !hb_handle.is_closed() {
                            thread::sleep(step);
                            if hb_handle.is_closed() || hb_state.shutting_down.load(Ordering::SeqCst) {
                                break;
                            }
                            let timed_out = {
                                let m = hb_state.mode.lock().unwrap();
                                match &*m {
                                    TransportMode::Peer(pt) if pt.ready => {
                                        now_ms().saturating_sub(pt.last_seen) > hb_state.cfg.dead_ms
                                    }
                                    _ => false,
                                }
                            };
                            if timed_out {
                                hb_state.logger.info("Peer detected dead leader (heartbeat timeout); closing.");
                                hb_handle.close(1000, "");
                                break;
                            }
                            hb_handle.send_text("{\"type\":\"ping\"}");
                        }
                    });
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
                    let waiter = {
                        let mut m = state_cb.mode.lock().unwrap();
                        if let TransportMode::Peer(ref mut pt) = *m {
                            pt.inflight.remove(&id_str)
                        } else {
                            None
                        }
                    };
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
                let (was_ready, waiters) = {
                    let mut m = state_cb.mode.lock().unwrap();
                    if let TransportMode::Peer(ref mut pt) = *m {
                        let wr = pt.ready;
                        let list: Vec<_> = pt.inflight.drain().map(|(_, v)| v).collect();
                        pt.ready = false;
                        if !wr || code == 4001 {
                            pt.port_conflict = true;
                        }
                        (wr, list)
                    } else {
                        (false, Vec::new())
                    }
                };
                for tx in waiters {
                    let err = if !was_ready || code == 4001 {
                        BridgeError::new(
                            ErrorCode::PORT_CONFLICT,
                            format!("Port {port} failed CDPDeck peer authentication."),
                        )
                    } else {
                        BridgeError::new(
                            ErrorCode::PEER_NOT_READY,
                            format!("Peer bridge on ws://{host_cb}:{port}/peer disconnected."),
                        )
                    };
                    let _ = tx.send(Err(err));
                }

                if !state_cb.shutting_down.load(Ordering::SeqCst) {
                    let reconnect_state = Arc::clone(&state_cb);
                    let delay_ms = if !was_ready || code == 4001 {
                        5000
                    } else {
                        rand::thread_rng().gen_range(500..=1500)
                    };
                    thread::spawn(move || {
                        thread::sleep(Duration::from_millis(delay_ms));
                        reconnect_state.start_transport();
                    });
                }
            }
        });

        match ws_res {
            Ok(ws) => {
                {
                    let mut m = self.mode.lock().unwrap();
                    *m = TransportMode::Peer(PeerTransport {
                        ws: ws.clone(),
                        ready: false,
                        last_seen: now_ms(),
                        port_conflict: false,
                        inflight: HashMap::new(),
                    });
                }
                let budget = auth_timeout_ms.min(3000);
                let state_chk = Arc::clone(self);
                let ws_chk = ws;
                thread::spawn(move || {
                    thread::sleep(Duration::from_millis(budget));
                    let should_close = {
                        let mut m = state_chk.mode.lock().unwrap();
                        match &mut *m {
                            TransportMode::Peer(pt) if !pt.ready => {
                                pt.port_conflict = true;
                                true
                            }
                            _ => false,
                        }
                    };
                    if should_close && !ws_chk.is_closed() {
                        state_chk.logger.info(&format!(
                            "PORT_CONFLICT: did not receive auth_ok on port {} within {}ms.",
                            state_chk.cfg.port, budget
                        ));
                        ws_chk.close(1000, "");
                    }
                });
            }
            Err(_) => {
                let s = Arc::clone(self);
                thread::spawn(move || {
                    thread::sleep(Duration::from_millis(5000));
                    s.start_transport();
                });
            }
        }
    }

    fn execute_via_peer(
        &self,
        method: &str,
        params: Value,
        bridge_id: &str,
        outer_timeout_ms: u64,
        extension_deadline: u64,
    ) -> Result<Value, BridgeError> {
        let (tx, rx) = mpsc::channel();
        let ws = {
            let mut m = self.mode.lock().unwrap();
            let TransportMode::Peer(ref mut pt) = *m else {
                return Err(BridgeError::new(
                    ErrorCode::PEER_NOT_READY,
                    "Peer transport not active.",
                ));
            };
            if pt.port_conflict {
                return Err(BridgeError::new(
                    ErrorCode::PORT_CONFLICT,
                    format!("Port {} is occupied by a non-CDPDeck or unauthorized process.", self.cfg.port),
                ));
            }
            if !pt.ready || pt.ws.is_closed() {
                return Err(BridgeError::new(
                    ErrorCode::PEER_NOT_READY,
                    format!(
                        "Peer bridge on ws://{}:{}/peer is not authenticated yet.",
                        self.cfg.host, self.cfg.port
                    ),
                ));
            }
            if pt.inflight.len() >= MAX_IN_FLIGHT_PER_CONN {
                return Err(BridgeError::new(
                    ErrorCode::TOO_MANY_REQUESTS,
                    "Too many in-flight peer requests.",
                ));
            }
            pt.inflight.insert(bridge_id.to_string(), tx);
            pt.ws.clone()
        };

        let mut req_params = params.as_object().cloned().unwrap_or_default();
        req_params.insert("__deadline".into(), json!(extension_deadline));
        let payload = json!({
            "type": "request",
            "id": bridge_id,
            "method": method,
            "params": Value::Object(req_params)
        })
        .to_string();

        if !ws.send_text(&payload) {
            let mut m = self.mode.lock().unwrap();
            if let TransportMode::Peer(ref mut pt) = *m {
                pt.inflight.remove(bridge_id);
            }
            return Err(BridgeError::new(
                ErrorCode::PEER_NOT_READY,
                "Failed to send request via peer bridge.",
            ));
        }

        match rx.recv_timeout(Duration::from_millis(outer_timeout_ms)) {
            Ok(res) => res,
            Err(_) => {
                {
                    let mut m = self.mode.lock().unwrap();
                    if let TransportMode::Peer(ref mut pt) = *m {
                        pt.inflight.remove(bridge_id);
                    }
                }
                if !ws.is_closed() {
                    ws.send_text(&json!({ "type": "cancel", "id": bridge_id }).to_string());
                }
                Err(BridgeError::new(
                    ErrorCode::TIMEOUT,
                    format!("Timed out waiting for peer bridge ({method})"),
                ))
            }
        }
    }

    fn handle_rpc(self: &Arc<Self>, req: Value) {
        let Some(obj) = req.as_object() else {
            self.write_rpc(&json!({
                "jsonrpc": "2.0",
                "id": Value::Null,
                "error": { "code": -32600, "message": "Invalid Request" }
            }));
            return;
        };
        if obj.get("jsonrpc").and_then(|v| v.as_str()) != Some("2.0") {
            let id_fallback = obj.get("id").filter(|v| v.is_null() || v.is_string() || v.is_number()).cloned().unwrap_or(Value::Null);
            self.write_rpc(&json!({
                "jsonrpc": "2.0",
                "id": id_fallback,
                "error": { "code": -32600, "message": "Invalid Request" }
            }));
            return;
        }

        let id_opt = obj.get("id").cloned();
        if let Some(ref idv) = id_opt {
            let valid = idv.is_null() || idv.is_string() || idv.as_f64().map(|n| n.is_finite()).unwrap_or(false);
            if !valid {
                self.write_rpc(&json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": { "code": -32600, "message": "Invalid Request: invalid id" }
                }));
                return;
            }
        }

        let Some(method) = obj.get("method").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) else {
            self.write_rpc(&json!({
                "jsonrpc": "2.0",
                "id": id_opt.unwrap_or(Value::Null),
                "error": { "code": -32600, "message": "Invalid Request: missing method" }
            }));
            return;
        };

        if method == "notifications/cancelled" && id_opt.is_some() {
            self.write_rpc(&json!({
                "jsonrpc": "2.0",
                "id": id_opt.unwrap(),
                "error": { "code": -32600, "message": "Notifications must not have an id" }
            }));
            return;
        }

        let params = obj.get("params").cloned();
        if let Some(ref p) = params {
            if !p.is_object() {
                if let Some(idv) = id_opt {
                    self.write_rpc(&json!({
                        "jsonrpc": "2.0",
                        "id": idv,
                        "error": { "code": -32602, "message": "Invalid params: expected object" }
                    }));
                }
                return;
            }
        }

        if method == "notifications/initialized" {
            return;
        }

        if method == "notifications/cancelled" {
            if let Some(req_id_val) = params.as_ref().and_then(|p| p.get("requestId")) {
                let key = req_id_val.to_string();
                if let Some(bid) = self.rpc_to_bridge.lock().unwrap().get(&key).cloned() {
                    let m = self.mode.lock().unwrap();
                    match &*m {
                        TransportMode::Leader(hub) => hub.cancel_local(&bid),
                        TransportMode::Peer(pt) if pt.ready && !pt.ws.is_closed() => {
                            pt.ws.send_text(&json!({ "type": "cancel", "id": bid }).to_string());
                        }
                        _ => {}
                    }
                }
            }
            return;
        }

        let Some(id_val) = id_opt else {
            return;
        };

        match method {
            "initialize" => {
                let cv = params
                    .as_ref()
                    .and_then(|p| p.get("protocolVersion"))
                    .and_then(|v| v.as_str());
                let ver = negotiate_protocol_version(cv);
                self.write_rpc(&json!({
                    "jsonrpc": "2.0",
                    "id": id_val,
                    "result": {
                        "protocolVersion": ver,
                        "capabilities": { "tools": {} },
                        "serverInfo": { "name": "cdpdeck", "version": self.cfg.version }
                    }
                }));
            }
            "ping" => {
                self.write_rpc(&json!({ "jsonrpc": "2.0", "id": id_val, "result": {} }));
            }
            "tools/list" => {
                self.write_rpc(&json!({
                    "jsonrpc": "2.0",
                    "id": id_val,
                    "result": { "tools": tools_list_json() }
                }));
            }
            "tools/call" => {
                let st = Arc::clone(self);
                let p_obj = params.unwrap_or(json!({}));
                thread::spawn(move || {
                    st.handle_tools_call(id_val, p_obj);
                });
            }
            _ => {
                self.write_rpc(&json!({
                    "jsonrpc": "2.0",
                    "id": id_val,
                    "error": { "code": -32601, "message": "Method not found" }
                }));
            }
        }
    }

    fn handle_tools_call(&self, id_val: Value, params: Value) {
        let tool_name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
        let args = params.get("arguments").cloned().unwrap_or(Value::Null);
        let t0 = now_ms();

        let is_leader = matches!(*self.mode.lock().unwrap(), TransportMode::Leader(_));
        let seq = self.req_seq.fetch_add(1, Ordering::SeqCst);
        let bridge_id = if is_leader {
            format!("srv-{seq}")
        } else {
            format!("peer-{}-{seq}", std::process::id())
        };
        let role = if is_leader { "leader" } else { "peer" };
        let mut safe_method = "invalid_tool".to_string();

        let exec_res = (|| -> Result<Value, BridgeError> {
            let bridge_method = resolve_bridge_method(tool_name, &args)
                .ok_or_else(|| BridgeError::new(ErrorCode::INVALID_PARAMS, "Unknown tool or action."))?;
            safe_method = bridge_method.to_string();
            validate_tool_args(tool_name, &args)?;

            let tool_budget = budget_for(tool_name, &args);
            let ext_deadline = now_ms() + tool_budget;
            let leader_timeout = tool_budget + 3_000;
            let peer_timeout = leader_timeout + 2_000;

            self.rpc_to_bridge
                .lock()
                .unwrap()
                .insert(id_val.to_string(), bridge_id.clone());

            let hub_opt = match &*self.mode.lock().unwrap() {
                TransportMode::Leader(h) => Some(h.clone()),
                _ => None,
            };
            if let Some(hub) = hub_opt {
                hub.execute_local(bridge_method, args, &bridge_id, leader_timeout, ext_deadline)
            } else {
                self.execute_via_peer(bridge_method, args, &bridge_id, peer_timeout, ext_deadline)
            }
        })();

        self.rpc_to_bridge.lock().unwrap().remove(&id_val.to_string());
        let dur = now_ms().saturating_sub(t0) as u128;

        match exec_res {
            Ok(result) => {
                self.logger.event(&bridge_id, role, &safe_method, Some(dur), "OK");
                if tool_name == "screenshot" {
                    if let Some(data) = result.get("data").and_then(|v| v.as_str()) {
                        let mut meta = json!({
                            "tabId": result.get("tabId"),
                            "width": result.get("width"),
                            "height": result.get("height"),
                            "truncated": result.get("truncated").and_then(|v| v.as_bool()).unwrap_or(false)
                        });
                        if let Some(cs) = result.get("captureStrategy") {
                            meta["captureStrategy"] = cs.clone();
                        }
                        self.write_rpc(&json!({
                            "jsonrpc": "2.0",
                            "id": id_val,
                            "result": {
                                "content": [
                                    {
                                        "type": "image",
                                        "data": data,
                                        "mimeType": result.get("mimeType").and_then(|v| v.as_str()).unwrap_or("image/png")
                                    },
                                    { "type": "text", "text": meta.to_string() }
                                ]
                            }
                        }));
                        return;
                    }
                }
                self.write_rpc(&json!({
                    "jsonrpc": "2.0",
                    "id": id_val,
                    "result": {
                        "content": [{ "type": "text", "text": result.to_string() }]
                    }
                }));
            }
            Err(err) => {
                let code = self.format_error_result(Some(&id_val), &err);
                self.logger.event(&bridge_id, role, &safe_method, Some(dur), &code);
            }
        }
    }
}

pub fn run_mcp_server(config_override: Option<&Path>) -> i32 {
    let cfg = match ServerConfig::load(config_override) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("[cdpdeck] Failed to load config: {e}");
            return 1;
        }
    };
    let logger = Logger::new(Some(&cfg.log_dir));
    let state = Arc::new(McpState {
        cfg,
        logger,
        mode: Mutex::new(TransportMode::None),
        rpc_to_bridge: Mutex::new(HashMap::new()),
        req_seq: AtomicU64::new(1),
        shutting_down: AtomicBool::new(false),
        stdout_lock: Mutex::new(()),
    });

    state.start_transport();

    let stdin = io::stdin();
    let mut reader = io::BufReader::new(stdin.lock());
    loop {
        let mut line = String::new();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                match serde_json::from_str::<Value>(trimmed) {
                    Ok(req) => state.handle_rpc(req),
                    Err(_) => {
                        state.write_rpc(&json!({
                            "jsonrpc": "2.0",
                            "id": Value::Null,
                            "error": { "code": -32700, "message": "Parse error" }
                        }));
                    }
                }
            }
            Err(_) => break,
        }
    }

    state.shutting_down.store(true, Ordering::SeqCst);
    let mode = std::mem::replace(&mut *state.mode.lock().unwrap(), TransportMode::None);
    match mode {
        TransportMode::Leader(h) => h.stop(),
        TransportMode::Peer(pt) => pt.ws.close(1000, ""),
        TransportMode::None => {}
    }
    0
}
