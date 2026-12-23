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
import {
  computeMonitorWindowBounds,
  formatActivitySummary,
  monitorKeyFor,
  parseMonitorHash,
  resolveMonitorTargetTab,
  shouldStopScreencast
} from "../extension/lib/monitor.js";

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

  it("formats redacted Live Monitor summaries, computes bounds, resolves targets, and ref-counts screencast", () => {
    // Secrets, query tokens, eval code, and local file paths must never leak into monitor summaries
    const typeSecret = formatActivitySummary("type", { ref: "g1e5", text: "SuperSecret!", redactResult: true });
    assert.equal(typeSecret, "输入 [g1e5]（已脱敏）");
    assert.equal(typeSecret.includes("SuperSecret!"), false);

    const typePlain = formatActivitySummary("type", { selector: "#q", text: "hello world" });
    assert.equal(typePlain, "输入文本 #q");
    assert.equal(typePlain.includes("hello world"), false);

    const nav = formatActivitySummary("navigate", { url: "https://example.com/login?token=abc123" });
    assert.equal(nav.includes("abc123"), false);
    assert.equal(nav.includes("<redacted>"), true);

    const ev = formatActivitySummary("evaluate", { expression: "document.cookie" });
    assert.equal(ev, "执行页面脚本");
    assert.equal(ev.includes("cookie"), false);

    const up = formatActivitySummary("upload_file", { files: ["C:\\secret\\a.csv", "C:\\secret\\b.csv"] });
    assert.equal(up, "静默上传 2 个文件");
    assert.equal(up.includes("secret"), false);

    assert.equal(formatActivitySummary("click", { ref: "g2e1" }, false, "OCCLUDED"), "点击 [g2e1]（OCCLUDED）");

    // Window bounds placed at bottom-right and clamped >= 0
    assert.deepEqual(computeMonitorWindowBounds({ left: 100, top: 50, width: 1920, height: 1080 }), {
      width: 480,
      height: 360,
      left: 1516,
      top: 746
    });
    assert.deepEqual(computeMonitorWindowBounds({ left: 0, top: 0, width: 200, height: 200 }), {
      width: 480,
      height: 360,
      left: 0,
      top: 0
    });

    // Screencast ref-counting across recording + monitor subscribers
    const activeRecordings = new Map([[10, { recordingId: "r1" }]]);
    const monitorSubscribersByTab = new Map([[10, new Set(["p1"])], [20, new Set(["p2"])]]);
    assert.equal(shouldStopScreencast(10, { activeRecordings, monitorSubscribersByTab }), false);
    assert.equal(shouldStopScreencast(20, { activeRecordings, monitorSubscribersByTab }), false);
    monitorSubscribersByTab.get(20).clear();
    assert.equal(shouldStopScreencast(20, { activeRecordings, monitorSubscribersByTab }), true);
    activeRecordings.delete(10);
    assert.equal(shouldStopScreencast(10, { activeRecordings, monitorSubscribersByTab }), false);
    monitorSubscribersByTab.get(10).clear();
    assert.equal(shouldStopScreencast(10, { activeRecordings, monitorSubscribersByTab }), true);

    // Side-pane panel lease keeps screencast alive until expiry
    const panelSubscribersByTab = new Map([[10, 2000]]);
    assert.equal(
      shouldStopScreencast(10, { activeRecordings, monitorSubscribersByTab, panelSubscribersByTab, now: 1500 }),
      false
    );
    assert.equal(
      shouldStopScreencast(10, { activeRecordings, monitorSubscribersByTab, panelSubscribersByTab, now: 2000 }),
      true
    );

    // Target resolution for auto / pin_session / pin_tab
    const ownedTabs = [
      { tabId: 1, sid: "s1", lastUsed: 10 },
      { tabId: 2, sid: "s1", lastUsed: 30 },
      { tabId: 3, sid: "s2", lastUsed: 20 }
    ];
    assert.equal(resolveMonitorTargetTab({ mode: "auto", lastActiveTabId: 1, ownedTabs }), 1);
    assert.equal(resolveMonitorTargetTab({ mode: "auto", lastActiveTabId: 99, ownedTabs }), 2);
    assert.equal(resolveMonitorTargetTab({ mode: "pin_session", pinnedSid: "s2", lastActiveTabId: 2, ownedTabs }), 3);
    assert.equal(resolveMonitorTargetTab({ mode: "pin_session", pinnedSid: "s1", lastActiveTabId: 1, ownedTabs }), 1);
    assert.equal(resolveMonitorTargetTab({ mode: "pin_tab", pinnedTabId: 3, ownedTabs }), 3);
    assert.equal(resolveMonitorTargetTab({ mode: "pin_tab", pinnedTabId: 999, ownedTabs }), null);

    // Per-group key, hash parsing, and staggered bounds for multi-window monitors
    assert.equal(monitorKeyFor(null), "auto");
    assert.equal(monitorKeyFor("  sess-a "), "sid:sess-a");
    assert.deepEqual(parseMonitorHash(""), {
      key: "auto",
      boundSid: null,
      mode: "auto",
      pinnedSid: null,
      pinnedTabId: null
    });
    assert.deepEqual(parseMonitorHash("#sid=sess-a"), {
      key: "sid:sess-a",
      boundSid: "sess-a",
      mode: "pin_session",
      pinnedSid: "sess-a",
      pinnedTabId: null
    });
    assert.deepEqual(parseMonitorHash("#sid=sess-a&tab=42"), {
      key: "sid:sess-a",
      boundSid: "sess-a",
      mode: "pin_tab",
      pinnedSid: "sess-a",
      pinnedTabId: 42
    });
    const b0 = computeMonitorWindowBounds({ left: 100, top: 50, width: 1920, height: 1080 }, { slotIndex: 0 });
    const b1 = computeMonitorWindowBounds({ left: 100, top: 50, width: 1920, height: 1080 }, { slotIndex: 1 });
    assert.equal(b0.left, b1.left);
    assert.ok(b1.top < b0.top, "slotIndex=1 should stagger above slotIndex=0");
  });
});
