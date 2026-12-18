// CDPDeck v2 — User-level Daemon Service Management (Windows HKCU Run / macOS launchd / Linux systemd --user)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { BridgeError, ERROR_CODES } from "./errors.mjs";

export function buildWslEnv(existing, vars) {
  const parts = String(existing || "")
    .split(":")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const v of vars) {
    if (!parts.some((p) => p.split("/")[0] === v)) {
      parts.push(v);
    }
  }
  return parts.join(":");
}

export function serviceNameForPort(port) {
  return Number(port) === 19222 ? "CDPDeckDaemon" : `CDPDeckDaemon-${port}`;
}

function quoteWinArg(arg) {
  const s = String(arg);
  if (s.length > 0 && !/[\s"]/.test(s)) return s;
  return `"${s.replace(/"/g, '""')}"`;
}

export function renderWindowsVbs(exePath, args) {
  const cmdParts = [`"${String(exePath).replace(/"/g, "")}"`, ...args.map(quoteWinArg)];
  const fullCmd = cmdParts.join(" ");
  const vbsEscaped = fullCmd.replace(/"/g, '""');
  return `Dim shell\r\nSet shell = CreateObject("WScript.Shell")\r\nshell.Run "${vbsEscaped}", 0, False\r\n`;
}

function xmlEscape(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function renderLaunchdPlist(label, programArgs, configPath, logPath) {
  const argsXml = programArgs.map((a) => `    <string>${xmlEscape(a)}</string>`).join("\n");
  const envXml = configPath
    ? `  <key>EnvironmentVariables</key>\n  <dict>\n    <key>CDPDECK_CONFIG</key>\n    <string>${xmlEscape(configPath)}</string>\n  </dict>\n`
    : "";
  const logEsc = xmlEscape(logPath);
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n` +
    `<plist version="1.0">\n` +
    `<dict>\n` +
    `  <key>Label</key>\n` +
    `  <string>${xmlEscape(label)}</string>\n` +
    `  <key>ProgramArguments</key>\n` +
    `  <array>\n` +
    `${argsXml}\n` +
    `  </array>\n` +
    `${envXml}` +
    `  <key>RunAtLoad</key>\n` +
    `  <true/>\n` +
    `  <key>KeepAlive</key>\n` +
    `  <dict>\n` +
    `    <key>SuccessfulExit</key>\n` +
    `    <false/>\n` +
    `  </dict>\n` +
    `  <key>StandardOutPath</key>\n` +
    `  <string>${logEsc}</string>\n` +
    `  <key>StandardErrorPath</key>\n` +
    `  <string>${logEsc}</string>\n` +
    `</dict>\n` +
    `</plist>\n`
  );
}

function quoteSystemdArg(arg) {
  const s = String(arg);
  if (s.length > 0 && !/[\s"\\]/.test(s)) return s;
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function renderSystemdUnit(execArgs, configPath) {
  const execStart = execArgs.map(quoteSystemdArg).join(" ");
  const envLine = configPath ? `Environment=${quoteSystemdArg(`CDPDECK_CONFIG=${configPath}`)}\n` : "";
  return (
    `[Unit]\n` +
    `Description=CDPDeck Browser Bridge Daemon\n` +
    `After=network-online.target\n\n` +
    `[Service]\n` +
    `Type=simple\n` +
    `ExecStart=${execStart}\n` +
    `${envLine}` +
    `Restart=on-failure\n` +
    `RestartSec=2\n\n` +
    `[Install]\n` +
    `WantedBy=default.target\n`
  );
}

function findPowerShell() {
  const wslPs = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
  return fs.existsSync(wslPs) ? wslPs : "powershell.exe";
}

function runPowerShell(script, envVars = {}) {
  const varNames = Object.keys(envVars);
  const env = { ...process.env, ...envVars };
  if (process.platform === "linux" && varNames.length > 0) {
    env.WSLENV = buildWslEnv(process.env.WSLENV, varNames);
  }
  const res = spawnSync(findPowerShell(), ["-NoProfile", "-Command", script], {
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  });
  if (res.error) {
    throw new BridgeError(ERROR_CODES.INTERNAL, `Failed running powershell.exe: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new BridgeError(ERROR_CODES.INTERNAL, `Windows registry command failed: ${(res.stderr || "").trim()}`);
  }
  return (res.stdout || "").trim();
}

function pathToWindowsString(p) {
  if (process.platform === "win32") return path.resolve(p);
  try {
    const out = execFileSync("wslpath", ["-w", p], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (out) return out;
  } catch {
    // fallback below
  }
  const m = /^\/mnt\/([a-zA-Z])\/(.*)$/.exec(p);
  if (m) return `${m[1].toUpperCase()}:\\${m[2].replace(/\//g, "\\")}`;
  throw new BridgeError(ERROR_CODES.INTERNAL, `Cannot map path "${p}" to a Windows path.`);
}

function resolveWindowsTargetDir(ctx) {
  const cfgPath = ctx.cfg?.configPath;
  if (cfgPath) {
    const parent = path.dirname(cfgPath);
    if (path.basename(parent) === "server") {
      return path.dirname(parent);
    }
    return parent;
  }
  return path.resolve(".");
}

function resolveWindowsLaunch(ctx) {
  if (ctx.meta?.winDaemonExe) {
    return { exe: ctx.meta.winDaemonExe, args: ["daemon", "run"] };
  }
  if (ctx.meta?.winNodeBin && ctx.meta?.winDaemonEntry) {
    return { exe: ctx.meta.winNodeBin, args: [ctx.meta.winDaemonEntry] };
  }
  if (process.platform === "win32") {
    return { exe: process.execPath, args: [ctx.daemonEntry] };
  }
  const targetDir = resolveWindowsTargetDir(ctx);
  const exeCandidate = path.join(targetDir, "bin", "cdpdeck.exe");
  if (fs.existsSync(exeCandidate)) {
    return { exe: pathToWindowsString(exeCandidate), args: ["daemon", "run"] };
  }
  return { exe: "node.exe", args: [pathToWindowsString(path.join(targetDir, "server", "daemon.mjs"))] };
}

async function runWindowsService(action, ctx, { keepRunning, ensureDaemonRunning, runDaemonCommand }) {
  const name = serviceNameForPort(ctx.cfg.port);
  const targetDir = resolveWindowsTargetDir(ctx);
  const launcherLocal = path.join(targetDir, "cdpdeck-service.vbs");
  const launcherWin = pathToWindowsString(launcherLocal);
  const regCmd = `wscript.exe //B //NoLogo "${launcherWin}"`;
  const backend = "windows-hkcu-run";

  if (action === "install") {
    const { exe, args } = resolveWindowsLaunch(ctx);
    const vbs = renderWindowsVbs(exe, args);
    fs.mkdirSync(path.dirname(launcherLocal), { recursive: true });
    fs.writeFileSync(launcherLocal, vbs, "utf8");
    const script = `
$ErrorActionPreference = 'Stop'
$path = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
if (-not (Test-Path $path)) { New-Item -Path $path -Force | Out-Null }
Set-ItemProperty -Path $path -Name $env:CDPDECK_SVC_NAME -Value $env:CDPDECK_SVC_CMD -Type String
`;
    runPowerShell(script, { CDPDECK_SVC_NAME: name, CDPDECK_SVC_CMD: regCmd });
    await ensureDaemonRunning(ctx, { waitMs: 5000 });
    const st = await runDaemonCommand("status", ctx);
    return {
      ok: true,
      installed: true,
      backend,
      name,
      launcherPath: launcherWin,
      command: regCmd,
      running: Boolean(st.running ?? true),
      pid: st.pid ?? null,
      version: st.version ?? null,
      extensionConnected: Boolean(st.extensionConnected),
      host: ctx.cfg.host,
      port: ctx.cfg.port
    };
  }

  if (action === "uninstall") {
    const script = `
$ErrorActionPreference = 'Stop'
$path = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
if (Test-Path $path) {
  $p = Get-ItemProperty -Path $path -ErrorAction SilentlyContinue
  if ($null -ne $p -and ($p.PSObject.Properties.Name -contains $env:CDPDECK_SVC_NAME)) {
    Remove-ItemProperty -Path $path -Name $env:CDPDECK_SVC_NAME -ErrorAction Stop
  }
}
`;
    runPowerShell(script, { CDPDECK_SVC_NAME: name });
    fs.rmSync(launcherLocal, { force: true });
    let stopped = false;
    if (!keepRunning) {
      await runDaemonCommand("stop", ctx);
      stopped = true;
    }
    return { ok: true, installed: false, backend, name, launcherPath: launcherWin, stopped };
  }

  if (action === "status") {
    const script = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$path = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
if (Test-Path $path) {
  $p = Get-ItemProperty -Path $path -Name $env:CDPDECK_SVC_NAME -ErrorAction SilentlyContinue
  if ($null -ne $p) {
    $v = $p.($env:CDPDECK_SVC_NAME)
    if ($null -ne $v) { [Console]::Out.Write([string]$v) }
  }
}
`;
    const regVal = runPowerShell(script, { CDPDECK_SVC_NAME: name }) || null;
    const launcherExists = fs.existsSync(launcherLocal);
    const st = await runDaemonCommand("status", ctx);
    return {
      ok: true,
      installed: Boolean(regVal) && launcherExists,
      backend,
      name,
      launcherPath: launcherWin,
      launcherExists,
      registryValue: regVal,
      running: Boolean(st.running),
      pid: st.pid ?? null,
      version: st.version ?? null,
      extensionConnected: Boolean(st.extensionConnected),
      host: ctx.cfg.host,
      port: ctx.cfg.port
    };
  }

  throw new BridgeError(ERROR_CODES.INVALID_PARAMS, `Unknown service subcommand '${action}'. Use install|uninstall|status.`);
}

async function runMacosService(action, ctx, { keepRunning, ensureDaemonRunning, runDaemonCommand }) {
  const label = Number(ctx.cfg.port) === 19222 ? "com.cdpdeck.daemon" : `com.cdpdeck.daemon.${ctx.cfg.port}`;
  const plistPath = path.join(os.homedir(), "Library", "LaunchAgents", `${label}.plist`);
  const logPath = path.join(ctx.cfg.logDir, "service.log");
  const uid = process.getuid();
  const domainTarget = `gui/${uid}`;
  const svcTarget = `${domainTarget}/${label}`;
  const backend = "macos-launchd";

  if (action === "install") {
    const plist = renderLaunchdPlist(label, [process.execPath, ctx.daemonEntry], ctx.cfg.configPath, logPath);
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });
    fs.mkdirSync(ctx.cfg.logDir, { recursive: true });
    fs.writeFileSync(plistPath, plist, "utf8");
    spawnSync("launchctl", ["bootout", svcTarget], { stdio: "ignore" });
    const boot = spawnSync("launchctl", ["bootstrap", domainTarget, plistPath], { encoding: "utf8" });
    if (boot.status !== 0) {
      throw new BridgeError(ERROR_CODES.INTERNAL, `launchctl bootstrap failed: ${(boot.stderr || "").trim()}`);
    }
    try {
      await ensureDaemonRunning(ctx, { waitMs: 5000 });
    } catch {
      // ignore if launchd still starting
    }
    const st = await runDaemonCommand("status", ctx);
    return {
      ok: true,
      installed: true,
      backend,
      name: label,
      unitPath: plistPath,
      running: Boolean(st.running),
      pid: st.pid ?? null,
      host: ctx.cfg.host,
      port: ctx.cfg.port
    };
  }

  if (action === "uninstall") {
    spawnSync("launchctl", ["bootout", svcTarget], { stdio: "ignore" });
    fs.rmSync(plistPath, { force: true });
    let stopped = false;
    if (!keepRunning) {
      await runDaemonCommand("stop", ctx);
      stopped = true;
    }
    return { ok: true, installed: false, backend, name: label, unitPath: plistPath, stopped };
  }

  if (action === "status") {
    const loaded = spawnSync("launchctl", ["print", svcTarget], { stdio: "ignore" }).status === 0;
    const st = await runDaemonCommand("status", ctx);
    return {
      ok: true,
      installed: fs.existsSync(plistPath) && loaded,
      backend,
      name: label,
      unitPath: plistPath,
      loaded,
      running: Boolean(st.running),
      pid: st.pid ?? null,
      host: ctx.cfg.host,
      port: ctx.cfg.port
    };
  }

  throw new BridgeError(ERROR_CODES.INVALID_PARAMS, `Unknown service subcommand '${action}'. Use install|uninstall|status.`);
}

async function runLinuxService(action, ctx, { keepRunning, ensureDaemonRunning, runDaemonCommand }) {
  const unitName = Number(ctx.cfg.port) === 19222 ? "cdpdeck.service" : `cdpdeck-${ctx.cfg.port}.service`;
  const unitPath = path.join(os.homedir(), ".config", "systemd", "user", unitName);
  const backend = "linux-systemd-user";

  if (action === "install") {
    const unit = renderSystemdUnit([process.execPath, ctx.daemonEntry], ctx.cfg.configPath);
    fs.mkdirSync(path.dirname(unitPath), { recursive: true });
    fs.writeFileSync(unitPath, unit, "utf8");
    const reload = spawnSync("systemctl", ["--user", "daemon-reload"], { encoding: "utf8" });
    if (reload.status !== 0) {
      throw new BridgeError(ERROR_CODES.INTERNAL, `systemctl --user daemon-reload failed: ${(reload.stderr || "").trim()}`);
    }
    const enable = spawnSync("systemctl", ["--user", "enable", "--now", unitName], { encoding: "utf8" });
    if (enable.status !== 0) {
      throw new BridgeError(ERROR_CODES.INTERNAL, `systemctl --user enable --now failed: ${(enable.stderr || "").trim()}`);
    }
    try {
      await ensureDaemonRunning(ctx, { waitMs: 5000 });
    } catch {
      // ignore
    }
    const st = await runDaemonCommand("status", ctx);
    return {
      ok: true,
      installed: true,
      backend,
      name: unitName,
      unitPath,
      running: Boolean(st.running),
      pid: st.pid ?? null,
      host: ctx.cfg.host,
      port: ctx.cfg.port
    };
  }

  if (action === "uninstall") {
    spawnSync("systemctl", ["--user", "disable", "--now", unitName], { stdio: "ignore" });
    fs.rmSync(unitPath, { force: true });
    spawnSync("systemctl", ["--user", "daemon-reload"], { stdio: "ignore" });
    let stopped = false;
    if (!keepRunning) {
      await runDaemonCommand("stop", ctx);
      stopped = true;
    }
    return { ok: true, installed: false, backend, name: unitName, unitPath, stopped };
  }

  if (action === "status") {
    const enabled = spawnSync("systemctl", ["--user", "is-enabled", unitName], { stdio: "ignore" }).status === 0;
    const st = await runDaemonCommand("status", ctx);
    return {
      ok: true,
      installed: fs.existsSync(unitPath) && enabled,
      backend,
      name: unitName,
      unitPath,
      enabled,
      running: Boolean(st.running),
      pid: st.pid ?? null,
      host: ctx.cfg.host,
      port: ctx.cfg.port
    };
  }

  throw new BridgeError(ERROR_CODES.INVALID_PARAMS, `Unknown service subcommand '${action}'. Use install|uninstall|status.`);
}

export async function runServiceCommand(subcmd, ctx, helpers) {
  const action = subcmd || "status";
  if (process.platform === "win32" || ctx.isWslToWindows) {
    return await runWindowsService(action, ctx, helpers);
  }
  if (process.platform === "darwin") {
    return await runMacosService(action, ctx, helpers);
  }
  if (process.platform === "linux") {
    return await runLinuxService(action, ctx, helpers);
  }
  throw new BridgeError(ERROR_CODES.INTERNAL, `Unsupported platform '${process.platform}' for service management.`);
}
