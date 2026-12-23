import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const BRIDGE_PROTOCOL_VERSION = 2;
const TOKEN_HEX_RE = /^[0-9a-f]{64}$/i;

export function isValidTokenFormat(token) {
  return typeof token === "string" && TOKEN_HEX_RE.test(token);
}

export function isValidNonce(nonce) {
  return typeof nonce === "string" && TOKEN_HEX_RE.test(nonce);
}

export function generateNonce() {
  return crypto.randomBytes(32).toString("hex");
}

export function computeHmacProof(token, message) {
  if (!isValidTokenFormat(token) || typeof message !== "string") {
    return "";
  }
  return crypto
    .createHmac("sha256", Buffer.from(token.toLowerCase(), "utf8"))
    .update(message, "utf8")
    .digest("hex");
}

export function verifyHmacProof(provided, expected) {
  return verifyToken(provided, expected);
}

export function computePeerClientProof(token, serverNonce, clientNonce) {
  return computeHmacProof(token, `cdpdeck-v2:peer:${serverNonce}:${clientNonce}`);
}

export function computePeerServerProof(token, serverNonce, clientNonce) {
  return computeHmacProof(token, `cdpdeck-v2:leader:${serverNonce}:${clientNonce}`);
}

export function computeExtensionClientProof(token, extensionId, serverNonce, clientNonce) {
  return computeHmacProof(token, `cdpdeck-v2:extension:${extensionId}:${serverNonce}:${clientNonce}`);
}

export function computeExtensionServerProof(token, extensionId, serverNonce, clientNonce) {
  return computeHmacProof(token, `cdpdeck-v2:leader-ext:${extensionId}:${serverNonce}:${clientNonce}`);
}

export function loadServerConfig({ serverDir }) {
  const configPath = process.env.CDPDECK_CONFIG || path.join(serverDir, "config.json");
  let parsed = {};
  if (fs.existsSync(configPath)) {
    parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
  }
  const configDir = path.dirname(configPath);
  const port = Number(process.env.CDPDECK_PORT || process.env.AGY_BRIDGE_PORT || parsed.port || 19222);
  const allowedExtensionIds = Array.isArray(parsed.allowedExtensionIds)
    ? parsed.allowedExtensionIds.map((s) => String(s).trim()).filter(Boolean)
    : [];
  const tokenFile = parsed.tokenFile
    ? path.resolve(configDir, parsed.tokenFile)
    : path.resolve(configDir, "..", "token");
  const version = String(parsed.version || "0.4.0-dev");

  let token = process.env.CDPDECK_TOKEN || "";
  if (!token && fs.existsSync(tokenFile)) {
    token = fs.readFileSync(tokenFile, "utf8").trim();
  }
  if (token && !isValidTokenFormat(token)) {
    token = ""; // Reject malformed tokens cleanly
  }

  const heartbeatMs = Math.max(50, Number(process.env.CDPDECK_HEARTBEAT_MS || 15000));
  const deadMs = Math.max(heartbeatMs + 50, Number(process.env.CDPDECK_DEAD_MS || 35000));
  const authTimeoutMs = Math.max(50, Number(process.env.CDPDECK_AUTH_TIMEOUT_MS || 5000));
  const logDir = process.env.CDPDECK_LOG_DIR || path.resolve(serverDir, "..", "logs");
  const recordingsDir = process.env.CDPDECK_RECORDINGS_DIR || path.resolve(serverDir, "..", "recordings");

  return {
    configPath,
    port,
    host: "127.0.0.1",
    allowedExtensionIds,
    tokenFile,
    token,
    version,
    heartbeatMs,
    deadMs,
    authTimeoutMs,
    logDir,
    recordingsDir
  };
}

export function createUpgradeVerifier({ port, allowedExtensionIds = [] }) {
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const allowedOrigins = new Set(allowedExtensionIds.map((id) => `chrome-extension://${id}`));

  return function verifyUpgrade(req) {
    const hostHeader = String(req.headers.host || "").toLowerCase();
    if (!allowedHosts.has(hostHeader)) {
      return { ok: false, status: 403, reason: `Forbidden Host: ${hostHeader || "(missing)"}` };
    }

    let pathname;
    try {
      pathname = new URL(req.url || "/", `http://127.0.0.1:${port}`).pathname;
    } catch {
      return { ok: false, status: 403, reason: "Malformed URL" };
    }

    if (pathname === "/extension") {
      const origin = String(req.headers.origin || "");
      if (!allowedOrigins.has(origin)) {
        return { ok: false, status: 403, reason: `Forbidden extension Origin: ${origin || "(missing)"}` };
      }
      return { ok: true, status: 200, pathname };
    }

    if (pathname === "/peer") {
      if (req.headers.origin !== undefined) {
        return { ok: false, status: 403, reason: "Origin header is not allowed on /peer" };
      }
      return { ok: true, status: 200, pathname };
    }

    return { ok: false, status: 403, reason: `Forbidden path: ${pathname}` };
  };
}

export function verifyToken(provided, expected) {
  if (!isValidTokenFormat(provided) || !isValidTokenFormat(expected)) return false;
  const a = Buffer.from(provided.toLowerCase(), "utf8");
  const b = Buffer.from(expected.toLowerCase(), "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
