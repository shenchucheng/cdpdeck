import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertAllowedUrl, assertTabAllowed, redactUrl } from "../extension/lib/policy.js";
import { createOwnershipStore, formatGroupTitle, validateSessionId } from "../extension/lib/ownership.js";
import { createLockManager } from "../extension/lib/locks.js";
import { computeBackoffMs } from "../extension/lib/backoff.js";
import { ERROR_CODES } from "../extension/lib/errors.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

function makeMemoryStorage() {
  const map = new Map();
  return {
    async get(k) {
      return map.get(k);
    },
    async set(k, v) {
      map.set(k, structuredClone(v));
    }
  };
}

describe("extension/lib pure modules", () => {
  it("keeps server/errors.mjs and extension/lib/errors.js identical", () => {
    const a = fs.readFileSync(path.join(rootDir, "server", "errors.mjs"), "utf8");
    const b = fs.readFileSync(path.join(rootDir, "extension", "lib", "errors.js"), "utf8");
    assert.equal(a, b);
  });

  it("enforces URL policy and redaction", () => {
    assert.equal(assertAllowedUrl("https://example.com/a?x=1"), "https://example.com/a?x=1");
    assert.equal(assertAllowedUrl("about:blank", { allowBlank: true }), "about:blank");
    assert.throws(() => assertAllowedUrl("about:blank", { allowBlank: false }), (e) => e.code === ERROR_CODES.URL_BLOCKED);
    assert.throws(() => assertAllowedUrl("chrome://settings"), (e) => e.code === ERROR_CODES.URL_BLOCKED);
    assert.throws(() => assertAllowedUrl("file:///C:/secret.txt"), (e) => e.code === ERROR_CODES.URL_BLOCKED);
    assert.throws(() => assertAllowedUrl("devtools://devtools/bundled/inspector.html"), (e) => e.code === ERROR_CODES.URL_BLOCKED);
    assert.throws(() => assertTabAllowed({ incognito: true, url: "https://example.com" }), (e) => e.code === ERROR_CODES.URL_BLOCKED);

    assert.equal(redactUrl("https://example.com/api?token=secret&x=1"), "https://example.com/api?<redacted>");
    assert.equal(redactUrl("https://user:pass@example.com/path"), "https://example.com/path");
    assert.equal(redactUrl("about:blank"), "about:blank");
    assert.equal(redactUrl("data:text/html,secret"), "data:<redacted>");
    assert.equal(redactUrl("not a url"), "<redacted-url>");
  });

  it("enforces ownership, pickDefaultTab, release, and reconcile", async () => {
    const store = createOwnershipStore(makeMemoryStorage());
    await store.load();
    assert.throws(() => validateSessionId("bad session"), (e) => e.code === ERROR_CODES.INVALID_PARAMS);
    assert.throws(() => validateSessionId(" padded "), (e) => e.code === ERROR_CODES.INVALID_PARAMS);
    assert.equal(formatGroupTitle("abcdef123456"), "Deck·abcdef");
    assert.equal(formatGroupTitle("abcdef123456", "Custom"), "Custom");

    await store.registerTab(10, { sid: "sessA", origin: "created", windowId: 1, title: "A" });
    await new Promise((r) => setTimeout(r, 15));
    await store.registerTab(11, { sid: "sessA", origin: "attached", windowId: 1, title: "A" });
    await store.setGroup("sessA", 1, 99, "A");

    assert.equal(store.pickDefaultTab("sessA"), 11);
    assert.throws(() => store.assertOwned(10, "sessB"), (e) => e.code === ERROR_CODES.TAB_NOT_OWNED);
    assert.equal(store.isOwnedByOther(10, "sessB"), true);

    await store.reconcile([10], [99], new Map([[10, { windowId: 1, groupId: 77 }]]));
    assert.equal(store.getTab(11), null);
    assert.equal(store.getTab(10), null);

    await store.registerTab(12, { sid: "sessA", origin: "created", windowId: 1, title: "A" });
    await store.setGroup("sessA", 1, 99, "A");
    await store.reconcile([12], [99], new Map([[12, { windowId: 1, groupId: 99 }]]), { coldBrowserStart: true });
    assert.equal(store.getTab(12), null);
    assert.equal(store.getGroupId("sessA", 1), null);

    await store.registerTab(10, { sid: "sessA", origin: "created", windowId: 1, title: "A" });
    await store.release(10);
    assert.equal(store.pickDefaultTab("sessA"), null);

    // Prototype property names must not leak inherited functions/values
    assert.equal(store.getTitle("constructor"), null);
    assert.equal(store.getTitle("toString"), null);
    assert.equal(store.getGroupId("constructor", 1), null);
    assert.equal(store.getTab("constructor"), null);

    // Serialized write queue: getSessionIdForGroupId, shouldCommit abort, and failed save atomicity
    await store.setGroup("sessA", 1, 123, "A");
    assert.equal(store.getSessionIdForGroupId(123), "sessA");
    assert.equal(store.getSessionIdForGroupId(999), null);
    const aborted = await store.registerTab(50, {
      sid: "sessA",
      origin: "created",
      windowId: 1,
      shouldCommit: () => false
    });
    assert.equal(aborted, null);
    assert.equal(store.getTab(50), null);
  });

  it("serializes concurrent operations per key in locks.js", async () => {
    const locks = createLockManager();
    const order = [];
    await Promise.all([
      locks.withLock("tab:1", async () => {
        order.push("start-1");
        await new Promise((r) => setTimeout(r, 30));
        order.push("end-1");
      }),
      locks.withLock("tab:1", async () => {
        order.push("start-2");
        order.push("end-2");
      })
    ]);
    assert.deepEqual(order, ["start-1", "end-1", "start-2", "end-2"]);
  });

  it("computes jittered exponential backoff within bounds", () => {
    for (let attempt = 0; attempt < 6; attempt++) {
      const v = computeBackoffMs(attempt);
      const base = Math.min(1000 * Math.pow(2, attempt), 10000);
      assert.ok(v >= Math.floor(base * 0.8) && v <= Math.ceil(base * 1.2), `backoff=${v} base=${base}`);
    }
  });
});
