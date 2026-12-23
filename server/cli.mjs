#!/usr/bin/env node
// CDPDeck v2 — Agent-First Thin CLI + Unified `cdpdeck mcp` Entry
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadServerConfig } from "./auth.mjs";
import { BridgeError, ERROR_CODES, isRetryableCode, toErrorPayload } from "./errors.mjs";
import {
  budgetFor,
  resolveBridgeMethod,
  validateExpectOrigin,
  validateToolArgs
} from "./protocol.mjs";
import { checkHubHealth, connectOneShotPeer } from "./peer-client.mjs";
import { runMcpServer } from "./index.mjs";
import { buildWslEnv, runServiceCommand } from "./service.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REF_RE = /^@?(g\d+e\d+)$/;
const INVALID_INPUT_CODES = new Set([
  ERROR_CODES.INVALID_PARAMS,
  ERROR_CODES.URL_BLOCKED,
  ERROR_CODES.ORIGIN_MISMATCH
]);

export function resolveTargetArg(rawTarget) {
  const s = String(rawTarget || "").trim();
  if (!s) {
    throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "Target ref or CSS selector must be non-empty.");
  }
  const m = REF_RE.exec(s);
  if (m) return { ref: m[1] };
  return { selector: s };
}

export function stripSingleTrailingNewline(str) {
  if (str.endsWith("\r\n")) return str.slice(0, -2);
  if (str.endsWith("\n")) return str.slice(0, -1);
  return str;
}

export function getExitCodeForError(err) {
  const payload = toErrorPayload(err);
  if (INVALID_INPUT_CODES.has(payload.code)) return 2;
  if (payload.retryable || isRetryableCode(payload.code)) return 3;
  return 1;
}

export function normalizeUploadPathsForTarget(files, { isWslToWindows = false } = {}) {
  if (!Array.isArray(files) || files.length === 0) {
    throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "upload requires at least one file path.");
  }
  return files.map((raw) => {
    const s = String(raw || "").trim();
    if (!s) {
      throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "File path must be a non-empty string.");
    }
    if (!isWslToWindows) {
      return path.isAbsolute(s) ? s : path.resolve(s);
    }
    // Keep Windows absolute paths as-is
    if (/^[A-Za-z]:[\\/]/.test(s)) {
      return s;
    }
    // Convert /mnt/<drive>/... to <DRIVE>:\...
    const mntMatch = /^\/mnt\/([a-zA-Z])\/(.*)$/.exec(s);
    if (mntMatch) {
      const drive = mntMatch[1].toUpperCase();
      const rest = mntMatch[2].replace(/\//g, "\\");
      return `${drive}:\\${rest}`;
    }
    const resolved = path.isAbsolute(s) ? s : path.resolve(s);
    const resolvedMnt = /^\/mnt\/([a-zA-Z])\/(.*)$/.exec(resolved);
    if (resolvedMnt) {
      const drive = resolvedMnt[1].toUpperCase();
      const rest = resolvedMnt[2].replace(/\//g, "\\");
      return `${drive}:\\${rest}`;
    }
    throw new BridgeError(
      ERROR_CODES.INVALID_PARAMS,
      `WSL-internal path "${resolved}" cannot be passed to Windows Chrome (UNC paths are blocked). Place the file on a Windows drive (e.g. /mnt/c/...) first.`
    );
  });
}

export function formatSnapshotText(snap) {
  const lines = [];
  const title = snap?.title || "(untitled)";
  const url = snap?.url || "";
  lines.push(`# ${title}${url ? ` — ${url}` : ""} (tabId=${snap?.tabId ?? "?"}, gen=${snap?.generation ?? "?"})`);
  const elements = Array.isArray(snap?.elements) ? snap.elements : [];
  for (const el of elements) {
    const roleOrTag = [el.role || el.tag || "el", el.type ? `:${el.type}` : ""].join("");
    const parts = [`[${el.ref}]`, roleOrTag];
    if (el.label) parts.push(JSON.stringify(el.label));
    if (el.value !== undefined && el.value !== "") parts.push(`val=${JSON.stringify(el.value)}`);
    if (el.href) parts.push(`href=${el.href}`);
    if (el.hidden) parts.push("(hidden)");
    if (el.accept) parts.push(`accept=${el.accept}`);
    if (el.multiple) parts.push("multiple");
    lines.push(parts.join(" "));
  }
  if (snap?.hasMore) {
    const nextOffset = (snap.offset || 0) + (snap.elementCount || elements.length);
    lines.push(`... hasMore=true totalElements=${snap.totalElements ?? "?"} (next --offset ${nextOffset})`);
  }
  if (snap?.textPreview) {
    lines.push("", "--- textPreview ---", snap.textPreview);
  }
  return lines.join("\n");
}

function getDefaultClientConfigPath() {
  return path.join(os.homedir(), ".config", "cdpdeck", "client.json");
}

function readClientMeta() {
  const clientPath = process.env.CDPDECK_CLIENT_CONFIG || getDefaultClientConfigPath();
  if (fs.existsSync(clientPath)) {
    try {
      return { clientPath, meta: JSON.parse(fs.readFileSync(clientPath, "utf8")) };
    } catch {
      return { clientPath, meta: null };
    }
  }
  return { clientPath, meta: null };
}

function resolveClientContext({ configOverride } = {}) {
  const { meta } = readClientMeta();
  let configPath = configOverride || process.env.CDPDECK_CONFIG || "";
  if (!configPath && meta?.configPath && fs.existsSync(meta.configPath)) {
    configPath = meta.configPath;
  }
  if (!configPath && fs.existsSync(path.join(__dirname, "config.json"))) {
    configPath = path.join(__dirname, "config.json");
  }
  if (!configPath) {
    const fallbackHomeCfg = path.join(os.homedir(), "cdpdeck", "server", "config.json");
    if (fs.existsSync(fallbackHomeCfg)) {
      configPath = fallbackHomeCfg;
    }
  }

  if (configPath) {
    process.env.CDPDECK_CONFIG = configPath;
  }
  const cfg = loadServerConfig({ serverDir: __dirname });
  const daemonEntry = meta?.daemonEntry || path.join(__dirname, "daemon.mjs");
  const isWslToWindows =
    process.platform === "linux" &&
    ((meta?.platform === "wsl" && Boolean(meta?.winDaemonEntry)) ||
      (cfg.configPath && /^\/mnt\/[a-zA-Z]\//.test(cfg.configPath) && fs.existsSync("/mnt/c/Windows/System32/cmd.exe")));

  return {
    cfg,
    meta,
    daemonEntry,
    isWslToWindows
  };
}

function readPkgVersion() {
  for (const p of [path.resolve(__dirname, "..", "plugin.json"), path.resolve(__dirname, "..", "package.json")]) {
    try {
      if (fs.existsSync(p)) {
        const j = JSON.parse(fs.readFileSync(p, "utf8"));
        if (j?.version) return String(j.version);
      }
    } catch {
      // ignore
    }
  }
  return "0.4.0-dev";
}

function printHelp() {
  const text = `CDPDeck CLI v${readPkgVersion()}

Usage:
  cdpdeck <command> [args...] [options]

Global Options:
  -s, --session <id>       Conversation / session ID (or env CDPDECK_SESSION)
  --tab <tabId>            Target tabId (optional; defaults to last used in session)
  --config <path>          Override server config.json path
  --pretty                 Pretty-print JSON output
  -h, --help               Show this help
  -v, --version            Show version

Commands:
  daemon status|start|stop|restart
  service install|uninstall|status [--keep-running]
  mcp                      Run stdio MCP server (backed by shared Hub/Daemon)

  open <url> [--title T] [--active]
  tab list [--all]
  tab open [url] [--title T] [--active]
  tab attach [tabId] [--title T] [--url-contains S] [--title-contains S]
  tab close [--tab id]
  tab close-session

  goto <url>               Navigate owned tab (alias: navigate)
  wait [--text T] [--selector S] [--timeout 10000]

  snapshot [--max-elements 60] [--offset 0] [--text-limit 2000] [--format json|text] [--out FILE]
  screenshot [--out FILE] [--full-page] [--allow-activate]
  logs [--type all|console|network] [--level L] [--url-contains S] [--limit 20] [--clear]
  eval <expression>

  click <ref|selector>
  hover <ref|selector>
  press <key> [--modifiers ctrl,shift]
  select <ref|selector> (--value V | --label L)
  scroll <up|down|left|right> [--amount 600]
  type <ref|selector> [text] [--text T] [--stdin | --from-env VAR] [--expect-origin ORIGIN] [--clear] [--enter]
  fill <ref|selector> [text] ...     Alias for: type --clear ...
  upload <ref|selector> <file1> [file2...]

  record start [--format mp4|webm|gif|frames] [--max-width N] [--max-height N] [--quality N] [--every-nth-frame N] [--max-duration N] [--filename NAME]
  record status
  record stop

  monitor [open] [-s <sid>] [--tab <id>] [--focus]
  monitor status [-s <sid>]
  monitor close [-s <sid>]

KeyVault / Secret Pipe Example:
  cdpdeck type g1e5 -s sess-1 --stdin --clear --expect-origin https://example.com
`;
  process.stdout.write(text);
}

const VALUE_FLAGS = new Set([
  "s",
  "session",
  "tab",
  "config",
  "title",
  "session-title",
  "url-contains",
  "title-contains",
  "text",
  "selector",
  "ref",
  "timeout",
  "timeout-ms",
  "max-elements",
  "offset",
  "text-limit",
  "format",
  "out",
  "type",
  "level",
  "limit",
  "modifiers",
  "value",
  "label",
  "amount",
  "from-env",
  "expect-origin",
  "max-width",
  "max-height",
  "quality",
  "every-nth-frame",
  "max-duration",
  "max-duration-sec",
  "filename",
  "port"
]);

export function parseCliArgs(argv) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith("--") && a.length > 2) {
      const eq = a.indexOf("=");
      if (eq !== -1) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        if (VALUE_FLAGS.has(key) && i + 1 < argv.length) {
          flags[key] = argv[++i];
        } else {
          flags[key] = true;
        }
      }
    } else if (a.startsWith("-") && a.length > 1) {
      const eq = a.indexOf("=");
      if (eq !== -1) {
        flags[a.slice(1, eq)] = a.slice(eq + 1);
      } else if (a === "-s" && i + 1 < argv.length) {
        flags.s = argv[++i];
      } else {
        for (const ch of a.slice(1)) {
          flags[ch] = true;
        }
      }
    } else {
      positionals.push(a);
    }
  }
  return { flags, positionals };
}

function parseIntOpt(val, name) {
  if (val === undefined || val === true) {
    throw new BridgeError(ERROR_CODES.INVALID_PARAMS, `--${name} requires an integer value.`);
  }
  const n = Number(val);
  if (!Number.isInteger(n)) {
    throw new BridgeError(ERROR_CODES.INVALID_PARAMS, `--${name} must be an integer.`);
  }
  return n;
}

function resolveSessionId(flags) {
  const raw = flags.session ?? flags.s ?? process.env.CDPDECK_SESSION;
  if (typeof raw !== "string" || !raw.trim()) {
    throw new BridgeError(
      ERROR_CODES.INVALID_PARAMS,
      "Missing sessionId: pass -s/--session <id> or set CDPDECK_SESSION."
    );
  }
  return raw.trim();
}

function parseOptionalTabId(flags) {
  if (flags.tab === undefined) return undefined;
  return parseIntOpt(flags.tab, "tab");
}

function readAllStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on("data", (chunk) => chunks.push(chunk));
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", (err) => reject(err));
  });
}

function wslPowerShellExe() {
  const p = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
  return fs.existsSync(p) ? p : "powershell.exe";
}

function spawnDetachedDaemon(ctx) {
  if (ctx.isWslToWindows && ctx.meta?.winNodeBin && ctx.meta?.winDaemonEntry) {
    const psCmd =
      "Start-Process -WindowStyle Hidden -FilePath $env:CDPDECK_WIN_NODE -ArgumentList @($env:CDPDECK_WIN_DAEMON)";
    execFileSync(wslPowerShellExe(), ["-NoProfile", "-Command", psCmd], {
      env: {
        ...process.env,
        WSLENV: buildWslEnv(process.env.WSLENV, ["CDPDECK_WIN_NODE", "CDPDECK_WIN_DAEMON"]),
        CDPDECK_WIN_NODE: ctx.meta.winNodeBin,
        CDPDECK_WIN_DAEMON: ctx.meta.winDaemonEntry
      },
      stdio: ["ignore", "ignore", "pipe"]
    });
    return;
  }

  const childEnv = { ...process.env };
  if (ctx.cfg.configPath) childEnv.CDPDECK_CONFIG = ctx.cfg.configPath;
  const child = spawn(process.execPath, [ctx.daemonEntry], {
    detached: true,
    stdio: "ignore",
    env: childEnv
  });
  child.unref();
}

async function ensureDaemonRunning(ctx, { waitMs = 5000 } = {}) {
  const first = await checkHubHealth({ host: ctx.cfg.host, port: ctx.cfg.port, timeoutMs: 800 });
  if (first.ok) return;

  if (process.env.CDPDECK_NO_AUTO_START === "1") {
    throw new BridgeError(
      ERROR_CODES.PEER_NOT_READY,
      `CDPDeck daemon is not listening on ${ctx.cfg.host}:${ctx.cfg.port}.`
    );
  }

  spawnDetachedDaemon(ctx);
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
    const h = await checkHubHealth({ host: ctx.cfg.host, port: ctx.cfg.port, timeoutMs: 800 });
    if (h.ok) return;
  }
  throw new BridgeError(
    ERROR_CODES.TIMEOUT,
    `Timed out waiting for CDPDeck daemon on ${ctx.cfg.host}:${ctx.cfg.port}.`
  );
}

async function withPeerClient(ctx, fn) {
  await ensureDaemonRunning(ctx);
  const peer = await connectOneShotPeer({
    host: ctx.cfg.host,
    port: ctx.cfg.port,
    token: ctx.cfg.token,
    authTimeoutMs: ctx.cfg.authTimeoutMs
  });
  try {
    return await fn(peer);
  } finally {
    peer.close();
  }
}

async function runDaemonCommand(subcmd, ctx) {
  const action = subcmd || "status";
  if (action === "status") {
    const health = await checkHubHealth({ host: ctx.cfg.host, port: ctx.cfg.port, timeoutMs: 800 });
    if (!health.ok) {
      return { ok: true, running: false, host: ctx.cfg.host, port: ctx.cfg.port };
    }
    const peer = await connectOneShotPeer({
      host: ctx.cfg.host,
      port: ctx.cfg.port,
      token: ctx.cfg.token,
      authTimeoutMs: ctx.cfg.authTimeoutMs
    });
    try {
      return await peer.request("daemon_status", {}, { timeoutMs: 5000, deadline: Date.now() + 4000 });
    } catch (err) {
      if (err instanceof BridgeError && err.code === ERROR_CODES.INVALID_PARAMS) {
        return {
          ok: true,
          running: true,
          host: ctx.cfg.host,
          port: ctx.cfg.port,
          legacyHub: true,
          note: "Port is served by an older CDPDeck hub without daemon_status support."
        };
      }
      throw err;
    } finally {
      peer.close();
    }
  }

  if (action === "start") {
    await ensureDaemonRunning(ctx);
    return await runDaemonCommand("status", ctx);
  }

  if (action === "stop") {
    const health = await checkHubHealth({ host: ctx.cfg.host, port: ctx.cfg.port, timeoutMs: 800 });
    if (!health.ok) {
      return { ok: true, stopped: true, alreadyStopped: true };
    }
    const peer = await connectOneShotPeer({
      host: ctx.cfg.host,
      port: ctx.cfg.port,
      token: ctx.cfg.token,
      authTimeoutMs: ctx.cfg.authTimeoutMs
    });
    try {
      await peer.request("daemon_shutdown", {}, { timeoutMs: 5000, deadline: Date.now() + 4000 });
    } finally {
      peer.close();
    }
    const stopDeadline = Date.now() + 4000;
    while (Date.now() < stopDeadline) {
      const h = await checkHubHealth({ host: ctx.cfg.host, port: ctx.cfg.port, timeoutMs: 400 });
      if (!h.ok) {
        return { ok: true, stopped: true };
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    throw new BridgeError(ERROR_CODES.TIMEOUT, "Timed out waiting for CDPDeck daemon to stop.");
  }

  if (action === "restart") {
    await runDaemonCommand("stop", ctx);
    await ensureDaemonRunning(ctx);
    return await runDaemonCommand("status", ctx);
  }

  throw new BridgeError(ERROR_CODES.INVALID_PARAMS, `Unknown daemon subcommand '${action}'. Use start|stop|restart|status.`);
}

function writeOutFile(targetPath, data) {
  const absPath = path.resolve(String(targetPath));
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, data);
  return absPath;
}

async function runCli(argv) {
  const { flags, positionals } = parseCliArgs(argv);

  if (flags.version || flags.v) {
    process.stdout.write(readPkgVersion() + "\n");
    return 0;
  }
  if (flags.help || flags.h || positionals.length === 0) {
    printHelp();
    return 0;
  }

  const cmd = positionals[0];
  if (cmd === "mcp") {
    if (typeof flags.config === "string") process.env.CDPDECK_CONFIG = flags.config;
    await runMcpServer();
    return 0;
  }

  const ctx = resolveClientContext({
    configOverride: typeof flags.config === "string" ? flags.config : undefined
  });

  if (cmd === "daemon") {
    const res = await runDaemonCommand(positionals[1], ctx);
    process.stdout.write(JSON.stringify(res, null, flags.pretty ? 2 : 0) + "\n");
    return 0;
  }

  if (cmd === "service") {
    const res = await runServiceCommand(positionals[1], ctx, {
      keepRunning: Boolean(flags["keep-running"]),
      ensureDaemonRunning,
      runDaemonCommand
    });
    process.stdout.write(JSON.stringify(res, null, flags.pretty ? 2 : 0) + "\n");
    return 0;
  }

  if (cmd === "monitor") {
    const sub = positionals[1] || "open";
    const explicitSid =
      typeof flags.s === "string" && flags.s.trim()
        ? flags.s.trim()
        : typeof flags.session === "string" && flags.session.trim()
          ? flags.session.trim()
          : undefined;
    let method;
    let params = {};
    if (sub === "open") {
      method = "monitor_open";
      params = {
        focused: Boolean(flags.focus || flags.focused),
        ...(explicitSid ? { sessionId: explicitSid } : {}),
        ...(flags.tab !== undefined ? { tabId: parseIntOpt(flags.tab, "tab") } : {})
      };
    } else if (sub === "close") {
      method = "monitor_close";
      params = explicitSid ? { sessionId: explicitSid } : {};
    } else if (sub === "status") {
      method = "monitor_status";
      params = explicitSid ? { sessionId: explicitSid } : {};
    } else {
      throw new BridgeError(
        ERROR_CODES.INVALID_PARAMS,
        `Unknown monitor subcommand '${sub}'. Use 'open', 'status', or 'close'.`
      );
    }
    const res = await withPeerClient(ctx, (peer) =>
      peer.request(method, params, { timeoutMs: 15000, deadline: Date.now() + 10000 })
    );
    process.stdout.write(JSON.stringify(res, null, flags.pretty ? 2 : 0) + "\n");
    return 0;
  }

  // Browser tool commands
  let toolName;
  let toolArgs;
  const sessionId = resolveSessionId(flags);
  const tabId = parseOptionalTabId(flags);
  const baseArgs = { sessionId, ...(tabId !== undefined ? { tabId } : {}) };

  if (cmd === "open") {
    const url = positionals[1];
    toolName = "tab";
    toolArgs = {
      ...baseArgs,
      action: "open",
      ...(url ? { url } : {}),
      ...(typeof flags.title === "string" ? { sessionTitle: flags.title } : {}),
      ...(typeof flags["session-title"] === "string" ? { sessionTitle: flags["session-title"] } : {}),
      ...(flags.active ? { active: true } : {})
    };
  } else if (cmd === "tab") {
    const sub = positionals[1];
    const action = sub === "close-session" ? "close_session" : sub;
    toolName = "tab";
    toolArgs = { ...baseArgs, action };
    if (action === "open" && positionals[2]) toolArgs.url = positionals[2];
    if (action === "attach" && positionals[2] && tabId === undefined) {
      toolArgs.tabId = parseIntOpt(positionals[2], "tabId");
    }
    if (typeof flags.title === "string") toolArgs.sessionTitle = flags.title;
    if (typeof flags["session-title"] === "string") toolArgs.sessionTitle = flags["session-title"];
    if (flags.active) toolArgs.active = true;
    if (flags.all) toolArgs.all = true;
    if (typeof flags["url-contains"] === "string") toolArgs.urlContains = flags["url-contains"];
    if (typeof flags["title-contains"] === "string") toolArgs.titleContains = flags["title-contains"];
  } else if (cmd === "goto" || cmd === "navigate") {
    toolName = "navigate";
    toolArgs = { ...baseArgs, url: positionals[1] };
  } else if (cmd === "wait" || cmd === "wait_for") {
    toolName = "wait_for";
    toolArgs = {
      ...baseArgs,
      ...(typeof flags.text === "string" ? { text: flags.text } : positionals[1] ? { text: positionals[1] } : {}),
      ...(typeof flags.selector === "string" ? { selector: flags.selector } : {}),
      ...(flags.timeout !== undefined
        ? { timeoutMs: parseIntOpt(flags.timeout, "timeout") }
        : flags["timeout-ms"] !== undefined
          ? { timeoutMs: parseIntOpt(flags["timeout-ms"], "timeout-ms") }
          : {})
    };
  } else if (cmd === "snapshot") {
    toolName = "snapshot";
    toolArgs = {
      ...baseArgs,
      ...(flags["max-elements"] !== undefined ? { maxElements: parseIntOpt(flags["max-elements"], "max-elements") } : {}),
      ...(flags.offset !== undefined ? { offset: parseIntOpt(flags.offset, "offset") } : {}),
      ...(flags["text-limit"] !== undefined ? { textLimit: parseIntOpt(flags["text-limit"], "text-limit") } : {})
    };
  } else if (cmd === "screenshot") {
    toolName = "screenshot";
    toolArgs = {
      ...baseArgs,
      ...(flags["full-page"] ? { fullPage: true } : {}),
      ...(flags["allow-activate"] ? { allowActivate: true } : {})
    };
  } else if (cmd === "logs" || cmd === "get_logs") {
    toolName = "get_logs";
    toolArgs = {
      ...baseArgs,
      ...(typeof flags.type === "string" ? { type: flags.type } : {}),
      ...(typeof flags.level === "string" ? { level: flags.level } : {}),
      ...(typeof flags["url-contains"] === "string" ? { urlContains: flags["url-contains"] } : {}),
      ...(flags.limit !== undefined ? { limit: parseIntOpt(flags.limit, "limit") } : {}),
      ...(flags.clear ? { clear: true } : {})
    };
  } else if (cmd === "eval" || cmd === "evaluate") {
    toolName = "evaluate";
    toolArgs = { ...baseArgs, expression: positionals.slice(1).join(" ") };
  } else if (cmd === "click" || cmd === "hover") {
    toolName = "act";
    const targetArgs = flags.ref
      ? { ref: String(flags.ref) }
      : flags.selector
        ? { selector: String(flags.selector) }
        : resolveTargetArg(positionals[1]);
    toolArgs = { ...baseArgs, action: cmd, ...targetArgs };
  } else if (cmd === "press" || cmd === "press_key") {
    toolName = "act";
    toolArgs = {
      ...baseArgs,
      action: "press_key",
      key: positionals[1],
      ...(typeof flags.modifiers === "string"
        ? { modifiers: flags.modifiers.split(",").map((m) => m.trim()).filter(Boolean) }
        : {})
    };
  } else if (cmd === "select" || cmd === "select_option") {
    toolName = "act";
    const targetArgs = flags.ref
      ? { ref: String(flags.ref) }
      : flags.selector
        ? { selector: String(flags.selector) }
        : resolveTargetArg(positionals[1]);
    toolArgs = {
      ...baseArgs,
      action: "select_option",
      ...targetArgs,
      ...(typeof flags.value === "string" ? { value: flags.value } : {}),
      ...(typeof flags.label === "string" ? { label: flags.label } : {})
    };
  } else if (cmd === "scroll") {
    toolName = "act";
    toolArgs = {
      ...baseArgs,
      action: "scroll",
      direction: positionals[1],
      ...(flags.amount !== undefined ? { amount: parseIntOpt(flags.amount, "amount") } : {})
    };
  } else if (cmd === "type" || cmd === "fill") {
    toolName = "act";
    const isFill = cmd === "fill";
    const targetArgs = flags.ref
      ? { ref: String(flags.ref) }
      : flags.selector
        ? { selector: String(flags.selector) }
        : resolveTargetArg(positionals[1]);
    const positionalText = flags.ref || flags.selector ? positionals[1] : positionals[2];
    const hasExplicitText = flags.text !== undefined || positionalText !== undefined;
    const useStdin = Boolean(flags.stdin);
    const useEnv = flags["from-env"] !== undefined;

    if (useStdin && useEnv) {
      throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "Pass only one of --stdin or --from-env.");
    }
    if ((useStdin || useEnv) && hasExplicitText) {
      throw new BridgeError(
        ERROR_CODES.INVALID_PARAMS,
        "Do not pass literal --text/positional text when using --stdin or --from-env."
      );
    }

    let expectOrigin;
    if (flags["expect-origin"] !== undefined) {
      expectOrigin = validateExpectOrigin(String(flags["expect-origin"]));
    }

    let textVal;
    let redactResult = false;
    let useStdinOrEnv = useStdin || useEnv;
    if (useStdinOrEnv) {
      redactResult = true;
      if (useStdin) {
        const rawStdin = await readAllStdin();
        textVal = flags["raw-stdin"] ? rawStdin : stripSingleTrailingNewline(rawStdin);
      } else {
        const varName = String(flags["from-env"]);
        if (!varName || varName === "true" || !Object.hasOwn(process.env, varName)) {
          throw new BridgeError(ERROR_CODES.INVALID_PARAMS, `Environment variable "${varName}" is not set.`);
        }
        textVal = process.env[varName];
      }
    } else if (flags.text !== undefined) {
      textVal = String(flags.text);
    } else if (positionalText !== undefined) {
      textVal = String(positionalText);
    }

    toolArgs = {
      ...baseArgs,
      action: "type",
      ...targetArgs,
      ...(textVal !== undefined ? { text: textVal } : {}),
      ...(isFill || flags.clear ? { clear: true } : {}),
      ...(flags.enter || flags.submit ? { pressEnter: true } : {}),
      ...(expectOrigin ? { expectOrigin } : {}),
      ...(redactResult ? { redactResult: true } : {})
    };
  } else if (cmd === "upload" || cmd === "upload_file") {
    toolName = "act";
    let targetArgs;
    let rawFiles;
    if (flags.ref || flags.selector) {
      targetArgs = flags.ref ? { ref: String(flags.ref) } : { selector: String(flags.selector) };
      rawFiles = positionals.slice(1);
    } else {
      targetArgs = resolveTargetArg(positionals[1]);
      rawFiles = positionals.slice(2);
    }
    const normalizedFiles = normalizeUploadPathsForTarget(rawFiles, { isWslToWindows: ctx.isWslToWindows });
    toolArgs = {
      ...baseArgs,
      action: "upload_file",
      ...targetArgs,
      files: normalizedFiles
    };
  } else if (cmd === "record") {
    const action = positionals[1];
    toolName = "record";
    toolArgs = {
      ...baseArgs,
      action,
      ...(typeof flags.format === "string" ? { format: flags.format } : {}),
      ...(flags["max-width"] !== undefined ? { maxWidth: parseIntOpt(flags["max-width"], "max-width") } : {}),
      ...(flags["max-height"] !== undefined ? { maxHeight: parseIntOpt(flags["max-height"], "max-height") } : {}),
      ...(flags.quality !== undefined ? { quality: parseIntOpt(flags.quality, "quality") } : {}),
      ...(flags["every-nth-frame"] !== undefined
        ? { everyNthFrame: parseIntOpt(flags["every-nth-frame"], "every-nth-frame") }
        : {}),
      ...(flags["max-duration"] !== undefined
        ? { maxDurationSec: parseIntOpt(flags["max-duration"], "max-duration") }
        : flags["max-duration-sec"] !== undefined
          ? { maxDurationSec: parseIntOpt(flags["max-duration-sec"], "max-duration-sec") }
          : {}),
      ...(typeof flags.filename === "string" ? { filename: flags.filename } : {})
    };
  } else {
    throw new BridgeError(ERROR_CODES.INVALID_PARAMS, `Unknown command '${cmd}'. Run 'cdpdeck --help'.`);
  }

  // Note: allow goto back/forward/reload shorthands only for `goto <url>` (for actual reload/back/forward we reject if not URL)
  validateToolArgs(toolName, toolArgs);
  const bridgeMethod = resolveBridgeMethod(toolName, toolArgs);
  const toolBudget = budgetFor(toolName, toolArgs);
  const extensionDeadline = Date.now() + toolBudget;
  const peerTimeout = toolBudget + 5000;

  const result = await withPeerClient(ctx, (peer) =>
    peer.request(bridgeMethod, toolArgs, {
      timeoutMs: peerTimeout,
      deadline: extensionDeadline
    })
  );

  if (toolName === "screenshot" && result?.data) {
    const shotDir = path.join(process.env.TMPDIR || os.tmpdir(), "cdpdeck-shots");
    const defaultName = `${sessionId}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}.png`;
    const outPath = writeOutFile(
      typeof flags.out === "string" ? flags.out : path.join(shotDir, defaultName),
      Buffer.from(result.data, "base64")
    );
    const outObj = {
      ok: true,
      path: outPath,
      tabId: result.tabId,
      width: result.width,
      height: result.height,
      truncated: Boolean(result.truncated),
      ...(result.captureStrategy ? { captureStrategy: result.captureStrategy } : {})
    };
    process.stdout.write(JSON.stringify(outObj, null, flags.pretty ? 2 : 0) + "\n");
    return 0;
  }

  if (toolName === "snapshot") {
    const format = typeof flags.format === "string" ? flags.format : "json";
    if (format !== "json" && format !== "text") {
      throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "snapshot --format must be 'json' or 'text'.");
    }
    const rendered =
      format === "text" ? formatSnapshotText(result) + "\n" : JSON.stringify(result, null, flags.pretty ? 2 : 0) + "\n";
    if (typeof flags.out === "string") {
      const outPath = writeOutFile(flags.out, rendered);
      process.stdout.write(
        JSON.stringify(
          {
            ok: true,
            path: outPath,
            tabId: result.tabId,
            generation: result.generation,
            elementCount: result.elementCount,
            totalElements: result.totalElements,
            hasMore: Boolean(result.hasMore)
          },
          null,
          flags.pretty ? 2 : 0
        ) + "\n"
      );
      return 0;
    }
    process.stdout.write(rendered);
    return 0;
  }

  const outResult =
    toolArgs.redactResult && result && typeof result === "object"
      ? (() => {
          const { typedLength: _dropped, ...rest } = result;
          return { ...rest, redacted: true };
        })()
      : result;

  process.stdout.write(JSON.stringify(outResult, null, flags.pretty ? 2 : 0) + "\n");
  return 0;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url;
  } catch {
    return pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
  }
}

if (isMainModule()) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exit(code);
    })
    .catch((err) => {
      const payload = toErrorPayload(err);
      process.stderr.write(JSON.stringify(payload) + "\n");
      process.exit(getExitCodeForError(err));
    });
}
