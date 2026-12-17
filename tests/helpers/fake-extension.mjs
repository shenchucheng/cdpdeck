import { rawUpgrade } from "./raw-ws.mjs";
import {
  computeExtensionClientProof,
  computeExtensionServerProof,
  generateNonce,
  verifyHmacProof
} from "../../server/auth.mjs";

export async function connectFakeExtension({
  port,
  extensionId,
  token,
  protocol = 2,
  respondToPing = true,
  onRequest = async () => ({ ok: true }),
  onCancel = () => {},
  onMessage = () => {}
}) {
  const client = await rawUpgrade({
    port,
    path: "/extension",
    headers: {
      Origin: `chrome-extension://${extensionId}`
    }
  });
  if (!client.upgraded) {
    throw new Error(`Fake extension upgrade failed: ${client.status}`);
  }

  const challenge = await client.nextJson(3000);
  if (!challenge || challenge.type !== "challenge" || !challenge.nonce) {
    client.close();
    throw new Error(`Expected leader challenge on /extension, got: ${JSON.stringify(challenge)}`);
  }

  const clientNonce = generateNonce();
  const proof = computeExtensionClientProof(token, extensionId, challenge.nonce, clientNonce);
  const expectedServerProof = computeExtensionServerProof(token, extensionId, challenge.nonce, clientNonce);

  client.sendJson({
    type: "hello",
    role: "extension",
    name: "cdpdeck",
    protocol,
    extensionId,
    version: "0.1.0",
    clientNonce,
    proof
  });

  const helloOk = await client.nextJson(3000);
  if (
    !helloOk ||
    helloOk.type !== "hello_ok" ||
    helloOk.protocol !== protocol ||
    !verifyHmacProof(helloOk.proof, expectedServerProof)
  ) {
    client.close();
    throw new Error(`Fake extension mutual auth failed: ${JSON.stringify(helloOk)}`);
  }

  let stopped = false;
  const loopPromise = (async () => {
    while (!stopped) {
      let frame;
      try {
        frame = await client.nextFrame(15000);
      } catch {
        break;
      }
      if (frame.opcode === 0x8) break;
      if (frame.opcode === 0x9) {
        if (respondToPing) client.sendFrame({ opcode: 0xa, payload: frame.payload });
        continue;
      }
      if (frame.opcode === 0xa) continue;
      if (frame.opcode !== 0x1) continue;

      let msg;
      try {
        msg = JSON.parse(frame.payload.toString("utf8"));
      } catch {
        continue;
      }
      if (msg.type === "ping") {
        if (respondToPing) client.sendJson({ type: "pong" });
        continue;
      }
      if (msg.type === "cancel") {
        onCancel(msg.id);
        continue;
      }
      onMessage(msg);
      if (msg.type === "request" && msg.id != null) {
        void (async () => {
          try {
            const result = await onRequest(msg.method, msg.params || {}, msg.id);
            if (!stopped) {
              client.sendJson({ type: "response", id: msg.id, ok: true, result });
            }
          } catch (err) {
            if (!stopped) {
              client.sendJson({
                type: "response",
                id: msg.id,
                ok: false,
                error: {
                  code: err.code || "INTERNAL",
                  message: err.message || String(err),
                  retryable: Boolean(err.retryable)
                }
              });
            }
          }
        })();
      }
    }
  })();

  return {
    client,
    loopPromise,
    close() {
      stopped = true;
      client.close();
    }
  };
}
