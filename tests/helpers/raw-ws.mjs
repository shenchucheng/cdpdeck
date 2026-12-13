import crypto from "node:crypto";
import net from "node:net";

export function encodeClientFrame({
  opcode = 0x1,
  fin = true,
  rsv = 0,
  masked = true,
  payload = Buffer.alloc(0),
  overrideLen7 = null
}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  const len = data.length;
  let header;
  if (overrideLen7 !== null) {
    header = Buffer.alloc(2);
    header[0] = (fin ? 0x80 : 0) | ((rsv & 0x7) << 4) | (opcode & 0x0f);
    header[1] = (masked ? 0x80 : 0) | (overrideLen7 & 0x7f);
  } else if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = (fin ? 0x80 : 0) | ((rsv & 0x7) << 4) | (opcode & 0x0f);
    header[1] = (masked ? 0x80 : 0) | len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = (fin ? 0x80 : 0) | ((rsv & 0x7) << 4) | (opcode & 0x0f);
    header[1] = (masked ? 0x80 : 0) | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = (fin ? 0x80 : 0) | ((rsv & 0x7) << 4) | (opcode & 0x0f);
    header[1] = (masked ? 0x80 : 0) | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  if (!masked) {
    return Buffer.concat([header, data]);
  }
  const maskKey = crypto.randomBytes(4);
  const maskedPayload = Buffer.from(data);
  for (let i = 0; i < maskedPayload.length; i++) {
    maskedPayload[i] ^= maskKey[i & 3];
  }
  return Buffer.concat([header, maskKey, maskedPayload]);
}

export function rawUpgrade({
  port,
  host = "127.0.0.1",
  path = "/peer",
  headers = {}
}) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    socket.setNoDelay(true);
    let handshakeDone = false;
    let rawBuf = Buffer.alloc(0);
    const frameWaiters = [];
    const frames = [];
    let closedInfo = null;
    const closeWaiters = [];

    function parseServerFrames() {
      while (rawBuf.length >= 2) {
        const b0 = rawBuf[0];
        const b1 = rawBuf[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        let payloadLen = b1 & 0x7f;
        let offset = 2;
        if (payloadLen === 126) {
          if (rawBuf.length < 4) return;
          payloadLen = rawBuf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (rawBuf.length < 10) return;
          payloadLen = Number(rawBuf.readBigUInt64BE(2));
          offset = 10;
        }
        if (rawBuf.length < offset + payloadLen) return;
        const payload = Buffer.from(rawBuf.subarray(offset, offset + payloadLen));
        rawBuf = rawBuf.subarray(offset + payloadLen);

        const frame = { fin, opcode, payload };
        if (opcode === 0x8) {
          const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
          const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
          closedInfo = { code, reason };
        }
        if (frameWaiters.length > 0) {
          const w = frameWaiters.shift();
          w.resolve(frame);
        } else {
          frames.push(frame);
        }
      }
    }

    socket.on("data", (chunk) => {
      rawBuf = Buffer.concat([rawBuf, chunk]);
      if (!handshakeDone) {
        const idx = rawBuf.indexOf("\r\n\r\n");
        if (idx === -1) return;
        handshakeDone = true;
        const headerBlock = rawBuf.subarray(0, idx).toString("utf8");
        rawBuf = rawBuf.subarray(idx + 4);
        const statusLine = headerBlock.split("\r\n")[0] || "";
        const statusMatch = /^HTTP\/1\.\d\s+(\d+)/.exec(statusLine);
        const status = statusMatch ? Number(statusMatch[1]) : 0;

        if (status !== 101) {
          socket.destroy();
          resolve({ upgraded: false, status, statusLine, headerBlock });
          return;
        }

        const client = {
          upgraded: true,
          status,
          socket,
          sendRaw(buf) {
            socket.write(buf);
          },
          sendFrame(opts) {
            socket.write(encodeClientFrame(opts));
          },
          sendText(text) {
            socket.write(encodeClientFrame({ opcode: 0x1, payload: text }));
          },
          sendJson(obj) {
            client.sendText(JSON.stringify(obj));
          },
          nextFrame(timeoutMs = 3000) {
            if (frames.length > 0) return Promise.resolve(frames.shift());
            if (closedInfo) return Promise.resolve({ opcode: 0x8, code: closedInfo.code, payload: Buffer.alloc(0) });
            return new Promise((res, rej) => {
              const timer = setTimeout(() => {
                const i = frameWaiters.indexOf(entry);
                if (i !== -1) frameWaiters.splice(i, 1);
                rej(new Error("Timed out waiting for WS frame"));
              }, timeoutMs);
              const entry = {
                resolve: (f) => {
                  clearTimeout(timer);
                  res(f);
                },
                reject: (e) => {
                  clearTimeout(timer);
                  rej(e);
                }
              };
              frameWaiters.push(entry);
            });
          },
          async nextJson(timeoutMs = 3000) {
            while (true) {
              const f = await client.nextFrame(timeoutMs);
              if (f.opcode === 0x9) {
                client.sendFrame({ opcode: 0xa, payload: f.payload });
                continue;
              }
              if (f.opcode === 0xa) continue;
              if (f.opcode === 0x8) throw new Error(`Closed with ${closedInfo?.code}`);
              return JSON.parse(f.payload.toString("utf8"));
            }
          },
          waitForClose(timeoutMs = 3000) {
            if (closedInfo) return Promise.resolve(closedInfo);
            return new Promise((res, rej) => {
              const timer = setTimeout(() => rej(new Error("Timed out waiting for WS close")), timeoutMs);
              closeWaiters.push((info) => {
                clearTimeout(timer);
                res(info);
              });
            });
          },
          close() {
            try {
              socket.destroy();
            } catch {
              // ignore
            }
          }
        };

        parseServerFrames();
        resolve(client);
        return;
      }
      parseServerFrames();
    });

    socket.on("close", () => {
      if (!handshakeDone) {
        resolve({ upgraded: false, status: 0, statusLine: "CONNECTION_CLOSED" });
        return;
      }
      if (!closedInfo) {
        closedInfo = { code: 1006, reason: "" };
      }
      while (closeWaiters.length > 0) {
        closeWaiters.shift()(closedInfo);
      }
    });

    socket.on("error", (err) => {
      if (!handshakeDone) reject(err);
    });

    socket.on("connect", () => {
      const defaultHeaders = {
        Host: `${host}:${port}`,
        Upgrade: "websocket",
        Connection: "Upgrade",
        "Sec-WebSocket-Key": crypto.randomBytes(16).toString("base64"),
        "Sec-WebSocket-Version": "13"
      };
      const merged = { ...defaultHeaders, ...headers };
      const lines = [`GET ${path} HTTP/1.1`];
      for (const [k, v] of Object.entries(merged)) {
        if (v !== undefined && v !== null) {
          lines.push(`${k}: ${v}`);
        }
      }
      lines.push("", "");
      socket.write(lines.join("\r\n"));
    });
  });
}
