// Hardened RFC 6455 WebSocket server using only Node.js built-ins
import http from "node:http";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";

const WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const SEC_KEY_RE = /^[A-Za-z0-9+/]{22}==$/;
const VALID_OPCODES = new Set([0x0, 0x1, 0x2, 0x8, 0x9, 0xa]);

export const MAX_MESSAGE_BYTES = 16 * 1024 * 1024; // 16 MiB
export const MAX_SEND_QUEUE_BYTES = 32 * 1024 * 1024; // 32 MiB
export const MAX_FRAGMENTS = 1024;
export const MAX_CONNECTIONS = 32;

function isValidCloseCode(code) {
  if (code >= 1000 && code <= 1014) {
    return code !== 1004 && code !== 1005 && code !== 1006;
  }
  return code >= 3000 && code <= 4999;
}

export class WsConnection extends EventEmitter {
  constructor(
    socket,
    path,
    {
      maxMessageBytes = MAX_MESSAGE_BYTES,
      maxSendQueueBytes = MAX_SEND_QUEUE_BYTES,
      maxFragments = MAX_FRAGMENTS
    } = {}
  ) {
    super();
    this.socket = socket;
    this.path = path;
    this.closed = false;
    this.lastSeen = Date.now();
    this.maxMessageBytes = maxMessageBytes;
    this.maxSendQueueBytes = maxSendQueueBytes;
    this.maxFragments = maxFragments;

    this._chunks = [];
    this._bufLen = 0;
    this._fragOpcode = null;
    this._fragChunks = [];
    this._fragBytes = 0;
    this._fragCount = 0;
    this._utf8 = new TextDecoder("utf-8", { fatal: true });

    socket.on("data", (chunk) => this._onData(chunk));
    socket.on("close", () => this._markClosed());
    socket.on("error", () => this._markClosed());
  }

  _markClosed() {
    if (this.closed) return;
    this.closed = true;
    this._chunks = [];
    this._fragChunks = [];
    this.emit("close");
  }

  sendText(text) {
    if (this.closed || this.socket.destroyed) return false;
    const payload = Buffer.from(String(text), "utf8");
    return this._sendFrame(0x1, payload);
  }

  sendPing() {
    if (this.closed || this.socket.destroyed) return false;
    return this._sendFrame(0x9, Buffer.alloc(0));
  }

  close(code = 1000, reason = "") {
    if (this.closed) return;
    try {
      const validCode = isValidCloseCode(code) ? code : 1000;
      const reasonBuf = reason ? Buffer.from(String(reason).slice(0, 120), "utf8") : Buffer.alloc(0);
      const payload = Buffer.alloc(2 + reasonBuf.length);
      payload.writeUInt16BE(validCode, 0);
      reasonBuf.copy(payload, 2);
      this._sendFrame(0x8, payload);
    } catch {
      // ignore
    }
    this.socket.end();
    const sock = this.socket;
    if (!sock.destroyed) {
      const destroyTimer = setTimeout(() => {
        try {
          if (!sock.destroyed) sock.destroy();
        } catch {
          // ignore
        }
      }, 1000);
      if (typeof destroyTimer.unref === "function") destroyTimer.unref();
      sock.once("close", () => clearTimeout(destroyTimer));
    }
    this._markClosed();
  }

  terminate() {
    if (this.closed) return;
    try {
      this.socket.destroy();
    } catch {
      // ignore
    }
    this._markClosed();
  }

  _sendFrame(opcode, payload) {
    if (this.closed || this.socket.destroyed) return false;
    if (this.socket.writableLength > this.maxSendQueueBytes) {
      this.terminate();
      return false;
    }
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | opcode;
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    this.socket.write(Buffer.concat([header, payload]));
    return true;
  }

  _ensureFlatBuffer(minBytes) {
    if (this._bufLen < minBytes) return false;
    if (this._chunks.length > 1) {
      this._chunks = [Buffer.concat(this._chunks, this._bufLen)];
    }
    return true;
  }

  _peekHeader() {
    if (!this._ensureFlatBuffer(2)) return null;
    const buf = this._chunks[0];
    const b0 = buf[0];
    const b1 = buf[1];
    const fin = (b0 & 0x80) !== 0;
    const rsv = b0 & 0x70;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    const len7 = b1 & 0x7f;

    if (rsv !== 0) return { errorCode: 1002, reason: "Non-zero RSV bits" };
    if (!masked) return { errorCode: 1002, reason: "Unmasked client frame" };
    if (!VALID_OPCODES.has(opcode)) return { errorCode: 1002, reason: "Unsupported opcode" };

    const isControl = (opcode & 0x8) !== 0;
    if (isControl && (!fin || len7 >= 126)) {
      return { errorCode: 1002, reason: "Invalid control frame" };
    }

    let headerLen = 2;
    let payloadLen = len7;
    if (len7 === 126) {
      if (!this._ensureFlatBuffer(4)) return null;
      payloadLen = this._chunks[0].readUInt16BE(2);
      if (payloadLen < 126) {
        return { errorCode: 1002, reason: "Non-minimal 16-bit length encoding" };
      }
      headerLen = 4;
    } else if (len7 === 127) {
      if (!this._ensureFlatBuffer(10)) return null;
      const bigLen = this._chunks[0].readBigUInt64BE(2);
      if (bigLen < 65536n) {
        return { errorCode: 1002, reason: "Non-minimal 64-bit length encoding" };
      }
      if (bigLen > BigInt(this.maxMessageBytes)) {
        return { errorCode: 1009, reason: "Frame exceeds max message size" };
      }
      payloadLen = Number(bigLen);
      headerLen = 10;
    }

    if (payloadLen > this.maxMessageBytes) {
      return { errorCode: 1009, reason: "Frame exceeds max message size" };
    }

    return { fin, opcode, headerLen, payloadLen };
  }

  _onData(chunk) {
    if (this.closed) return;
    if (this._bufLen + chunk.length > this.maxMessageBytes + 4096) {
      this.close(1009, "Receive buffer exceeds max message size");
      return;
    }
    this._chunks.push(chunk);
    this._bufLen += chunk.length;

    while (!this.closed && this._bufLen >= 2) {
      const hdr = this._peekHeader();
      if (!hdr) return;
      if (hdr.errorCode) {
        this.close(hdr.errorCode, hdr.reason);
        return;
      }

      const { fin, opcode, headerLen, payloadLen } = hdr;
      const totalFrameLen = headerLen + 4 + payloadLen;
      if (!this._ensureFlatBuffer(totalFrameLen)) return;

      const buf = this._chunks[0];
      const maskKey = buf.subarray(headerLen, headerLen + 4);
      const payload = Buffer.from(buf.subarray(headerLen + 4, totalFrameLen));
      const rest = buf.subarray(totalFrameLen);
      this._chunks = rest.length > 0 ? [Buffer.from(rest)] : [];
      this._bufLen = rest.length;

      for (let i = 0; i < payload.length; i++) {
        payload[i] ^= maskKey[i & 3];
      }

      this.lastSeen = Date.now();

      if (opcode === 0x8) {
        if (payload.length === 1) {
          this.close(1002, "Invalid 1-byte close payload");
          return;
        }
        let closeCode = 1000;
        if (payload.length >= 2) {
          closeCode = payload.readUInt16BE(0);
          if (!isValidCloseCode(closeCode)) {
            this.close(1002, "Invalid close code");
            return;
          }
          if (payload.length > 2) {
            try {
              this._utf8.decode(payload.subarray(2));
            } catch {
              this.close(1007, "Invalid close reason UTF-8");
              return;
            }
          }
        }
        this.close(closeCode);
        return;
      }
      if (opcode === 0x9) {
        this._sendFrame(0xa, payload);
        continue;
      }
      if (opcode === 0xa) {
        continue;
      }

      if (opcode === 0x2) {
        if (this._fragOpcode !== null) {
          this.close(1002, "Unexpected data frame during fragmentation");
          return;
        }
        this.close(1003, "Binary frames are not supported");
        return;
      }

      if (opcode === 0x1) {
        if (this._fragOpcode !== null) {
          this.close(1002, "New frame started before previous fragment completed");
          return;
        }
        this._fragOpcode = opcode;
        this._fragChunks = [payload];
        this._fragBytes = payload.length;
        this._fragCount = 1;
      } else {
        if (this._fragOpcode === null) {
          this.close(1002, "Unexpected continuation frame");
          return;
        }
        this._fragCount += 1;
        if (this._fragCount > this.maxFragments) {
          this.close(1009, "Too many fragments");
          return;
        }
        this._fragBytes += payload.length;
        if (this._fragBytes > this.maxMessageBytes) {
          this.close(1009, "Fragmented message exceeds max message size");
          return;
        }
        this._fragChunks.push(payload);
      }

      if (fin && this._fragOpcode === 0x1) {
        const fullBuf =
          this._fragChunks.length === 1
            ? this._fragChunks[0]
            : Buffer.concat(this._fragChunks, this._fragBytes);
        this._fragOpcode = null;
        this._fragChunks = [];
        this._fragBytes = 0;
        this._fragCount = 0;

        let text;
        try {
          text = this._utf8.decode(fullBuf);
        } catch {
          this.close(1007, "Invalid UTF-8 payload");
          return;
        }
        this.emit("message", text);
      }
    }
  }
}

function rejectUpgrade(socket, status, text) {
  try {
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\n\r\n`);
  } catch {
    // ignore
  }
  socket.destroy();
}

export function createWsServer({
  host = "127.0.0.1",
  port = 19222,
  maxConnections = MAX_CONNECTIONS,
  maxMessageBytes = MAX_MESSAGE_BYTES,
  verifyUpgrade = null,
  onConnection
}) {
  const connections = new Set();
  const activeSockets = new Set();

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, service: "cdpdeck", protocol: 2 }));
  });

  server.on("upgrade", (req, socket, head) => {
    const upgradeHdr = String(req.headers.upgrade || "").toLowerCase();
    const versionHdr = String(req.headers["sec-websocket-version"] || "");
    const key = String(req.headers["sec-websocket-key"] || "");

    if (upgradeHdr !== "websocket" || versionHdr !== "13" || !SEC_KEY_RE.test(key)) {
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }

    if (verifyUpgrade) {
      const verdict = verifyUpgrade(req);
      if (!verdict?.ok) {
        rejectUpgrade(socket, verdict?.status || 403, "Forbidden");
        return;
      }
    }

    if (connections.size >= maxConnections || activeSockets.size >= maxConnections) {
      rejectUpgrade(socket, 503, "Service Unavailable");
      return;
    }

    activeSockets.add(socket);
    socket.once("close", () => activeSockets.delete(socket));

    socket.setTimeout(0);
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 15000);
    const accept = crypto
      .createHash("sha1")
      .update(key + WS_MAGIC)
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    const urlPath = new URL(req.url || "/", "http://127.0.0.1").pathname;
    const conn = new WsConnection(socket, urlPath, { maxMessageBytes });
    conn.origin = String(req.headers.origin || "");
    connections.add(conn);
    conn.on("close", () => connections.delete(conn));
    onConnection(conn);
    if (head && head.length > 0) {
      conn._onData(head);
    }
  });

  server.closeAll = () => {
    for (const c of connections) {
      c.terminate();
    }
    connections.clear();
    for (const s of activeSockets) {
      try {
        if (!s.destroyed) s.destroy();
      } catch {
        // ignore
      }
    }
    activeSockets.clear();
    server.close();
  };

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      resolve(server);
    });
  });
}
