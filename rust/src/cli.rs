use crate::auth::ServerConfig;
use crate::daemon::run_daemon;
use crate::errors::{BridgeError, ErrorCode};
use crate::mcp::run_mcp_server;
use crate::panel_mcp::run_panel_mcp_server;
use crate::peer::{check_hub_health, PeerClient};
use crate::protocol::{budget_for, resolve_bridge_method, validate_expect_origin, validate_tool_args};
use crate::service::{build_wslenv, run_service_command};
use crate::ws::now_ms;
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use rand::rngs::OsRng;
use rand::RngCore;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::env;
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::Duration;
use zeroize::Zeroizing;

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClientMeta {
    pub(crate) platform: Option<String>,
    pub(crate) config_path: Option<String>,
    pub(crate) win_daemon_exe: Option<String>,
    pub(crate) win_daemon_entry: Option<String>,
    pub(crate) win_node_bin: Option<String>,
}

pub(crate) struct ClientContext {
    pub(crate) cfg: ServerConfig,
    pub(crate) meta: Option<ClientMeta>,
    pub(crate) is_wsl_to_windows: bool,
}

fn default_client_config_path() -> Option<PathBuf> {
    let home = env::var_os("HOME").or_else(|| env::var_os("USERPROFILE"))?;
    Some(PathBuf::from(home).join(".config").join("cdpdeck").join("client.json"))
}

fn read_client_meta() -> Option<ClientMeta> {
    let path = env::var("CDPDECK_CLIENT_CONFIG")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .or_else(default_client_config_path)?;
    if !path.exists() {
        return None;
    }
    let text = fs::read_to_string(path).ok()?;
    serde_json::from_str::<ClientMeta>(&text).ok()
}

pub(crate) fn resolve_client_context(config_override: Option<&str>) -> Result<ClientContext, BridgeError> {
    let meta = read_client_meta();
    let mut cfg_path = config_override.map(PathBuf::from);
    if cfg_path.is_none() {
        if let Ok(env_cfg) = env::var("CDPDECK_CONFIG") {
            if !env_cfg.trim().is_empty() {
                cfg_path = Some(PathBuf::from(env_cfg));
            }
        }
    }
    if cfg_path.is_none() {
        if let Some(ref m) = meta {
            if let Some(ref cp) = m.config_path {
                let p = PathBuf::from(cp);
                if p.exists() {
                    cfg_path = Some(p);
                }
            }
        }
    }
    let cfg = ServerConfig::load(cfg_path.as_deref())
        .map_err(|e| BridgeError::new(ErrorCode::INTERNAL, e))?;

    let is_wsl_to_windows = cfg!(target_os = "linux")
        && ((meta.as_ref().and_then(|m| m.platform.as_deref()) == Some("wsl")
            && (meta.as_ref().and_then(|m| m.win_daemon_exe.as_ref()).is_some()
                || meta.as_ref().and_then(|m| m.win_daemon_entry.as_ref()).is_some()))
            || (cfg.config_path.to_string_lossy().starts_with("/mnt/")
                && Path::new("/mnt/c/Windows/System32/cmd.exe").exists()));

    Ok(ClientContext {
        cfg,
        meta,
        is_wsl_to_windows,
    })
}

pub fn resolve_target_arg(raw: &str) -> Result<serde_json::Map<String, Value>, BridgeError> {
    let s = raw.trim();
    if s.is_empty() {
        return Err(BridgeError::new(
            ErrorCode::INVALID_PARAMS,
            "Target ref or CSS selector must be non-empty.",
        ));
    }
    let check = s.strip_prefix('@').unwrap_or(s);
    if let Some(rest) = check.strip_prefix('g') {
        if let Some((gen_str, el_str)) = rest.split_once('e') {
            if !gen_str.is_empty()
                && !el_str.is_empty()
                && gen_str.bytes().all(|b| b.is_ascii_digit())
                && el_str.bytes().all(|b| b.is_ascii_digit())
            {
                let mut m = serde_json::Map::new();
                m.insert("ref".into(), Value::String(check.to_string()));
                return Ok(m);
            }
        }
    }
    let mut m = serde_json::Map::new();
    m.insert("selector".into(), Value::String(s.to_string()));
    Ok(m)
}

pub fn strip_single_trailing_newline(s: &str) -> &str {
    if let Some(stripped) = s.strip_suffix("\r\n") {
        stripped
    } else if let Some(stripped) = s.strip_suffix('\n') {
        stripped
    } else {
        s
    }
}

pub fn normalize_upload_paths(files: &[String], is_wsl_to_windows: bool) -> Result<Vec<String>, BridgeError> {
    if files.is_empty() {
        return Err(BridgeError::new(
            ErrorCode::INVALID_PARAMS,
            "upload requires at least one file path.",
        ));
    }
    let mut out = Vec::with_capacity(files.len());
    for raw in files {
        let s = raw.trim();
        if s.is_empty() {
            return Err(BridgeError::new(
                ErrorCode::INVALID_PARAMS,
                "File path must be a non-empty string.",
            ));
        }
        if !is_wsl_to_windows {
            let p = Path::new(s);
            let abs = if p.is_absolute() {
                p.to_path_buf()
            } else {
                env::current_dir().unwrap_or_else(|_| PathBuf::from(".")).join(p)
            };
            out.push(abs.to_string_lossy().to_string());
            continue;
        }
        let b = s.as_bytes();
        if b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/') {
            out.push(s.to_string());
            continue;
        }
        let abs_str = if Path::new(s).is_absolute() {
            s.to_string()
        } else {
            env::current_dir()
                .unwrap_or_else(|_| PathBuf::from("."))
                .join(s)
                .to_string_lossy()
                .to_string()
        };
        if let Some(rest) = abs_str.strip_prefix("/mnt/") {
            if let Some((drv, tail)) = rest.split_once('/') {
                if drv.len() == 1 && drv.as_bytes()[0].is_ascii_alphabetic() {
                    let drive = drv.to_ascii_uppercase();
                    let win_tail = tail.replace('/', "\\");
                    out.push(format!("{drive}:\\{win_tail}"));
                    continue;
                }
            }
        }
        return Err(BridgeError::new(
            ErrorCode::INVALID_PARAMS,
            format!("WSL-internal path \"{abs_str}\" cannot be passed to Windows Chrome (UNC paths are blocked). Place the file on a Windows drive (e.g. /mnt/c/...) first."),
        ));
    }
    Ok(out)
}

pub fn format_snapshot_text(snap: &Value) -> String {
    let mut lines = Vec::new();
    let title = snap.get("title").and_then(|v| v.as_str()).unwrap_or("(untitled)");
    let url = snap.get("url").and_then(|v| v.as_str()).unwrap_or("");
    let tab_id = snap
        .get("tabId")
        .and_then(|v| v.as_u64())
        .map(|n| n.to_string())
        .unwrap_or_else(|| "?".to_string());
    let gen = snap
        .get("generation")
        .and_then(|v| v.as_u64())
        .map(|n| n.to_string())
        .unwrap_or_else(|| "?".to_string());
    if url.is_empty() {
        lines.push(format!("# {title} (tabId={tab_id}, gen={gen})"));
    } else {
        lines.push(format!("# {title} — {url} (tabId={tab_id}, gen={gen})"));
    }

    let elements = snap.get("elements").and_then(|v| v.as_array());
    let el_len = elements.map(|a| a.len()).unwrap_or(0);
    if let Some(arr) = elements {
        for el in arr {
            let r_str = el.get("ref").and_then(|v| v.as_str()).unwrap_or("?");
            let role = el
                .get("role")
                .and_then(|v| v.as_str())
                .or_else(|| el.get("tag").and_then(|v| v.as_str()))
                .unwrap_or("el");
            let typ = el.get("type").and_then(|v| v.as_str()).unwrap_or("");
            let role_tag = if typ.is_empty() {
                role.to_string()
            } else {
                format!("{role}:{typ}")
            };
            let mut parts = vec![format!("[{r_str}]"), role_tag];
            if let Some(lbl) = el.get("label").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                parts.push(serde_json::to_string(lbl).unwrap_or_default());
            }
            if let Some(val) = el.get("value").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                parts.push(format!("val={}", serde_json::to_string(val).unwrap_or_default()));
            }
            if let Some(href) = el.get("href").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                parts.push(format!("href={href}"));
            }
            if el.get("hidden").and_then(|v| v.as_bool()) == Some(true) {
                parts.push("(hidden)".to_string());
            }
            if let Some(acc) = el.get("accept").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                parts.push(format!("accept={acc}"));
            }
            if el.get("multiple").and_then(|v| v.as_bool()) == Some(true) {
                parts.push("multiple".to_string());
            }
            lines.push(parts.join(" "));
        }
    }

    if snap.get("hasMore").and_then(|v| v.as_bool()) == Some(true) {
        let offset = snap.get("offset").and_then(|v| v.as_u64()).unwrap_or(0);
        let el_cnt = snap.get("elementCount").and_then(|v| v.as_u64()).unwrap_or(el_len as u64);
        let total = snap
            .get("totalElements")
            .and_then(|v| v.as_u64())
            .map(|n| n.to_string())
            .unwrap_or_else(|| "?".to_string());
        lines.push(format!(
            "... hasMore=true totalElements={total} (next --offset {})",
            offset + el_cnt
        ));
    }
    if let Some(tp) = snap.get("textPreview").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
        lines.push(String::new());
        lines.push("--- textPreview ---".to_string());
        lines.push(tp.to_string());
    }
    lines.join("\n")
}

fn read_pkg_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

fn print_help() {
    let v = read_pkg_version();
    print!(
        "CDPDeck CLI v{v}\n\n\
Usage:\n  cdpdeck <command> [args...] [options]\n\n\
Global Options:\n\
  -s, --session <id>       Conversation / session ID (or env CDPDECK_SESSION)\n\
  --tab <tabId>            Target tabId (optional; defaults to last used in session)\n\
  --config <path>          Override server config.json path\n\
  --pretty                 Pretty-print JSON output\n\
  -h, --help               Show this help\n\
  -v, --version            Show version\n\n\
Commands:\n\
  daemon status|start|stop|restart\n\
  service install|uninstall|status [--keep-running]\n\
  mcp                      Run stdio MCP server (backed by shared Hub/Daemon)\n\
  panel-mcp                Run lean Antigravity side-pane Live Monitor MCP App\n\n\
  open <url> [--title T] [--active]\n\
  tab list [--all]\n\
  tab open [url] [--title T] [--active]\n\
  tab attach [tabId] [--title T] [--url-contains S] [--title-contains S]\n\
  tab close [--tab id]\n\
  tab close-session\n\n\
  goto <url>               Navigate owned tab (alias: navigate)\n\
  wait [--text T] [--selector S] [--timeout 10000]\n\n\
  snapshot [--max-elements 60] [--offset 0] [--text-limit 2000] [--format json|text] [--out FILE]\n\
  screenshot [--out FILE] [--full-page] [--allow-activate]\n\
  logs [--type all|console|network] [--level L] [--url-contains S] [--limit 20] [--clear]\n\
  eval <expression>\n\n\
  click <ref|selector>\n\
  hover <ref|selector>\n\
  press <key> [--modifiers ctrl,shift]\n\
  select <ref|selector> (--value V | --label L)\n\
  scroll <up|down|left|right> [--amount 600]\n\
  type <ref|selector> [text] [--text T] [--stdin | --from-env VAR] [--expect-origin ORIGIN] [--clear] [--enter]\n\
  fill <ref|selector> [text] ...     Alias for: type --clear ...\n\
  upload <ref|selector> <file1> [file2...]\n\n\
  record start [--format mp4|webm|gif|frames] [--max-width N] [--max-height N] [--quality N] [--every-nth-frame N] [--max-duration N] [--filename NAME]\n\
  record status\n\
  record stop\n\n\
  monitor [open] [-s <sid>] [--tab <id>] [--focus]\n\
  monitor status [-s <sid>]\n\
  monitor close [-s <sid>]\n\n\
KeyVault / Secret Pipe Example:\n\
  cdpdeck type g1e5 -s sess-1 --stdin --clear --expect-origin https://example.com\n"
    );
}

#[derive(Clone)]
enum FlagVal {
    Bool(bool),
    Str(String),
}

impl FlagVal {
    fn as_bool(&self) -> bool {
        match self {
            FlagVal::Bool(b) => *b,
            FlagVal::Str(_) => true,
        }
    }
    fn as_str(&self) -> Option<&str> {
        match self {
            FlagVal::Str(s) => Some(s.as_str()),
            FlagVal::Bool(_) => None,
        }
    }
}

fn is_value_flag(name: &str) -> bool {
    matches!(
        name,
        "s" | "session"
            | "tab"
            | "config"
            | "title"
            | "session-title"
            | "url-contains"
            | "title-contains"
            | "text"
            | "selector"
            | "ref"
            | "timeout"
            | "timeout-ms"
            | "max-elements"
            | "offset"
            | "text-limit"
            | "format"
            | "out"
            | "type"
            | "level"
            | "limit"
            | "modifiers"
            | "value"
            | "label"
            | "amount"
            | "from-env"
            | "expect-origin"
            | "max-width"
            | "max-height"
            | "quality"
            | "every-nth-frame"
            | "max-duration"
            | "max-duration-sec"
            | "filename"
            | "port"
    )
}

fn parse_cli_args(argv: &[String]) -> (HashMap<String, FlagVal>, Vec<String>) {
    let mut flags = HashMap::new();
    let mut positionals = Vec::new();
    let mut i = 0;
    while i < argv.len() {
        let a = &argv[i];
        if a == "--" {
            positionals.extend_from_slice(&argv[i + 1..]);
            break;
        }
        if let Some(long) = a.strip_prefix("--") {
            if !long.is_empty() {
                if let Some((k, v)) = long.split_once('=') {
                    flags.insert(k.to_string(), FlagVal::Str(v.to_string()));
                } else if is_value_flag(long) && i + 1 < argv.len() {
                    i += 1;
                    flags.insert(long.to_string(), FlagVal::Str(argv[i].clone()));
                } else {
                    flags.insert(long.to_string(), FlagVal::Bool(true));
                }
                i += 1;
                continue;
            }
        }
        if let Some(short) = a.strip_prefix('-') {
            if !short.is_empty() {
                if let Some((k, v)) = short.split_once('=') {
                    flags.insert(k.to_string(), FlagVal::Str(v.to_string()));
                } else if short == "s" && i + 1 < argv.len() {
                    i += 1;
                    flags.insert("s".to_string(), FlagVal::Str(argv[i].clone()));
                } else {
                    for ch in short.chars() {
                        flags.insert(ch.to_string(), FlagVal::Bool(true));
                    }
                }
                i += 1;
                continue;
            }
        }
        positionals.push(a.clone());
        i += 1;
    }
    (flags, positionals)
}

fn parse_int_opt(flags: &HashMap<String, FlagVal>, name: &str) -> Result<i64, BridgeError> {
    let raw = flags.get(name).and_then(|v| v.as_str()).ok_or_else(|| {
        BridgeError::new(
            ErrorCode::INVALID_PARAMS,
            format!("--{name} requires an integer value."),
        )
    })?;
    raw.parse::<i64>().map_err(|_| {
        BridgeError::new(ErrorCode::INVALID_PARAMS, format!("--{name} must be an integer."))
    })
}

fn resolve_session_id(flags: &HashMap<String, FlagVal>) -> Result<String, BridgeError> {
    if let Some(s) = flags.get("session").or_else(|| flags.get("s")).and_then(|v| v.as_str()) {
        if !s.trim().is_empty() {
            return Ok(s.trim().to_string());
        }
    }
    if let Ok(env_s) = env::var("CDPDECK_SESSION") {
        if !env_s.trim().is_empty() {
            return Ok(env_s.trim().to_string());
        }
    }
    Err(BridgeError::new(
        ErrorCode::INVALID_PARAMS,
        "Missing sessionId: pass -s/--session <id> or set CDPDECK_SESSION.",
    ))
}

fn wsl_powershell_exe() -> &'static str {
    let p = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
    if Path::new(p).exists() {
        p
    } else {
        "powershell.exe"
    }
}

fn spawn_detached_daemon(ctx: &ClientContext) -> Result<(), BridgeError> {
    if ctx.is_wsl_to_windows {
        let existing_wslenv = env::var("WSLENV").ok();
        if let Some(ref win_exe) = ctx.meta.as_ref().and_then(|m| m.win_daemon_exe.clone()) {
            let ps_cmd = "Start-Process -WindowStyle Hidden -FilePath $env:CDPDECK_WIN_DAEMON -ArgumentList @('daemon','run')";
            let st = Command::new(wsl_powershell_exe())
                .args(["-NoProfile", "-Command", ps_cmd])
                .env("WSLENV", build_wslenv(existing_wslenv.as_deref(), &["CDPDECK_WIN_DAEMON"]))
                .env("CDPDECK_WIN_DAEMON", win_exe)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::piped())
                .status()
                .map_err(|e| BridgeError::new(ErrorCode::INTERNAL, format!("Failed spawning Windows daemon: {e}")))?;
            if !st.success() {
                return Err(BridgeError::new(
                    ErrorCode::INTERNAL,
                    "powershell.exe failed starting Windows CDPDeck daemon.",
                ));
            }
            return Ok(());
        }
        if let (Some(win_node), Some(win_entry)) = (
            ctx.meta.as_ref().and_then(|m| m.win_node_bin.as_ref()),
            ctx.meta.as_ref().and_then(|m| m.win_daemon_entry.as_ref()),
        ) {
            let ps_cmd = "Start-Process -WindowStyle Hidden -FilePath $env:CDPDECK_WIN_NODE -ArgumentList @($env:CDPDECK_WIN_DAEMON)";
            let st = Command::new(wsl_powershell_exe())
                .args(["-NoProfile", "-Command", ps_cmd])
                .env(
                    "WSLENV",
                    build_wslenv(existing_wslenv.as_deref(), &["CDPDECK_WIN_NODE", "CDPDECK_WIN_DAEMON"]),
                )
                .env("CDPDECK_WIN_NODE", win_node)
                .env("CDPDECK_WIN_DAEMON", win_entry)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::piped())
                .status()
                .map_err(|e| BridgeError::new(ErrorCode::INTERNAL, format!("Failed spawning Windows daemon: {e}")))?;
            if !st.success() {
                return Err(BridgeError::new(
                    ErrorCode::INTERNAL,
                    "powershell.exe failed starting Windows CDPDeck daemon.",
                ));
            }
            return Ok(());
        }
    }

    let self_exe = env::current_exe()
        .map_err(|e| BridgeError::new(ErrorCode::INTERNAL, format!("Cannot locate current executable: {e}")))?;
    let mut cmd = Command::new(self_exe);
    cmd.args(["daemon", "run"]);
    if !ctx.cfg.config_path.as_os_str().is_empty() {
        cmd.env("CDPDECK_CONFIG", &ctx.cfg.config_path);
    }
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        unsafe {
            cmd.pre_exec(|| {
                libc::setsid();
                Ok(())
            });
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000 | 0x00000008); // CREATE_NO_WINDOW | DETACHED_PROCESS
    }

    cmd.spawn()
        .map_err(|e| BridgeError::new(ErrorCode::INTERNAL, format!("Failed spawning daemon: {e}")))?;
    Ok(())
}

pub(crate) fn ensure_daemon_running(ctx: &ClientContext, wait_ms: u64) -> Result<(), BridgeError> {
    if check_hub_health(&ctx.cfg.host, ctx.cfg.port, 800).ok {
        return Ok(());
    }
    if env::var("CDPDECK_NO_AUTO_START").ok().as_deref() == Some("1") {
        return Err(BridgeError::new(
            ErrorCode::PEER_NOT_READY,
            format!(
                "CDPDeck daemon is not listening on {}:{}.",
                ctx.cfg.host, ctx.cfg.port
            ),
        ));
    }

    spawn_detached_daemon(ctx)?;
    let deadline = now_ms() + wait_ms;
    while now_ms() < deadline {
        thread::sleep(Duration::from_millis(100));
        if check_hub_health(&ctx.cfg.host, ctx.cfg.port, 800).ok {
            return Ok(());
        }
    }
    Err(BridgeError::new(
        ErrorCode::TIMEOUT,
        format!(
            "Timed out waiting for CDPDeck daemon on {}:{}.",
            ctx.cfg.host, ctx.cfg.port
        ),
    ))
}

pub(crate) fn run_daemon_command(subcmd: Option<&str>, config_override: Option<&Path>, ctx: &ClientContext) -> Result<Value, BridgeError> {
    let action = subcmd.unwrap_or("status");
    match action {
        "run" => {
            let code = run_daemon(config_override, None);
            std::process::exit(code);
        }
        "status" => {
            let h = check_hub_health(&ctx.cfg.host, ctx.cfg.port, 800);
            if !h.ok {
                return Ok(json!({
                    "ok": true,
                    "running": false,
                    "host": ctx.cfg.host,
                    "port": ctx.cfg.port
                }));
            }
            let peer = PeerClient::connect(
                &ctx.cfg.host,
                ctx.cfg.port,
                &ctx.cfg.token,
                ctx.cfg.auth_timeout_ms,
            )?;
            let res = peer.request("daemon_status", json!({}), 5000, now_ms() + 4000);
            peer.close();
            match res {
                Ok(v) => Ok(v),
                Err(e) if e.code == ErrorCode::INVALID_PARAMS => Ok(json!({
                    "ok": true,
                    "running": true,
                    "host": ctx.cfg.host,
                    "port": ctx.cfg.port,
                    "legacyHub": true,
                    "note": "Port is served by an older CDPDeck hub without daemon_status support."
                })),
                Err(e) => Err(e),
            }
        }
        "start" => {
            ensure_daemon_running(ctx, 5000)?;
            run_daemon_command(Some("status"), config_override, ctx)
        }
        "stop" => {
            let h = check_hub_health(&ctx.cfg.host, ctx.cfg.port, 800);
            if !h.ok {
                return Ok(json!({ "ok": true, "stopped": true, "alreadyStopped": true }));
            }
            let peer = PeerClient::connect(
                &ctx.cfg.host,
                ctx.cfg.port,
                &ctx.cfg.token,
                ctx.cfg.auth_timeout_ms,
            )?;
            let res = peer.request("daemon_shutdown", json!({}), 5000, now_ms() + 4000);
            peer.close();
            res?;

            let stop_deadline = now_ms() + 4000;
            while now_ms() < stop_deadline {
                if !check_hub_health(&ctx.cfg.host, ctx.cfg.port, 400).ok {
                    return Ok(json!({ "ok": true, "stopped": true }));
                }
                thread::sleep(Duration::from_millis(80));
            }
            Err(BridgeError::new(
                ErrorCode::TIMEOUT,
                "Timed out waiting for CDPDeck daemon to stop.",
            ))
        }
        "restart" => {
            run_daemon_command(Some("stop"), config_override, ctx)?;
            ensure_daemon_running(ctx, 5000)?;
            run_daemon_command(Some("status"), config_override, ctx)
        }
        _ => Err(BridgeError::new(
            ErrorCode::INVALID_PARAMS,
            format!("Unknown daemon subcommand '{action}'. Use start|stop|restart|status."),
        )),
    }
}

fn write_out_file(target_path: &Path, bytes: &[u8]) -> Result<String, BridgeError> {
    let abs = if target_path.is_absolute() {
        target_path.to_path_buf()
    } else {
        env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(target_path)
    };
    if let Some(parent) = abs.parent() {
        fs::create_dir_all(parent).map_err(|e| {
            BridgeError::new(ErrorCode::INTERNAL, format!("Failed creating output dir: {e}"))
        })?;
    }
    fs::write(&abs, bytes).map_err(|e| {
        BridgeError::new(ErrorCode::INTERNAL, format!("Failed writing {}: {e}", abs.display()))
    })?;
    Ok(abs.to_string_lossy().to_string())
}

fn print_json(val: &Value, pretty: bool) {
    let out = if pretty {
        serde_json::to_string_pretty(val).unwrap_or_default()
    } else {
        val.to_string()
    };
    println!("{out}");
}

pub fn run() -> i32 {
    let argv: Vec<String> = env::args().skip(1).collect();
    let (flags, positionals) = parse_cli_args(&argv);
    let pretty = flags.get("pretty").map(|v| v.as_bool()).unwrap_or(false);

    if flags.get("version").map(|v| v.as_bool()).unwrap_or(false)
        || flags.get("v").map(|v| v.as_bool()).unwrap_or(false)
    {
        println!("{}", read_pkg_version());
        return 0;
    }
    if flags.get("help").map(|v| v.as_bool()).unwrap_or(false)
        || flags.get("h").map(|v| v.as_bool()).unwrap_or(false)
        || positionals.is_empty()
    {
        print_help();
        return 0;
    }

    let config_override_str = flags.get("config").and_then(|v| v.as_str());
    let config_override_path = config_override_str.map(PathBuf::from);
    let cmd = positionals[0].as_str();

    if cmd == "mcp" {
        return run_mcp_server(config_override_path.as_deref());
    }

    if cmd == "panel-mcp" {
        return run_panel_mcp_server(config_override_path.as_deref());
    }

    if cmd == "daemon" && positionals.get(1).map(|s| s.as_str()) == Some("run") {
        let port_override = flags.get("port").and_then(|v| v.as_str()).and_then(|s| s.parse::<u16>().ok());
        return run_daemon(config_override_path.as_deref(), port_override);
    }

    match run_inner(cmd, &positionals, &flags, config_override_str, config_override_path.as_deref(), pretty) {
        Ok(code) => code,
        Err(err) => {
            let payload = err.to_payload();
            eprintln!("{}", serde_json::to_string(&payload).unwrap_or_default());
            err.cli_exit_code()
        }
    }
}

fn run_inner(
    cmd: &str,
    positionals: &[String],
    flags: &HashMap<String, FlagVal>,
    config_override_str: Option<&str>,
    config_override_path: Option<&Path>,
    pretty: bool,
) -> Result<i32, BridgeError> {
    let ctx = resolve_client_context(config_override_str)?;

    if cmd == "daemon" {
        let sub = positionals.get(1).map(|s| s.as_str());
        let res = run_daemon_command(sub, config_override_path, &ctx)?;
        print_json(&res, pretty);
        return Ok(0);
    }

    if cmd == "service" {
        let sub = positionals.get(1).map(|s| s.as_str());
        let keep_running = flags.get("keep-running").map(|v| v.as_bool()).unwrap_or(false);
        let res = run_service_command(sub, config_override_path, &ctx, keep_running)?;
        print_json(&res, pretty);
        return Ok(0);
    }

    if cmd == "monitor" {
        let sub = positionals.get(1).map(|s| s.as_str()).unwrap_or("open");
        let explicit_sid = flags
            .get("s")
            .or_else(|| flags.get("session"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let (method, params) = match sub {
            "open" => {
                let mut m = serde_json::Map::new();
                let focused = flags.get("focus").map(|v| v.as_bool()).unwrap_or(false)
                    || flags.get("focused").map(|v| v.as_bool()).unwrap_or(false);
                m.insert("focused".into(), json!(focused));
                if let Some(s) = explicit_sid {
                    m.insert("sessionId".into(), json!(s));
                }
                if flags.contains_key("tab") {
                    m.insert("tabId".into(), json!(parse_int_opt(flags, "tab")?));
                }
                ("monitor_open", Value::Object(m))
            }
            "close" => {
                let mut m = serde_json::Map::new();
                if let Some(s) = explicit_sid {
                    m.insert("sessionId".into(), json!(s));
                }
                ("monitor_close", Value::Object(m))
            }
            "status" => {
                let mut m = serde_json::Map::new();
                if let Some(s) = explicit_sid {
                    m.insert("sessionId".into(), json!(s));
                }
                ("monitor_status", Value::Object(m))
            }
            other => {
                return Err(BridgeError::new(
                    ErrorCode::INVALID_PARAMS,
                    format!("Unknown monitor subcommand '{other}'. Use 'open', 'status', or 'close'."),
                ));
            }
        };
        ensure_daemon_running(&ctx, 5000)?;
        let peer = PeerClient::connect(
            &ctx.cfg.host,
            ctx.cfg.port,
            &ctx.cfg.token,
            ctx.cfg.auth_timeout_ms,
        )?;
        let res = peer.request(method, params, 15_000, now_ms() + 10_000);
        peer.close();
        print_json(&res?, pretty);
        return Ok(0);
    }

    let sid = resolve_session_id(flags)?;
    let tab_id = if flags.contains_key("tab") {
        Some(parse_int_opt(flags, "tab")?)
    } else {
        None
    };

    let mut args_map = serde_json::Map::new();
    args_map.insert("sessionId".into(), json!(sid));
    if let Some(tid) = tab_id {
        args_map.insert("tabId".into(), json!(tid));
    }

    let tool_name: &str = match cmd {
        "open" => {
            args_map.insert("action".into(), json!("open"));
            if let Some(u) = positionals.get(1) {
                args_map.insert("url".into(), json!(u));
            }
            if let Some(t) = flags.get("title").or_else(|| flags.get("session-title")).and_then(|v| v.as_str()) {
                args_map.insert("sessionTitle".into(), json!(t));
            }
            if flags.get("active").map(|v| v.as_bool()).unwrap_or(false) {
                args_map.insert("active".into(), json!(true));
            }
            "tab"
        }
        "tab" => {
            let sub = positionals.get(1).map(|s| s.as_str()).unwrap_or("");
            let action = if sub == "close-session" { "close_session" } else { sub };
            args_map.insert("action".into(), json!(action));
            if action == "open" {
                if let Some(u) = positionals.get(2) {
                    args_map.insert("url".into(), json!(u));
                }
            } else if action == "attach" && tab_id.is_none() {
                if let Some(raw_tid) = positionals.get(2) {
                    let tid = raw_tid.parse::<i64>().map_err(|_| {
                        BridgeError::new(ErrorCode::INVALID_PARAMS, "tabId must be a positive integer.")
                    })?;
                    args_map.insert("tabId".into(), json!(tid));
                }
            }
            if let Some(t) = flags.get("title").or_else(|| flags.get("session-title")).and_then(|v| v.as_str()) {
                args_map.insert("sessionTitle".into(), json!(t));
            }
            if flags.get("active").map(|v| v.as_bool()).unwrap_or(false) {
                args_map.insert("active".into(), json!(true));
            }
            if flags.get("all").map(|v| v.as_bool()).unwrap_or(false) {
                args_map.insert("all".into(), json!(true));
            }
            if let Some(uc) = flags.get("url-contains").and_then(|v| v.as_str()) {
                args_map.insert("urlContains".into(), json!(uc));
            }
            if let Some(tc) = flags.get("title-contains").and_then(|v| v.as_str()) {
                args_map.insert("titleContains".into(), json!(tc));
            }
            "tab"
        }
        "goto" | "navigate" => {
            if let Some(u) = positionals.get(1) {
                args_map.insert("url".into(), json!(u));
            }
            "navigate"
        }
        "wait" | "wait_for" => {
            if let Some(t) = flags.get("text").and_then(|v| v.as_str()) {
                args_map.insert("text".into(), json!(t));
            } else if let Some(t) = positionals.get(1) {
                args_map.insert("text".into(), json!(t));
            }
            if let Some(s) = flags.get("selector").and_then(|v| v.as_str()) {
                args_map.insert("selector".into(), json!(s));
            }
            if flags.contains_key("timeout") {
                args_map.insert("timeoutMs".into(), json!(parse_int_opt(flags, "timeout")?));
            } else if flags.contains_key("timeout-ms") {
                args_map.insert("timeoutMs".into(), json!(parse_int_opt(flags, "timeout-ms")?));
            }
            "wait_for"
        }
        "snapshot" => {
            if flags.contains_key("max-elements") {
                args_map.insert("maxElements".into(), json!(parse_int_opt(flags, "max-elements")?));
            }
            if flags.contains_key("offset") {
                args_map.insert("offset".into(), json!(parse_int_opt(flags, "offset")?));
            }
            if flags.contains_key("text-limit") {
                args_map.insert("textLimit".into(), json!(parse_int_opt(flags, "text-limit")?));
            }
            "snapshot"
        }
        "screenshot" => {
            if flags.get("full-page").map(|v| v.as_bool()).unwrap_or(false) {
                args_map.insert("fullPage".into(), json!(true));
            }
            if flags.get("allow-activate").map(|v| v.as_bool()).unwrap_or(false) {
                args_map.insert("allowActivate".into(), json!(true));
            }
            "screenshot"
        }
        "logs" | "get_logs" => {
            if let Some(t) = flags.get("type").and_then(|v| v.as_str()) {
                args_map.insert("type".into(), json!(t));
            }
            if let Some(l) = flags.get("level").and_then(|v| v.as_str()) {
                args_map.insert("level".into(), json!(l));
            }
            if let Some(uc) = flags.get("url-contains").and_then(|v| v.as_str()) {
                args_map.insert("urlContains".into(), json!(uc));
            }
            if flags.contains_key("limit") {
                args_map.insert("limit".into(), json!(parse_int_opt(flags, "limit")?));
            }
            if flags.get("clear").map(|v| v.as_bool()).unwrap_or(false) {
                args_map.insert("clear".into(), json!(true));
            }
            "get_logs"
        }
        "eval" | "evaluate" => {
            let expr = positionals.get(1..).map(|s| s.join(" ")).unwrap_or_default();
            args_map.insert("expression".into(), json!(expr));
            "evaluate"
        }
        "click" | "hover" => {
            args_map.insert("action".into(), json!(cmd));
            if let Some(r) = flags.get("ref").and_then(|v| v.as_str()) {
                args_map.insert("ref".into(), json!(r));
            } else if let Some(s) = flags.get("selector").and_then(|v| v.as_str()) {
                args_map.insert("selector".into(), json!(s));
            } else {
                let raw_target = positionals.get(1).map(|s| s.as_str()).unwrap_or("");
                for (k, v) in resolve_target_arg(raw_target)? {
                    args_map.insert(k, v);
                }
            }
            "act"
        }
        "press" | "press_key" => {
            args_map.insert("action".into(), json!("press_key"));
            if let Some(k) = positionals.get(1) {
                args_map.insert("key".into(), json!(k));
            }
            if let Some(mods) = flags.get("modifiers").and_then(|v| v.as_str()) {
                let list: Vec<Value> = mods
                    .split(',')
                    .map(|m| m.trim())
                    .filter(|m| !m.is_empty())
                    .map(|m| json!(m))
                    .collect();
                args_map.insert("modifiers".into(), Value::Array(list));
            }
            "act"
        }
        "select" | "select_option" => {
            args_map.insert("action".into(), json!("select_option"));
            if let Some(r) = flags.get("ref").and_then(|v| v.as_str()) {
                args_map.insert("ref".into(), json!(r));
            } else if let Some(s) = flags.get("selector").and_then(|v| v.as_str()) {
                args_map.insert("selector".into(), json!(s));
            } else {
                let raw_target = positionals.get(1).map(|s| s.as_str()).unwrap_or("");
                for (k, v) in resolve_target_arg(raw_target)? {
                    args_map.insert(k, v);
                }
            }
            if let Some(v) = flags.get("value").and_then(|v| v.as_str()) {
                args_map.insert("value".into(), json!(v));
            }
            if let Some(l) = flags.get("label").and_then(|v| v.as_str()) {
                args_map.insert("label".into(), json!(l));
            }
            "act"
        }
        "scroll" => {
            args_map.insert("action".into(), json!("scroll"));
            if let Some(d) = positionals.get(1) {
                args_map.insert("direction".into(), json!(d));
            }
            if flags.contains_key("amount") {
                args_map.insert("amount".into(), json!(parse_int_opt(flags, "amount")?));
            }
            "act"
        }
        "type" | "fill" => {
            args_map.insert("action".into(), json!("type"));
            let is_fill = cmd == "fill";
            let has_explicit_target = flags.contains_key("ref") || flags.contains_key("selector");
            if let Some(r) = flags.get("ref").and_then(|v| v.as_str()) {
                args_map.insert("ref".into(), json!(r));
            } else if let Some(s) = flags.get("selector").and_then(|v| v.as_str()) {
                args_map.insert("selector".into(), json!(s));
            } else {
                let raw_target = positionals.get(1).map(|s| s.as_str()).unwrap_or("");
                for (k, v) in resolve_target_arg(raw_target)? {
                    args_map.insert(k, v);
                }
            }
            let pos_text = if has_explicit_target {
                positionals.get(1)
            } else {
                positionals.get(2)
            };
            let has_literal_text = flags.contains_key("text") || pos_text.is_some();
            let use_stdin = flags.get("stdin").map(|v| v.as_bool()).unwrap_or(false);
            let use_env = flags.contains_key("from-env");

            if use_stdin && use_env {
                return Err(BridgeError::new(
                    ErrorCode::INVALID_PARAMS,
                    "Pass only one of --stdin or --from-env.",
                ));
            }
            if (use_stdin || use_env) && has_literal_text {
                return Err(BridgeError::new(
                    ErrorCode::INVALID_PARAMS,
                    "Do not pass literal --text/positional text when using --stdin or --from-env.",
                ));
            }

            let mut expect_origin: Option<String> = None;
            if let Some(eo_raw) = flags.get("expect-origin").and_then(|v| v.as_str()) {
                expect_origin = Some(validate_expect_origin(eo_raw)?);
            } else if flags.contains_key("expect-origin") {
                return Err(BridgeError::new(
                    ErrorCode::INVALID_PARAMS,
                    "--expect-origin requires an origin string.",
                ));
            }

            if use_stdin || use_env {
                args_map.insert("redactResult".into(), json!(true));
                if use_stdin {
                    let mut buf = Zeroizing::new(String::new());
                    io::stdin().read_to_string(&mut buf).map_err(|e| {
                        BridgeError::new(ErrorCode::INTERNAL, format!("Failed reading stdin: {e}"))
                    })?;
                    let raw_stdin = flags.get("raw-stdin").map(|v| v.as_bool()).unwrap_or(false);
                    let final_text = if raw_stdin {
                        buf.as_str().to_string()
                    } else {
                        strip_single_trailing_newline(buf.as_str()).to_string()
                    };
                    args_map.insert("text".into(), json!(final_text));
                } else {
                    let var_name = flags.get("from-env").and_then(|v| v.as_str()).unwrap_or("");
                    if var_name.is_empty() {
                        return Err(BridgeError::new(
                            ErrorCode::INVALID_PARAMS,
                            "Environment variable name is required for --from-env.",
                        ));
                    }
                    let val = env::var(var_name).map_err(|_| {
                        BridgeError::new(
                            ErrorCode::INVALID_PARAMS,
                            format!("Environment variable \"{var_name}\" is not set."),
                        )
                    })?;
                    args_map.insert("text".into(), json!(val));
                }
            } else if let Some(t) = flags.get("text").and_then(|v| v.as_str()) {
                args_map.insert("text".into(), json!(t));
            } else if let Some(t) = pos_text {
                args_map.insert("text".into(), json!(t));
            }

            if is_fill || flags.get("clear").map(|v| v.as_bool()).unwrap_or(false) {
                args_map.insert("clear".into(), json!(true));
            }
            if flags.get("enter").map(|v| v.as_bool()).unwrap_or(false)
                || flags.get("submit").map(|v| v.as_bool()).unwrap_or(false)
            {
                args_map.insert("pressEnter".into(), json!(true));
            }
            if let Some(eo) = expect_origin {
                args_map.insert("expectOrigin".into(), json!(eo));
            }
            "act"
        }
        "upload" | "upload_file" => {
            args_map.insert("action".into(), json!("upload_file"));
            let raw_files: Vec<String> = if flags.contains_key("ref") || flags.contains_key("selector") {
                if let Some(r) = flags.get("ref").and_then(|v| v.as_str()) {
                    args_map.insert("ref".into(), json!(r));
                } else if let Some(s) = flags.get("selector").and_then(|v| v.as_str()) {
                    args_map.insert("selector".into(), json!(s));
                }
                positionals.get(1..).unwrap_or(&[]).to_vec()
            } else {
                let raw_target = positionals.get(1).map(|s| s.as_str()).unwrap_or("");
                for (k, v) in resolve_target_arg(raw_target)? {
                    args_map.insert(k, v);
                }
                positionals.get(2..).unwrap_or(&[]).to_vec()
            };
            let normalized = normalize_upload_paths(&raw_files, ctx.is_wsl_to_windows)?;
            args_map.insert("files".into(), json!(normalized));
            "act"
        }
        "record" => {
            let action = positionals.get(1).map(|s| s.as_str()).unwrap_or("");
            args_map.insert("action".into(), json!(action));
            if let Some(f) = flags.get("format").and_then(|v| v.as_str()) {
                args_map.insert("format".into(), json!(f));
            }
            if flags.contains_key("max-width") {
                args_map.insert("maxWidth".into(), json!(parse_int_opt(flags, "max-width")?));
            }
            if flags.contains_key("max-height") {
                args_map.insert("maxHeight".into(), json!(parse_int_opt(flags, "max-height")?));
            }
            if flags.contains_key("quality") {
                args_map.insert("quality".into(), json!(parse_int_opt(flags, "quality")?));
            }
            if flags.contains_key("every-nth-frame") {
                args_map.insert("everyNthFrame".into(), json!(parse_int_opt(flags, "every-nth-frame")?));
            }
            if flags.contains_key("max-duration") {
                args_map.insert("maxDurationSec".into(), json!(parse_int_opt(flags, "max-duration")?));
            } else if flags.contains_key("max-duration-sec") {
                args_map.insert("maxDurationSec".into(), json!(parse_int_opt(flags, "max-duration-sec")?));
            }
            if let Some(fn_str) = flags.get("filename").and_then(|v| v.as_str()) {
                args_map.insert("filename".into(), json!(fn_str));
            }
            "record"
        }
        _ => {
            return Err(BridgeError::new(
                ErrorCode::INVALID_PARAMS,
                format!("Unknown command '{cmd}'. Run 'cdpdeck --help'."),
            ));
        }
    };

    let secret_redact = args_map
        .get("redactResult")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let args_val = Value::Object(args_map);
    validate_tool_args(tool_name, &args_val)?;
    let bridge_method = resolve_bridge_method(tool_name, &args_val)
        .ok_or_else(|| BridgeError::new(ErrorCode::INVALID_PARAMS, "Unknown tool or action."))?;
    let tool_budget = budget_for(tool_name, &args_val);
    let ext_deadline = now_ms() + tool_budget;
    let peer_timeout = tool_budget + 5_000;

    ensure_daemon_running(&ctx, 5000)?;
    let peer = PeerClient::connect(
        &ctx.cfg.host,
        ctx.cfg.port,
        &ctx.cfg.token,
        ctx.cfg.auth_timeout_ms,
    )?;
    let res = peer.request(bridge_method, args_val, peer_timeout, ext_deadline);
    peer.close();
    let mut result = res?;
    if secret_redact {
        if let Some(obj) = result.as_object_mut() {
            obj.remove("typedLength");
            obj.insert("redacted".into(), json!(true));
        }
    }

    if tool_name == "screenshot" {
        if let Some(data_b64) = result.get("data").and_then(|v| v.as_str()) {
            let png_bytes = B64.decode(data_b64).map_err(|e| {
                BridgeError::new(ErrorCode::INTERNAL, format!("Invalid base64 screenshot payload: {e}"))
            })?;
            let target_path = if let Some(out) = flags.get("out").and_then(|v| v.as_str()) {
                PathBuf::from(out)
            } else {
                let mut r = [0u8; 3];
                OsRng.fill_bytes(&mut r);
                let base_tmp = env::var("TMPDIR")
                    .ok()
                    .filter(|s| !s.is_empty())
                    .map(PathBuf::from)
                    .unwrap_or_else(env::temp_dir);
                base_tmp
                    .join("cdpdeck-shots")
                    .join(format!("{sid}-{}-{}.png", now_ms(), hex::encode(r)))
            };
            let saved = write_out_file(&target_path, &png_bytes)?;
            let mut out_obj = json!({
                "ok": true,
                "path": saved,
                "tabId": result.get("tabId"),
                "width": result.get("width"),
                "height": result.get("height"),
                "truncated": result.get("truncated").and_then(|v| v.as_bool()).unwrap_or(false)
            });
            if let Some(cs) = result.get("captureStrategy") {
                out_obj["captureStrategy"] = cs.clone();
            }
            print_json(&out_obj, pretty);
            return Ok(0);
        }
    }

    if tool_name == "snapshot" {
        let format = flags.get("format").and_then(|v| v.as_str()).unwrap_or("json");
        if format != "json" && format != "text" {
            return Err(BridgeError::new(
                ErrorCode::INVALID_PARAMS,
                "snapshot --format must be 'json' or 'text'.",
            ));
        }
        let rendered = if format == "text" {
            format_snapshot_text(&result) + "\n"
        } else if pretty {
            serde_json::to_string_pretty(&result).unwrap_or_default() + "\n"
        } else {
            result.to_string() + "\n"
        };
        if let Some(out_file) = flags.get("out").and_then(|v| v.as_str()) {
            let saved = write_out_file(Path::new(out_file), rendered.as_bytes())?;
            print_json(
                &json!({
                    "ok": true,
                    "path": saved,
                    "tabId": result.get("tabId"),
                    "generation": result.get("generation"),
                    "elementCount": result.get("elementCount"),
                    "totalElements": result.get("totalElements"),
                    "hasMore": result.get("hasMore").and_then(|v| v.as_bool()).unwrap_or(false)
                }),
                pretty,
            );
            return Ok(0);
        }
        let mut out = io::stdout().lock();
        let _ = out.write_all(rendered.as_bytes());
        let _ = out.flush();
        return Ok(0);
    }

    print_json(&result, pretty);
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_refs_and_selectors() {
        let r1 = resolve_target_arg("g1e3").unwrap();
        assert_eq!(r1["ref"], json!("g1e3"));
        let r2 = resolve_target_arg("@g12e4").unwrap();
        assert_eq!(r2["ref"], json!("g12e4"));
        let s1 = resolve_target_arg("#pwd").unwrap();
        assert_eq!(s1["selector"], json!("#pwd"));
    }

    #[test]
    fn strips_single_newline_and_normalizes_wsl_upload() {
        assert_eq!(strip_single_trailing_newline("abc\n"), "abc");
        assert_eq!(strip_single_trailing_newline("abc\r\n"), "abc");
        assert_eq!(strip_single_trailing_newline("abc\n\n"), "abc\n");

        let paths = normalize_upload_paths(
            &["/mnt/c/Users/demo/a.csv".into(), "D:\\b.xlsx".into()],
            true,
        )
        .unwrap();
        assert_eq!(paths, vec!["C:\\Users\\demo\\a.csv", "D:\\b.xlsx"]);

        let err = normalize_upload_paths(&["/tmp/a.csv".into()], true).unwrap_err();
        assert_eq!(err.code, ErrorCode::INVALID_PARAMS);
    }

    #[test]
    fn formats_snapshot_text_concisely() {
        let txt = format_snapshot_text(&json!({
            "tabId": 10,
            "generation": 1,
            "title": "Portal",
            "url": "https://ais.example.com/",
            "elements": [{ "ref": "g1e5", "role": "textbox", "type": "password", "label": "Password" }],
            "hasMore": false
        }));
        assert!(txt.contains("[g1e5] textbox:password \"Password\""));
    }
}
