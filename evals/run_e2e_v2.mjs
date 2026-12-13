// CDPDeck v2 Live End-to-End Evaluation Harness (via MCP stdio -> Windows Node -> Chrome v2)
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const WIN_NODE = process.env.CDPDECK_NODE || "/mnt/c/Program Files/nodejs/node.exe";
const WIN_USER = process.env.CDPDECK_WIN_USER || os.userInfo().username;
const WIN_USER_DIR = process.env.CDPDECK_WIN_DIR || `C:\\Users\\${WIN_USER}\\cdpdeck`;
const WSL_USER_DIR = process.env.CDPDECK_WSL_DIR || `/mnt/c/Users/${WIN_USER}/cdpdeck`;
const WIN_SERVER = `${WIN_USER_DIR}\\server\\index.mjs`;
const FIXTURE_PORT = Number(process.env.FIXTURE_PORT || 19444);
const FIXTURE_URL = `http://127.0.0.1:${FIXTURE_PORT}/`;

function spawnMcpClient() {
  const proc = spawn(WIN_NODE, [WIN_SERVER], {
    stdio: ["pipe", "pipe", "pipe"]
  });
  let buf = "";
  const waiters = new Map();
  const nullIdWaiters = [];
  let seq = 1;

  proc.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id !== undefined && msg.id !== null && waiters.has(msg.id)) {
        const w = waiters.get(msg.id);
        waiters.delete(msg.id);
        w.resolve(msg);
      } else if (msg.id === null && nullIdWaiters.length > 0) {
        const w = nullIdWaiters.shift();
        w.resolve(msg);
      }
    }
  });

  return {
    proc,
    sendRawParseErrorCheck(rawLine, timeoutMs = 5000) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const i = nullIdWaiters.indexOf(entry);
          if (i !== -1) nullIdWaiters.splice(i, 1);
          reject(new Error("Timed out waiting for -32700 parse error"));
        }, timeoutMs);
        const entry = {
          resolve: (m) => {
            clearTimeout(timer);
            resolve(m);
          }
        };
        nullIdWaiters.push(entry);
        proc.stdin.write(rawLine + "\n");
      });
    },
    call(method, params, timeoutMs = 25000) {
      const id = seq++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(id);
          reject(new Error(`RPC timeout (${method})`));
        }, timeoutMs);
        waiters.set(id, {
          resolve: (m) => {
            clearTimeout(timer);
            resolve(m);
          }
        });
        proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    },
    async tool(name, args) {
      const res = await this.call("tools/call", { name, arguments: args });
      const text = res.result?.content?.find((c) => c.type === "text")?.text;
      const parsed = text ? JSON.parse(text) : null;
      return { isError: Boolean(res.result?.isError), data: parsed, content: res.result?.content || [] };
    },
    kill() {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  };
}

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

async function waitForExtensionReady(client, sid, maxWaitMs = 15000) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    const r = await client.tool("tab", { action: "list", sessionId: sid });
    if (!r.isError || r.data?.code !== "EXTENSION_DISCONNECTED") {
      return r;
    }
    await new Promise((res) => setTimeout(res, 500));
  }
  console.error("EXTENSION_NEVER_CONNECTED");
  throw new Error("EXTENSION_NEVER_CONNECTED");
}

if (process.argv.includes("--check-paused")) {
  const c = spawnMcpClient();
  let code = 1;
  try {
    await c.call("initialize", { protocolVersion: "2025-06-18" });
    const r = await waitForExtensionReady(c, "e2e-pause-check");
    assert(r.isError === true && r.data?.code === "PAUSED", `Expected PAUSED, got ${JSON.stringify(r)}`);
    console.log("PASS  PAUSED check returned code=PAUSED");
    code = 0;
  } catch (err) {
    if (err.message === "EXTENSION_NEVER_CONNECTED") code = 2;
    else console.error(err.message);
  } finally {
    c.kill();
  }
  process.exit(code);
}

function startFixtureServer() {
  const wslFixtures = path.join(WSL_USER_DIR, "fixtures");
  fs.mkdirSync(wslFixtures, { recursive: true });
  fs.copyFileSync(path.join(rootDir, "tests", "fixtures", "page.html"), path.join(wslFixtures, "page.html"));
  fs.copyFileSync(path.join(rootDir, "tests", "fixtures", "serve.mjs"), path.join(wslFixtures, "serve.mjs"));

  return new Promise((resolve, reject) => {
    const servePath = `${WIN_USER_DIR}\\fixtures\\serve.mjs`;
    const proc = spawn(WIN_NODE, [servePath], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, FIXTURE_PORT: String(FIXTURE_PORT) }
    });
    const timer = setTimeout(() => reject(new Error("Fixture server start timeout")), 6000);
    proc.stdout.on("data", (d) => {
      if (String(d).includes("FIXTURE_READY")) {
        clearTimeout(timer);
        resolve(proc);
      }
    });
    proc.stderr.on("data", (d) => {
      process.stderr.write(`[fixture] ${d}`);
    });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Fixture server exited early (${code})`));
    });
  });
}

const results = [];
async function runCase(name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    results.push({ name, pass: true, ms: Date.now() - t0, detail: detail || "" });
    console.log(`PASS  [${Date.now() - t0}ms] ${name}${detail ? " — " + detail : ""}`);
  } catch (err) {
    results.push({ name, pass: false, ms: Date.now() - t0, detail: err.message });
    console.log(`FAIL  [${Date.now() - t0}ms] ${name} — ${err.message}`);
  }
}

const fixtureProc = await startFixtureServer();
let leader = spawnMcpClient();
let peer = null;

const suffix = Math.random().toString(36).slice(2, 8);
const sidA = `e2e-a-${suffix}`;
const sidB = `e2e-b-${suffix}`;
const sidC = `e2e-c-${suffix}`;

let tabA = null;
let popupTabId = null;

try {
  await runCase("1. initialize, tools/list, and -32700 malformed JSON parse error", async () => {
    const init = await leader.call("initialize", { protocolVersion: "2025-06-18" });
    assert(init.result.protocolVersion === "2025-06-18", "protocolVersion mismatch");
    const list = await leader.call("tools/list", {});
    assert(list.result.tools.length === 8, `expected 8 tools, got ${list.result.tools.length}`);
    const badJson = await leader.sendRawParseErrorCheck("{broken-json");
    assert(badJson.error?.code === -32700, `expected -32700, got ${JSON.stringify(badJson)}`);
    return "protocol=2025-06-18, 8 tools, -32700 ok";
  });

  await waitForExtensionReady(leader, sidA);

  await runCase("2. Session A opens fixture page in background", async () => {
    const r = await leader.tool("tab", {
      action: "open",
      sessionId: sidA,
      sessionTitle: "E2E-A",
      url: FIXTURE_URL,
      active: false
    });
    assert(!r.isError, JSON.stringify(r.data));
    tabA = r.data.tabId;
    assert(typeof tabA === "number" && r.data.active === false, "tabA not opened in background");
    assert(r.data.groupTitle === "E2E-A", `expected groupTitle=E2E-A, got ${JSON.stringify(r.data)}`);
    return `tabId=${tabA}, group=${r.data.groupTitle}`;
  });

  let oldTextRef = null;
  await runCase("3. snapshot redacts password (s3cret), uses g1eN refs, paginates with offset", async () => {
    const s1 = await leader.tool("snapshot", { sessionId: sidA, tabId: tabA, maxElements: 10, offset: 0 });
    assert(!s1.isError, JSON.stringify(s1.data));
    const rawStr = JSON.stringify(s1.data);
    assert(!rawStr.includes("s3cret"), "password leaked in snapshot");
    assert(!rawStr.includes("998877"), "one-time-code leaked in snapshot");
    assert(s1.data.elements[0]?.ref?.startsWith("g1e"), `unexpected ref: ${s1.data.elements[0]?.ref}`);
    const pwdEl = s1.data.elements.find((e) => e.type === "password");
    assert(pwdEl && pwdEl.redacted === true && pwdEl.value === undefined, "password input not marked redacted");

    // Check pagination with offset=0 and offset=10 (page has 13 interactive elements)
    const sPage1 = await leader.tool("snapshot", { sessionId: sidA, tabId: tabA, maxElements: 10, offset: 0 });
    assert(!sPage1.isError && sPage1.data.hasMore === true, `expected hasMore=true, got ${JSON.stringify(sPage1)}`);
    const sPage2 = await leader.tool("snapshot", { sessionId: sidA, tabId: tabA, maxElements: 10, offset: 10 });
    assert(!sPage2.isError && sPage2.data.hasMore === false && sPage2.data.elements.length > 0, `expected trailing page, got ${JSON.stringify(sPage2)}`);
    // Now capture text ref from fresh full snapshot
    const sFull = await leader.tool("snapshot", { sessionId: sidA, tabId: tabA, maxElements: 60, offset: 0 });
    const txtEl = sFull.data.elements.find((e) => e.type === "text");
    assert(txtEl, "text input not found");
    oldTextRef = txtEl.ref;
    return `refs=${sFull.data.elements.length}, page2=${sPage2.data.elements.length}, oldRef=${oldTextRef}`;
  });

  await runCase("4. type + readback ('hello-v2') + click + wait_for ('clicked:1')", async () => {
    const t = await leader.tool("act", {
      action: "type",
      sessionId: sidA,
      tabId: tabA,
      selector: "#txt",
      text: "hello-v2"
    });
    assert(!t.isError, JSON.stringify(t.data));
    const snapRead = await leader.tool("snapshot", { sessionId: sidA, tabId: tabA, maxElements: 60, offset: 0 });
    const txtAfter = snapRead.data.elements.find((e) => e.type === "text");
    assert(txtAfter && txtAfter.value === "hello-v2", `expected hello-v2 readback, got ${JSON.stringify(txtAfter)}`);
    const c = await leader.tool("act", {
      action: "click",
      sessionId: sidA,
      tabId: tabA,
      selector: "#btn-count"
    });
    assert(!c.isError, JSON.stringify(c.data));
    const w = await leader.tool("wait_for", {
      sessionId: sidA,
      tabId: tabA,
      text: "clicked:1",
      timeoutMs: 5000
    });
    assert(!w.isError && w.data.matched === true, JSON.stringify(w.data));
    const wAsync = await leader.tool("wait_for", {
      sessionId: sidA,
      tabId: tabA,
      text: "async-ready",
      timeoutMs: 5000
    });
    assert(!wAsync.isError && wAsync.data.matched === true, JSON.stringify(wAsync.data));
    return "hello-v2 verified, clicked:1 & delayed async-ready matched";
  });

  await runCase("5. stale ref returns STALE_REF", async () => {
    // Bump generation by taking a new snapshot, then use oldTextRef from gen 3
    await leader.tool("snapshot", { sessionId: sidA, tabId: tabA });
    const r = await leader.tool("act", {
      action: "click",
      sessionId: sidA,
      tabId: tabA,
      ref: oldTextRef
    });
    assert(r.isError && r.data?.code === "STALE_REF", `expected STALE_REF, got ${JSON.stringify(r)}`);
    return `rejected ${oldTextRef} -> STALE_REF`;
  });

  await runCase("6. occluded button returns OCCLUDED", async () => {
    const r = await leader.tool("act", {
      action: "click",
      sessionId: sidA,
      tabId: tabA,
      selector: "#btn-occluded"
    });
    assert(r.isError && r.data?.code === "OCCLUDED", `expected OCCLUDED, got ${JSON.stringify(r)}`);
    return r.data.message;
  });

  await runCase("7. select_option succeeds", async () => {
    const r = await leader.tool("act", {
      action: "select_option",
      sessionId: sidA,
      tabId: tabA,
      selector: "#sel",
      value: "b"
    });
    assert(!r.isError && r.data.selected?.value === "b", JSON.stringify(r));
    const w = await leader.tool("wait_for", {
      sessionId: sidA,
      tabId: tabA,
      text: "selected:b",
      timeoutMs: 3000
    });
    assert(!w.isError, "selected:b not observed");
    return "selected=b";
  });

  await runCase("8. Session B using A's tabId returns TAB_NOT_OWNED", async () => {
    const r = await leader.tool("snapshot", { sessionId: sidB, tabId: tabA });
    assert(r.isError && r.data?.code === "TAB_NOT_OWNED", `expected TAB_NOT_OWNED, got ${JSON.stringify(r)}`);
    return "cross-session blocked";
  });

  await runCase("9. navigate to chrome://settings and file:///C:/ returns URL_BLOCKED", async () => {
    const r1 = await leader.tool("navigate", { sessionId: sidA, tabId: tabA, url: "chrome://settings" });
    assert(r1.isError && r1.data?.code === "URL_BLOCKED", `expected URL_BLOCKED, got ${JSON.stringify(r1)}`);
    const r2 = await leader.tool("navigate", { sessionId: sidA, tabId: tabA, url: "file:///C:/" });
    assert(r2.isError && r2.data?.code === "URL_BLOCKED", `expected URL_BLOCKED, got ${JSON.stringify(r2)}`);
    return "both blocked";
  });

  await runCase("10. evaluate disabled by default -> EVALUATE_DISABLED", async () => {
    const r = await leader.tool("evaluate", { sessionId: sidA, tabId: tabA, expression: "1+1" });
    assert(r.isError && r.data?.code === "EVALUATE_DISABLED", `expected EVALUATE_DISABLED, got ${JSON.stringify(r)}`);
    return "blocked";
  });

  await runCase("11. get_logs redacts network URL query params (no 'secret')", async () => {
    const c = await leader.tool("act", { action: "click", sessionId: sidA, tabId: tabA, selector: "#btn-fetch" });
    assert(!c.isError, JSON.stringify(c));
    await leader.tool("wait_for", { sessionId: sidA, tabId: tabA, text: "fetched", timeoutMs: 5000 });
    const logs = await leader.tool("get_logs", { sessionId: sidA, tabId: tabA, type: "network" });
    assert(!logs.isError, JSON.stringify(logs));
    const str = JSON.stringify(logs.data);
    assert(!str.includes("secret"), `secret leaked in network logs: ${str}`);
    assert(str.includes("/api?<redacted>"), `expected redacted query in logs: ${str}`);
    return "query redacted";
  });

  await runCase("12. background screenshot succeeds without activating tab", async () => {
    const shot = await leader.tool("screenshot", { sessionId: sidA, tabId: tabA });
    assert(!shot.isError, JSON.stringify(shot.data));
    const img = shot.content.find((c) => c.type === "image");
    assert(img && img.data.length > 500, "missing PNG image");
    const list = await leader.tool("tab", { action: "list", sessionId: sidA });
    const row = list.data.tabs.find((t) => t.tabId === tabA);
    assert(row && row.active === false, "tabA became active");
    return `png=${img.data.length}b, strategy=${shot.data.captureStrategy || "unknown"}`;
  });

  await runCase("13. Session C concurrent 5 opens produce single group", async () => {
    const opens = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        leader.tool("tab", {
          action: "open",
          sessionId: sidC,
          sessionTitle: "Concurrent-C",
          url: `${FIXTURE_URL}?c=${i}`,
          active: false
        })
      )
    );
    for (const o of opens) assert(!o.isError, JSON.stringify(o.data));
    const list = await leader.tool("tab", { action: "list", sessionId: sidC });
    assert(list.data.tabs.length === 5, `expected 5 tabs, got ${list.data.tabs.length}`);
    const titles = new Set(list.data.tabs.map((t) => t.groupTitle));
    assert(titles.size === 1, `expected 1 groupTitle, got ${Array.from(titles).join(",")}`);
    await leader.tool("tab", { action: "close_session", sessionId: sidC });
    return "5 tabs -> 1 group";
  });

  await runCase("14. unowned popup tab attachable by A, blocked for B", async () => {
    const c = await leader.tool("act", {
      action: "click",
      sessionId: sidA,
      tabId: tabA,
      selector: "#popup-link"
    });
    assert(!c.isError, JSON.stringify(c));
    await new Promise((r) => setTimeout(r, 700));
    const a1 = await leader.tool("tab", {
      action: "attach",
      sessionId: sidA,
      urlContains: "popup.html"
    });
    assert(!a1.isError && a1.data.origin === "attached", JSON.stringify(a1));
    popupTabId = a1.data.tabId;

    const b1 = await leader.tool("tab", {
      action: "attach",
      sessionId: sidB,
      tabId: popupTabId
    });
    assert(b1.isError && b1.data?.code === "TAB_NOT_OWNED", `expected TAB_NOT_OWNED, got ${JSON.stringify(b1)}`);
    return `attached tabId=${popupTabId}`;
  });

  await runCase("15. close_session A closes created tab and releases attached popup", async () => {
    const cs = await leader.tool("tab", { action: "close_session", sessionId: sidA });
    assert(!cs.isError, JSON.stringify(cs));
    assert(cs.data.closedTabIds.includes(tabA), "tabA not closed");
    assert(cs.data.releasedTabIds.includes(popupTabId), "popup not released");

    const all = await leader.tool("tab", { action: "list", sessionId: sidB, all: true });
    assert(!all.isError, JSON.stringify(all));
    const closedRow = all.data.tabs.find((t) => t.tabId === tabA);
    const popupRow = all.data.tabs.find((t) => t.tabId === popupTabId);
    assert(!closedRow, "tabA still present");
    assert(popupRow && popupRow.groupTitle === null, "popup still grouped or missing");

    // Clean up popup tab by attaching + closing via created? Wait: attached tabs release on close, so leave clean or close via eval? No, let's verify!
    return `closed=${tabA}, released=${popupTabId}`;
  });

  await runCase("16. Peer failover within 5s after killing Leader", async () => {
    peer = spawnMcpClient();
    await peer.call("initialize", { protocolVersion: "2025-06-18" });
    await new Promise((r) => setTimeout(r, 1000));
    const before = await peer.tool("tab", { action: "list", sessionId: sidB });
    assert(!before.isError, JSON.stringify(before));

    leader.kill();
    const deadline = Date.now() + 5000;
    let ok = false;
    while (Date.now() < deadline) {
      const r = await peer.tool("tab", { action: "list", sessionId: sidB });
      if (!r.isError) {
        ok = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    assert(ok, "Peer did not recover within 5s");
    return "peer promoted & served";
  });
} finally {
  leader?.kill();
  peer?.kill();
  try {
    fixtureProc.kill("SIGKILL");
  } catch {
    // ignore
  }
}

const passed = results.filter((r) => r.pass).length;
console.log(`\nSummary: ${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
