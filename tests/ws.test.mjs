import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWsServer } from "../server/ws.mjs";
import { rawUpgrade } from "./helpers/raw-ws.mjs";

async function withWsServer(opts, fn) {
  const srv = await createWsServer({ host: "127.0.0.1", port: 0, ...opts });
  const port = srv.address().port;
  try {
    await fn({ srv, port });
  } finally {
    srv.closeAll();
  }
}

describe("ws.mjs RFC 6455 hardening", () => {
  it("rejects invalid handshake headers with 400", async () => {
    await withWsServer({ onConnection() {} }, async ({ port }) => {
      const r1 = await rawUpgrade({ port, headers: { Upgrade: "http" } });
      assert.equal(r1.upgraded, false);
      assert.equal(r1.status, 400);

      const r2 = await rawUpgrade({ port, headers: { "Sec-WebSocket-Version": "12" } });
      assert.equal(r2.upgraded, false);
      assert.equal(r2.status, 400);

      const r3 = await rawUpgrade({ port, headers: { "Sec-WebSocket-Key": "short" } });
      assert.equal(r3.upgraded, false);
      assert.equal(r3.status, 400);
    });
  });

  it("closes with 1002 on unmasked client frame", async () => {
    await withWsServer({ onConnection() {} }, async ({ port }) => {
      const c = await rawUpgrade({ port });
      assert.equal(c.upgraded, true);
      c.sendFrame({ opcode: 0x1, masked: false, payload: "hello" });
      const closed = await c.waitForClose();
      assert.equal(closed.code, 1002);
      c.close();
    });
  });

  it("closes with 1002 on non-zero RSV bits", async () => {
    await withWsServer({ onConnection() {} }, async ({ port }) => {
      const c = await rawUpgrade({ port });
      c.sendFrame({ opcode: 0x1, rsv: 1, payload: "hello" });
      const closed = await c.waitForClose();
      assert.equal(closed.code, 1002);
      c.close();
    });
  });

  it("closes with 1002 on control frame > 125 bytes", async () => {
    await withWsServer({ onConnection() {} }, async ({ port }) => {
      const c = await rawUpgrade({ port });
      // Raw ping with 126-byte extended length marker
      c.sendFrame({ opcode: 0x9, payload: Buffer.alloc(126, 0x41) });
      const closed = await c.waitForClose();
      assert.equal(closed.code, 1002);
      c.close();
    });
  });

  it("closes with 1009 on oversized frame", async () => {
    await withWsServer({ maxMessageBytes: 1024, onConnection() {} }, async ({ port }) => {
      const c = await rawUpgrade({ port });
      c.sendFrame({ opcode: 0x1, payload: Buffer.alloc(2048, 0x61) });
      const closed = await c.waitForClose();
      assert.equal(closed.code, 1009);
      c.close();
    });
  });

  it("closes with 1007 on invalid UTF-8 payload", async () => {
    await withWsServer({ onConnection() {} }, async ({ port }) => {
      const c = await rawUpgrade({ port });
      c.sendFrame({ opcode: 0x1, payload: Buffer.from([0xff, 0xfe, 0xfd]) });
      const closed = await c.waitForClose();
      assert.equal(closed.code, 1007);
      c.close();
    });
  });

  it("closes with 1003 on binary frames", async () => {
    await withWsServer({ onConnection() {} }, async ({ port }) => {
      const c = await rawUpgrade({ port });
      c.sendFrame({ opcode: 0x2, payload: Buffer.from([1, 2, 3]) });
      const closed = await c.waitForClose();
      assert.equal(closed.code, 1003);
      c.close();
    });
  });

  it("reassembles fragmented text messages and echoes ping with pong", async () => {
    const received = [];
    await withWsServer(
      {
        onConnection(conn) {
          conn.on("message", (m) => received.push(m));
        }
      },
      async ({ port }) => {
        const c = await rawUpgrade({ port });
        c.sendFrame({ opcode: 0x9, payload: Buffer.from("hi") });
        const pong = await c.nextFrame();
        assert.equal(pong.opcode, 0xa);
        assert.equal(pong.payload.toString("utf8"), "hi");

        c.sendFrame({ opcode: 0x1, fin: false, payload: "hel" });
        c.sendFrame({ opcode: 0x0, fin: false, payload: "lo " });
        c.sendFrame({ opcode: 0x0, fin: true, payload: "world" });
        await new Promise((r) => setTimeout(r, 40));
        assert.deepEqual(received, ["hello world"]);
        c.close();
      }
    );
  });

  it("closes with 1002 on 1-byte close payload and invalid close code", async () => {
    await withWsServer({ onConnection() {} }, async ({ port }) => {
      const c1 = await rawUpgrade({ port });
      c1.sendFrame({ opcode: 0x8, payload: Buffer.from([0x03]) });
      const closed1 = await c1.waitForClose();
      assert.equal(closed1.code, 1002);
      c1.close();

      const c2 = await rawUpgrade({ port });
      const badCode = Buffer.alloc(2);
      badCode.writeUInt16BE(1005, 0);
      c2.sendFrame({ opcode: 0x8, payload: badCode });
      const closed2 = await c2.waitForClose();
      assert.equal(closed2.code, 1002);
      c2.close();
    });
  });

  it("closes with 1002 on non-minimal 16-bit extended payload length", async () => {
    await withWsServer({ onConnection() {} }, async ({ port }) => {
      const c = await rawUpgrade({ port });
      // RFC 6455 §5.2: payload length 10 MUST NOT use 16-bit extended encoding (126)
      const header = Buffer.from([0x81, 0x80 | 126, 0x00, 0x0a, 0x00, 0x00, 0x00, 0x00]);
      const payload = Buffer.alloc(10, 0x61);
      c.sendRaw(Buffer.concat([header, payload]));
      const closed = await c.waitForClose();
      assert.equal(closed.code, 1002);
      c.close();
    });
  });
});
