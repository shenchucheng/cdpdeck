use crate::cli::{ensure_daemon_running, resolve_client_context};
use crate::peer::PeerClient;
use crate::protocol::negotiate_protocol_version;
use crate::ws::now_ms;
use serde_json::{json, Value};
use std::fs;
use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;

const APP_URI: &str = "ui://cdpdeck/panel.html";
const EMBEDDED_PANEL_HTML: &str = include_str!("../../panel/dist/panel.html");
const MAX_CONCURRENT_CALLS: usize = 16;

fn load_panel_html() -> String {
    if let Ok(p) = std::env::var("CDPDECK_PANEL_HTML") {
        if !p.trim().is_empty() {
            if let Ok(html) = fs::read_to_string(&p) {
                if !html.is_empty() {
                    return html;
                }
            }
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(bin_dir) = exe.parent() {
            let candidate: PathBuf = bin_dir.join("..").join("panel").join("dist").join("panel.html");
            if let Ok(html) = fs::read_to_string(&candidate) {
                if !html.is_empty() {
                    return html;
                }
            }
        }
    }
    EMBEDDED_PANEL_HTML.to_string()
}

pub fn tools_list_json() -> Value {
    let pane_meta = json!({
        "ui": { "resourceUri": APP_URI },
        "com.google.antigravity/ui": {
            "entrypoints": [
                { "type": "aux_pane", "title": "CDPDeck 实况", "hideFloatingComposer": true },
                { "type": "global", "title": "CDPDeck 实况" }
            ]
        }
    });
    let app_only_meta = json!({
        "ui": { "visibility": ["app"] }
    });

    json!([
        {
            "name": "cdpdeck_panel",
            "title": "CDPDeck 实况面板",
            "description": "在 Antigravity 右侧边栏打开或更新 CDPDeck 浏览器实况面板（支持后台实时预览、多标签组切换、一键原地接管点击/滚轮/输入）。所有浏览器操作请继续使用 cdpdeck CLI。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sessionId": { "type": "string", "description": "Optional session/tab-group ID to focus." },
                    "tabId": { "type": "integer", "minimum": 1, "description": "Optional specific tabId to pin." }
                }
            },
            "_meta": pane_meta
        },
        {
            "name": "cdpdeck_panel_poll",
            "title": "CDPDeck Panel Poll",
            "description": "App-only: fetch live state and optional screencast frame.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "mode": { "type": "string", "enum": ["auto", "pin_session", "pin_tab"] },
                    "sessionId": { "type": "string" },
                    "tabId": { "type": "integer", "minimum": 1 },
                    "includeFrame": { "type": "boolean" },
                    "afterFrameSeq": { "type": "integer", "minimum": 0 },
                    "waitMs": { "type": "integer", "minimum": 0, "maximum": 2000 },
                    "keepAliveMs": { "type": "integer", "minimum": 2000, "maximum": 15000 }
                }
            },
            "_meta": app_only_meta
        },
        {
            "name": "cdpdeck_panel_control",
            "title": "CDPDeck Panel Control",
            "description": "App-only: pause/resume AI control, focus tab, or open standalone Chrome popup.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["pause", "resume", "focus_tab", "open_popup"] },
                    "sessionId": { "type": "string" },
                    "tabId": { "type": "integer", "minimum": 1 }
                },
                "required": ["action"]
            },
            "_meta": app_only_meta
        },
        {
            "name": "cdpdeck_panel_input",
            "title": "CDPDeck Panel Takeover Input",
            "description": "App-only: dispatch user takeover input events to an owned Chrome tab.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tabId": { "type": "integer", "minimum": 1 },
                    "kind": { "type": "string", "enum": ["click", "wheel", "text", "key"] },
                    "x": { "type": "number" },
                    "y": { "type": "number" },
                    "button": { "type": "string", "enum": ["left", "right", "middle"] },
                    "clickCount": { "type": "integer", "minimum": 1, "maximum": 3 },
                    "deltaX": { "type": "number" },
                    "deltaY": { "type": "number" },
                    "text": { "type": "string" },
                    "key": { "type": "string" },
                    "modifiers": { "type": "integer" }
                },
                "required": ["tabId", "kind"]
            },
            "_meta": app_only_meta
        }
    ])
}

pub fn resources_list_json() -> Value {
    json!([
        {
            "uri": APP_URI,
            "name": "cdpdeck-panel",
            "title": "CDPDeck 实况面板",
            "description": "内嵌于 Antigravity 侧边栏的实时浏览器预览与原地接管面板",
            "mimeType": "text/html;profile=mcp-app",
            "_meta": {
                "ui": { "prefersBorder": false }
            }
        }
    ])
}

fn write_rpc(stdout_lock: &Arc<Mutex<()>>, val: &Value) {
    let _g = stdout_lock.lock().unwrap();
    let line = val.to_string();
    let mut out = io::stdout().lock();
    let _ = out.write_all(line.as_bytes());
    let _ = out.write_all(b"\n");
    let _ = out.flush();
}

fn call_bridge(
    config_override: Option<&str>,
    method: &str,
    params: Value,
    timeout_ms: u64,
    auto_start: bool,
) -> Result<Value, String> {
    let ctx = resolve_client_context(config_override).map_err(|e| e.message)?;
    if auto_start {
        ensure_daemon_running(&ctx, 5000).map_err(|e| e.message)?;
    }
    let peer = PeerClient::connect(
        &ctx.cfg.host,
        ctx.cfg.port,
        &ctx.cfg.token,
        ctx.cfg.auth_timeout_ms,
    )
    .map_err(|e| e.message)?;
    let deadline = now_ms() + timeout_ms;
    let res = peer.request(method, params, timeout_ms + 3000, deadline);
    peer.close();
    res.map_err(|e| e.message)
}

fn disconnected_state(err: &str) -> Value {
    json!({
        "ok": true,
        "connected": false,
        "paused": false,
        "activeTabId": null,
        "tabs": [],
        "groups": [],
        "lastActivity": null,
        "frameSeq": 0,
        "frame": null,
        "error": err
    })
}

fn handle_tool_call(config_override: Option<&str>, name: &str, args: Value) -> Value {
    match name {
        "cdpdeck_panel" => {
            let mut params = args.as_object().cloned().unwrap_or_default();
            params.insert("includeFrame".into(), json!(false));
            let state = match call_bridge(config_override, "panel_state", Value::Object(params), 8000, true) {
                Ok(v) => v,
                Err(err) => disconnected_state(&err),
            };
            let tab_count = state.get("tabs").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0);
            let connected = state.get("connected").and_then(|v| v.as_bool()).unwrap_or(false);
            let summary = if connected {
                format!("CDPDeck 实况面板已就绪（当前 {tab_count} 个受控标签页）。可在右侧边栏实时观看或点击「接管」原地操作。")
            } else {
                "CDPDeck 实况面板已打开（等待 Chrome 扩展连接）。".to_string()
            };
            json!({
                "content": [{ "type": "text", "text": summary }],
                "structuredContent": state
            })
        }
        "cdpdeck_panel_poll" => {
            let state = match call_bridge(config_override, "panel_state", args, 8000, false) {
                Ok(v) => v,
                Err(err) => disconnected_state(&err),
            };
            let seq = state.get("frameSeq").and_then(|v| v.as_u64()).unwrap_or(0);
            let has_frame = state.get("frame").map(|v| !v.is_null()).unwrap_or(false);
            json!({
                "content": [{ "type": "text", "text": json!({"ok": true, "frameSeq": seq, "hasFrame": has_frame}).to_string() }],
                "structuredContent": state
            })
        }
        "cdpdeck_panel_control" => match call_bridge(config_override, "panel_control", args, 10000, true) {
            Ok(v) => json!({
                "content": [{ "type": "text", "text": v.to_string() }],
                "structuredContent": v
            }),
            Err(err) => json!({
                "isError": true,
                "content": [{ "type": "text", "text": err }],
                "structuredContent": { "ok": false, "error": err }
            }),
        },
        "cdpdeck_panel_input" => match call_bridge(config_override, "panel_input", args, 10000, false) {
            Ok(v) => json!({
                "content": [{ "type": "text", "text": v.to_string() }],
                "structuredContent": v
            }),
            Err(err) => json!({
                "isError": true,
                "content": [{ "type": "text", "text": err }],
                "structuredContent": { "ok": false, "error": err }
            }),
        },
        other => json!({
            "isError": true,
            "content": [{ "type": "text", "text": format!("Unknown tool: {other}") }]
        }),
    }
}

pub fn run_panel_mcp_server(config_override: Option<&Path>) -> i32 {
    let cfg_str = config_override.map(|p| p.to_string_lossy().into_owned());
    let stdout_lock = Arc::new(Mutex::new(()));
    let in_flight = Arc::new(AtomicUsize::new(0));

    let stdin = io::stdin();
    for line in stdin.lock().lines() {
        let Ok(raw) = line else {
            break;
        };
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let method = msg.get("method").and_then(|v| v.as_str()).unwrap_or("");
        let id = msg.get("id").cloned();
        let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));

        match method {
            "initialize" => {
                let req_ver = params.get("protocolVersion").and_then(|v| v.as_str());
                let proto = negotiate_protocol_version(req_ver);
                if let Some(id_val) = id {
                    write_rpc(
                        &stdout_lock,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": id_val,
                            "result": {
                                "protocolVersion": proto,
                                "capabilities": {
                                    "tools": {},
                                    "resources": {}
                                },
                                "serverInfo": {
                                    "name": "cdpdeck-panel",
                                    "version": env!("CARGO_PKG_VERSION")
                                }
                            }
                        }),
                    );
                }
            }
            "notifications/initialized" | "notifications/cancelled" => {}
            "ping" => {
                if let Some(id_val) = id {
                    write_rpc(&stdout_lock, &json!({ "jsonrpc": "2.0", "id": id_val, "result": {} }));
                }
            }
            "resources/list" => {
                if let Some(id_val) = id {
                    write_rpc(
                        &stdout_lock,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": id_val,
                            "result": { "resources": resources_list_json() }
                        }),
                    );
                }
            }
            "resources/read" => {
                if let Some(id_val) = id {
                    let uri = params.get("uri").and_then(|v| v.as_str()).unwrap_or("");
                    if uri != APP_URI {
                        write_rpc(
                            &stdout_lock,
                            &json!({
                                "jsonrpc": "2.0",
                                "id": id_val,
                                "error": { "code": -32602, "message": format!("Unknown resource URI: {uri}") }
                            }),
                        );
                    } else {
                        let html = load_panel_html();
                        write_rpc(
                            &stdout_lock,
                            &json!({
                                "jsonrpc": "2.0",
                                "id": id_val,
                                "result": {
                                    "contents": [{
                                        "uri": APP_URI,
                                        "mimeType": "text/html;profile=mcp-app",
                                        "text": html
                                    }]
                                }
                            }),
                        );
                    }
                }
            }
            "tools/list" => {
                if let Some(id_val) = id {
                    write_rpc(
                        &stdout_lock,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": id_val,
                            "result": { "tools": tools_list_json() }
                        }),
                    );
                }
            }
            "tools/call" => {
                let Some(id_val) = id else {
                    continue;
                };
                if in_flight.fetch_add(1, Ordering::SeqCst) >= MAX_CONCURRENT_CALLS {
                    in_flight.fetch_sub(1, Ordering::SeqCst);
                    write_rpc(
                        &stdout_lock,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": id_val,
                            "result": {
                                "isError": true,
                                "content": [{ "type": "text", "text": "Too many concurrent panel calls." }]
                            }
                        }),
                    );
                    continue;
                }
                let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
                let cfg_clone = cfg_str.clone();
                let out_lock = Arc::clone(&stdout_lock);
                let inflight_ctr = Arc::clone(&in_flight);
                thread::spawn(move || {
                    let result = handle_tool_call(cfg_clone.as_deref(), &name, args);
                    write_rpc(
                        &out_lock,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": id_val,
                            "result": result
                        }),
                    );
                    inflight_ctr.fetch_sub(1, Ordering::SeqCst);
                });
            }
            _ => {
                if let Some(id_val) = id {
                    write_rpc(
                        &stdout_lock,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": id_val,
                            "error": { "code": -32601, "message": format!("Method not found: {method}") }
                        }),
                    );
                }
            }
        }
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exposes_1_model_tool_and_3_app_only_tools() {
        let tools = tools_list_json();
        let arr = tools.as_array().unwrap();
        assert_eq!(arr.len(), 4);
        let model_visible: Vec<&str> = arr
            .iter()
            .filter(|t| {
                t.get("_meta")
                    .and_then(|m| m.get("ui"))
                    .and_then(|u| u.get("visibility"))
                    .and_then(|v| v.as_array())
                    .map(|a| a.iter().any(|x| x.as_str() == Some("model")))
                    .unwrap_or(true)
            })
            .filter_map(|t| t.get("name").and_then(|v| v.as_str()))
            .collect();
        assert_eq!(model_visible, vec!["cdpdeck_panel"]);

        let resources = resources_list_json();
        let res_arr = resources.as_array().unwrap();
        assert_eq!(res_arr.len(), 1);
        assert_eq!(res_arr[0]["uri"], APP_URI);
        assert_eq!(res_arr[0]["mimeType"], "text/html;profile=mcp-app");
        assert!(!EMBEDDED_PANEL_HTML.is_empty());
        assert!(EMBEDDED_PANEL_HTML.len() < 1024 * 1024);
    }
}
