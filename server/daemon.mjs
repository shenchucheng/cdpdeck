#!/usr/bin/env node
// CDPDeck v2 — Persistent Background Daemon (Leader WebSocket Hub)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadServerConfig } from "./auth.mjs";
import { createLogger } from "./logger.mjs";
import { createBridgeHub } from "./hub.mjs";
import { checkHubHealth } from "./peer-client.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseDaemonArgs(argv) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--config" && i + 1 < argv.length) {
      process.env.CDPDECK_CONFIG = argv[++i];
    } else if (a.startsWith("--config=")) {
      process.env.CDPDECK_CONFIG = a.slice("--config=".length);
    } else if (a === "--port" && i + 1 < argv.length) {
      process.env.CDPDECK_PORT = argv[++i];
    } else if (a.startsWith("--port=")) {
      process.env.CDPDECK_PORT = a.slice("--port=".length);
    }
  }
}

parseDaemonArgs(process.argv.slice(2));

const cfg = loadServerConfig({ serverDir: __dirname });
const logger = createLogger({ logDir: cfg.logDir });
const stateFile = process.env.CDPDECK_DAEMON_STATE_FILE || path.resolve(cfg.logDir, "..", "daemon.json");
const idleSec = Math.max(0, Number(process.env.CDPDECK_DAEMON_IDLE_SEC || 0));

let idleTimer = null;
let shuttingDown = false;
let hub = null;

function writeStateFile(state) {
  try {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const tmp = `${stateFile}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, stateFile);
  } catch (err) {
    logger.info(`Failed to write daemon state file: ${err?.message || err}`);
  }
}

function removeOwnStateFile() {
  try {
    if (!fs.existsSync(stateFile)) return;
    const raw = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    if (raw && raw.pid === process.pid) {
      fs.rmSync(stateFile, { force: true });
    }
  } catch {
    // ignore
  }
}

function resetIdleTimer() {
  if (!idleSec) return;
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    const status = hub?.getStatus?.();
    if (status?.activeRecordings?.length > 0) {
      resetIdleTimer();
      return;
    }
    logger.info(`Daemon idle for ${idleSec}s; shutting down cleanly.`);
    void shutdown("idle_timeout");
  }, idleSec * 1000);
  if (typeof idleTimer.unref === "function") idleTimer.unref();
}

async function shutdown(reason = "signal") {
  if (shuttingDown) return;
  shuttingDown = true;
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  logger.info(`Daemon shutting down (${reason}).`);
  try {
    if (hub) await hub.stop();
  } catch {
    // ignore
  }
  removeOwnStateFile();
  process.exit(0);
}

hub = createBridgeHub({
  cfg,
  logger,
  onShutdownRequest: () => shutdown("peer_request"),
  onActivity: resetIdleTimer
});

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

try {
  await hub.start();
  writeStateFile({
    pid: process.pid,
    host: cfg.host,
    port: cfg.port,
    version: cfg.version,
    startedAt: Date.now()
  });
  resetIdleTimer();
} catch (err) {
  if (err && err.code === "EADDRINUSE") {
    const health = await checkHubHealth({ host: cfg.host, port: cfg.port, timeoutMs: 1200 });
    if (health.ok) {
      logger.info(`Daemon port ${cfg.port} already served by healthy CDPDeck hub; exiting cleanly.`);
      process.exit(0);
    }
    logger.info(`PORT_CONFLICT: port ${cfg.port} is occupied by a non-CDPDeck process.`);
    process.stderr.write(
      JSON.stringify({
        code: "PORT_CONFLICT",
        message: `Port ${cfg.port} is already in use by another process.`,
        retryable: false
      }) + "\n"
    );
    process.exit(1);
  }
  logger.info(`Daemon failed to start: ${err?.message || err}`);
  process.exit(1);
}
