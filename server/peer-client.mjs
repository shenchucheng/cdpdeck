// CDPDeck v2 — Lightweight Authenticated /peer Client & Health Check
import http from "node:http";
import {
  BRIDGE_PROTOCOL_VERSION,
  computePeerClientProof,
  computePeerServerProof,
  generateNonce,
  isValidNonce,
  verifyHmacProof
} from "./auth.mjs";
import { BridgeError, ERROR_CODES } from "./errors.mjs";
import { buildRemoteError } from "./hub.mjs";

export function checkHubHealth({ host = "127.0.0.1", port = 19222, timeoutMs = 1500 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    const req = http.request(
      {
        host,
        port,
        path: "/",
        method: "GET",
        timeout: timeoutMs
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          if (res.statusCode !== 200) {
            done({ ok: false });
            return;
          }
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            if (parsed && parsed.ok === true && parsed.service === "cdpdeck") {
              done({
                ok: true,
                service: parsed.service,
                protocol: parsed.protocol ?? null
              });
              return;
            }
          } catch {
            // ignore
          }
          done({ ok: false });
        });
      }
    );

    req.on("timeout", () => {
      try {
        req.destroy();
      } catch {
        // ignore
      }
      done({ ok: false });
    });
    req.on("error", () => done({ ok: false }));
    req.end();
  });
}

export function connectOneShotPeer({ host = "127.0.0.1", port = 19222, token, authTimeoutMs = 5000 }) {
  if (!token) {
    return Promise.reject(new BridgeError(ERROR_CODES.UNAUTHORIZED, "Missing CDPDeck pairing token."));
  }

  return new Promise((resolve, reject) => {
    let ws;
    try {
      ws = new WebSocket(`ws://${host}:${port}/peer`);
    } catch (err) {
      reject(new BridgeError(ERROR_CODES.PEER_NOT_READY, `Failed to connect to ws://${host}:${port}/peer: ${err?.message || err}`));
      return;
    }

    let settled = false;
    let peerReady = false;
    let challengeHandled = false;
    let expectedServerProof = "";
    let reqSeq = 1;
    const inflight = new Map(); // id -> { resolve, reject, timer }

    const authTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(
          new BridgeError(
            ERROR_CODES.PORT_CONFLICT,
            `Port ${port} did not complete CDPDeck peer authentication within ${authTimeoutMs}ms.`
          )
        );
      }
    }, authTimeoutMs);

    function failAllInflight(err) {
      for (const [id, entry] of inflight.entries()) {
        inflight.delete(id);
        clearTimeout(entry.timer);
        entry.reject(err);
      }
    }

    function close() {
      clearTimeout(authTimer);
      failAllInflight(new BridgeError(ERROR_CODES.PEER_NOT_READY, "Peer client closed."));
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(1000, "done");
        }
      } catch {
        // ignore
      }
    }

    function request(method, params = {}, { timeoutMs = 18000, deadline = Date.now() + 15000 } = {}) {
      if (!peerReady || ws.readyState !== WebSocket.OPEN) {
        return Promise.reject(
          new BridgeError(ERROR_CODES.PEER_NOT_READY, `Peer bridge on ws://${host}:${port}/peer is not connected.`)
        );
      }
      const id = `cli-${process.pid}-${reqSeq++}`;
      const payload = JSON.stringify({
        type: "request",
        id,
        method,
        params: { ...(params || {}), __deadline: deadline }
      });

      return new Promise((resReq, rejReq) => {
        const timer = setTimeout(() => {
          inflight.delete(id);
          if (ws.readyState === WebSocket.OPEN && peerReady) {
            try {
              ws.send(JSON.stringify({ type: "cancel", id }));
            } catch {
              // ignore
            }
          }
          rejReq(new BridgeError(ERROR_CODES.TIMEOUT, `Timed out waiting for CDPDeck hub (${method})`));
        }, timeoutMs);

        inflight.set(id, { resolve: resReq, reject: rejReq, timer });
        try {
          ws.send(payload);
        } catch (err) {
          inflight.delete(id);
          clearTimeout(timer);
          rejReq(new BridgeError(ERROR_CODES.PEER_NOT_READY, `Failed to send request to hub: ${err?.message || err}`));
        }
      });
    }

    function cancel(id) {
      if (ws.readyState === WebSocket.OPEN && peerReady) {
        try {
          ws.send(JSON.stringify({ type: "cancel", id }));
        } catch {
          // ignore
        }
      }
    }

    ws.addEventListener("message", (ev) => {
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
          !isValidNonce(msg.nonce)
        ) {
          clearTimeout(authTimer);
          if (!settled) {
            settled = true;
            reject(new BridgeError(ERROR_CODES.PORT_CONFLICT, `Port ${port} returned an invalid CDPDeck challenge.`));
          }
          try {
            ws.close();
          } catch {
            // ignore
          }
          return;
        }
        const clientNonce = generateNonce();
        const clientProof = computePeerClientProof(token, msg.nonce, clientNonce);
        expectedServerProof = computePeerServerProof(token, msg.nonce, clientNonce);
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

      if (!peerReady && msg.type === "auth_ok") {
        clearTimeout(authTimer);
        if (
          msg.protocol !== BRIDGE_PROTOCOL_VERSION ||
          !expectedServerProof ||
          !verifyHmacProof(msg.proof, expectedServerProof)
        ) {
          if (!settled) {
            settled = true;
            reject(new BridgeError(ERROR_CODES.PORT_CONFLICT, `Port ${port} failed CDPDeck server proof verification.`));
          }
          try {
            ws.close();
          } catch {
            // ignore
          }
          return;
        }
        peerReady = true;
        if (!settled) {
          settled = true;
          resolve({ request, cancel, close });
        }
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

      if (msg.type === "response" && inflight.has(msg.id)) {
        const entry = inflight.get(msg.id);
        inflight.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.ok) entry.resolve(msg.result);
        else entry.reject(buildRemoteError(msg.error));
      }
    });

    ws.addEventListener("close", (ev) => {
      clearTimeout(authTimer);
      if (!settled) {
        settled = true;
        const code = ev?.code === 4001 ? ERROR_CODES.UNAUTHORIZED : ERROR_CODES.PEER_NOT_READY;
        reject(
          new BridgeError(
            code,
            `Failed to connect to CDPDeck peer bridge on ws://${host}:${port}/peer (close=${ev?.code || 0}).`
          )
        );
        return;
      }
      failAllInflight(
        new BridgeError(
          ERROR_CODES.PEER_NOT_READY,
          `Peer bridge on ws://${host}:${port}/peer closed (code=${ev?.code || 0}).`
        )
      );
    });

    ws.addEventListener("error", () => {
      try {
        ws.close();
      } catch {
        // ignore
      }
    });
  });
}
