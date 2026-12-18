// CDPDeck v2 — Local MCP Server (thin stdio shell backed by shared Leader/Peer Hub)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import readline from "node:readline";
import {
  BRIDGE_PROTOCOL_VERSION,
  computePeerClientProof,
  computePeerServerProof,
  generateNonce,
  isValidNonce,
  loadServerConfig,
  verifyHmacProof
} from "./auth.mjs";
import { BridgeError, ERROR_CODES, toErrorPayload } from "./errors.mjs";
import { createLogger } from "./logger.mjs";
import {
  TOOLS,
  budgetFor,
  negotiateProtocolVersion,
  resolveBridgeMethod,
  validateToolArgs
} from "./protocol.mjs";
import { buildRemoteError, createBridgeHub } from "./hub.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MAX_IN_FLIGHT_PER_CONN = 32;
const MAX_WS_PAYLOAD_BYTES = 15 * 1024 * 1024;

export async function runMcpServer() {
  const cfg = loadServerConfig({ serverDir: __dirname });
  const logger = createLogger({ logDir: cfg.logDir });

  let hub = null;
  let peerWs = null;
  let peerReady = false;
  let peerLastSeen = 0;
  let peerHeartbeatTimer = null;
  let peerAuthCheckTimer = null;
  let portConflict = false;
  let isLeader = false;
  let shuttingDown = false;
  let reqSeq = 1;

  const peerPending = new Map(); // bridgeId -> { resolve, reject, timer, conn }
  const rpcToBridge = new Map(); // jsonRpcId -> bridgeId

  function rejectPeerPending(conn, err) {
    const payloadErr =
      err instanceof BridgeError ? err : new BridgeError(ERROR_CODES.PEER_NOT_READY, String(err));
    for (const [id, entry] of peerPending.entries()) {
      if (entry.conn === conn) {
        peerPending.delete(id);
        clearTimeout(entry.timer);
        entry.reject(payloadErr);
      }
    }
  }

  function countPeerPending(conn) {
    let n = 0;
    for (const entry of peerPending.values()) {
      if (entry.conn === conn) n += 1;
    }
    return n;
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
    if (countPeerPending(ws) >= MAX_IN_FLIGHT_PER_CONN) {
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
        peerPending.delete(id);
        if (ws.readyState === WebSocket.OPEN && peerReady) {
          try {
            ws.send(JSON.stringify({ type: "cancel", id }));
          } catch {
            // ignore
          }
        }
        reject(new BridgeError(ERROR_CODES.TIMEOUT, `Timed out waiting for peer bridge (${method})`));
      }, outerTimeoutMs);
      peerPending.set(id, { resolve, reject, timer, conn: ws });
      try {
        ws.send(payload);
      } catch {
        peerPending.delete(id);
        clearTimeout(timer);
        reject(new BridgeError(ERROR_CODES.PEER_NOT_READY, "Failed to send request via peer bridge."));
      }
    });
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

      if (!peerReady) return;

      if (msg.type === "ping") {
        try {
          ws.send(JSON.stringify({ type: "pong" }));
        } catch {
          // ignore
        }
        return;
      }
      if (msg.type === "pong") return;

      if (msg.type === "response" && peerPending.has(msg.id)) {
        const entry = peerPending.get(msg.id);
        const remoteErr = msg.ok ? null : buildRemoteError(msg.error);
        peerPending.delete(msg.id);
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
        rejectPeerPending(
          ws,
          new BridgeError(ERROR_CODES.PORT_CONFLICT, `Port ${cfg.port} failed CDPDeck peer authentication.`)
        );
        if (!shuttingDown) {
          setTimeout(() => void startTransport(), 5000);
        }
        return;
      }
      rejectPeerPending(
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

  async function startTransport() {
    if (shuttingDown) return;
    hub = createBridgeHub({ cfg, logger });
    try {
      await hub.start();
      isLeader = true;
      portConflict = false;
    } catch (err) {
      hub = null;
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

    if (method === "notifications/initialized") return;

    if (method === "notifications/cancelled") {
      const targetRpcId = params?.requestId;
      if (targetRpcId !== undefined && targetRpcId !== null && rpcToBridge.has(targetRpcId)) {
        const bridgeId = rpcToBridge.get(targetRpcId);
        if (isLeader && hub) {
          hub.cancelLocal(bridgeId);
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

    if (id === undefined) return;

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
          ? await hub.executeLocal(bridgeMethod, args, {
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

  await new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    let closed = false;

    function finishMcp() {
      if (closed) return;
      closed = true;
      shuttingDown = true;
      if (peerAuthCheckTimer) {
        clearTimeout(peerAuthCheckTimer);
        peerAuthCheckTimer = null;
      }
      if (peerHeartbeatTimer) {
        clearInterval(peerHeartbeatTimer);
        peerHeartbeatTimer = null;
      }
      if (peerWs) {
        try {
          peerWs.close();
        } catch {
          // ignore
        }
      }
      if (hub) {
        void hub.stop().catch(() => {});
      }
      resolve();
    }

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

    rl.on("close", finishMcp);
    process.stdin.on("end", finishMcp);
    process.stdin.on("error", finishMcp);
  });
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
  await runMcpServer();
  process.exit(0);
}
