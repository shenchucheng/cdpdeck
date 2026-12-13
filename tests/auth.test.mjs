import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWsServer } from "../server/ws.mjs";
import { createUpgradeVerifier, verifyToken } from "../server/auth.mjs";
import { rawUpgrade } from "./helpers/raw-ws.mjs";

const EXT_ID = "mmdegpmpnimlccajofokjlammaegafpo";
const TOKEN = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

describe("auth.mjs & connection handshake security", () => {
  it("rejects evil Origin on /extension and any Origin on /peer with 403", async () => {
    let verifier;
    const srv = await createWsServer({
      host: "127.0.0.1",
      port: 0,
      verifyUpgrade: (req) => verifier(req),
      onConnection() {}
    });
    const port = srv.address().port;
    verifier = createUpgradeVerifier({ port, allowedExtensionIds: [EXT_ID] });

    try {
      const r1 = await rawUpgrade({
        port,
        path: "/extension",
        headers: { Origin: "https://evil.com" }
      });
      assert.equal(r1.upgraded, false);
      assert.equal(r1.status, 403);

      const r2 = await rawUpgrade({
        port,
        path: "/peer",
        headers: { Origin: "https://evil.com" }
      });
      assert.equal(r2.upgraded, false);
      assert.equal(r2.status, 403);

      const r3 = await rawUpgrade({
        port,
        path: "/peer",
        headers: { Host: `evil.com:${port}` }
      });
      assert.equal(r3.upgraded, false);
      assert.equal(r3.status, 403);

      const r4 = await rawUpgrade({
        port,
        path: "/other"
      });
      assert.equal(r4.upgraded, false);
      assert.equal(r4.status, 403);
    } finally {
      srv.closeAll();
    }
  });

  it("verifies token timing-safely", () => {
    assert.equal(verifyToken(TOKEN, TOKEN), true);
    assert.equal(verifyToken("wrong", TOKEN), false);
    assert.equal(verifyToken("", TOKEN), false);
    assert.equal(verifyToken(TOKEN.slice(0, -1) + "0", TOKEN), false);
  });
});
