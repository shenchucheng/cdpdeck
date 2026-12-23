use crate::errors::{BridgeError, ErrorCode};
use serde_json::{json, Value};

pub const SUPPORTED_MCP_VERSIONS: [&str; 3] = ["2025-06-18", "2025-03-26", "2024-11-05"];

pub fn negotiate_protocol_version(client_version: Option<&str>) -> &'static str {
    if let Some(cv) = client_version {
        for &v in &SUPPORTED_MCP_VERSIONS {
            if v == cv {
                return v;
            }
        }
    }
    SUPPORTED_MCP_VERSIONS[0]
}

pub fn tools_list_json() -> Value {
    json!([
        {
            "name": "tab",
            "description": "Manage Chrome tabs in this conversation's isolated color-coded Tab Group. Actions: list (tabs in session or all=true with redacted URLs), open (background tab by default), attach (explicitly pull an unowned user tab into this session), close (closes created tab or releases attached tab), close_session (closes created tabs and ungroups/releases attached tabs).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["list", "open", "attach", "close", "close_session"], "description": "Tab operation to perform." },
                    "sessionId": { "type": "string", "description": "Full conversation ID (/^[A-Za-z0-9_-]{1,64}$/)." },
                    "sessionTitle": { "type": "string", "description": "Optional human-readable group title (defaults to 'Deck·<first6>')." },
                    "url": { "type": "string", "description": "http(s) URL to open (for action='open')." },
                    "active": { "type": "boolean", "description": "For action='open': switch Chrome to this tab (default false = background)." },
                    "all": { "type": "boolean", "description": "For action='list': list all non-incognito Chrome tabs across groups (URLs redacted)." },
                    "tabId": { "type": "integer", "minimum": 1, "description": "Explicit tabId (for attach/close)." },
                    "urlContains": { "type": "string", "description": "For action='attach': match open tab URL substring." },
                    "titleContains": { "type": "string", "description": "For action='attach': match open tab title substring." }
                },
                "required": ["action", "sessionId"]
            }
        },
        {
            "name": "act",
            "description": "Interact with a tab in the background. click, hover, and press_key dispatch trusted CDP input events; type, select_option, and scroll run atomic page DOM scripts in the target tab (use press_key for trusted keyboard events); upload_file sets local file paths on a (visible or hidden) <input type=\"file\"> via CDP DOM.setFileInputFiles without opening a native file dialog (disabled by default; requires fileUploadEnabled toggle ON in extension popup).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["click", "hover", "type", "press_key", "select_option", "scroll", "upload_file"], "description": "Interaction to perform." },
                    "sessionId": { "type": "string", "description": "Full conversation ID." },
                    "tabId": { "type": "integer", "minimum": 1, "description": "Target tabId (optional if session has a tab)." },
                    "ref": { "type": "string", "description": "Element ref from latest snapshot, e.g. 'g1e3'." },
                    "selector": { "type": "string", "description": "CSS selector fallback when ref is omitted." },
                    "text": { "type": "string", "description": "Text to insert (for action='type')." },
                    "clear": { "type": "boolean", "description": "For action='type': clear existing value first." },
                    "pressEnter": { "type": "boolean", "description": "For action='type': press Enter after typing." },
                    "expectOrigin": { "type": "string", "description": "For action='type': require the target tab's authoritative origin (e.g. 'https://example.com') to match before typing; rejects with ORIGIN_MISMATCH otherwise." },
                    "redactResult": { "type": "boolean", "description": "For action='type': mark response as redacted secret input." },
                    "key": { "type": "string", "description": "For action='press_key': Enter, Escape, Tab, Backspace, Space, ArrowDown, a, etc." },
                    "modifiers": { "type": "array", "items": { "type": "string" }, "description": "For action='press_key': Control, Shift, Alt, Meta." },
                    "value": { "type": "string", "description": "For action='select_option': option value attribute." },
                    "label": { "type": "string", "description": "For action='select_option': visible option text." },
                    "direction": { "type": "string", "enum": ["up", "down", "left", "right"], "description": "For action='scroll'." },
                    "amount": { "type": "number", "description": "For action='scroll': pixels (default 600)." },
                    "files": { "type": "array", "items": { "type": "string" }, "minItems": 1, "maxItems": 20, "description": "For action='upload_file': 1-20 absolute local file paths (Windows e.g. C:\\Users\\...\\file.csv or POSIX /path/to/file.csv)." }
                },
                "required": ["action", "sessionId"]
            }
        },
        {
            "name": "navigate",
            "description": "Navigate an owned tab in this conversation's group to a new http(s) URL in the background without stealing focus.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sessionId": { "type": "string", "description": "Full conversation ID." },
                    "tabId": { "type": "integer", "minimum": 1, "description": "Target tabId. If omitted, uses the most recently used tab in this session." },
                    "url": { "type": "string", "description": "Destination http(s) URL." }
                },
                "required": ["sessionId", "url"]
            }
        },
        {
            "name": "wait_for",
            "description": "Wait for text or a CSS selector to appear in an owned tab.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sessionId": { "type": "string", "description": "Full conversation ID." },
                    "tabId": { "type": "integer", "minimum": 1 },
                    "text": { "type": "string", "description": "Substring to wait for in page text." },
                    "selector": { "type": "string", "description": "CSS selector to wait for." },
                    "timeoutMs": { "type": "integer", "minimum": 200, "maximum": 25000, "description": "Timeout 200..25000 ms (default 10000)." }
                },
                "required": ["sessionId"]
            }
        },
        {
            "name": "snapshot",
            "description": "Capture a concise semantic DOM snapshot and visible text preview of an owned tab, assigning generation-scoped element refs (g<gen>e<n>). Automatically redacts password/OTP/card inputs.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sessionId": { "type": "string", "description": "Full conversation ID." },
                    "tabId": { "type": "integer", "minimum": 1 },
                    "maxElements": { "type": "integer", "minimum": 10, "maximum": 200, "description": "Max interactive elements (default 60)." },
                    "offset": { "type": "integer", "minimum": 0, "description": "Pagination offset (default 0)." },
                    "textLimit": { "type": "integer", "minimum": 0, "maximum": 8000, "description": "Max characters of visible page text (default 2000)." }
                },
                "required": ["sessionId"]
            }
        },
        {
            "name": "screenshot",
            "description": "Capture a PNG screenshot of an owned tab, staying strictly in the background by default without switching tabs or stealing focus.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sessionId": { "type": "string", "description": "Full conversation ID." },
                    "tabId": { "type": "integer", "minimum": 1 },
                    "fullPage": { "type": "boolean", "description": "Capture full scroll height up to 8000px." },
                    "allowActivate": { "type": "boolean", "description": "If pure background capture times out, allow temporarily activating the tab in Chrome and restoring the prior active tab afterwards (default false)." }
                },
                "required": ["sessionId"]
            }
        },
        {
            "name": "get_logs",
            "description": "Read captured console logs and redacted network requests/responses since debugger attach for an owned tab.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sessionId": { "type": "string", "description": "Full conversation ID." },
                    "tabId": { "type": "integer", "minimum": 1 },
                    "type": { "type": "string", "enum": ["all", "console", "network"], "description": "Filter log type (default all)." },
                    "level": { "type": "string", "description": "Console level filter (error, warning, log, etc.)." },
                    "urlContains": { "type": "string", "description": "Network URL substring filter." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 100, "description": "Max entries per type (default 20)." },
                    "clear": { "type": "boolean", "description": "Clear log buffers after reading." }
                },
                "required": ["sessionId"]
            }
        },
        {
            "name": "evaluate",
            "description": "Execute a JavaScript expression in the page context of an owned tab (disabled by default; requires evaluateEnabled toggle ON in extension popup).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sessionId": { "type": "string", "description": "Full conversation ID." },
                    "tabId": { "type": "integer", "minimum": 1 },
                    "expression": { "type": "string", "description": "JavaScript expression to evaluate (<= 20000 chars)." }
                },
                "required": ["sessionId", "expression"]
            }
        },
        {
            "name": "record",
            "description": "Record video-only frames of an owned background tab via CDP Page.startScreencast (no audio; extension icon badge switches to red REC).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["start", "stop", "status"], "description": "Recording lifecycle action." },
                    "sessionId": { "type": "string", "description": "Full conversation ID." },
                    "tabId": { "type": "integer", "minimum": 1, "description": "Target tabId (optional if session has a tab)." },
                    "format": { "type": "string", "enum": ["mp4", "webm", "gif", "frames"], "description": "Output format (default 'mp4'; automatically falls back to JPEG frames + offline player.html if ffmpeg is unavailable)." },
                    "maxWidth": { "type": "integer", "minimum": 320, "maximum": 1920 },
                    "maxHeight": { "type": "integer", "minimum": 240, "maximum": 1080 },
                    "quality": { "type": "integer", "minimum": 20, "maximum": 100 },
                    "everyNthFrame": { "type": "integer", "minimum": 1, "maximum": 10 },
                    "maxDurationSec": { "type": "integer", "minimum": 5, "maximum": 600 },
                    "filename": { "type": "string" }
                },
                "required": ["action", "sessionId"]
            }
        }
    ])
}

pub fn is_valid_bridge_method(method: &str) -> bool {
    matches!(
        method,
        "list_tabs"
            | "open_tab"
            | "attach_tab"
            | "close_tab"
            | "close_session"
            | "click"
            | "hover"
            | "type"
            | "press_key"
            | "select_option"
            | "scroll"
            | "upload_file"
            | "navigate"
            | "wait_for"
            | "snapshot"
            | "screenshot"
            | "get_logs"
            | "evaluate"
            | "record_start"
            | "record_stop"
            | "record_status"
            | "monitor_open"
            | "monitor_close"
            | "monitor_status"
            | "panel_state"
            | "panel_control"
            | "panel_input"
    )
}

pub fn is_valid_control_method(method: &str) -> bool {
    matches!(method, "daemon_status" | "daemon_shutdown")
}

pub fn resolve_bridge_method(tool_name: &str, args: &Value) -> Option<&'static str> {
    let act = args.get("action").and_then(|v| v.as_str());
    match tool_name {
        "tab" => match act {
            Some("list") => Some("list_tabs"),
            Some("open") => Some("open_tab"),
            Some("attach") => Some("attach_tab"),
            Some("close") => Some("close_tab"),
            Some("close_session") => Some("close_session"),
            _ => None,
        },
        "act" => match act {
            Some("click") => Some("click"),
            Some("hover") => Some("hover"),
            Some("type") => Some("type"),
            Some("press_key") => Some("press_key"),
            Some("select_option") => Some("select_option"),
            Some("scroll") => Some("scroll"),
            Some("upload_file") => Some("upload_file"),
            _ => None,
        },
        "record" => match act {
            Some("start") => Some("record_start"),
            Some("stop") => Some("record_stop"),
            Some("status") => Some("record_status"),
            _ => None,
        },
        "navigate" => Some("navigate"),
        "wait_for" => Some("wait_for"),
        "snapshot" => Some("snapshot"),
        "screenshot" => Some("screenshot"),
        "get_logs" => Some("get_logs"),
        "evaluate" => Some("evaluate"),
        _ => None,
    }
}

pub fn is_valid_session_id(sid: &str) -> bool {
    !sid.is_empty()
        && sid.len() <= 64
        && sid
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn check_http_url(raw_url: &str, allow_blank: bool) -> Result<(), BridgeError> {
    let s = raw_url.trim();
    if s.is_empty() {
        return Err(BridgeError::new(
            ErrorCode::INVALID_PARAMS,
            "url must be a non-empty string.",
        ));
    }
    if s == "about:blank" {
        if allow_blank {
            return Ok(());
        }
        return Err(BridgeError::new(
            ErrorCode::URL_BLOCKED,
            "URL \"about:blank\" is blocked for this operation.",
        ));
    }
    let Some((scheme, rest)) = s.split_once("://") else {
        if s.starts_with("chrome:") || s.starts_with("file:") || s.starts_with("javascript:") || s.starts_with("data:") {
            let proto = s.split(':').next().unwrap_or("");
            return Err(BridgeError::new(
                ErrorCode::URL_BLOCKED,
                format!("Protocol \"{proto}:\" is blocked; only http: and https: are allowed."),
            ));
        }
        return Err(BridgeError::new(
            ErrorCode::URL_BLOCKED,
            format!("Invalid or blocked URL: {}", &s[..s.len().min(120)]),
        ));
    };
    let scheme_low = scheme.to_ascii_lowercase();
    if scheme_low != "http" && scheme_low != "https" {
        return Err(BridgeError::new(
            ErrorCode::URL_BLOCKED,
            format!("Protocol \"{scheme_low}:\" is blocked; only http: and https: are allowed."),
        ));
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.starts_with('@') || authority.ends_with('@') {
        return Err(BridgeError::new(
            ErrorCode::URL_BLOCKED,
            format!("Invalid or blocked URL: {}", &s[..s.len().min(120)]),
        ));
    }
    Ok(())
}

pub fn validate_expect_origin(raw: &str) -> Result<String, BridgeError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || raw != trimmed {
        return Err(BridgeError::new(
            ErrorCode::INVALID_PARAMS,
            "expectOrigin must be an exact http(s) origin (e.g. 'https://example.com').",
        ));
    }
    let Some((scheme, rest)) = raw.split_once("://") else {
        return Err(BridgeError::new(
            ErrorCode::INVALID_PARAMS,
            format!("Invalid expectOrigin: {}", &raw[..raw.len().min(120)]),
        ));
    };
    if scheme != "http" && scheme != "https" {
        return Err(BridgeError::new(
            ErrorCode::INVALID_PARAMS,
            "expectOrigin protocol must be http: or https:.",
        ));
    }
    if rest.is_empty() || rest.contains('/') || rest.contains('?') || rest.contains('#') || rest.contains('@') {
        return Err(BridgeError::new(
            ErrorCode::INVALID_PARAMS,
            "expectOrigin must be an exact origin (e.g. 'https://example.com') without path, query, fragment, or trailing slash.",
        ));
    }
    // Validate optional port if present
    let host_port = if rest.starts_with('[') {
        // IPv6 host
        let Some(end_b) = rest.find(']') else {
            return Err(BridgeError::new(ErrorCode::INVALID_PARAMS, "Invalid IPv6 host in expectOrigin."));
        };
        let after = &rest[end_b + 1..];
        if !after.is_empty() {
            let Some(port_str) = after.strip_prefix(':') else {
                return Err(BridgeError::new(ErrorCode::INVALID_PARAMS, "Invalid port in expectOrigin."));
            };
            if port_str.parse::<u16>().map(|p| p == 0).unwrap_or(true) {
                return Err(BridgeError::new(ErrorCode::INVALID_PARAMS, "Invalid port in expectOrigin."));
            }
        }
        &rest[..=end_b]
    } else if let Some((h, port_str)) = rest.split_once(':') {
        if h.is_empty() || port_str.parse::<u16>().map(|p| p == 0).unwrap_or(true) {
            return Err(BridgeError::new(ErrorCode::INVALID_PARAMS, "Invalid host/port in expectOrigin."));
        }
        h
    } else {
        rest
    };
    if host_port.is_empty() || host_port.chars().any(char::is_whitespace) {
        return Err(BridgeError::new(ErrorCode::INVALID_PARAMS, "Invalid host in expectOrigin."));
    }
    Ok(raw.to_string())
}

pub fn validate_upload_file_paths(files_val: Option<&Value>) -> Result<(), BridgeError> {
    let Some(arr) = files_val.and_then(|v| v.as_array()) else {
        return Err(BridgeError::new(
            ErrorCode::INVALID_PARAMS,
            "upload_file requires files as an array of 1 to 20 paths.",
        ));
    };
    if arr.is_empty() || arr.len() > 20 {
        return Err(BridgeError::new(
            ErrorCode::INVALID_PARAMS,
            "upload_file requires files as an array of 1 to 20 paths.",
        ));
    }
    for item in arr {
        let Some(raw) = item.as_str() else {
            return Err(BridgeError::new(
                ErrorCode::INVALID_PARAMS,
                "Each file path must be a non-empty string (<= 4096 chars).",
            ));
        };
        if raw.trim().is_empty() || raw.len() > 4096 {
            return Err(BridgeError::new(
                ErrorCode::INVALID_PARAMS,
                "Each file path must be a non-empty string (<= 4096 chars).",
            ));
        }
        if raw.bytes().any(|b| b < 0x20) {
            return Err(BridgeError::new(
                ErrorCode::INVALID_PARAMS,
                "File path contains invalid control characters.",
            ));
        }
        if raw.starts_with("\\\\") || raw.starts_with("//") {
            return Err(BridgeError::new(
                ErrorCode::INVALID_PARAMS,
                "UNC or network paths are not allowed in upload_file.",
            ));
        }
        let bytes = raw.as_bytes();
        let is_win_abs = bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'\\' || bytes[2] == b'/');
        let is_posix_abs = raw.starts_with('/');
        if !is_win_abs && !is_posix_abs {
            return Err(BridgeError::new(
                ErrorCode::INVALID_PARAMS,
                format!("File path must be an absolute local path: {}", &raw[..raw.len().min(120)]),
            ));
        }
        let rest = if is_win_abs { &raw[3..] } else { &raw[1..] };
        let segments: Vec<&str> = rest
            .split(['\\', '/'])
            .filter(|s| !s.is_empty())
            .collect();
        if segments.is_empty() {
            return Err(BridgeError::new(
                ErrorCode::INVALID_PARAMS,
                format!("File path must include a file name: {}", &raw[..raw.len().min(120)]),
            ));
        }
        if segments.iter().any(|&seg| seg == "..") {
            return Err(BridgeError::new(
                ErrorCode::INVALID_PARAMS,
                "File path must not contain '..' traversal segments.",
            ));
        }
    }
    Ok(())
}

fn opt_bool(obj: &serde_json::Map<String, Value>, field: &str) -> Result<Option<bool>, BridgeError> {
    match obj.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(b)) => Ok(Some(*b)),
        Some(_) => Err(BridgeError::new(
            ErrorCode::INVALID_PARAMS,
            format!("{field} must be a boolean."),
        )),
    }
}

fn opt_str<'a>(obj: &'a serde_json::Map<String, Value>, field: &str) -> Result<Option<&'a str>, BridgeError> {
    match obj.get(field) {
        None => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.as_str())),
        Some(_) => Err(BridgeError::new(
            ErrorCode::INVALID_PARAMS,
            format!("{field} must be a string."),
        )),
    }
}

fn require_ref_or_selector(obj: &serde_json::Map<String, Value>, label: &str) -> Result<(), BridgeError> {
    let has_ref = obj
        .get("ref")
        .and_then(|v| v.as_str())
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    let has_sel = obj
        .get("selector")
        .and_then(|v| v.as_str())
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    if !has_ref && !has_sel {
        return Err(BridgeError::new(
            ErrorCode::INVALID_PARAMS,
            format!("{label} requires either ref or selector."),
        ));
    }
    Ok(())
}

fn opt_int_range(
    obj: &serde_json::Map<String, Value>,
    field: &str,
    min: i64,
    max: i64,
) -> Result<Option<i64>, BridgeError> {
    let Some(val) = obj.get(field) else {
        return Ok(None);
    };
    let Some(n) = val.as_i64() else {
        return Err(BridgeError::new(
            ErrorCode::INVALID_PARAMS,
            format!("{field} must be an integer between {min} and {max}."),
        ));
    };
    if n < min || n > max {
        return Err(BridgeError::new(
            ErrorCode::INVALID_PARAMS,
            format!("{field} must be an integer between {min} and {max}."),
        ));
    }
    Ok(Some(n))
}

pub fn validate_tool_args(tool_name: &str, args: &Value) -> Result<(), BridgeError> {
    let Some(obj) = args.as_object() else {
        return Err(BridgeError::new(
            ErrorCode::INVALID_PARAMS,
            "Tool arguments must be an object.",
        ));
    };
    let Some(sid) = obj.get("sessionId").and_then(|v| v.as_str()) else {
        return Err(BridgeError::new(
            ErrorCode::INVALID_PARAMS,
            "sessionId must be a string.",
        ));
    };
    if !is_valid_session_id(sid) {
        return Err(BridgeError::new(
            ErrorCode::INVALID_PARAMS,
            "sessionId is required and must match /^[A-Za-z0-9_-]{1,64}$/.",
        ));
    }
    if let Some(tid_val) = obj.get("tabId") {
        let valid = tid_val.as_i64().map(|n| n > 0).unwrap_or(false);
        if !valid {
            return Err(BridgeError::new(
                ErrorCode::INVALID_PARAMS,
                "tabId must be a positive integer.",
            ));
        }
    }

    match tool_name {
        "tab" => {
            let act = obj.get("action").and_then(|v| v.as_str()).unwrap_or("");
            if !matches!(act, "list" | "open" | "attach" | "close" | "close_session") {
                return Err(BridgeError::new(ErrorCode::INVALID_PARAMS, "Invalid tab action."));
            }
            opt_str(obj, "sessionTitle")?;
            opt_bool(obj, "active")?;
            opt_bool(obj, "all")?;
            opt_str(obj, "urlContains")?;
            opt_str(obj, "titleContains")?;
            if act == "open" {
                if let Some(url_val) = obj.get("url") {
                    let Some(u) = url_val.as_str() else {
                        return Err(BridgeError::new(ErrorCode::INVALID_PARAMS, "url must be a string."));
                    };
                    if !u.is_empty() {
                        check_http_url(u, false)?;
                    }
                }
            }
            Ok(())
        }
        "act" => {
            let act = obj.get("action").and_then(|v| v.as_str()).unwrap_or("");
            if !matches!(
                act,
                "click" | "hover" | "type" | "press_key" | "select_option" | "scroll" | "upload_file"
            ) {
                return Err(BridgeError::new(ErrorCode::INVALID_PARAMS, "Invalid act action."));
            }
            opt_str(obj, "ref")?;
            opt_str(obj, "selector")?;
            opt_bool(obj, "clear")?;
            opt_bool(obj, "pressEnter")?;
            match act {
                "click" | "hover" => require_ref_or_selector(obj, act)?,
                "type" => {
                    require_ref_or_selector(obj, "type")?;
                    let text_val = match obj.get("text") {
                        None => None,
                        Some(Value::String(s)) => Some(s.as_str()),
                        Some(_) => {
                            return Err(BridgeError::new(
                                ErrorCode::INVALID_PARAMS,
                                "type text must be a string.",
                            ));
                        }
                    };
                    if let Some(eo) = opt_str(obj, "expectOrigin")? {
                        validate_expect_origin(eo)?;
                    }
                    opt_bool(obj, "redactResult")?;
                    let has_text = text_val.map(|s| !s.is_empty()).unwrap_or(false);
                    let press_enter = obj.get("pressEnter").and_then(|v| v.as_bool()) == Some(true);
                    if !has_text && !press_enter {
                        return Err(BridgeError::new(
                            ErrorCode::INVALID_PARAMS,
                            "type requires non-empty text or pressEnter=true.",
                        ));
                    }
                }
                "select_option" => {
                    require_ref_or_selector(obj, "select_option")?;
                    let val = opt_str(obj, "value")?;
                    let lbl = opt_str(obj, "label")?;
                    if val.is_none() && lbl.is_none() {
                        return Err(BridgeError::new(
                            ErrorCode::INVALID_PARAMS,
                            "select_option requires value or label.",
                        ));
                    }
                }
                "press_key" => {
                    let key = obj.get("key").and_then(|v| v.as_str()).unwrap_or("");
                    if key.trim().is_empty() {
                        return Err(BridgeError::new(
                            ErrorCode::INVALID_PARAMS,
                            "press_key requires a non-empty key.",
                        ));
                    }
                    if let Some(mods) = obj.get("modifiers") {
                        let ok = mods
                            .as_array()
                            .map(|a| a.iter().all(|m| m.is_string()))
                            .unwrap_or(false);
                        if !ok {
                            return Err(BridgeError::new(
                                ErrorCode::INVALID_PARAMS,
                                "modifiers must be an array of strings.",
                            ));
                        }
                    }
                }
                "scroll" => {
                    let dir = obj.get("direction").and_then(|v| v.as_str()).unwrap_or("");
                    if !matches!(dir, "up" | "down" | "left" | "right") {
                        return Err(BridgeError::new(
                            ErrorCode::INVALID_PARAMS,
                            "scroll requires direction in ['up', 'down', 'left', 'right'].",
                        ));
                    }
                    if let Some(amt) = obj.get("amount") {
                        let ok = amt.as_f64().map(|n| n.is_finite() && n > 0.0).unwrap_or(false);
                        if !ok {
                            return Err(BridgeError::new(
                                ErrorCode::INVALID_PARAMS,
                                "scroll amount must be a positive number.",
                            ));
                        }
                    }
                }
                "upload_file" => {
                    require_ref_or_selector(obj, "upload_file")?;
                    validate_upload_file_paths(obj.get("files"))?;
                }
                _ => {}
            }
            Ok(())
        }
        "navigate" => {
            let url = obj.get("url").and_then(|v| v.as_str()).unwrap_or("");
            check_http_url(url, false)
        }
        "wait_for" => {
            let txt = opt_str(obj, "text")?;
            let sel = opt_str(obj, "selector")?;
            let has_txt = txt.map(|s| !s.is_empty()).unwrap_or(false);
            let has_sel = sel.map(|s| !s.trim().is_empty()).unwrap_or(false);
            if !has_txt && !has_sel {
                return Err(BridgeError::new(
                    ErrorCode::INVALID_PARAMS,
                    "wait_for requires text or selector.",
                ));
            }
            opt_int_range(obj, "timeoutMs", 200, 25_000)?;
            Ok(())
        }
        "snapshot" => {
            opt_int_range(obj, "maxElements", 10, 200)?;
            if let Some(off) = obj.get("offset") {
                if off.as_i64().map(|n| n < 0).unwrap_or(true) {
                    return Err(BridgeError::new(
                        ErrorCode::INVALID_PARAMS,
                        "offset must be a non-negative integer.",
                    ));
                }
            }
            opt_int_range(obj, "textLimit", 0, 8000)?;
            Ok(())
        }
        "screenshot" => {
            opt_bool(obj, "fullPage")?;
            opt_bool(obj, "allowActivate")?;
            Ok(())
        }
        "get_logs" => {
            opt_str(obj, "level")?;
            opt_str(obj, "urlContains")?;
            opt_bool(obj, "clear")?;
            if let Some(t) = obj.get("type") {
                let s = t.as_str().unwrap_or("");
                if !matches!(s, "all" | "console" | "network") {
                    return Err(BridgeError::new(
                        ErrorCode::INVALID_PARAMS,
                        "get_logs type must be 'all', 'console', or 'network'.",
                    ));
                }
            }
            opt_int_range(obj, "limit", 1, 100)?;
            Ok(())
        }
        "evaluate" => {
            let expr = obj.get("expression").and_then(|v| v.as_str()).unwrap_or("");
            if expr.trim().is_empty() {
                return Err(BridgeError::new(
                    ErrorCode::INVALID_PARAMS,
                    "evaluate requires a non-empty expression string.",
                ));
            }
            if expr.len() > 20_000 {
                return Err(BridgeError::new(
                    ErrorCode::INVALID_PARAMS,
                    "evaluate expression must be <= 20000 characters.",
                ));
            }
            Ok(())
        }
        "record" => {
            let act = obj.get("action").and_then(|v| v.as_str()).unwrap_or("");
            if !matches!(act, "start" | "stop" | "status") {
                return Err(BridgeError::new(ErrorCode::INVALID_PARAMS, "Invalid record action."));
            }
            if let Some(fmt) = obj.get("format") {
                let s = fmt.as_str().unwrap_or("");
                if !matches!(s, "mp4" | "webm" | "gif" | "frames") {
                    return Err(BridgeError::new(
                        ErrorCode::INVALID_PARAMS,
                        "record format must be 'mp4', 'webm', 'gif', or 'frames'.",
                    ));
                }
            }
            opt_int_range(obj, "maxWidth", 320, 1920)?;
            opt_int_range(obj, "maxHeight", 240, 1080)?;
            opt_int_range(obj, "quality", 20, 100)?;
            opt_int_range(obj, "everyNthFrame", 1, 10)?;
            opt_int_range(obj, "maxDurationSec", 5, 600)?;
            if let Some(fn_val) = obj.get("filename") {
                let s = fn_val.as_str().unwrap_or("");
                let valid_chars = !s.is_empty()
                    && s.len() <= 64
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'));
                if !valid_chars || s == "." || s == ".." || s.contains("..") {
                    return Err(BridgeError::new(
                        ErrorCode::INVALID_PARAMS,
                        "filename must match /^[A-Za-z0-9._-]{1,64}$/ without '..'.",
                    ));
                }
            }
            Ok(())
        }
        _ => Err(BridgeError::new(ErrorCode::INVALID_PARAMS, "Unknown tool.")),
    }
}

pub fn budget_for(tool_name: &str, args: &Value) -> u64 {
    match tool_name {
        "wait_for" => {
            let t = args
                .get("timeoutMs")
                .and_then(|v| v.as_u64())
                .unwrap_or(10_000)
                .clamp(200, 25_000);
            t + 5_000
        }
        "navigate" => 30_000,
        "tab" if args.get("action").and_then(|v| v.as_str()) == Some("open") => 20_000,
        "screenshot" => 20_000,
        "record" if args.get("action").and_then(|v| v.as_str()) == Some("stop") => 60_000,
        _ => 15_000,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exposes_9_tools_and_validates_expect_origin() {
        assert_eq!(tools_list_json().as_array().unwrap().len(), 9);
        assert!(validate_tool_args(
            "act",
            &json!({"action":"type","sessionId":"s1","ref":"g1e1","text":"x","expectOrigin":"https://example.com:8443","redactResult":true})
        )
        .is_ok());
        for bad in [
            "example.com",
            "https://example.com/login",
            "https://example.com/",
            "javascript:alert(1)",
            "https://user:pass@example.com",
        ] {
            let err = validate_expect_origin(bad).unwrap_err();
            assert_eq!(err.code, ErrorCode::INVALID_PARAMS, "failed on {bad}");
        }
        assert_eq!(budget_for("record", &json!({"action":"stop"})), 60_000);
        assert_eq!(budget_for("wait_for", &json!({"timeoutMs": 25000})), 30_000);
        assert!(is_valid_bridge_method("monitor_open"));
        assert!(is_valid_bridge_method("monitor_close"));
        assert!(is_valid_bridge_method("monitor_status"));
        assert!(is_valid_bridge_method("panel_state"));
        assert!(is_valid_bridge_method("panel_control"));
        assert!(is_valid_bridge_method("panel_input"));
    }
}
