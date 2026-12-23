// CDPDeck Isolated Real-Chrome End-to-End Test Harness
// Runs against an isolated Chrome instance, temporary profile, and ephemeral ports
// so it never interferes with the user's live Chrome browser or installed plugin.
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = s.address().port;
      s.close((err) => (err ? reject(err) : resolve(port)));
    });
    s.on("error", reject);
  });
}

function resolveChromeBinary() {
  if (process.env.CDPDECK_CHROME_BIN) {
    if (!fs.existsSync(process.env.CDPDECK_CHROME_BIN)) {
      throw new Error(`CDPDECK_CHROME_BIN not found: ${process.env.CDPDECK_CHROME_BIN}`);
    }
    return process.env.CDPDECK_CHROME_BIN;
  }
  const cftRoot = path.join(os.homedir(), ".local", "share", "chrome-for-testing");
  if (fs.existsSync(cftRoot)) {
    const versions = fs.readdirSync(cftRoot).sort().reverse();
    for (const ver of versions) {
      const bin =
        process.platform === "win32"
          ? path.join(cftRoot, ver, "chrome-win64", "chrome.exe")
          : process.platform === "darwin"
            ? path.join(cftRoot, ver, "chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing")
            : path.join(cftRoot, ver, "chrome-linux64", "chrome");
      if (fs.existsSync(bin)) return bin;
    }
  }
  const platformCandidates =
    process.platform === "win32"
      ? [
          "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe"
        ]
      : process.platform === "darwin"
        ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
        : ["google-chrome", "chromium", "chromium-browser"];
  for (const name of platformCandidates) {
    if (path.isAbsolute(name)) {
      if (fs.existsSync(name)) return name;
      continue;
    }
    try {
      const cmd = process.platform === "win32" ? "where" : "which";
      const resolved = execFileSync(cmd, [name], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
        .split(/\r?\n/)[0]
        .trim();
      if (resolved) return resolved;
    } catch {
      // try next
    }
  }
  throw new Error("No Chrome/Chromium binary found. Set CDPDECK_CHROME_BIN to run isolated E2E.");
}

async function waitForHttpOk(url, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function spawnMcpClient(envOverrides) {
  const cdpBin = process.env.CDPDECK_BIN ? path.resolve(rootDir, process.env.CDPDECK_BIN) : null;
  const cmd = cdpBin || process.execPath;
  const args = cdpBin ? ["mcp"] : [path.join(rootDir, "server", "index.mjs")];
  const proc = spawn(cmd, args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...envOverrides }
  });
  let buf = "";
  const waiters = new Map();
  let seq = 1;
  let stderrTail = "";

  proc.stderr.on("data", (chunk) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2000);
  });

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
      }
    }
  });

  return {
    proc,
    getStderr: () => stderrTail,
    call(method, params, timeoutMs = 30000) {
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

function assertValidJpegFiles(framesDir, expectedCount) {
  const files = fs.readdirSync(framesDir).filter((f) => /^frame-\d+\.jpg$/.test(f)).sort();
  assert(files.length === expectedCount, `expected ${expectedCount} JPEG files, found ${files.length}`);
  for (const f of files) {
    const buf = fs.readFileSync(path.join(framesDir, f));
    assert(buf.length >= 4, `${f} too small (${buf.length} bytes)`);
    assert(buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff, `${f} invalid JPEG SOI header`);
    assert(buf[buf.length - 2] === 0xff && buf[buf.length - 1] === 0xd9, `${f} invalid JPEG EOI trailer`);
  }
}

const chromeBin = resolveChromeBinary();
const bridgePort = await getFreePort();
const fixturePort = await getFreePort();
const fixtureUrl = `http://127.0.0.1:${fixturePort}/`;

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cdpdeck-e2e-"));
const extDir = path.join(tmpDir, "extension");
const profileDir = path.join(tmpDir, "profile");
const logDir = path.join(tmpDir, "logs");
const recordingsDir = path.join(tmpDir, "recordings");
fs.mkdirSync(profileDir, { recursive: true });
fs.mkdirSync(logDir, { recursive: true });
fs.mkdirSync(recordingsDir, { recursive: true });
fs.cpSync(path.join(rootDir, "extension"), extDir, { recursive: true });

const token = crypto.randomBytes(32).toString("hex");
const tokenPath = path.join(tmpDir, "token");
fs.writeFileSync(tokenPath, token + "\n", { mode: 0o600 });
fs.writeFileSync(
  path.join(extDir, "bridge-config.js"),
  `export const BRIDGE_CONFIG = {\n  port: ${bridgePort},\n  token: ${JSON.stringify(token)}\n};\n`,
  "utf8"
);

const extId = execFileSync(
  process.execPath,
  [path.join(rootDir, "tools", "ext-id.mjs"), path.join(extDir, "manifest.json")],
  { encoding: "utf8" }
).trim();

const configPath = path.join(tmpDir, "config.json");
fs.writeFileSync(
  configPath,
  JSON.stringify({ port: bridgePort, allowedExtensionIds: [extId], version: "0.1.0", tokenFile: "./token" }),
  "utf8"
);

const commonEnv = {
  CDPDECK_CONFIG: configPath,
  CDPDECK_CLIENT_CONFIG: "/nonexistent",
  CDPDECK_LOG_DIR: logDir,
  CDPDECK_RECORDINGS_DIR: recordingsDir,
  CDPDECK_FFMPEG_PATH: ""
};

const fixtureProc = spawn(process.execPath, [path.join(rootDir, "tests", "fixtures", "serve.mjs")], {
  env: { ...process.env, FIXTURE_PORT: String(fixturePort) },
  stdio: ["ignore", "pipe", "pipe"]
});

let chromeProc = null;
let chromeStderr = "";
let leader = null;
let peer = null;
const results = [];

async function runCase(name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    results.push({ name, pass: true, ms: Date.now() - t0, detail });
    console.log(`PASS | ${name} (${Date.now() - t0}ms) ${detail ? "-> " + detail : ""}`);
  } catch (err) {
    results.push({ name, pass: false, ms: Date.now() - t0, error: err?.message || String(err) });
    console.log(`FAIL | ${name} (${Date.now() - t0}ms) -> ${err?.message || err}`);
  }
}

try {
  await waitForHttpOk(fixtureUrl, 6000);

  leader = spawnMcpClient(commonEnv);
  await waitForHttpOk(`http://127.0.0.1:${bridgePort}/`, 6000);
  await leader.call("initialize", { protocolVersion: "2025-06-18" });

  peer = spawnMcpClient(commonEnv);
  await peer.call("initialize", { protocolVersion: "2025-06-18" });

  chromeProc = spawn(
    chromeBin,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--no-first-run",
      "--no-default-browser-check",
      `--user-data-dir=${profileDir}`,
      `--disable-extensions-except=${extDir}`,
      `--load-extension=${extDir}`,
      "about:blank"
    ],
    { stdio: ["ignore", "pipe", "pipe"] }
  );
  chromeProc.stderr.on("data", (chunk) => {
    chromeStderr = (chromeStderr + chunk.toString("utf8")).slice(-4000);
  });

  const sid = "e2e-isolated-session-1";
  let tabId = null;

  await runCase("1. Isolated Chrome loads extension and authenticates", async () => {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      if (chromeProc.exitCode !== null) {
        throw new Error(`Chrome exited early (${chromeProc.exitCode}): ${chromeStderr}`);
      }
      const r = await leader.tool("tab", { action: "list", sessionId: sid });
      if (!r.isError) {
        return `bridgePort=${bridgePort}, extId=${extId}`;
      }
      if (r.data?.code !== "EXTENSION_DISCONNECTED") {
        throw new Error(`Unexpected error waiting for extension: ${JSON.stringify(r)}`);
      }
      await new Promise((res) => setTimeout(res, 300));
    }
    throw new Error(`Extension did not connect within 15s. Chrome stderr: ${chromeStderr}`);
  });

  await runCase("2. Open fixture page in background tab", async () => {
    const res = await leader.tool("tab", {
      action: "open",
      sessionId: sid,
      sessionTitle: "Isolated E2E",
      url: fixtureUrl,
      active: false
    });
    assert(!res.isError, JSON.stringify(res));
    tabId = res.data.tabId;
    assert(Number.isInteger(tabId) && tabId > 0, "expected valid tabId");
    return `tabId=${tabId}`;
  });

  await runCase("3. Start real Page.startScreencast recording", async () => {
    const res = await leader.tool("record", {
      action: "start",
      sessionId: sid,
      tabId,
      format: "frames",
      maxWidth: 800,
      maxHeight: 600,
      quality: 75,
      filename: "e2e_real_chrome"
    });
    assert(!res.isError && res.data?.ok, JSON.stringify(res));
    assert(res.data.tabId === tabId, "tabId mismatch");
    return `recordingId=${res.data.recordingId}`;
  });

  await runCase("4. Duplicate record(start) rejected with ALREADY_RECORDING", async () => {
    const dup = await leader.tool("record", {
      action: "start",
      sessionId: sid,
      tabId,
      format: "frames"
    });
    assert(dup.isError && dup.data?.code === "ALREADY_RECORDING", `expected ALREADY_RECORDING, got ${JSON.stringify(dup)}`);
    return "ALREADY_RECORDING";
  });

  await runCase("5. Interact with page while recording & observe Peer status", async () => {
    const snap = await leader.tool("snapshot", { sessionId: sid, tabId });
    assert(!snap.isError, JSON.stringify(snap));

    const txtRef = snap.data.elements.find((e) => e.type === "text")?.ref;
    const btnRef = snap.data.elements.find((e) => (e.label || e.text) === "Count")?.ref;
    assert(txtRef && btnRef, `missing fixture refs in ${JSON.stringify(snap.data.elements)}`);

    const t = await leader.tool("act", { action: "type", sessionId: sid, tabId, ref: txtRef, text: "recording-e2e" });
    assert(!t.isError, JSON.stringify(t));
    const c = await leader.tool("act", { action: "click", sessionId: sid, tabId, ref: btnRef });
    assert(!c.isError, JSON.stringify(c));
    const sc = await leader.tool("act", { action: "scroll", sessionId: sid, tabId, direction: "down", amount: 200 });
    assert(!sc.isError, JSON.stringify(sc));

    const deadline = Date.now() + 5000;
    let statusBody = null;
    while (Date.now() < deadline) {
      const st = await peer.tool("record", { action: "status", sessionId: sid, tabId });
      assert(!st.isError, JSON.stringify(st));
      statusBody = st.data;
      if (statusBody.recording && statusBody.recordings[0]?.frameCount >= 1) {
        return `peer observed frames=${statusBody.recordings[0].frameCount}`;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error(`No frames captured within 5s: ${JSON.stringify(statusBody)}`);
  });

  await runCase("6. Stop recording via Peer & verify real JPEG frames + player.html", async () => {
    const stop = await peer.tool("record", { action: "stop", sessionId: sid, tabId });
    assert(!stop.isError && stop.data?.ok, JSON.stringify(stop));
    assert(stop.data.format === "frames", `expected frames, got ${stop.data.format}`);
    assert(stop.data.frameCount >= 1, "expected frameCount >= 1");
    assert(fs.existsSync(stop.data.playerHtmlPath), "missing player.html");
    const manifestPath = path.join(stop.data.outputPath, "manifest.json");
    assert(fs.existsSync(manifestPath), "missing manifest.json");
    assertValidJpegFiles(path.join(stop.data.outputPath, "frames"), stop.data.frameCount);
    return `frames=${stop.data.frameCount}, bytes=${stop.data.bytes}`;
  });

  await runCase("7. Closing recorded tab auto-stops & preserves recording cleanly", async () => {
    const st = await leader.tool("record", {
      action: "start",
      sessionId: sid,
      tabId,
      format: "frames",
      filename: "e2e_autostop"
    });
    assert(!st.isError && st.data?.ok, JSON.stringify(st));

    await leader.tool("act", { action: "scroll", sessionId: sid, tabId, direction: "up", amount: 200 });
    const deadline = Date.now() + 4000;
    let gotFrame = false;
    while (Date.now() < deadline) {
      const s = await leader.tool("record", { action: "status", sessionId: sid, tabId });
      if (s.data?.recordings?.[0]?.frameCount >= 1) {
        gotFrame = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    assert(gotFrame, "expected at least 1 frame before closing tab");

    const cl = await leader.tool("tab", { action: "close", sessionId: sid, tabId });
    assert(!cl.isError, JSON.stringify(cl));

    const endDeadline = Date.now() + 4000;
    let finalizedInLeader = false;
    while (Date.now() < endDeadline) {
      const stAfter = await leader.tool("record", { action: "status", sessionId: sid, tabId });
      if (!stAfter.isError && stAfter.data?.recording === false) {
        finalizedInLeader = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert(finalizedInLeader, "expected recording to leave active status after tab close");

    const stopAfterClose = await leader.tool("record", { action: "stop", sessionId: sid, tabId });
    assert(!stopAfterClose.isError && stopAfterClose.data?.ok, JSON.stringify(stopAfterClose));
    assert(stopAfterClose.data.reason === "tab_closed", `expected reason=tab_closed, got ${stopAfterClose.data.reason}`);
    assert(stopAfterClose.data.frameCount >= 1, "expected frameCount >= 1 after tab close");
    assertValidJpegFiles(path.join(stopAfterClose.data.outputPath, "frames"), stopAfterClose.data.frameCount);
    return `reason=${stopAfterClose.data.reason}, frames=${stopAfterClose.data.frameCount}`;
  });

  const cdpBin = process.env.CDPDECK_BIN ? path.resolve(rootDir, process.env.CDPDECK_BIN) : null;
  const cliPath = path.join(rootDir, "server", "cli.mjs");
  const cliEnv = {
    ...process.env,
    CDPDECK_CONFIG: configPath,
    CDPDECK_CLIENT_CONFIG: "/nonexistent",
    CDPDECK_NO_AUTO_START: "1"
  };
  const runCliSync = (args, stdinStr = null) =>
    execFileSync(cdpBin || process.execPath, cdpBin ? args : [cliPath, ...args], {
      env: cliEnv,
      encoding: "utf8",
      input: stdinStr ?? undefined
    });
  const cliSid = `cli-e2e-${Date.now()}`;
  const fixtureOrigin = new URL(fixtureUrl).origin;

  await runCase("8. CLI type --stdin --expect-origin verifies real Chrome tab origin & redacts result", async () => {
    const openOut = JSON.parse(runCliSync(["open", fixtureUrl, "-s", cliSid, "--title", "CLI E2E"]));
    assert(openOut.tabId > 0, JSON.stringify(openOut));

    // Correct origin succeeds and redacts result (neither secret nor length echoed)
    const okOut = JSON.parse(
      runCliSync(
        ["type", "#pwd", "-s", cliSid, "--stdin", "--clear", "--expect-origin", fixtureOrigin],
        "CLI-Secret-987!\n"
      )
    );
    assert(okOut.ok === true && okOut.redacted === true && okOut.typedLength === undefined, JSON.stringify(okOut));

    // Mismatched origin rejected with ORIGIN_MISMATCH (exit code 2)
    let rejected = false;
    try {
      runCliSync(
        ["type", "#pwd", "-s", cliSid, "--stdin", "--clear", "--expect-origin", "https://phishing.example"],
        "Hacked!\n"
      );
    } catch (err) {
      rejected = true;
      const errJson = JSON.parse(String(err.stderr || "").trim());
      assert(errJson.code === "ORIGIN_MISMATCH", `expected ORIGIN_MISMATCH, got ${JSON.stringify(errJson)}`);
    }
    assert(rejected, "expected CLI type with wrong expect-origin to fail");
    return `origin=${fixtureOrigin}, redacted=true, originMismatchBlocked=true`;
  });

  await runCase("9. CLI screenshot --out writes real PNG file & close-session cleans up", async () => {
    const shotOutPath = path.join(tmpDir, "cli-shot.png");
    const shotRes = JSON.parse(runCliSync(["screenshot", "-s", cliSid, "--out", shotOutPath]));
    assert(shotRes.ok === true && shotRes.path === shotOutPath, JSON.stringify(shotRes));
    const stat = fs.statSync(shotOutPath);
    const hdr = fs.readFileSync(shotOutPath).subarray(0, 8);
    assert(stat.size > 1000 && hdr.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), "invalid PNG");

    const closeRes = JSON.parse(runCliSync(["tab", "close-session", "-s", cliSid]));
    assert(closeRes.ok !== false, JSON.stringify(closeRes));
    return `pngBytes=${stat.size}`;
  });

  await runCase("10. Live Monitor extension assets exist, are CSP-safe, and pass syntax checks", async () => {
    const monHtml = fs.readFileSync(path.join(extDir, "monitor.html"), "utf8");
    const monJs = fs.readFileSync(path.join(extDir, "monitor.js"), "utf8");
    assert(monHtml.includes("monitor.js") && monHtml.includes("btnPip") && monHtml.includes("targetSelect"), "monitor.html missing controls");
    assert(!/innerHTML\s*=/.test(monJs) && !/innerHTML\s*=/.test(monHtml), "innerHTML forbidden in monitor UI");
    execFileSync(process.execPath, ["--check", path.join(extDir, "monitor.js")]);
    execFileSync(process.execPath, ["--check", path.join(extDir, "lib", "monitor.js")]);
    return "monitor.html/monitor.js/lib/monitor.js valid";
  });
} finally {
  leader?.kill();
  peer?.kill();
  try {
    chromeProc?.kill("SIGKILL");
  } catch {
    // ignore
  }
  try {
    fixtureProc?.kill("SIGKILL");
  } catch {
    // ignore
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

const passed = results.filter((r) => r.pass).length;
console.log(`\nIsolated E2E Summary: ${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
