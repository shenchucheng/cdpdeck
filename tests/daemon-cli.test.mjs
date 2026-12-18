import { describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { connectFakeExtension } from "./helpers/fake-extension.mjs";
import { ERROR_CODES } from "../server/errors.mjs";
import {
  formatSnapshotText,
  getExitCodeForError,
  normalizeUploadPathsForTarget,
  resolveTargetArg,
  stripSingleTrailingNewline
} from "../server/cli.mjs";
import {
  buildWslEnv,
  renderLaunchdPlist,
  renderSystemdUnit,
  renderWindowsVbs,
  serviceNameForPort
} from "../server/service.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DAEMON_PATH = path.resolve(__dirname, "..", "server", "daemon.mjs");
const CLI_PATH = path.resolve(__dirname, "..", "server", "cli.mjs");
const EXT_ID = "mmdegpmpnimlccajofokjlammaegafpo";

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on("error", reject);
  });
}

async function waitForPortListening(port, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise((res) => {
      const sock = net.connect(port, "127.0.0.1");
      sock.once("connect", () => {
        sock.destroy();
        res(true);
      });
      sock.once("error", () => res(false));
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out waiting for port ${port}`);
}

function runCliProc(args, { input = null, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [CLI_PATH, ...args], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...env }
    });
    const out = [];
    const err = [];
    proc.stdout.on("data", (c) => out.push(c));
    proc.stderr.on("data", (c) => err.push(c));
    proc.on("error", reject);
    proc.on("close", (code) => {
      resolve({
        code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8")
      });
    });
    if (input !== null) {
      proc.stdin.end(input);
    } else {
      proc.stdin.end();
    }
  });
}

function spawnMcpCli({ configPath, envOverrides = {} }) {
  const proc = spawn(process.execPath, [CLI_PATH, "mcp", "--config", configPath], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, CDPDECK_CONFIG: configPath, ...envOverrides }
  });
  let seq = 1;
  let buf = "";
  const waiters = new Map();

  proc.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() || "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && msg.id !== null && waiters.has(msg.id)) {
        const w = waiters.get(msg.id);
        waiters.delete(msg.id);
        w(msg);
      }
    }
  });

  function call(method, params) {
    const id = seq++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        waiters.delete(id);
        reject(new Error(`Timeout waiting for MCP response ${id} (${method})`));
      }, 5000);
      waiters.set(id, (msg) => {
        clearTimeout(t);
        resolve(msg);
      });
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  return {
    call,
    kill() {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  };
}

describe("daemon.mjs & cli.mjs", () => {
  it("resolves target refs/selectors, formats text snapshots, strips newlines, and validates upload paths", () => {
    assert.deepEqual(resolveTargetArg("g1e3"), { ref: "g1e3" });
    assert.deepEqual(resolveTargetArg("@g12e45"), { ref: "g12e45" });
    assert.deepEqual(resolveTargetArg("#login > input"), { selector: "#login > input" });

    assert.equal(stripSingleTrailingNewline("s3cret\n"), "s3cret");
    assert.equal(stripSingleTrailingNewline("s3cret\r\n"), "s3cret");
    assert.equal(stripSingleTrailingNewline("s3cret\n\n"), "s3cret\n");

    assert.equal(getExitCodeForError({ code: ERROR_CODES.ORIGIN_MISMATCH }), 2);
    assert.equal(getExitCodeForError({ code: ERROR_CODES.EXTENSION_DISCONNECTED, retryable: true }), 3);
    assert.equal(getExitCodeForError({ code: ERROR_CODES.INTERNAL, retryable: false }), 1);

    const formatted = formatSnapshotText({
      tabId: 1,
      generation: 2,
      title: "Login",
      url: "https://example.com/",
      elements: [{ ref: "g2e1", role: "textbox", type: "password", label: "Password" }],
      hasMore: false
    });
    assert.ok(formatted.includes('[g2e1] textbox:password "Password"'));

    assert.deepEqual(
      normalizeUploadPathsForTarget(["/mnt/c/Users/demo/a.csv", "D:\\b.xlsx"], { isWslToWindows: true }),
      ["C:\\Users\\demo\\a.csv", "D:\\b.xlsx"]
    );
    assert.throws(
      () => normalizeUploadPathsForTarget(["/tmp/secret.csv"], { isWslToWindows: true }),
      (e) => e.code === ERROR_CODES.INVALID_PARAMS
    );
  });

  it("runs standalone daemon, executes CLI commands (including --stdin --expect-origin, screenshot, mcp Peer), and stops cleanly", async () => {
    const port = await getFreePort();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cdpdeck-daemon-cli-"));
    const token = crypto.randomBytes(32).toString("hex");
    const tokenPath = path.join(dir, "token");
    const configPath = path.join(dir, "config.json");
    const stateFile = path.join(dir, "daemon.json");
    const logDir = path.join(dir, "logs");
    const recDir = path.join(dir, "recordings");
    fs.writeFileSync(tokenPath, `${token}\n`, "utf8");
    fs.writeFileSync(
      configPath,
      JSON.stringify({ port, allowedExtensionIds: [EXT_ID], version: "0.3.0-dev", tokenFile: "./token" })
    );

    const daemonProc = spawn(process.execPath, [DAEMON_PATH, "--config", configPath], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        CDPDECK_CONFIG: configPath,
        CDPDECK_DAEMON_STATE_FILE: stateFile,
        CDPDECK_LOG_DIR: logDir,
        CDPDECK_RECORDINGS_DIR: recDir,
        CDPDECK_FFMPEG_PATH: ""
      }
    });

    let fakeExt = null;
    let mcpProc = null;
    const seenPayloads = [];
    const onePxPng =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

    try {
      await waitForPortListening(port);
      const stateDeadline = Date.now() + 2000;
      while (!fs.existsSync(stateFile) && Date.now() < stateDeadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(fs.existsSync(stateFile), "daemon.json should exist");

      fakeExt = await connectFakeExtension({
        port,
        extensionId: EXT_ID,
        token,
        onRequest: async (method, params) => {
          seenPayloads.push({ method, params });
          if (method === "snapshot") {
            return {
              tabId: 10,
              url: "https://ais.example.com/",
              title: "Portal",
              generation: 1,
              offset: 0,
              totalElements: 1,
              elementCount: 1,
              hasMore: false,
              elements: [{ ref: "g1e5", role: "textbox", type: "password", label: "Password" }]
            };
          }
          if (method === "screenshot") {
            return { tabId: 10, width: 1, height: 1, truncated: false, data: onePxPng, mimeType: "image/png" };
          }
          if (method === "type") {
            if (params.expectOrigin && params.expectOrigin !== "https://ais.example.com") {
              const err = new Error("Origin mismatch");
              err.code = ERROR_CODES.ORIGIN_MISMATCH;
              throw err;
            }
            return { ok: true, tabId: 10, ...(params.redactResult ? { redacted: true } : { typedLength: 1 }) };
          }
          return { ok: true, method, tabId: 10 };
        }
      });

      const baseEnv = { CDPDECK_CONFIG: configPath, CDPDECK_NO_AUTO_START: "1" };

      // 1. daemon status
      const stRes = await runCliProc(["daemon", "status", "--config", configPath], { env: baseEnv });
      assert.equal(stRes.code, 0, stRes.stderr);
      const stBody = JSON.parse(stRes.stdout);
      assert.equal(stBody.ok, true);
      assert.equal(stBody.running, true);
      assert.equal(stBody.extensionConnected, true);

      // 2. open + snapshot --format text --out + click
      const openRes = await runCliProc(["open", "https://ais.example.com", "-s", "cli1", "--title", "Test"], {
        env: baseEnv
      });
      assert.equal(openRes.code, 0, openRes.stderr);

      const snapPath = path.join(dir, "snap.txt");
      const snapRes = await runCliProc(["snapshot", "-s", "cli1", "--format", "text", "--out", snapPath], {
        env: baseEnv
      });
      assert.equal(snapRes.code, 0, snapRes.stderr);
      assert.ok(fs.readFileSync(snapPath, "utf8").includes("[g1e5] textbox:password"));

      const clickRes = await runCliProc(["click", "@g1e5", "-s", "cli1"], { env: baseEnv });
      assert.equal(clickRes.code, 0, clickRes.stderr);
      assert.equal(seenPayloads.at(-1).params.ref, "g1e5");

      // 3. --stdin succeeds without --expect-origin and redacts output cleanly in CLI
      const noOriginRes = await runCliProc(["type", "g1e5", "-s", "cli1", "--stdin"], {
        input: "TopSecretPass!\n",
        env: baseEnv
      });
      assert.equal(noOriginRes.code, 0, noOriginRes.stderr);
      assert.deepEqual(JSON.parse(noOriginRes.stdout), { ok: true, tabId: 10, redacted: true });
      const sentNoOrigin = seenPayloads.at(-1);
      assert.equal(sentNoOrigin.method, "type");
      assert.equal(sentNoOrigin.params.text, "TopSecretPass!");
      assert.equal(sentNoOrigin.params.expectOrigin, undefined);
      assert.equal(sentNoOrigin.params.redactResult, true);

      // 4. --stdin + --expect-origin strips single trailing newline & sets redactResult: true
      const okSecretRes = await runCliProc(
        ["type", "g1e5", "-s", "cli1", "--stdin", "--clear", "--expect-origin", "https://ais.example.com"],
        { input: "TopSecretPass!\n", env: baseEnv }
      );
      assert.equal(okSecretRes.code, 0, okSecretRes.stderr);
      assert.deepEqual(JSON.parse(okSecretRes.stdout), { ok: true, tabId: 10, redacted: true });
      const sentType = seenPayloads.at(-1);
      assert.equal(sentType.method, "type");
      assert.equal(sentType.params.text, "TopSecretPass!");
      assert.equal(sentType.params.expectOrigin, "https://ais.example.com");
      assert.equal(sentType.params.redactResult, true);

      // 5. --from-env + mismatched origin returns exit code 2 + ORIGIN_MISMATCH
      const badOriginRes = await runCliProc(
        ["type", "g1e5", "-s", "cli1", "--from-env", "MY_CLI_PASS", "--expect-origin", "https://evil.example"],
        { env: { ...baseEnv, MY_CLI_PASS: "AnotherSecret" } }
      );
      assert.equal(badOriginRes.code, 2);
      assert.equal(JSON.parse(badOriginRes.stderr).code, ERROR_CODES.ORIGIN_MISMATCH);

      // 6. screenshot writes PNG file cleanly
      const shotPath = path.join(dir, "shot.png");
      const shotRes = await runCliProc(["screenshot", "-s", "cli1", "--out", shotPath], { env: baseEnv });
      assert.equal(shotRes.code, 0, shotRes.stderr);
      const shotBody = JSON.parse(shotRes.stdout);
      assert.equal(shotBody.path, shotPath);
      assert.ok(fs.statSync(shotPath).size > 20);

      // 7. `cdpdeck mcp` connects as Peer to the running daemon
      mcpProc = spawnMcpCli({ configPath, envOverrides: { CDPDECK_LOG_DIR: logDir } });
      await new Promise((r) => setTimeout(r, 300));
      const mcpList = await mcpProc.call("tools/list", {});
      assert.equal(mcpList.result.tools.length, 9);
      const mcpTab = await mcpProc.call("tools/call", {
        name: "tab",
        arguments: { action: "list", sessionId: "cli1" }
      });
      assert.equal(mcpTab.result.isError, undefined);
      mcpProc.kill();
      mcpProc = null;

      // 8. daemon stop shuts down gracefully and cleans daemon.json
      const stopRes = await runCliProc(["daemon", "stop", "--config", configPath], { env: baseEnv });
      assert.equal(stopRes.code, 0, stopRes.stderr);
      assert.equal(JSON.parse(stopRes.stdout).stopped, true);
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(fs.existsSync(stateFile), false);
    } finally {
      mcpProc?.kill();
      fakeExt?.close();
      try {
        daemonProc.kill("SIGKILL");
      } catch {
        // ignore
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("builds WSLENV cleanly and renders Windows VBS, systemd unit, and launchd plist", () => {
    assert.equal(buildWslEnv("", ["CDPDECK_A"]), "CDPDECK_A");
    assert.equal(
      buildWslEnv("FOO/u:BAR", ["BAR", "CDPDECK_SVC_NAME", "CDPDECK_SVC_CMD"]),
      "FOO/u:BAR:CDPDECK_SVC_NAME:CDPDECK_SVC_CMD"
    );
    assert.equal(serviceNameForPort(19222), "CDPDeckDaemon");
    assert.equal(serviceNameForPort(19333), "CDPDeckDaemon-19333");

    const vbs = renderWindowsVbs("C:\\Users\\XMLS\\cdpdeck\\bin\\cdpdeck.exe", ["daemon", "run"]);
    assert.match(vbs, /CreateObject\("WScript\.Shell"\)/);
    assert.match(vbs, /"""C:\\Users\\XMLS\\cdpdeck\\bin\\cdpdeck\.exe"" daemon run", 0, False/);

    const unit = renderSystemdUnit(["/home/u/.local/bin/cdpdeck", "daemon", "run"], "/home/u/cdpdeck/server/config.json");
    assert.match(unit, /ExecStart=\/home\/u\/\.local\/bin\/cdpdeck daemon run/);
    assert.match(unit, /Environment=CDPDECK_CONFIG=\/home\/u\/cdpdeck\/server\/config\.json/);
    assert.match(unit, /Restart=on-failure/);

    const plist = renderLaunchdPlist(
      "com.cdpdeck.daemon",
      ["/Users/u/.local/bin/cdpdeck", "daemon", "run"],
      "/Users/u/cdpdeck/server/config.json",
      "/Users/u/cdpdeck/logs/service.log"
    );
    assert.match(plist, /<string>com\.cdpdeck\.daemon<\/string>/);
    assert.match(plist, /<key>RunAtLoad<\/key>/);
    assert.match(plist, /<key>CDPDECK_CONFIG<\/key>/);
  });
});
