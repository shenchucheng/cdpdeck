// CDPDeck v2 — Shared Leader WebSocket Hub (/extension + /peer + RecorderManager)
import { createWsServer } from "./ws.mjs";
import {
  BRIDGE_PROTOCOL_VERSION,
  computeExtensionServerProof,
  computeExtensionClientProof,
  computePeerClientProof,
  computePeerServerProof,
  createUpgradeVerifier,
  generateNonce,
  isValidNonce,
  verifyHmacProof
} from "./auth.mjs";
import { BridgeError, ERROR_CODES, toErrorPayload } from "./errors.mjs";
import { VALID_BRIDGE_METHODS, VALID_CONTROL_METHODS } from "./protocol.mjs";
import { createRecorder } from "./recorder.mjs";

const MAX_IN_FLIGHT_PER_CONN = 32;
const MAX_WS_PAYLOAD_BYTES = 15 * 1024 * 1024;

function safeStr(v) {
  return typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : "";
}

export function buildRemoteError(errObj) {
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

export function createBridgeHub({ cfg, logger, onShutdownRequest = null, onActivity = null }) {
  let wsServer = null;
  let extensionConn = null;
  let extensionMeta = null;
  let heartbeatTimer = null;
  const peerConns = new Set();
  const pending = new Map(); // bridgeId -> { resolve, reject, timer, conn }
  const peerForwardedIds = new Map(); // `${peerConnId}:${peerReqId}` -> leaderBridgeId
  let peerConnSeq = 1;
  let reqSeq = 1;
  let startedAt = 0;
  let stopped = false;

  const recorder = createRecorder({
    recordingsDir: cfg.recordingsDir,
    logger,
    onAutoStop: (recordingId, tabId, reason) => stopRecordingFromLeader(recordingId, tabId, reason)
  });

  function touchActivity() {
    if (onActivity) {
      try {
        onActivity();
      } catch {
        // ignore
      }
    }
  }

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
    touchActivity();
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

  async function stopExtensionRecordingBestEffort(
    sessionId,
    tabId,
    { bridgePrefix = "recstop", maxAttempts = 2 } = {}
  ) {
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

  function getStatus() {
    const recordings = recorder.getStatus({}).recordings;
    return {
      ok: true,
      running: !stopped && Boolean(wsServer),
      pid: process.pid,
      version: cfg.version,
      protocol: BRIDGE_PROTOCOL_VERSION,
      host: cfg.host,
      port: cfg.port,
      startedAt,
      uptimeSec: startedAt ? Math.max(0, Math.floor((Date.now() - startedAt) / 1000)) : 0,
      extensionConnected: Boolean(extensionConn && !extensionConn.closed),
      extensionId: extensionMeta?.extensionId || null,
      extensionVersion: extensionMeta?.version || null,
      peerCount: peerConns.size,
      activeRecordings: recordings
    };
  }

  async function executeLocal(method, params, opts) {
    touchActivity();
    if (method === "daemon_status") {
      return getStatus();
    }
    if (method === "daemon_shutdown") {
      return { ok: true, shuttingDown: true, pid: process.pid };
    }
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

  function cancelLocal(bridgeId) {
    if (extensionConn && !extensionConn.closed) {
      extensionConn.sendText(JSON.stringify({ type: "cancel", id: bridgeId }));
    }
  }

  function startHeartbeat() {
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

  async function start() {
    if (stopped) {
      throw new Error("Hub has been stopped.");
    }
    const verifyUpgrade = createUpgradeVerifier({
      port: cfg.port,
      allowedExtensionIds: cfg.allowedExtensionIds
    });

    wsServer = await createWsServer({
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
                extensionMeta = {
                  extensionId: extId,
                  version: safeStr(msg.version) || null,
                  connectedAt: Date.now()
                };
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
                touchActivity();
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
                touchActivity();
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
              extensionMeta = null;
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
                logger.info("Peer client mutually authenticated.");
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
                touchActivity();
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
                const isKnownMethod =
                  typeof msg.method === "string" &&
                  (VALID_BRIDGE_METHODS.has(msg.method) || VALID_CONTROL_METHODS.has(msg.method));
                const safeFwdMethod = isKnownMethod ? msg.method : "invalid_tool";
                const rawDeadline =
                  msg.params && typeof msg.params === "object" ? msg.params.__deadline : undefined;
                const deadline = typeof rawDeadline === "number" ? rawDeadline : NaN;
                const remaining = Number.isFinite(deadline)
                  ? Math.max(1000, Math.min(65000, deadline - Date.now()))
                  : 15000;

                conn.inFlight += 1;
                peerForwardedIds.set(peerReqKey, leaderBridgeId);
                try {
                  if (!isKnownMethod) {
                    throw new BridgeError(ERROR_CODES.INVALID_PARAMS, `Unknown bridge method: ${safeStr(msg.method)}`);
                  }
                  const result = await executeLocal(msg.method, msg.params || {}, {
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
                  if (msg.method === "daemon_shutdown") {
                    setImmediate(() => {
                      if (onShutdownRequest) onShutdownRequest();
                    });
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

    startedAt = Date.now();
    startHeartbeat();
    logger.info(`Leader WebSocket hub listening on ws://${cfg.host}:${cfg.port} (protocol=${BRIDGE_PROTOCOL_VERSION})`);
  }

  async function stop() {
    if (stopped) return;
    stopped = true;
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    try {
      await recorder.handleExtensionDisconnect();
    } catch {
      // ignore
    }
    for (const [id, entry] of pending.entries()) {
      pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(new BridgeError(ERROR_CODES.EXTENSION_DISCONNECTED, "Hub shutting down."));
    }
    extensionConn = null;
    extensionMeta = null;
    peerConns.clear();
    if (wsServer) {
      wsServer.closeAll();
      wsServer = null;
    }
  }

  return {
    start,
    stop,
    executeLocal,
    cancelLocal,
    getStatus,
    recorder
  };
}
