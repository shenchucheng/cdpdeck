import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connectFakeExtension } from "./helpers/fake-extension.mjs";
import { rawUpgrade } from "./helpers/raw-ws.mjs";
import {
  computePeerClientProof,
  computePeerServerProof,
  generateNonce,
  verifyHmacProof
} from "../server/auth.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const serverEntry = path.join(rootDir, "server", "index.mjs");
const EXT_ID = "mmdegpmpnimlccajofokjlammaegafpo";

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = s.address().port;
      s.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function spawnMcpServer({ configPath, envOverrides = {} }) {
  const proc = spawn(process.execPath, [serverEntry], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      CDPDECK_CONFIG: configPath,
      ...envOverrides
    }
  });
  let buf = "";
  const waiters = new Map();
  const lines = [];
  const lineWaiters = [];

  proc.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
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
      } else if (lineWaiters.length > 0) {
        lineWaiters.shift()(msg);
      } else {
        lines.push(msg);
      }
    }
  });

  let seq = 1;
  return {
    proc,
    lastId() {
      return seq - 1;
    },
    sendRaw(str) {
      proc.stdin.write(str + "\n");
    },
    notify(method, params) {
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    },
    call(method, params, timeoutMs = 8000) {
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
    nextUntagged(timeoutMs = 3000) {
      if (lines.length > 0) return Promise.resolve(lines.shift());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timeout waiting for untagged RPC line")), timeoutMs);
        lineWaiters.push((m) => {
          clearTimeout(timer);
          resolve(m);
        });
      });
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

function makeTempSetup(port) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cdpdeck-test-"));
  const token = crypto.randomBytes(32).toString("hex");
  const tokenPath = path.join(dir, "token");
  fs.writeFileSync(tokenPath, token + "\n");
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({ port, allowedExtensionIds: [EXT_ID], version: "0.1.0", tokenFile: "./token" })
  );
  const logDir = path.join(dir, "logs");
  const recordingsDir = path.join(dir, "recordings");
  return { dir, token, configPath, logDir, recordingsDir };
}

async function waitForPortListening(port, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`Port ${port} did not start listening`);
}

describe("bridge.test.mjs — MCP stdio, auth, cancel, peer failover, heartbeat", () => {
  it("handles MCP initialize, tools/list, JSON-RPC errors, auth, cancel, disconnect, and peer failover", async () => {
    const port = await getFreePort();
    const { dir, token, configPath, logDir, recordingsDir } = makeTempSetup(port);
    const env = {
      CDPDECK_HEARTBEAT_MS: "250",
      CDPDECK_DEAD_MS: "750",
      CDPDECK_AUTH_TIMEOUT_MS: "400",
      CDPDECK_LOG_DIR: logDir,
      CDPDECK_RECORDINGS_DIR: recordingsDir,
      CDPDECK_FFMPEG_PATH: ""
    };

    const leader = spawnMcpServer({ configPath, envOverrides: env });
    let peer = null;
    let fakeExt = null;

    try {
      await waitForPortListening(port);

      // 1. Initialize & tools/list & -32700 / -32600
      const initRes = await leader.call("initialize", { protocolVersion: "2025-03-26" });
      assert.equal(initRes.result.protocolVersion, "2025-03-26");
      const listRes = await leader.call("tools/list", {});
      assert.equal(listRes.result.tools.length, 9);

      leader.sendRaw("{not json");
      const parseErr = await leader.nextUntagged();
      assert.equal(parseErr.error.code, -32700);
      assert.equal(parseErr.id, null);

      leader.sendRaw("[1,2,3]");
      const reqErr = await leader.nextUntagged();
      assert.equal(reqErr.error.code, -32600);

      leader.sendRaw(JSON.stringify({ jsonrpc: "2.0" }));
      const missingMethodErr = await leader.nextUntagged();
      assert.equal(missingMethodErr.error.code, -32600);
      assert.equal(missingMethodErr.id, null);

      // 2. Peer unauthenticated timeout -> 4001 (leader sends challenge first)
      const unauthPeer = await rawUpgrade({ port, path: "/peer" });
      assert.equal(unauthPeer.upgraded, true);
      const unauthChallenge = await unauthPeer.nextJson(2000);
      assert.equal(unauthChallenge.type, "challenge");
      const unauthClose = await unauthPeer.waitForClose(2000);
      assert.equal(unauthClose.code, 4001);
      unauthPeer.close();

      // 3. Peer wrong proof -> 4001; valid HMAC proof -> auth_ok with valid serverProof
      const badPeer = await rawUpgrade({ port, path: "/peer" });
      const badChallenge = await badPeer.nextJson(2000);
      assert.equal(badChallenge.type, "challenge");
      badPeer.sendJson({
        type: "auth",
        role: "peer",
        protocol: 2,
        clientNonce: generateNonce(),
        proof: "0".repeat(64)
      });
      assert.equal((await badPeer.waitForClose(2000)).code, 4001);
      badPeer.close();

      const goodPeer = await rawUpgrade({ port, path: "/peer" });
      const goodChallenge = await goodPeer.nextJson(2000);
      assert.equal(goodChallenge.type, "challenge");
      const peerClientNonce = generateNonce();
      const peerClientProof = computePeerClientProof(token, goodChallenge.nonce, peerClientNonce);
      const expectedPeerServerProof = computePeerServerProof(token, goodChallenge.nonce, peerClientNonce);
      goodPeer.sendJson({
        type: "auth",
        role: "peer",
        protocol: 2,
        clientNonce: peerClientNonce,
        proof: peerClientProof
      });
      const authOk = await goodPeer.nextJson(2000);
      assert.equal(authOk.type, "auth_ok");
      assert.equal(verifyHmacProof(authOk.proof, expectedPeerServerProof), true);
      goodPeer.close();

      // 4. Connect valid fake extension (mutual HMAC auth), then verify forged Origin without valid proof -> 4001 and protocol:1 -> 4002
      const cancelled = [];
      const ackedFrames = [];
      let activeRecId = null;
      let holdResolve = null;
      fakeExt = await connectFakeExtension({
        port,
        extensionId: EXT_ID,
        token,
        onCancel: (id) => cancelled.push(id),
        onMessage: (msg) => {
          if (msg.type === "screencast_frame_ack") {
            ackedFrames.push(msg);
          }
        },
        onRequest: async (method, params) => {
          if (method === "wait_for" && params.text === "hold") {
            return new Promise((res) => {
              holdResolve = res;
            });
          }
          if (method === "record_start") {
            activeRecId = params.recordingId;
            return {
              recordingId: params.recordingId,
              tabId: 99,
              sessionId: params.sessionId,
              url: "https://example.com/",
              title: "Example",
              startedAt: Date.now()
            };
          }
          if (method === "record_stop") {
            return { stopped: true, tabId: 99, recordingId: activeRecId };
          }
          if (method === "snapshot") {
            const err = new Error("stale");
            err.code = "STALE_REF";
            throw err;
          }
          if (method === "upload_file") {
            if (params.selector === "#disabled-upload") {
              const err = new Error("Local file upload is disabled in the CDPDeck extension popup.");
              err.code = "FILE_UPLOAD_DISABLED";
              throw err;
            }
            return {
              ok: true,
              tabId: 12,
              fileCount: params.files.length,
              files: params.files.map((f) => ({ name: path.basename(f), size: 42, type: "text/csv" }))
            };
          }
          return { ok: true, method };
        }
      });

      const spoofedExt = await rawUpgrade({
        port,
        path: "/extension",
        headers: { Origin: `chrome-extension://${EXT_ID}` }
      });
      await spoofedExt.nextJson(2000); // challenge
      spoofedExt.sendJson({
        type: "hello",
        role: "extension",
        protocol: 2,
        extensionId: EXT_ID,
        clientNonce: generateNonce(),
        proof: "f".repeat(64)
      });
      assert.equal((await spoofedExt.waitForClose(2000)).code, 4001);
      spoofedExt.close();

      const oldExt = await rawUpgrade({
        port,
        path: "/extension",
        headers: { Origin: `chrome-extension://${EXT_ID}` }
      });
      await oldExt.nextJson(2000); // challenge
      oldExt.sendJson({ type: "hello", role: "extension", protocol: 1 });
      assert.equal((await oldExt.waitForClose(2000)).code, 4002);
      oldExt.close();

      // Existing fakeExt still works and propagates error code
      const snapErr = await leader.call("tools/call", {
        name: "snapshot",
        arguments: { sessionId: "sess-1" }
      });
      assert.equal(snapErr.result.isError, true);
      const parsedPayload = JSON.parse(snapErr.result.content[0].text);
      assert.equal(parsedPayload.code, "STALE_REF");

      // 5. Cancel propagation
      const waitPromise = leader.call("tools/call", {
        name: "wait_for",
        arguments: { sessionId: "sess-1", text: "hold" }
      });
      const waitReqId = leader.lastId();
      await new Promise((r) => setTimeout(r, 80));
      leader.notify("notifications/cancelled", { requestId: waitReqId });
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(cancelled.length, 1);
      holdResolve({ ok: true });
      await waitPromise;

      // 6. Second MCP process connects as Peer and executes
      peer = spawnMcpServer({ configPath, envOverrides: env });
      await new Promise((r) => setTimeout(r, 350));
      const peerRes = await peer.call("tools/call", {
        name: "tab",
        arguments: { action: "list", sessionId: "sess-1" }
      });
      assert.equal(peerRes.result.isError, undefined);
      assert.deepEqual(JSON.parse(peerRes.result.content[0].text), { ok: true, method: "list_tabs" });

      // 6b. upload_file forwarding via Peer and FILE_UPLOAD_DISABLED propagation via Leader
      const uploadDisabledRes = await leader.call("tools/call", {
        name: "act",
        arguments: {
          action: "upload_file",
          sessionId: "sess-1",
          selector: "#disabled-upload",
          files: ["/tmp/report.csv"]
        }
      });
      assert.equal(uploadDisabledRes.result.isError, true);
      assert.equal(JSON.parse(uploadDisabledRes.result.content[0].text).code, "FILE_UPLOAD_DISABLED");

      const uploadPeerRes = await peer.call("tools/call", {
        name: "act",
        arguments: {
          action: "upload_file",
          sessionId: "sess-1",
          ref: "g1e9",
          files: ["/tmp/report.csv"]
        }
      });
      assert.equal(uploadPeerRes.result.isError, undefined);
      const uploadPeerBody = JSON.parse(uploadPeerRes.result.content[0].text);
      assert.equal(uploadPeerBody.ok, true);
      assert.equal(uploadPeerBody.fileCount, 1);
      assert.equal(uploadPeerBody.files[0].name, "report.csv");

      // 6c. End-to-end record: start via Leader, stream screencast_frame, check ack & status, stop via Peer
      const recStartRes = await leader.call("tools/call", {
        name: "record",
        arguments: { action: "start", sessionId: "rec-sess", format: "frames", filename: "e2e_clip" }
      });
      assert.equal(recStartRes.result.isError, undefined);
      const recStartBody = JSON.parse(recStartRes.result.content[0].text);
      assert.equal(recStartBody.ok, true);
      assert.equal(recStartBody.tabId, 99);

      const sampleJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]).toString(
        "base64"
      );
      fakeExt.client.sendJson({
        type: "screencast_frame",
        recordingId: recStartBody.recordingId,
        tabId: 99,
        cdpSessionId: "cdp-rec-1",
        timestamp: 500.0,
        width: 800,
        height: 600,
        data: sampleJpeg
      });
      const ackDeadline = Date.now() + 2000;
      while (ackedFrames.length === 0 && Date.now() < ackDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(ackedFrames.length, 1);
      assert.equal(ackedFrames[0].cdpSessionId, "cdp-rec-1");

      const recStatusRes = await peer.call("tools/call", {
        name: "record",
        arguments: { action: "status", sessionId: "rec-sess" }
      });
      assert.equal(recStatusRes.result.isError, undefined);
      const recStatusBody = JSON.parse(recStatusRes.result.content[0].text);
      assert.equal(recStatusBody.recording, true);
      assert.equal(recStatusBody.recordings[0].frameCount, 1);

      const recStopRes = await peer.call("tools/call", {
        name: "record",
        arguments: { action: "stop", sessionId: "rec-sess" }
      });
      assert.equal(recStopRes.result.isError, undefined);
      const recStopBody = JSON.parse(recStopRes.result.content[0].text);
      assert.equal(recStopBody.ok, true);
      assert.equal(recStopBody.format, "frames");
      assert.equal(recStopBody.frameCount, 1);
      assert.ok(fs.existsSync(recStopBody.playerHtmlPath));
      assert.ok(fs.existsSync(path.join(recStopBody.outputPath, "frames", "frame-000001.jpg")));

      // Orphan screencast_frame receives ack with stop: true for extension self-heal
      const beforeOrphanLen = ackedFrames.length;
      fakeExt.client.sendJson({
        type: "screencast_frame",
        recordingId: "rec_orphan_999",
        tabId: 99,
        cdpSessionId: "cdp-orphan",
        timestamp: 501.0,
        width: 800,
        height: 600,
        data: sampleJpeg
      });
      const orphanDeadline = Date.now() + 2000;
      while (ackedFrames.length <= beforeOrphanLen && Date.now() < orphanDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(ackedFrames[ackedFrames.length - 1].cdpSessionId, "cdp-orphan");
      assert.equal(ackedFrames[ackedFrames.length - 1].stop, true);

      // 7. Extension disconnect rejects pending request immediately (< 1s)
      const holdPromise2 = peer.call("tools/call", {
        name: "wait_for",
        arguments: { sessionId: "sess-1", text: "hold" }
      });
      await new Promise((r) => setTimeout(r, 60));
      const tDrop = Date.now();
      fakeExt.close();
      const dropRes = await holdPromise2;
      assert.ok(Date.now() - tDrop < 1000);
      assert.equal(JSON.parse(dropRes.result.content[0].text).code, "EXTENSION_DISCONNECTED");

      // 8. Kill Leader -> Peer takes over within 5s
      leader.kill();
      const deadline = Date.now() + 5000;
      let promotedHubUp = false;
      while (Date.now() < deadline) {
        try {
          const r = await fetch(`http://127.0.0.1:${port}/`);
          if (r.ok) {
            promotedHubUp = true;
            break;
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(promotedHubUp, true);

      // Reconnect fakeExt to promoted Peer (now Leader)
      fakeExt = await connectFakeExtension({
        port,
        extensionId: EXT_ID,
        token,
        respondToPing: false, // also test #9 heartbeat dead-connection termination
        onRequest: async (m) => ({ ok: true, promoted: m })
      });
      let promoted = false;
      while (Date.now() < deadline) {
        const afterPromo = await peer.call("tools/call", {
          name: "tab",
          arguments: { action: "list", sessionId: "sess-1" }
        });
        if (!afterPromo.result.isError) {
          promoted = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(promoted, true);

      // 9. Silent extension (respondToPing: false) gets terminated after DEAD_MS (750ms)
      const closedSilent = await fakeExt.client.waitForClose(3000);
      assert.ok(closedSilent.code === 1006 || closedSilent.code === 1000);
    } finally {
      fakeExt?.close();
      leader.kill();
      peer?.kill();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
