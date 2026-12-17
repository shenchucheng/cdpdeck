import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildConcatManifest,
  computeFrameDurations,
  createRecorder,
  toWslPath
} from "../server/recorder.mjs";
import { ERROR_CODES } from "../server/errors.mjs";

const SAMPLE_JPEG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]).toString(
  "base64"
);

describe("recorder.mjs — frames, fallback, fake ffmpeg, safety & path helpers", () => {
  it("converts Windows paths to WSL paths", () => {
    assert.equal(toWslPath("C:\\Users\\demo\\cdpdeck\\recordings\\clip.mp4"), "/mnt/c/Users/demo/cdpdeck/recordings/clip.mp4");
    assert.equal(toWslPath("D:/work/rec"), "/mnt/d/work/rec");
    assert.equal(toWslPath("/home/user/rec.mp4"), null);
  });

  it("saves frames, manifest.json, and XSS-safe offline player.html in frames mode", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cdpdeck-rec-frames-"));
    try {
      const rec = createRecorder({ recordingsDir: dir, ffmpegPath: null });
      const sess = rec.prepareSession({ sessionId: "sess-a", format: "frames", filename: "my_clip" });
      rec.activateSession(sess.recordingId, {
        tabId: 11,
        url: "https://example.com/?q=1",
        title: "<script>alert(1)</script> Demo",
        startedAt: 1000
      });

      const statusMid = rec.getStatus({ sessionId: "sess-a" });
      assert.equal(statusMid.recording, true);
      assert.equal(statusMid.recordings.length, 1);
      assert.equal(statusMid.recordings[0].tabId, 11);
      assert.equal(rec.getStatus({ sessionId: "other-sess" }).recording, false);

      await rec.handleFrame({
        recordingId: sess.recordingId,
        tabId: 11,
        cdpSessionId: "cdp-1",
        timestamp: 100.0,
        width: 800,
        height: 600,
        data: SAMPLE_JPEG_B64
      });
      await rec.handleFrame({
        recordingId: sess.recordingId,
        tabId: 11,
        cdpSessionId: "cdp-1",
        timestamp: 100.25,
        width: 800,
        height: 600,
        data: SAMPLE_JPEG_B64
      });

      const out = await rec.finalizeSession(sess.recordingId, { reason: "stopped" });
      assert.equal(out.ok, true);
      assert.equal(out.format, "frames");
      assert.equal(out.encoder, "frames-html");
      assert.equal(out.frameCount, 2);
      assert.equal(out.width, 800);
      assert.equal(out.height, 600);
      assert.ok(fs.existsSync(path.join(out.outputPath, "frames", "frame-000001.jpg")));
      assert.ok(fs.existsSync(path.join(out.outputPath, "frames", "frame-000002.jpg")));
      assert.ok(fs.existsSync(out.playerHtmlPath));

      const manifest = JSON.parse(fs.readFileSync(path.join(out.outputPath, "manifest.json"), "utf8"));
      assert.equal(manifest.frameCount, 2);
      assert.equal(manifest.frames[0].durationSec, 0.25);

      const html = fs.readFileSync(out.playerHtmlPath, "utf8");
      assert.equal(html.includes("<script>alert(1)</script>"), false);
      assert.ok(html.includes("\\u003cscript\\u003ealert(1)\\u003c/script\\u003e"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to frames-html when mp4 is requested without ffmpeg", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cdpdeck-rec-fallback-"));
    try {
      const rec = createRecorder({ recordingsDir: dir, ffmpegPath: "/nonexistent/ffmpeg-bin" });
      const sess = rec.prepareSession({ sessionId: "sess-fb", format: "mp4" });
      rec.activateSession(sess.recordingId, { tabId: 22 });
      await rec.handleFrame({
        recordingId: sess.recordingId,
        tabId: 22,
        timestamp: 200.0,
        width: 640,
        height: 480,
        data: SAMPLE_JPEG_B64
      });
      const out = await rec.finalizeSession(sess.recordingId, { reason: "stopped" });
      assert.equal(out.format, "frames");
      assert.equal(out.requestedFormat, "mp4");
      assert.equal(out.encoder, "frames-html");
      assert.ok(out.fallbackReason.includes("ffmpeg not found"));
      assert.ok(fs.existsSync(out.playerHtmlPath));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("encodes mp4 using ffmpeg, computes concat durations, and cleans temp dir", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cdpdeck-rec-ffmpeg-"));
    const fakeBin = path.join(dir, "fake-ffmpeg.sh");
    const argsLog = path.join(dir, "ffmpeg-args.json");
    const concatCopy = path.join(dir, "concat-seen.txt");
    fs.writeFileSync(
      fakeBin,
      `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
if (args[0] === "-version") process.exit(0);
fs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args));
fs.copyFileSync("concat.txt", ${JSON.stringify(concatCopy)});
const outFile = args[args.length - 1];
fs.writeFileSync(outFile, Buffer.from("FAKE_MP4_DATA"));
`,
      { mode: 0o755 }
    );

    try {
      const rec = createRecorder({ recordingsDir: dir, ffmpegPath: fakeBin });
      const sess = rec.prepareSession({ sessionId: "sess-mp4", format: "mp4", filename: "demo.mp4" });
      rec.activateSession(sess.recordingId, { tabId: 33 });

      await rec.handleFrame({
        recordingId: sess.recordingId,
        tabId: 33,
        timestamp: 1000.0,
        width: 1281,
        height: 721,
        data: SAMPLE_JPEG_B64
      });
      await rec.handleFrame({
        recordingId: sess.recordingId,
        tabId: 33,
        timestamp: 1000.5,
        width: 1281,
        height: 721,
        data: SAMPLE_JPEG_B64
      });

      const out = await rec.finalizeSession(sess.recordingId, { reason: "stopped" });
      assert.equal(out.ok, true);
      assert.equal(out.format, "mp4");
      assert.equal(out.encoder, "ffmpeg");
      assert.equal(path.basename(out.outputPath), "demo.mp4");
      assert.equal(fs.readFileSync(out.outputPath, "utf8"), "FAKE_MP4_DATA");

      const concatTxt = fs.readFileSync(concatCopy, "utf8");
      assert.ok(concatTxt.includes("ffconcat version 1.0"));
      assert.ok(concatTxt.includes("duration 0.500"));
      // Last frame repeated for ffmpeg concat demuxer
      assert.equal(concatTxt.match(/frame-000002\.jpg/g).length, 2);

      // Temp directory cleaned up
      const leftovers = fs.readdirSync(dir).filter((n) => n.startsWith(".tmp-"));
      assert.equal(leftovers.length, 0);

      const seenArgs = JSON.parse(fs.readFileSync(argsLog, "utf8"));
      assert.ok(seenArgs.includes("libx264"));
      assert.ok(seenArgs.includes("scale=trunc(iw/2)*2:trunc(ih/2)*2"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles 0-frame recordings, duplicate starts, and filename traversal safely", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cdpdeck-rec-edge-"));
    try {
      const rec = createRecorder({ recordingsDir: dir, ffmpegPath: null });
      assert.throws(
        () => rec.prepareSession({ sessionId: "s1", filename: "../escape" }),
        (e) => e.code === ERROR_CODES.INVALID_PARAMS
      );

      const s1 = rec.prepareSession({ sessionId: "s1", tabId: 44 });
      rec.activateSession(s1.recordingId, { tabId: 44 });
      assert.throws(
        () => rec.prepareSession({ sessionId: "s1", tabId: 44 }),
        (e) => e.code === ERROR_CODES.ALREADY_RECORDING
      );

      const emptyOut = await rec.finalizeSession(s1.recordingId, { reason: "stopped" });
      assert.equal(emptyOut.frameCount, 0);
      assert.equal(emptyOut.outputPath, null);
      assert.equal(rec.getStatus({ sessionId: "s1" }).recording, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("clamps frame durations between 0.033s and 5.0s", () => {
    const durs = computeFrameDurations([
      { file: "frames/frame-000001.jpg", tsMs: 1000 },
      { file: "frames/frame-000002.jpg", tsMs: 1005 }, // 5ms -> clamped 0.033
      { file: "frames/frame-000003.jpg", tsMs: 25005 } // 24s -> clamped 5.0
    ]);
    assert.deepEqual(durs, [0.033, 5, 0.25]);
    const manifest = buildConcatManifest(
      [
        { file: "frames/frame-000001.jpg" },
        { file: "frames/frame-000002.jpg" },
        { file: "frames/frame-000003.jpg" }
      ],
      durs
    );
    assert.ok(manifest.includes("duration 0.033"));
    assert.ok(manifest.includes("duration 5.000"));
  });

  it("signals orphan frames, ignores mismatched tabId, and fails cleanly on write errors", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cdpdeck-rec-err-"));
    try {
      const rec = createRecorder({ recordingsDir: dir, ffmpegPath: null });
      const orphanAck = await rec.handleFrame({
        recordingId: "rec_missing",
        tabId: 1,
        data: SAMPLE_JPEG_B64
      });
      assert.deepEqual(orphanAck, { ack: true, orphan: true });

      const sess = rec.prepareSession({ sessionId: "s-err", format: "frames" });
      rec.activateSession(sess.recordingId, { tabId: 77 });

      // Mismatched tabId frame is ignored
      const mismatchAck = await rec.handleFrame({
        recordingId: sess.recordingId,
        tabId: 88,
        data: SAMPLE_JPEG_B64
      });
      assert.deepEqual(mismatchAck, { ack: true });
      assert.equal(rec.getStatus({ sessionId: "s-err" }).recordings[0].frameCount, 0);

      // Simulate storage write error
      fs.rmSync(sess.framesDir, { recursive: true, force: true });
      const errAck = await rec.handleFrame({
        recordingId: sess.recordingId,
        tabId: 77,
        data: SAMPLE_JPEG_B64
      });
      assert.equal(errAck.ack, true);
      assert.equal(errAck.stopReason, "write_error");

      const res = await rec.finalizeSession(sess.recordingId, { reason: "write_error" });
      assert.equal(res.ok, false);
      assert.ok(res.writeError);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("atomically reserves distinct paths on concurrent finalize and returns newest recentFinalized", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cdpdeck-rec-race-"));
    try {
      const rec = createRecorder({ recordingsDir: dir, ffmpegPath: null });
      const s1 = rec.prepareSession({ sessionId: "s-1", tabId: 10, format: "frames", filename: "same_name" });
      rec.activateSession(s1.recordingId, {
        tabId: 10,
        title: "First\u2028Line\u2029</script>"
      });
      await rec.handleFrame({ recordingId: s1.recordingId, tabId: 10, timestamp: 10, data: SAMPLE_JPEG_B64 });

      const s2 = rec.prepareSession({ sessionId: "s-2", tabId: 20, format: "frames", filename: "same_name" });
      rec.activateSession(s2.recordingId, { tabId: 20, title: "Second" });
      await rec.handleFrame({ recordingId: s2.recordingId, tabId: 20, timestamp: 20, data: SAMPLE_JPEG_B64 });

      const [r1, r2] = await Promise.all([
        rec.finalizeSession(s1.recordingId, { reason: "stopped" }),
        rec.finalizeSession(s2.recordingId, { reason: "stopped" })
      ]);
      assert.notEqual(r1.outputPath, r2.outputPath);
      assert.ok(fs.existsSync(path.join(r1.outputPath, "frames", "frame-000001.jpg")));
      assert.ok(fs.existsSync(path.join(r2.outputPath, "frames", "frame-000001.jpg")));

      const html = fs.readFileSync(r1.playerHtmlPath, "utf8");
      assert.equal(html.includes("\\u2028"), true);
      assert.equal(html.includes("\\u2029"), true);
      assert.ok(html.includes('<script id="cdpdeck-manifest" type="application/json">'));

      // Check newest-first consumeRecentFinalized for same session
      const a = rec.prepareSession({ sessionId: "s-seq", tabId: 30, format: "frames" });
      rec.activateSession(a.recordingId, { tabId: 30 });
      await rec.finalizeSession(a.recordingId, { reason: "first_reason" });

      const b = rec.prepareSession({ sessionId: "s-seq", tabId: 30, format: "frames" });
      rec.activateSession(b.recordingId, { tabId: 30 });
      await rec.finalizeSession(b.recordingId, { reason: "second_reason" });

      const latest = rec.consumeRecentFinalized("s-seq", 30);
      assert.equal(latest.reason, "second_reason");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
