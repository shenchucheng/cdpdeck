use crate::cli::{ensure_daemon_running, run_daemon_command, ClientContext};
use crate::errors::{BridgeError, ErrorCode};
use serde_json::{json, Value};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

pub fn build_wslenv(existing: Option<&str>, vars: &[&str]) -> String {
    let mut parts: Vec<String> = existing
        .unwrap_or("")
        .split(':')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .collect();
    for var in vars {
        let already = parts
            .iter()
            .any(|p| p.split('/').next() == Some(*var));
        if !already {
            parts.push((*var).to_string());
        }
    }
    parts.join(":")
}

pub fn service_name_for_port(port: u16) -> String {
    if port == 19222 {
        "CDPDeckDaemon".to_string()
    } else {
        format!("CDPDeckDaemon-{port}")
    }
}

fn quote_win_arg(arg: &str) -> String {
    if !arg.is_empty() && !arg.contains([' ', '\t', '"']) {
        return arg.to_string();
    }
    let escaped = arg.replace('"', "\"\"");
    format!("\"{escaped}\"")
}

pub fn render_windows_vbs(exe_path: &str, args: &[&str]) -> String {
    let mut cmd_parts = Vec::with_capacity(1 + args.len());
    cmd_parts.push(format!("\"{}\"", exe_path.replace('"', "")));
    for a in args {
        cmd_parts.push(quote_win_arg(a));
    }
    let full_cmd = cmd_parts.join(" ");
    let vbs_escaped = full_cmd.replace('"', "\"\"");
    format!(
        "Dim shell\r\nSet shell = CreateObject(\"WScript.Shell\")\r\nshell.Run \"{vbs_escaped}\", 0, False\r\n"
    )
}

#[allow(dead_code)]
fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

#[allow(dead_code)]
pub fn render_launchd_plist(
    label: &str,
    program_args: &[&str],
    config_path: Option<&str>,
    log_path: &str,
) -> String {
    let args_xml = program_args
        .iter()
        .map(|a| format!("    <string>{}</string>", xml_escape(a)))
        .collect::<Vec<_>>()
        .join("\n");
    let env_xml = if let Some(cfg) = config_path.filter(|s| !s.is_empty()) {
        format!(
            "  <key>EnvironmentVariables</key>\n  <dict>\n    <key>CDPDECK_CONFIG</key>\n    <string>{}</string>\n  </dict>\n",
            xml_escape(cfg)
        )
    } else {
        String::new()
    };
    let log_esc = xml_escape(log_path);
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
<plist version=\"1.0\">\n\
<dict>\n\
  <key>Label</key>\n\
  <string>{}</string>\n\
  <key>ProgramArguments</key>\n\
  <array>\n\
{args_xml}\n\
  </array>\n\
{env_xml}\
  <key>RunAtLoad</key>\n\
  <true/>\n\
  <key>KeepAlive</key>\n\
  <dict>\n\
    <key>SuccessfulExit</key>\n\
    <false/>\n\
  </dict>\n\
  <key>StandardOutPath</key>\n\
  <string>{log_esc}</string>\n\
  <key>StandardErrorPath</key>\n\
  <string>{log_esc}</string>\n\
</dict>\n\
</plist>\n",
        xml_escape(label)
    )
}

#[allow(dead_code)]
fn quote_systemd_arg(arg: &str) -> String {
    if !arg.is_empty() && !arg.contains([' ', '\t', '"', '\\']) {
        return arg.to_string();
    }
    let esc = arg.replace('\\', "\\\\").replace('"', "\\\"");
    format!("\"{esc}\"")
}

#[allow(dead_code)]
pub fn render_systemd_unit(exec_args: &[&str], config_path: Option<&str>) -> String {
    let exec_start = exec_args
        .iter()
        .map(|a| quote_systemd_arg(a))
        .collect::<Vec<_>>()
        .join(" ");
    let env_line = if let Some(cfg) = config_path.filter(|s| !s.is_empty()) {
        format!("Environment={}\n", quote_systemd_arg(&format!("CDPDECK_CONFIG={cfg}")))
    } else {
        String::new()
    };
    format!(
        "[Unit]\n\
Description=CDPDeck Browser Bridge Daemon\n\
After=network-online.target\n\n\
[Service]\n\
Type=simple\n\
ExecStart={exec_start}\n\
{env_line}\
Restart=on-failure\n\
RestartSec=2\n\n\
[Install]\n\
WantedBy=default.target\n"
    )
}

fn find_powershell() -> &'static str {
    let wsl_ps = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
    if Path::new(wsl_ps).exists() {
        wsl_ps
    } else {
        "powershell.exe"
    }
}

fn run_powershell(script: &str, envs: &[(&str, &str)]) -> Result<String, BridgeError> {
    let mut cmd = Command::new(find_powershell());
    cmd.args(["-NoProfile", "-Command", script])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let var_names: Vec<&str> = envs.iter().map(|(k, _)| *k).collect();
    if cfg!(target_os = "linux") && !var_names.is_empty() {
        let existing = env::var("WSLENV").ok();
        cmd.env("WSLENV", build_wslenv(existing.as_deref(), &var_names));
    }
    for (k, v) in envs {
        cmd.env(k, v);
    }
    let out = cmd.output().map_err(|e| {
        BridgeError::new(ErrorCode::INTERNAL, format!("Failed running powershell.exe: {e}"))
    })?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(BridgeError::new(
            ErrorCode::INTERNAL,
            format!("Windows registry command failed: {stderr}"),
        ));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn path_to_windows_string(path: &Path) -> Result<String, BridgeError> {
    if cfg!(windows) {
        return Ok(path.to_string_lossy().to_string());
    }
    let raw = path.to_string_lossy();
    if let Ok(out) = Command::new("wslpath")
        .args(["-w", raw.as_ref()])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
    {
        if out.status.success() {
            let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !s.is_empty() {
                return Ok(s);
            }
        }
    }
    let bytes = raw.as_bytes();
    if bytes.len() >= 7 && raw.starts_with("/mnt/") && bytes[5].is_ascii_alphabetic() && bytes[6] == b'/' {
        let drive = (bytes[5] as char).to_ascii_uppercase();
        let rest = raw[7..].replace('/', "\\");
        return Ok(format!("{drive}:\\{rest}"));
    }
    Err(BridgeError::new(
        ErrorCode::INTERNAL,
        format!("Cannot map path \"{raw}\" to a Windows path."),
    ))
}

fn resolve_windows_target_dir(ctx: &ClientContext) -> PathBuf {
    // cfg.config_path is typically <targetDir>/server/config.json
    if let Some(server_dir) = ctx.cfg.config_path.parent() {
        if server_dir.file_name().and_then(|n| n.to_str()) == Some("server") {
            if let Some(root) = server_dir.parent() {
                if !root.as_os_str().is_empty() {
                    return root.to_path_buf();
                }
            }
        }
        if !server_dir.as_os_str().is_empty() {
            return server_dir.to_path_buf();
        }
    }
    if let Ok(exe) = env::current_exe() {
        if let Some(parent) = exe.parent() {
            return parent.to_path_buf();
        }
    }
    PathBuf::from(".")
}

fn resolve_windows_launch(ctx: &ClientContext) -> Result<(String, Vec<String>), BridgeError> {
    if let Some(win_exe) = ctx
        .meta
        .as_ref()
        .and_then(|m| m.win_daemon_exe.as_ref())
        .filter(|s| !s.trim().is_empty())
    {
        return Ok((win_exe.clone(), vec!["daemon".into(), "run".into()]));
    }
    if cfg!(windows) {
        let exe = env::current_exe().map_err(|e| {
            BridgeError::new(ErrorCode::INTERNAL, format!("Cannot locate current executable: {e}"))
        })?;
        return Ok((
            exe.to_string_lossy().to_string(),
            vec!["daemon".into(), "run".into()],
        ));
    }
    if let (Some(win_node), Some(win_entry)) = (
        ctx.meta.as_ref().and_then(|m| m.win_node_bin.as_ref()),
        ctx.meta.as_ref().and_then(|m| m.win_daemon_entry.as_ref()),
    ) {
        return Ok((win_node.clone(), vec![win_entry.clone()]));
    }
    // WSL fallback without client.json: infer <targetDir>/bin/cdpdeck.exe beside config.json
    let target_dir = resolve_windows_target_dir(ctx);
    let candidate = target_dir.join("bin").join("cdpdeck.exe");
    if candidate.exists() {
        let win_exe = path_to_windows_string(&candidate)?;
        return Ok((win_exe, vec!["daemon".into(), "run".into()]));
    }
    Err(BridgeError::new(
        ErrorCode::INTERNAL,
        "Could not resolve Windows CDPDeck executable for service registration.",
    ))
}

fn query_windows_run_entry(svc_name: &str) -> Result<Option<String>, BridgeError> {
    let script = r#"
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$path = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
if (Test-Path $path) {
  $p = Get-ItemProperty -Path $path -Name $env:CDPDECK_SVC_NAME -ErrorAction SilentlyContinue
  if ($null -ne $p) {
    $v = $p.($env:CDPDECK_SVC_NAME)
    if ($null -ne $v) { [Console]::Out.Write([string]$v) }
  }
}
"#;
    let out = run_powershell(script, &[("CDPDECK_SVC_NAME", svc_name)])?;
    if out.is_empty() {
        Ok(None)
    } else {
        Ok(Some(out))
    }
}

fn attach_legacy_hub_fields(val: &mut Value, st: &Value) {
    if st.get("legacyHub").and_then(|v| v.as_bool()) == Some(true) {
        if let Some(obj) = val.as_object_mut() {
            obj.insert("legacyHub".into(), json!(true));
            if let Some(note) = st.get("note") {
                obj.insert("note".into(), note.clone());
            }
        }
    }
}

fn run_windows_service(
    action: &str,
    config_override: Option<&Path>,
    ctx: &ClientContext,
    keep_running: bool,
) -> Result<Value, BridgeError> {
    let name = service_name_for_port(ctx.cfg.port);
    let target_dir = resolve_windows_target_dir(ctx);
    let launcher_local = target_dir.join("cdpdeck-service.vbs");
    let launcher_win = path_to_windows_string(&launcher_local)?;
    let reg_cmd = format!("wscript.exe //B //NoLogo \"{launcher_win}\"");
    let backend = "windows-hkcu-run";

    match action {
        "install" => {
            let (exe_win, args) = resolve_windows_launch(ctx)?;
            let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
            let vbs = render_windows_vbs(&exe_win, &arg_refs);
            if let Some(parent) = launcher_local.parent() {
                fs::create_dir_all(parent).map_err(|e| {
                    BridgeError::new(ErrorCode::INTERNAL, format!("Failed creating service dir: {e}"))
                })?;
            }
            fs::write(&launcher_local, vbs.as_bytes()).map_err(|e| {
                BridgeError::new(
                    ErrorCode::INTERNAL,
                    format!("Failed writing {}: {e}", launcher_local.display()),
                )
            })?;

            let script = r#"
$ErrorActionPreference = 'Stop'
$path = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
if (-not (Test-Path $path)) { New-Item -Path $path -Force | Out-Null }
Set-ItemProperty -Path $path -Name $env:CDPDECK_SVC_NAME -Value $env:CDPDECK_SVC_CMD -Type String
"#;
            run_powershell(
                script,
                &[("CDPDECK_SVC_NAME", &name), ("CDPDECK_SVC_CMD", &reg_cmd)],
            )?;

            ensure_daemon_running(ctx, 5000)?;
            let st = run_daemon_command(Some("status"), config_override, ctx)?;
            let mut out = json!({
                "ok": true,
                "installed": true,
                "backend": backend,
                "name": name,
                "launcherPath": launcher_win,
                "command": reg_cmd,
                "running": st.get("running").and_then(|v| v.as_bool()).unwrap_or(true),
                "pid": st.get("pid").cloned().unwrap_or(Value::Null),
                "version": st.get("version").cloned().unwrap_or(Value::Null),
                "extensionConnected": st.get("extensionConnected").and_then(|v| v.as_bool()).unwrap_or(false),
                "host": ctx.cfg.host,
                "port": ctx.cfg.port
            });
            attach_legacy_hub_fields(&mut out, &st);
            Ok(out)
        }
        "uninstall" => {
            let script = r#"
$ErrorActionPreference = 'Stop'
$path = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
if (Test-Path $path) {
  $p = Get-ItemProperty -Path $path -ErrorAction SilentlyContinue
  if ($null -ne $p -and ($p.PSObject.Properties.Name -contains $env:CDPDECK_SVC_NAME)) {
    Remove-ItemProperty -Path $path -Name $env:CDPDECK_SVC_NAME -ErrorAction Stop
  }
}
"#;
            run_powershell(script, &[("CDPDECK_SVC_NAME", &name)])?;
            if launcher_local.exists() {
                let _ = fs::remove_file(&launcher_local);
            }
            let stopped = if keep_running {
                false
            } else {
                let _ = run_daemon_command(Some("stop"), config_override, ctx)?;
                true
            };
            Ok(json!({
                "ok": true,
                "installed": false,
                "backend": backend,
                "name": name,
                "launcherPath": launcher_win,
                "stopped": stopped
            }))
        }
        "status" => {
            let reg_val = query_windows_run_entry(&name)?;
            let launcher_exists = launcher_local.exists();
            let installed = reg_val.is_some() && launcher_exists;
            let st = run_daemon_command(Some("status"), config_override, ctx)?;
            let mut out = json!({
                "ok": true,
                "installed": installed,
                "backend": backend,
                "name": name,
                "launcherPath": launcher_win,
                "launcherExists": launcher_exists,
                "registryValue": reg_val,
                "running": st.get("running").and_then(|v| v.as_bool()).unwrap_or(false),
                "pid": st.get("pid").cloned().unwrap_or(Value::Null),
                "version": st.get("version").cloned().unwrap_or(Value::Null),
                "extensionConnected": st.get("extensionConnected").and_then(|v| v.as_bool()).unwrap_or(false),
                "host": ctx.cfg.host,
                "port": ctx.cfg.port
            });
            attach_legacy_hub_fields(&mut out, &st);
            Ok(out)
        }
        _ => Err(BridgeError::new(
            ErrorCode::INVALID_PARAMS,
            format!("Unknown service subcommand '{action}'. Use install|uninstall|status."),
        )),
    }
}

#[cfg(target_os = "macos")]
fn run_macos_service(
    action: &str,
    config_override: Option<&Path>,
    ctx: &ClientContext,
    keep_running: bool,
) -> Result<Value, BridgeError> {
    let label = if ctx.cfg.port == 19222 {
        "com.cdpdeck.daemon".to_string()
    } else {
        format!("com.cdpdeck.daemon.{}", ctx.cfg.port)
    };
    let home = env::var("HOME").map_err(|_| BridgeError::new(ErrorCode::INTERNAL, "HOME is not set."))?;
    let plist_path = PathBuf::from(&home)
        .join("Library")
        .join("LaunchAgents")
        .join(format!("{label}.plist"));
    let log_path = ctx.cfg.log_dir.join("service.log");
    let uid = unsafe { libc::getuid() };
    let domain_target = format!("gui/{uid}");
    let svc_target = format!("{domain_target}/{label}");
    let backend = "macos-launchd";

    match action {
        "install" => {
            let exe = env::current_exe().map_err(|e| {
                BridgeError::new(ErrorCode::INTERNAL, format!("Cannot locate current executable: {e}"))
            })?;
            let exe_str = exe.to_string_lossy().to_string();
            let cfg_str = ctx.cfg.config_path.to_string_lossy().to_string();
            let plist = render_launchd_plist(
                &label,
                &[&exe_str, "daemon", "run"],
                Some(&cfg_str),
                &log_path.to_string_lossy(),
            );
            if let Some(parent) = plist_path.parent() {
                fs::create_dir_all(parent).map_err(|e| {
                    BridgeError::new(ErrorCode::INTERNAL, format!("Failed creating LaunchAgents dir: {e}"))
                })?;
            }
            let _ = fs::create_dir_all(&ctx.cfg.log_dir);
            fs::write(&plist_path, plist.as_bytes()).map_err(|e| {
                BridgeError::new(ErrorCode::INTERNAL, format!("Failed writing plist: {e}"))
            })?;
            let _ = Command::new("launchctl")
                .args(["bootout", &svc_target])
                .status();
            let boot = Command::new("launchctl")
                .args(["bootstrap", &domain_target, &plist_path.to_string_lossy()])
                .output()
                .map_err(|e| BridgeError::new(ErrorCode::INTERNAL, format!("launchctl failed: {e}")))?;
            if !boot.status.success() {
                let err = String::from_utf8_lossy(&boot.stderr).trim().to_string();
                return Err(BridgeError::new(
                    ErrorCode::INTERNAL,
                    format!("launchctl bootstrap failed: {err}"),
                ));
            }
            let _ = ensure_daemon_running(ctx, 5000);
            let st = run_daemon_command(Some("status"), config_override, ctx)?;
            Ok(json!({
                "ok": true,
                "installed": true,
                "backend": backend,
                "name": label,
                "unitPath": plist_path.to_string_lossy(),
                "running": st.get("running").and_then(|v| v.as_bool()).unwrap_or(false),
                "pid": st.get("pid").cloned().unwrap_or(Value::Null),
                "host": ctx.cfg.host,
                "port": ctx.cfg.port
            }))
        }
        "uninstall" => {
            let _ = Command::new("launchctl")
                .args(["bootout", &svc_target])
                .status();
            if plist_path.exists() {
                let _ = fs::remove_file(&plist_path);
            }
            let stopped = if keep_running {
                false
            } else {
                let _ = run_daemon_command(Some("stop"), config_override, ctx)?;
                true
            };
            Ok(json!({
                "ok": true,
                "installed": false,
                "backend": backend,
                "name": label,
                "unitPath": plist_path.to_string_lossy(),
                "stopped": stopped
            }))
        }
        "status" => {
            let exists = plist_path.exists();
            let loaded = Command::new("launchctl")
                .args(["print", &svc_target])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            let st = run_daemon_command(Some("status"), config_override, ctx)?;
            Ok(json!({
                "ok": true,
                "installed": exists && loaded,
                "backend": backend,
                "name": label,
                "unitPath": plist_path.to_string_lossy(),
                "loaded": loaded,
                "running": st.get("running").and_then(|v| v.as_bool()).unwrap_or(false),
                "pid": st.get("pid").cloned().unwrap_or(Value::Null),
                "host": ctx.cfg.host,
                "port": ctx.cfg.port
            }))
        }
        _ => Err(BridgeError::new(
            ErrorCode::INVALID_PARAMS,
            format!("Unknown service subcommand '{action}'. Use install|uninstall|status."),
        )),
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
fn run_linux_service(
    action: &str,
    config_override: Option<&Path>,
    ctx: &ClientContext,
    keep_running: bool,
) -> Result<Value, BridgeError> {
    let unit_name = if ctx.cfg.port == 19222 {
        "cdpdeck.service".to_string()
    } else {
        format!("cdpdeck-{}.service", ctx.cfg.port)
    };
    let home = env::var("HOME").map_err(|_| BridgeError::new(ErrorCode::INTERNAL, "HOME is not set."))?;
    let unit_path = PathBuf::from(&home)
        .join(".config")
        .join("systemd")
        .join("user")
        .join(&unit_name);
    let backend = "linux-systemd-user";

    match action {
        "install" => {
            let exe = env::current_exe().map_err(|e| {
                BridgeError::new(ErrorCode::INTERNAL, format!("Cannot locate current executable: {e}"))
            })?;
            let exe_str = exe.to_string_lossy().to_string();
            let cfg_str = ctx.cfg.config_path.to_string_lossy().to_string();
            let unit = render_systemd_unit(&[&exe_str, "daemon", "run"], Some(&cfg_str));
            if let Some(parent) = unit_path.parent() {
                fs::create_dir_all(parent).map_err(|e| {
                    BridgeError::new(ErrorCode::INTERNAL, format!("Failed creating systemd user dir: {e}"))
                })?;
            }
            fs::write(&unit_path, unit.as_bytes()).map_err(|e| {
                BridgeError::new(ErrorCode::INTERNAL, format!("Failed writing unit file: {e}"))
            })?;
            let reload = Command::new("systemctl")
                .args(["--user", "daemon-reload"])
                .output()
                .map_err(|e| BridgeError::new(ErrorCode::INTERNAL, format!("systemctl failed: {e}")))?;
            if !reload.status.success() {
                let err = String::from_utf8_lossy(&reload.stderr).trim().to_string();
                return Err(BridgeError::new(
                    ErrorCode::INTERNAL,
                    format!("systemctl --user daemon-reload failed: {err}"),
                ));
            }
            let enable = Command::new("systemctl")
                .args(["--user", "enable", "--now", &unit_name])
                .output()
                .map_err(|e| BridgeError::new(ErrorCode::INTERNAL, format!("systemctl failed: {e}")))?;
            if !enable.status.success() {
                let err = String::from_utf8_lossy(&enable.stderr).trim().to_string();
                return Err(BridgeError::new(
                    ErrorCode::INTERNAL,
                    format!("systemctl --user enable --now failed: {err}"),
                ));
            }
            let _ = ensure_daemon_running(ctx, 5000);
            let st = run_daemon_command(Some("status"), config_override, ctx)?;
            Ok(json!({
                "ok": true,
                "installed": true,
                "backend": backend,
                "name": unit_name,
                "unitPath": unit_path.to_string_lossy(),
                "running": st.get("running").and_then(|v| v.as_bool()).unwrap_or(false),
                "pid": st.get("pid").cloned().unwrap_or(Value::Null),
                "host": ctx.cfg.host,
                "port": ctx.cfg.port
            }))
        }
        "uninstall" => {
            let _ = Command::new("systemctl")
                .args(["--user", "disable", "--now", &unit_name])
                .status();
            if unit_path.exists() {
                let _ = fs::remove_file(&unit_path);
            }
            let _ = Command::new("systemctl")
                .args(["--user", "daemon-reload"])
                .status();
            let stopped = if keep_running {
                false
            } else {
                let _ = run_daemon_command(Some("stop"), config_override, ctx)?;
                true
            };
            Ok(json!({
                "ok": true,
                "installed": false,
                "backend": backend,
                "name": unit_name,
                "unitPath": unit_path.to_string_lossy(),
                "stopped": stopped
            }))
        }
        "status" => {
            let exists = unit_path.exists();
            let enabled = Command::new("systemctl")
                .args(["--user", "is-enabled", &unit_name])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            let st = run_daemon_command(Some("status"), config_override, ctx)?;
            Ok(json!({
                "ok": true,
                "installed": exists && enabled,
                "backend": backend,
                "name": unit_name,
                "unitPath": unit_path.to_string_lossy(),
                "enabled": enabled,
                "running": st.get("running").and_then(|v| v.as_bool()).unwrap_or(false),
                "pid": st.get("pid").cloned().unwrap_or(Value::Null),
                "host": ctx.cfg.host,
                "port": ctx.cfg.port
            }))
        }
        _ => Err(BridgeError::new(
            ErrorCode::INVALID_PARAMS,
            format!("Unknown service subcommand '{action}'. Use install|uninstall|status."),
        )),
    }
}

pub fn run_service_command(
    subcmd: Option<&str>,
    config_override: Option<&Path>,
    ctx: &ClientContext,
    keep_running: bool,
) -> Result<Value, BridgeError> {
    let action = subcmd.unwrap_or("status");
    if cfg!(windows) || ctx.is_wsl_to_windows {
        return run_windows_service(action, config_override, ctx, keep_running);
    }
    #[cfg(target_os = "macos")]
    {
        return run_macos_service(action, config_override, ctx, keep_running);
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        return run_linux_service(action, config_override, ctx, keep_running);
    }
    #[allow(unreachable_code)]
    Err(BridgeError::new(
        ErrorCode::INTERNAL,
        "Unsupported platform for service management.",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_wslenv_without_duplicates() {
        assert_eq!(build_wslenv(None, &["CDPDECK_A"]), "CDPDECK_A");
        assert_eq!(
            build_wslenv(Some("FOO/u:BAR"), &["BAR", "CDPDECK_SVC_NAME", "CDPDECK_SVC_CMD"]),
            "FOO/u:BAR:CDPDECK_SVC_NAME:CDPDECK_SVC_CMD"
        );
    }

    #[test]
    fn names_services_per_port() {
        assert_eq!(service_name_for_port(19222), "CDPDeckDaemon");
        assert_eq!(service_name_for_port(19333), "CDPDeckDaemon-19333");
    }

    #[test]
    fn renders_vbs_systemd_and_launchd_safely() {
        let vbs = render_windows_vbs("C:\\Users\\XMLS\\cdpdeck\\bin\\cdpdeck.exe", &["daemon", "run"]);
        assert!(vbs.contains("CreateObject(\"WScript.Shell\")"));
        assert!(vbs.contains("\"\"\"C:\\Users\\XMLS\\cdpdeck\\bin\\cdpdeck.exe\"\" daemon run\", 0, False"));

        let unit = render_systemd_unit(
            &["/home/user/.local/bin/cdpdeck", "daemon", "run"],
            Some("/home/user/cdpdeck/server/config.json"),
        );
        assert!(unit.contains("ExecStart=/home/user/.local/bin/cdpdeck daemon run"));
        assert!(unit.contains("Environment=CDPDECK_CONFIG=/home/user/cdpdeck/server/config.json"));
        assert!(unit.contains("Restart=on-failure"));

        let plist = render_launchd_plist(
            "com.cdpdeck.daemon",
            &["/Users/u/.local/bin/cdpdeck", "daemon", "run"],
            Some("/Users/u/cdpdeck/server/config.json"),
            "/Users/u/cdpdeck/logs/service.log",
        );
        assert!(plist.contains("<string>com.cdpdeck.daemon</string>"));
        assert!(plist.contains("<key>RunAtLoad</key>"));
        assert!(plist.contains("<key>CDPDECK_CONFIG</key>"));
    }
}
