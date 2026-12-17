// CDPDeck v2 — Local MCP Server (stdio JSON-RPC 2.0 + authenticated WebSocket Hub/Peer)
import path from "node:path";
import { fileURLToPath } from "node:url";
import readline from "node:readline";
import { createWsServer } from "./ws.mjs";
import {
  BRIDGE_PROTOCOL_VERSION,
  computeExtensionClientProof,
  computeExtensionServerProof,
  computePeerClientProof,
  computePeerServerProof,
  createUpgradeVerifier,
  generateNonce,
  isValidNonce,
  loadServerConfig,
  verifyHmacProof
} from "./auth.mjs";
import { BridgeError, ERROR_CODES, toErrorPayload } from "./errors.mjs";
import { createLogger } from "./logger.mjs";
import {
  TOOLS,
  VALID_BRIDGE_METHODS,
  budgetFor,
  negotiateProtocolVersion,
  resolveBridgeMethod,
  validateToolArgs
} from "./protocol.mjs";
import { createRecorder } from "./recorder.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cfg = loadServerConfig({ serverDir: __dirname });
const logger = createLogger({ logDir: cfg.logDir });

const recorder = createRecorder({
  recordingsDir: cfg.recordingsDir,
  logger,
  onAutoStop: (recordingId, tabId, reason) => stopRecordingFromLeader(recordingId, tabId, reason)
});

const MAX_IN_FLIGHT_PER_CONN = 32;
const MAX_WS_PAYLOAD_BYTES = 15 * 1024 * 1024;

function safeStr(v) {
  return typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : "";
}

let extensionConn = null;
let heartbeatTimer = null;
const peerConns = new Set();

let peerWs = null;
let peerReady = false;
let peerLastSeen = 0;
let peerHeartbeatTimer = null;
let peerAuthCheckTimer = null;
let portConflict = false;
let isLeader = false;
let shuttingDown = false;
let reqSeq = 1;

const pending = new Map(); // bridgeId -> { resolve, reject, timer, conn }
const peerForwardedIds = new Map(); // `${peerConnId}:${peerReqId}` -> leaderBridgeId
const rpcToBridge = new Map(); // jsonRpcId -> bridgeId
let peerConnSeq = 1;

function rejectPendingByConn(conn, err) {
  const payloadErr =
    err instanceof BridgeError ? err : new BridgeError(ERROR_CODES.EXTENSION_DISCONNECTED, String(err));
  for (const [id, entry] of pending.entries()) {
    if (entry.conn === conn) {
      pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(payloadErr);
    }
  }
}

function countPendingForConn(conn) {
  let n = 0;
  for (const entry of pending.values()) {
    if (entry.conn === conn) n += 1;
  }
  return n;
}

function sendToExtensionLocal(method, params, { bridgeId, outerTimeoutMs, extensionDeadline }) {
  const targetConn = extensionConn;
  if (!targetConn || targetConn.closed) {
    return Promise.reject(
      new BridgeError(
        ERROR_CODES.EXTENSION_DISCONNECTED,
        `Chrome extension "CDPDeck" is not connected on ws://${cfg.host}:${cfg.port}.`
      )
    );
  }
  if (countPendingForConn(targetConn) >= MAX_IN_FLIGHT_PER_CONN) {
    return Promise.reject(
      new BridgeError(ERROR_CODES.TOO_MANY_REQUESTS, "Too many in-flight requests to extension.")
    );
  }
  const id = bridgeId || `srv-${reqSeq++}`;
  const reqParams = { ...(params || {}), __deadline: extensionDeadline };
  const payload = JSON.stringify({ type: "request", id, method, params: reqParams });
  if (Buffer.byteLength(payload, "utf8") > MAX_WS_PAYLOAD_BYTES) {
    return Promise.reject(
      new BridgeError(ERROR_CODES.INVALID_PARAMS, "Serialized request exceeds maximum bridge message size (15 MiB).")
    );
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      if (!targetConn.closed && extensionConn === targetConn) {
        targetConn.sendText(JSON.stringify({ type: "cancel", id }));
      }
      reject(new BridgeError(ERROR_CODES.TIMEOUT, `Timed out waiting for Chrome extension (${method})`));
    }, outerTimeoutMs);
    pending.set(id, { resolve, reject, timer, conn: targetConn });
    const ok = targetConn.sendText(payload);
    if (!ok) {
      pending.delete(id);
      clearTimeout(timer);
      reject(new BridgeError(ERROR_CODES.EXTENSION_DISCONNECTED, "Failed to send request to extension."));
    }
  });
}

async function stopExtensionRecordingBestEffort(sessionId, tabId, { bridgePrefix = "recstop", maxAttempts = 2 } = {}) {
  if (!extensionConn || extensionConn.closed) return null;
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (!extensionConn || extensionConn.closed) return null;
    try {
      await sendToExtensionLocal(
        "record_stop",
        { sessionId, ...(tabId != null ? { tabId } : {}) },
        {
          bridgeId: `${bridgePrefix}-ext-${attempt}-${reqSeq++}`,
          outerTimeoutMs: 3000,
          extensionDeadline: Date.now() + 2500
        }
      );
      return null;
    } catch (err) {
      if (err instanceof BridgeError && err.code === ERROR_CODES.NOT_RECORDING) {
        return null;
      }
      lastErr = err;
    }
  }
  return lastErr ? String(lastErr.message || lastErr) : "Failed to stop extension recording";
}

async function stopRecordingFromLeader(recordingId, tabId, reason) {
  const activeEntry = recorder.getStatus({}).recordings.find((r) => r.recordingId === recordingId);
  if (activeEntry) {
    await stopExtensionRecordingBestEffort(activeEntry.sessionId, tabId, {
      bridgePrefix: "recautostop",
      maxAttempts: 2
    });
  }
  await recorder.finalizeSession(recordingId, { reason });
}

async function executeBridgeMethodOnLeader(method, params, opts) {
  if (method === "record_start") {
    const session = recorder.prepareSession(params || {});
    let extRes;
    try {
      extRes = await sendToExtensionLocal(
        "record_start",
        { ...(params || {}), recordingId: session.recordingId },
        opts
      );
    } catch (err) {
      await recorder.discardSession(session.recordingId);
      throw err;
    }
    try {
      recorder.activateSession(session.recordingId, {
        tabId: extRes.tabId,
        url: extRes.url || "",
        title: extRes.title || "",
        startedAt: extRes.startedAt || Date.now()
      });
    } catch (err) {
      await stopExtensionRecordingBestEffort(params.sessionId, extRes.tabId, {
        bridgePrefix: "recrollback",
        maxAttempts: 1
      });
      await recorder.discardSession(session.recordingId);
      throw err;
    }
    return {
      ok: true,
      recordingId: session.recordingId,
      sessionId: params.sessionId,
      tabId: extRes.tabId,
      format: session.format,
      maxDurationSec: session.maxDurationSec,
      startedAt: extRes.startedAt || Date.now(),
      url: extRes.url || "",
      title: extRes.title || ""
    };
  }

  if (method === "record_stop") {
    const activeSess = recorder.findActiveForSession(params?.sessionId, params?.tabId);
    if (!activeSess) {
      const recent = recorder.consumeRecentFinalized(params?.sessionId, params?.tabId);
      if (recent) return recent;
      throw new BridgeError(
        ERROR_CODES.NOT_RECORDING,
        `No active recording found for session ${safeStr(params?.sessionId)}.`
      );
    }
    const stopWarning = await stopExtensionRecordingBestEffort(params.sessionId, activeSess.tabId, {
      bridgePrefix: opts.bridgeId || "recstop",
      maxAttempts: 2
    });
    const finalRes = await recorder.finalizeSession(activeSess.recordingId, {
      reason: "stopped",
      cacheRecent: false
    });
    if (!finalRes) {
      throw new BridgeError(ERROR_CODES.NOT_RECORDING, "Recording already finalized.");
    }
    return stopWarning ? { ...finalRes, extensionStopWarning: stopWarning } : finalRes;
  }

  if (method === "record_status") {
    return recorder.getStatus({ sessionId: params?.sessionId, tabId: params?.tabId });
  }

  return sendToExtensionLocal(method, params, opts);
}

function sendViaPeer(method, params, { bridgeId, outerTimeoutMs, extensionDeadline }) {
  const ws = peerWs;
  if (portConflict) {
    return Promise.reject(
      new BridgeError(
        ERROR_CODES.PORT_CONFLICT,
        `Port ${cfg.port} is occupied by a non-CDPDeck or unauthorized process.`
      )
    );
  }
  if (!ws || ws.readyState !== WebSocket.OPEN || !peerReady) {
    return Promise.reject(
      new BridgeError(
        ERROR_CODES.PEER_NOT_READY,
        `Peer bridge on ws://${cfg.host}:${cfg.port}/peer is not authenticated yet.`
      )
    );
  }
  if (countPendingForConn(ws) >= MAX_IN_FLIGHT_PER_CONN) {
    return Promise.reject(
      new BridgeError(ERROR_CODES.TOO_MANY_REQUESTS, "Too many in-flight peer requests.")
    );
  }
  const id = bridgeId || `peer-${process.pid}-${reqSeq++}`;
  const reqParams = { ...(params || {}), __deadline: extensionDeadline };
  const payload = JSON.stringify({ type: "request", id, method, params: reqParams });
  if (Buffer.byteLength(payload, "utf8") > MAX_WS_PAYLOAD_BYTES) {
    return Promise.reject(
      new BridgeError(ERROR_CODES.INVALID_PARAMS, "Serialized request exceeds maximum bridge message size (15 MiB).")
    );
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      if (ws.readyState === WebSocket.OPEN && peerReady) {
        try {
          ws.send(JSON.stringify({ type: "cancel", id }));
        } catch {
          // ignore
        }
      }
      reject(new BridgeError(ERROR_CODES.TIMEOUT, `Timed out waiting for peer bridge (${method})`));
    }, outerTimeoutMs);
    pending.set(id, { resolve, reject, timer, conn: ws });
    try {
      ws.send(payload);
    } catch {
      pending.delete(id);
      clearTimeout(timer);
      reject(new BridgeError(ERROR_CODES.PEER_NOT_READY, "Failed to send request via peer bridge."));
    }
  });
}

function buildRemoteError(errObj) {
  try {
    if (errObj && typeof errObj === "object" && typeof errObj.code === "string") {
      const msg = typeof errObj.message === "string" && errObj.message.length > 0 ? errObj.message : errObj.code;
      const retryable = typeof errObj.retryable === "boolean" ? errObj.retryable : undefined;
      return new BridgeError(errObj.code, msg, retryable);
    }
    if (typeof errObj === "string" && errObj.length > 0) {
      return new BridgeError(ERROR_CODES.INTERNAL, errObj);
    }
    return new BridgeError(ERROR_CODES.INTERNAL, "Extension error");
  } catch {
    return new BridgeError(ERROR_CODES.INTERNAL, "Extension error");
  }
}

function connectAsPeer() {
  if (shuttingDown) return;
  peerReady = false;
  if (peerAuthCheckTimer) {
    clearTimeout(peerAuthCheckTimer);
    peerAuthCheckTimer = null;
  }
  if (peerHeartbeatTimer) {
    clearInterval(peerHeartbeatTimer);
    peerHeartbeatTimer = null;
  }

  let ws;
  try {
    ws = new WebSocket(`ws://${cfg.host}:${cfg.port}/peer`);
  } catch {
    portConflict = true;
    setTimeout(() => void startTransport(), 5000);
    return;
  }
  peerWs = ws;

  const authCheckBudget = Math.min(3000, cfg.authTimeoutMs);
  peerAuthCheckTimer = setTimeout(() => {
    if (peerWs === ws && !peerReady) {
      portConflict = true;
      logger.info(`PORT_CONFLICT: did not receive auth_ok on port ${cfg.port} within ${authCheckBudget}ms.`);
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
  }, authCheckBudget);

  let expectedServerProof = "";
  let challengeHandled = false;

  ws.addEventListener("open", () => {
    if (peerWs !== ws) return;
    peerLastSeen = Date.now();
    // Wait for leader challenge before sending HMAC proof (never send raw token).
  });

  ws.addEventListener("message", (ev) => {
    if (peerWs !== ws) return;
    peerLastSeen = Date.now();
    let msg;
    try {
      msg = JSON.parse(String(ev.data));
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;

    if (!peerReady && msg.type === "challenge") {
      if (challengeHandled) return;
      challengeHandled = true;
      if (
        msg.role !== "leader" ||
        msg.protocol !== BRIDGE_PROTOCOL_VERSION ||
        !isValidNonce(msg.nonce) ||
        !cfg.token
      ) {
        portConflict = true;
        try {
          ws.close();
        } catch {
          // ignore
        }
        return;
      }
      const clientNonce = generateNonce();
      const clientProof = computePeerClientProof(cfg.token, msg.nonce, clientNonce);
      expectedServerProof = computePeerServerProof(cfg.token, msg.nonce, clientNonce);
      try {
        ws.send(
          JSON.stringify({
            type: "auth",
            role: "peer",
            protocol: BRIDGE_PROTOCOL_VERSION,
            clientNonce,
            proof: clientProof
          })
        );
      } catch {
        // ignore
      }
      return;
    }

    if (msg.type === "auth_ok") {
      if (
        msg.protocol !== BRIDGE_PROTOCOL_VERSION ||
        !expectedServerProof ||
        !verifyHmacProof(msg.proof, expectedServerProof)
      ) {
        portConflict = true;
        try {
          ws.close();
        } catch {
          // ignore
        }
        return;
      }
      peerReady = true;
      portConflict = false;
      if (peerAuthCheckTimer) {
        clearTimeout(peerAuthCheckTimer);
        peerAuthCheckTimer = null;
      }
      logger.info("Mutually authenticated with leader hub as peer.");
      peerHeartbeatTimer = setInterval(() => {
        if (peerWs !== ws || ws.readyState !== WebSocket.OPEN) return;
        if (Date.now() - peerLastSeen > cfg.deadMs) {
          logger.info("Peer detected dead leader (heartbeat timeout); closing.");
          try {
            ws.close();
          } catch {
            // ignore
          }
          return;
        }
        try {
          ws.send(JSON.stringify({ type: "ping" }));
        } catch {
          // ignore
        }
      }, cfg.heartbeatMs);
      return;
    }

    if (!peerReady) {
      return;
    }

    if (msg.type === "ping") {
      try {
        ws.send(JSON.stringify({ type: "pong" }));
      } catch {
        // ignore
      }
      return;
    }
    if (msg.type === "pong") {
      return;
    }
    if (msg.type === "response" && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      const remoteErr = msg.ok ? null : buildRemoteError(msg.error);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(remoteErr);
    }
  });

  ws.addEventListener("close", (ev) => {
    if (peerWs !== ws) return;
    const wasReady = peerReady;
    peerWs = null;
    peerReady = false;
    if (peerAuthCheckTimer) {
      clearTimeout(peerAuthCheckTimer);
      peerAuthCheckTimer = null;
    }
    if (peerHeartbeatTimer) {
      clearInterval(peerHeartbeatTimer);
      peerHeartbeatTimer = null;
    }
    if (!wasReady || ev?.code === 4001) {
      portConflict = true;
      rejectPendingByConn(
        ws,
        new BridgeError(ERROR_CODES.PORT_CONFLICT, `Port ${cfg.port} failed CDPDeck peer authentication.`)
      );
      if (!shuttingDown) {
        setTimeout(() => void startTransport(), 5000);
      }
      return;
    }
    rejectPendingByConn(
      ws,
      new BridgeError(ERROR_CODES.PEER_NOT_READY, `Peer bridge on ws://${cfg.host}:${cfg.port}/peer disconnected.`)
    );
    if (!shuttingDown) {
      const delay = Math.round(500 + Math.random() * 1000);
      setTimeout(() => void startTransport(), delay);
    }
  });

  ws.addEventListener("error", () => {
    try {
      ws.close();
    } catch {
      // ignore
    }
  });
}

function startLeaderHeartbeat() {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = setInterval(() => {
    const now = Date.now();
    const ext = extensionConn;
    if (ext && !ext.closed) {
      if (now - ext.lastSeen > cfg.deadMs) {
        logger.info("Extension heartbeat timed out; terminating dead connection.");
        ext.terminate();
      } else {
        ext.sendPing();
        if (!ext.closed) {
          ext.sendText(JSON.stringify({ type: "ping" }));
        }
      }
    }
    for (const p of Array.from(peerConns)) {
      if (p.closed) continue;
      if (now - p.lastSeen > cfg.deadMs) {
        logger.info("Peer heartbeat timed out; terminating dead connection.");
        p.terminate();
      } else {
        p.sendPing();
        if (!p.closed) {
          p.sendText(JSON.stringify({ type: "ping" }));
        }
      }
    }
  }, cfg.heartbeatMs);
}

async function startTransport() {
  if (shuttingDown) return;
  const verifyUpgrade = createUpgradeVerifier({
    port: cfg.port,
    allowedExtensionIds: cfg.allowedExtensionIds
  });

  try {
    await createWsServer({
      host: cfg.host,
      port: cfg.port,
      verifyUpgrade,
      onConnection(conn) {
        conn.authenticated = false;
        conn.inFlight = 0;

        const authTimer = setTimeout(() => {
          if (!conn.authenticated && !conn.closed) {
            logger.info(`Auth timeout on ${conn.path}; closing 4001.`);
            conn.close(4001, "Authentication timeout");
          }
        }, cfg.authTimeoutMs);

        const serverNonce = generateNonce();
        conn.sendText(
          JSON.stringify({
            type: "challenge",
            role: "leader",
            nonce: serverNonce,
            protocol: BRIDGE_PROTOCOL_VERSION
          })
        );

        if (conn.path === "/extension") {
          conn.on("message", async (raw) => {
            try {
              let msg;
              try {
                msg = JSON.parse(raw);
              } catch {
                return;
              }
              if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;

              if (!conn.authenticated) {
                clearTimeout(authTimer);
                if (msg.type !== "hello" || msg.protocol !== BRIDGE_PROTOCOL_VERSION) {
                  logger.info(
                    `PROTOCOL_MISMATCH on /extension: type=${safeStr(msg.type)} protocol=${safeStr(msg.protocol)}`
                  );
                  conn.close(4002, "PROTOCOL_MISMATCH");
                  return;
                }
                const extId = typeof msg.extensionId === "string" ? msg.extensionId : "";
                const expectedOrigin = `chrome-extension://${extId}`;
                const validExtAuth =
                  msg.role === "extension" &&
                  Boolean(extId) &&
                  conn.origin === expectedOrigin &&
                  cfg.allowedExtensionIds.includes(extId) &&
                  isValidNonce(msg.clientNonce) &&
                  verifyHmacProof(
                    msg.proof,
                    computeExtensionClientProof(cfg.token, extId, serverNonce, msg.clientNonce)
                  );
                if (!validExtAuth) {
                  logger.info(`UNAUTHORIZED /extension auth attempt (id=${extId}); closing 4001.`);
                  conn.close(4001, "UNAUTHORIZED");
                  return;
                }
                conn.authenticated = true;
                const serverProof = computeExtensionServerProof(cfg.token, extId, serverNonce, msg.clientNonce);
                const prev = extensionConn;
                extensionConn = conn;
                if (prev && prev !== conn && !prev.closed) {
                  logger.info("Replacing existing authenticated Chrome extension connection.");
                  rejectPendingByConn(
                    prev,
                    new BridgeError(ERROR_CODES.EXTENSION_DISCONNECTED, "Extension connection replaced.")
                  );
                  prev.close(1000, "Replaced by newer connection");
                }
                conn.sendText(
                  JSON.stringify({
                    type: "hello_ok",
                    protocol: BRIDGE_PROTOCOL_VERSION,
                    proof: serverProof
                  })
                );
                logger.info(
                  `Chrome extension mutually authenticated (id=${extId}, v=${safeStr(msg.version) || "?"}, protocol=${msg.protocol}).`
                );
                return;
              }

              if (msg.type === "ping") {
                conn.sendText(JSON.stringify({ type: "pong" }));
                return;
              }
              if (msg.type === "pong" || msg.type === "hello") {
                return;
              }
              if (msg.type === "screencast_frame") {
                const ackRes = await recorder.handleFrame(msg);
                const shouldStopExt = Boolean(ackRes?.orphan || ackRes?.stopReason);
                if (!conn.closed && extensionConn === conn) {
                  conn.sendText(
                    JSON.stringify({
                      type: "screencast_frame_ack",
                      recordingId: msg.recordingId,
                      tabId: msg.tabId,
                      cdpSessionId: msg.cdpSessionId ?? null,
                      ...(shouldStopExt ? { stop: true } : {})
                    })
                  );
                }
                if (ackRes?.stopReason) {
                  void stopRecordingFromLeader(msg.recordingId, msg.tabId, ackRes.stopReason);
                }
                return;
              }
              if (msg.type === "recording_ended") {
                if (typeof msg.recordingId === "string" && msg.recordingId) {
                  void recorder.finalizeSession(msg.recordingId, { reason: safeStr(msg.reason) || "ended" });
                }
                return;
              }
              if (msg.type === "response" && pending.has(msg.id)) {
                const entry = pending.get(msg.id);
                if (entry.conn === conn) {
                  const remoteErr = msg.ok ? null : buildRemoteError(msg.error);
                  pending.delete(msg.id);
                  clearTimeout(entry.timer);
                  if (msg.ok) entry.resolve(msg.result);
                  else entry.reject(remoteErr);
                }
              }
            } catch (err) {
              logger.info(`Protocol error on /extension message handler: ${err?.message || "unknown"}`);
              conn.close(1002, "Protocol error");
            }
          });

          conn.on("close", () => {
            clearTimeout(authTimer);
            rejectPendingByConn(
              conn,
              new BridgeError(
                ERROR_CODES.EXTENSION_DISCONNECTED,
                `Chrome extension "CDPDeck" disconnected from ws://${cfg.host}:${cfg.port}.`
              )
            );
            if (extensionConn === conn) {
              extensionConn = null;
              logger.info("Chrome extension disconnected.");
              void recorder.handleExtensionDisconnect();
            }
          });
        } else if (conn.path === "/peer") {
          const peerConnId = `pc${peerConnSeq++}`;
          peerConns.add(conn);
          conn.on("message", async (raw) => {
            try {
            let msg;
            try {
              msg = JSON.parse(raw);
            } catch {
              return;
            }
            if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;

            if (!conn.authenticated) {
              clearTimeout(authTimer);
              const valid =
                msg.type === "auth" &&
                msg.role === "peer" &&
                msg.protocol === BRIDGE_PROTOCOL_VERSION &&
                isValidNonce(msg.clientNonce) &&
                verifyHmacProof(
                  msg.proof,
                  computePeerClientProof(cfg.token, serverNonce, msg.clientNonce)
                );
              if (!valid) {
                logger.info("UNAUTHORIZED peer auth attempt; closing 4001.");
                conn.close(4001, "UNAUTHORIZED");
                return;
              }
              conn.authenticated = true;
              const serverProof = computePeerServerProof(cfg.token, serverNonce, msg.clientNonce);
              conn.sendText(
                JSON.stringify({
                  type: "auth_ok",
                  protocol: BRIDGE_PROTOCOL_VERSION,
                  proof: serverProof
                })
              );
              logger.info("Peer MCP server mutually authenticated.");
              return;
            }

            if (msg.type === "ping") {
              conn.sendText(JSON.stringify({ type: "pong" }));
              return;
            }
            if (msg.type === "pong") {
              return;
            }
            const validMsgId = typeof msg.id === "string" || typeof msg.id === "number";
            if (msg.type === "cancel" && validMsgId) {
              const mapKey = `${peerConnId}:${String(msg.id)}`;
              const leaderBridgeId = peerForwardedIds.get(mapKey);
              if (leaderBridgeId && extensionConn && !extensionConn.closed) {
                extensionConn.sendText(JSON.stringify({ type: "cancel", id: leaderBridgeId }));
              }
              return;
            }
            if (msg.type === "request" && validMsgId) {
              const peerReqKey = `${peerConnId}:${String(msg.id)}`;
              if (peerForwardedIds.has(peerReqKey)) {
                conn.sendText(
                  JSON.stringify({
                    type: "response",
                    id: msg.id,
                    ok: false,
                    error: toErrorPayload(
                      new BridgeError(ERROR_CODES.INVALID_PARAMS, "Duplicate in-flight request id on peer connection.")
                    )
                  })
                );
                return;
              }
              if (conn.inFlight >= MAX_IN_FLIGHT_PER_CONN) {
                conn.sendText(
                  JSON.stringify({
                    type: "response",
                    id: msg.id,
                    ok: false,
                    error: toErrorPayload(
                      new BridgeError(ERROR_CODES.TOO_MANY_REQUESTS, "Too many in-flight requests on peer connection.")
                    )
                  })
                );
                return;
              }
              const t0 = Date.now();
              const leaderBridgeId = `fwd-${peerConnId}-${reqSeq++}`;
              const safeFwdMethod =
                typeof msg.method === "string" && VALID_BRIDGE_METHODS.has(msg.method)
                  ? msg.method
                  : "invalid_tool";
              const rawDeadline =
                msg.params && typeof msg.params === "object" ? msg.params.__deadline : undefined;
              const deadline = typeof rawDeadline === "number" ? rawDeadline : NaN;
              const remaining = Number.isFinite(deadline)
                ? Math.max(1000, Math.min(65000, deadline - Date.now()))
                : 15000;

              conn.inFlight += 1;
              peerForwardedIds.set(peerReqKey, leaderBridgeId);
              try {
                const result = await executeBridgeMethodOnLeader(msg.method, msg.params || {}, {
                  bridgeId: leaderBridgeId,
                  outerTimeoutMs: remaining + 3000,
                  extensionDeadline: Number.isFinite(deadline) ? deadline : Date.now() + remaining
                });
                logger.event({
                  reqId: leaderBridgeId,
                  role: "leader-fwd",
                  method: safeFwdMethod,
                  durationMs: Date.now() - t0,
                  code: "OK"
                });
                if (!conn.closed) {
                  conn.sendText(JSON.stringify({ type: "response", id: msg.id, ok: true, result }));
                }
              } catch (err) {
                const payload = toErrorPayload(err);
                logger.event({
                  reqId: leaderBridgeId,
                  role: "leader-fwd",
                  method: safeFwdMethod,
                  durationMs: Date.now() - t0,
                  code: payload.code
                });
                if (!conn.closed) {
                  conn.sendText(JSON.stringify({ type: "response", id: msg.id, ok: false, error: payload }));
                }
              } finally {
                peerForwardedIds.delete(peerReqKey);
                conn.inFlight = Math.max(0, conn.inFlight - 1);
              }
            }
            } catch (err) {
              logger.info(`Unhandled error in peer message handler: ${err?.message || err}`);
            }
          });

          conn.on("close", () => {
            clearTimeout(authTimer);
            peerConns.delete(conn);
            const prefix = `${peerConnId}:`;
            for (const [k, leaderBridgeId] of peerForwardedIds.entries()) {
              if (k.startsWith(prefix)) {
                peerForwardedIds.delete(k);
                if (extensionConn && !extensionConn.closed) {
                  extensionConn.sendText(JSON.stringify({ type: "cancel", id: leaderBridgeId }));
                }
              }
            }
          });
        } else {
          clearTimeout(authTimer);
          conn.close(4003, "Invalid path");
        }
      }
    });
    isLeader = true;
    portConflict = false;
    startLeaderHeartbeat();
    logger.info(`Leader WebSocket hub listening on ws://${cfg.host}:${cfg.port} (protocol=${BRIDGE_PROTOCOL_VERSION})`);
  } catch (err) {
    if (err && err.code === "EADDRINUSE") {
      isLeader = false;
      logger.info(`Port ${cfg.port} in use — authenticating as peer client.`);
      connectAsPeer();
    } else {
      logger.info(`Failed to start WebSocket hub: ${err?.message || err}`);
    }
  }
}

function writeRpc(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function formatErrorResult(id, err) {
  const payload = toErrorPayload(err);
  if (id !== undefined) {
    writeRpc({
      jsonrpc: "2.0",
      id,
      result: {
        isError: true,
        content: [{ type: "text", text: JSON.stringify(payload) }]
      }
    });
  }
  return payload;
}

async function handleRpc(req) {
  if (!req || typeof req !== "object" || Array.isArray(req) || req.jsonrpc !== "2.0") {
    writeRpc({
      jsonrpc: "2.0",
      id:
        req &&
        typeof req === "object" &&
        !Array.isArray(req) &&
        (req.id === null || typeof req.id === "string" || (typeof req.id === "number" && Number.isFinite(req.id)))
          ? req.id
          : null,
      error: { code: -32600, message: "Invalid Request" }
    });
    return;
  }

  const { id, method, params } = req;
  if (
    id !== undefined &&
    id !== null &&
    typeof id !== "string" &&
    (typeof id !== "number" || !Number.isFinite(id))
  ) {
    writeRpc({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid Request: invalid id" }
    });
    return;
  }

  if (typeof method !== "string" || !method) {
    writeRpc({
      jsonrpc: "2.0",
      id: id !== undefined ? id : null,
      error: { code: -32600, message: "Invalid Request: missing method" }
    });
    return;
  }

  if (method === "notifications/cancelled" && id !== undefined) {
    writeRpc({
      jsonrpc: "2.0",
      id,
      error: { code: -32600, message: "Notifications must not have an id" }
    });
    return;
  }

  if (params !== undefined && (!params || typeof params !== "object" || Array.isArray(params))) {
    if (id !== undefined) {
      writeRpc({
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: "Invalid params: expected object" }
      });
    }
    return;
  }

  if (method === "notifications/initialized") {
    return;
  }

  if (method === "notifications/cancelled") {
    const targetRpcId = params?.requestId;
    if (targetRpcId !== undefined && targetRpcId !== null && rpcToBridge.has(targetRpcId)) {
      const bridgeId = rpcToBridge.get(targetRpcId);
      if (isLeader && extensionConn && !extensionConn.closed) {
        extensionConn.sendText(JSON.stringify({ type: "cancel", id: bridgeId }));
      } else if (!isLeader && peerWs && peerWs.readyState === WebSocket.OPEN && peerReady) {
        try {
          peerWs.send(JSON.stringify({ type: "cancel", id: bridgeId }));
        } catch {
          // ignore
        }
      }
    }
    return;
  }

  // Requests below require a request id (do not dispatch tools/call as a notification)
  if (id === undefined) {
    return;
  }

  if (method === "initialize") {
    const version = negotiateProtocolVersion(params?.protocolVersion);
    writeRpc({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: version,
        capabilities: { tools: {} },
        serverInfo: { name: "cdpdeck", version: cfg.version }
      }
    });
    return;
  }

  if (method === "ping") {
    writeRpc({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "tools/list") {
    writeRpc({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    return;
  }

  if (method === "tools/call") {
    const toolName = params?.name;
    const args = params?.arguments;
    const t0 = Date.now();
    const bridgeId = `${isLeader ? "srv" : `peer-${process.pid}`}-${reqSeq++}`;
    let safeMethod = "invalid_tool";

    try {
      const bridgeMethod = resolveBridgeMethod(toolName, args);
      if (!bridgeMethod) {
        throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "Unknown tool or action.");
      }
      safeMethod = bridgeMethod;
      validateToolArgs(toolName, args);

      const toolBudget = budgetFor(toolName, args);
      const extensionDeadline = Date.now() + toolBudget;
      const leaderTimeout = toolBudget + 3000;
      const peerTimeout = leaderTimeout + 2000;

      if (id !== undefined && id !== null) {
        rpcToBridge.set(id, bridgeId);
      }

      const result = isLeader
        ? await executeBridgeMethodOnLeader(bridgeMethod, args, {
            bridgeId,
            outerTimeoutMs: leaderTimeout,
            extensionDeadline
          })
        : await sendViaPeer(bridgeMethod, args, {
            bridgeId,
            outerTimeoutMs: peerTimeout,
            extensionDeadline
          });

      logger.event({
        reqId: bridgeId,
        role: isLeader ? "leader" : "peer",
        method: safeMethod,
        durationMs: Date.now() - t0,
        code: "OK"
      });

      if (toolName === "screenshot" && result?.data) {
        const meta = JSON.stringify({
          tabId: result.tabId,
          width: result.width,
          height: result.height,
          truncated: Boolean(result.truncated),
          ...(result.captureStrategy ? { captureStrategy: result.captureStrategy } : {})
        });
        writeRpc({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              { type: "image", data: result.data, mimeType: result.mimeType || "image/png" },
              { type: "text", text: meta }
            ]
          }
        });
      } else {
        writeRpc({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(result) }]
          }
        });
      }
    } catch (err) {
      const payload = formatErrorResult(id, err);
      logger.event({
        reqId: bridgeId,
        role: isLeader ? "leader" : "peer",
        method: safeMethod,
        durationMs: Date.now() - t0,
        code: payload.code
      });
    } finally {
      if (id !== undefined && id !== null) {
        rpcToBridge.delete(id);
      }
    }
    return;
  }

  if (id !== undefined) {
    writeRpc({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: "Method not found" }
    });
  }
}

await startTransport();

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    writeRpc({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error" }
    });
    return;
  }
  void handleRpc(req);
});

function exitCleanly() {
  shuttingDown = true;
  process.exit(0);
}

rl.on("close", exitCleanly);
process.stdin.on("end", exitCleanly);
process.stdin.on("error", exitCleanly);
