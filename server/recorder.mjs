import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { BridgeError, ERROR_CODES } from "./errors.mjs";

export const MAX_FRAMES_PER_RECORDING = 5000;
export const MAX_BYTES_PER_RECORDING = 250 * 1024 * 1024;
export const MAX_CONCURRENT_RECORDINGS = 4;
export const RECENT_FINALIZED_TTL_MS = 10 * 60 * 1000;

const SAFE_BASENAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const MIN_FRAME_SEC = 0.033;
const MAX_FRAME_SEC = 5.0;
const LAST_FRAME_SEC = 0.25;
const FFMPEG_TIMEOUT_MS = 50000;
const FRAME_WRITE_TIMEOUT_MS = 5000;

export function toWslPath(p) {
  if (typeof p !== "string") return null;
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(p);
  if (!m) return null;
  const drive = m[1].toLowerCase();
  const rest = m[2].replace(/\\/g, "/");
  return `/mnt/${drive}/${rest}`;
}

function testExecutable(bin) {
  if (!bin || typeof bin !== "string") return false;
  try {
    execFileSync(bin, ["-version"], { stdio: "ignore", timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

export function resolveFfmpegBin(explicitPath) {
  if (explicitPath !== undefined) {
    if (!explicitPath) return null;
    return testExecutable(explicitPath) ? explicitPath : null;
  }
  const envBin = process.env.CDPDECK_FFMPEG_PATH;
  if (envBin) {
    return testExecutable(envBin) ? envBin : null;
  }
  if (testExecutable("ffmpeg")) {
    return "ffmpeg";
  }
  if (process.platform === "win32") {
    const candidates = [];
    const localAppData = process.env.LOCALAPPDATA;
    if (localAppData) {
      const wingetRoot = path.join(localAppData, "Microsoft", "WinGet", "Packages");
      try {
        for (const pkg of fs.readdirSync(wingetRoot)) {
          if (!/^Gyan\.FFmpeg/i.test(pkg)) continue;
          const pkgDir = path.join(wingetRoot, pkg);
          try {
            for (const sub of fs.readdirSync(pkgDir)) {
              const exe = path.join(pkgDir, sub, "bin", "ffmpeg.exe");
              if (fs.existsSync(exe)) candidates.push(exe);
            }
          } catch {
            // ignore
          }
          const directExe = path.join(pkgDir, "bin", "ffmpeg.exe");
          if (fs.existsSync(directExe)) candidates.push(directExe);
        }
      } catch {
        // ignore
      }
    }
    candidates.push("C:\\ffmpeg\\bin\\ffmpeg.exe");
    for (const c of candidates) {
      if (testExecutable(c)) return c;
    }
  }
  return null;
}

function sanitizeBaseName(rawName, format, sessionId, recordingId) {
  if (rawName !== undefined && rawName !== null && rawName !== "") {
    if (
      typeof rawName !== "string" ||
      !SAFE_BASENAME_RE.test(rawName) ||
      rawName === "." ||
      rawName === ".." ||
      rawName.includes("..")
    ) {
      throw new BridgeError(
        ERROR_CODES.INVALID_PARAMS,
        "filename must match /^[A-Za-z0-9._-]{1,64}$/ without '..'."
      );
    }
    const lower = rawName.toLowerCase();
    const ext = `.${format}`;
    if (format !== "frames" && lower.endsWith(ext) && rawName.length > ext.length) {
      return rawName.slice(0, -ext.length);
    }
    return rawName;
  }
  const ts = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "").replace("T", "-");
  const sidShort = String(sessionId).slice(0, 8);
  const recShort = recordingId.replace(/^rec_/, "").slice(0, 6);
  return `cdpdeck-${ts}-${sidShort}-${recShort}`;
}

function assertInsideDir(baseDir, targetPath) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new BridgeError(ERROR_CODES.INVALID_PARAMS, "Recording output path escapes recordingsDir.");
  }
  return resolvedTarget;
}

function reserveUniqueFile(recordingsDir, baseName, ext) {
  for (let n = 0; n < 1000; n += 1) {
    const suffix = n === 0 ? "" : `-${n}`;
    const candidate = assertInsideDir(recordingsDir, path.join(recordingsDir, `${baseName}${suffix}${ext}`));
    try {
      const fd = fs.openSync(candidate, "wx");
      fs.closeSync(fd);
      return candidate;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
    }
  }
  throw new BridgeError(ERROR_CODES.INTERNAL, "Unable to reserve unique recording output file.");
}

function reserveUniqueDir(recordingsDir, baseName) {
  for (let n = 0; n < 1000; n += 1) {
    const suffix = n === 0 ? "" : `-${n}`;
    const candidate = assertInsideDir(recordingsDir, path.join(recordingsDir, `${baseName}${suffix}`));
    try {
      fs.mkdirSync(candidate, { recursive: false });
      return candidate;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
    }
  }
  throw new BridgeError(ERROR_CODES.INTERNAL, "Unable to reserve unique recording output directory.");
}

function normalizeTimestampMs(rawTs) {
  if (typeof rawTs === "number" && Number.isFinite(rawTs) && rawTs > 0) {
    return rawTs < 1e12 ? Math.round(rawTs * 1000) : Math.round(rawTs);
  }
  return Date.now();
}

export function computeFrameDurations(frames) {
  if (!Array.isArray(frames) || frames.length === 0) return [];
  const durations = [];
  for (let i = 0; i < frames.length; i += 1) {
    if (i < frames.length - 1) {
      const deltaSec = (frames[i + 1].tsMs - frames[i].tsMs) / 1000;
      const clamped = Math.min(MAX_FRAME_SEC, Math.max(MIN_FRAME_SEC, Number.isFinite(deltaSec) ? deltaSec : LAST_FRAME_SEC));
      durations.push(Number(clamped.toFixed(3)));
    } else {
      durations.push(LAST_FRAME_SEC);
    }
  }
  return durations;
}

export function buildConcatManifest(frames, durations) {
  const lines = ["ffconcat version 1.0"];
  for (let i = 0; i < frames.length; i += 1) {
    const safeFile = String(frames[i].file).replace(/'/g, "'\\''");
    lines.push(`file '${safeFile}'`);
    lines.push(`duration ${durations[i].toFixed(3)}`);
  }
  if (frames.length > 0) {
    const lastFile = String(frames[frames.length - 1].file).replace(/'/g, "'\\''");
    lines.push(`file '${lastFile}'`);
  }
  return `${lines.join("\n")}\n`;
}

function runExecFile(bin, args, opts = {}) {
  const timeoutMs = Number(opts.timeout) || FFMPEG_TIMEOUT_MS;
  const maxBuffer = Number(opts.maxBuffer) || 4 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let killTimer = null;
    let stdout = "";
    let stderr = "";

    const child = spawn(bin, args, {
      cwd: opts.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });

    const appendTail = (prev, chunk) => {
      const next = prev + chunk.toString("utf8");
      return next.length > maxBuffer ? next.slice(-maxBuffer) : next;
    };
    child.stdout?.on("data", (chunk) => {
      stdout = appendTail(stdout, chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr = appendTail(stderr, chunk);
    });

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 1000);
      killTimer.unref?.();
    }, timeoutMs);
    timeoutTimer.unref?.();

    const clearTimers = () => {
      clearTimeout(timeoutTimer);
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    };

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimers();
      const wrapped = new Error(String(err?.message || err).slice(-500) || `Process ${bin} failed`);
      wrapped.cause = err;
      reject(wrapped);
    });

    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimers();
      if (!timedOut && code === 0) {
        resolve({ stdout, stderr });
        return;
      }
      const detail = timedOut
        ? `Process ${bin} timed out after ${timeoutMs}ms`
        : String(stderr || stdout || `Exited with code ${code} (${signal || "unknown"})`).trim().slice(-500);
      reject(new Error(detail || `Process ${bin} failed`));
    });
  });
}

async function moveDirContents(srcDir, dstDir) {
  for (const name of await fs.promises.readdir(srcDir)) {
    const srcPath = path.join(srcDir, name);
    const dstPath = path.join(dstDir, name);
    try {
      await fs.promises.rename(srcPath, dstPath);
    } catch (err) {
      if (err?.code !== "EXDEV") throw err;
      await fs.promises.cp(srcPath, dstPath, { recursive: true });
      await fs.promises.rm(srcPath, { recursive: true, force: true });
    }
  }
  await fs.promises.rm(srcDir, { recursive: true, force: true }).catch(() => {});
}

function writeFileWithTimeout(filePath, data, timeoutMs = FRAME_WRITE_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Frame write timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
    fs.promises.writeFile(filePath, data).then(
      (res) => {
        clearTimeout(timer);
        resolve(res);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function buildPlayerHtml(manifest) {
  const safeJson = JSON.stringify(manifest)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>CDPDeck Recording Player</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: #0f172a;
      color: #e2e8f0;
      font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      display: flex;
      flex-direction: column;
      min-height: 100vh;
      padding: 16px;
      gap: 12px;
    }
    .bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      background: #1e293b;
      border: 1px solid #334155;
      border-radius: 10px;
      padding: 10px 14px;
    }
    .controls { display: flex; align-items: center; gap: 10px; flex: 1; min-width: 280px; }
    button, select {
      background: #0f172a;
      color: #f8fafc;
      border: 1px solid #475569;
      border-radius: 6px;
      padding: 5px 10px;
      font-size: 12px;
      cursor: pointer;
    }
    button:hover { background: #334155; }
    input[type="range"] { flex: 1; accent-color: #3b82f6; }
    .meta { font-size: 12px; color: #94a3b8; display: flex; gap: 12px; flex-wrap: wrap; }
    .stage {
      flex: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      background: #020617;
      border: 1px solid #1e293b;
      border-radius: 10px;
      padding: 12px;
      overflow: auto;
    }
    img { max-width: 100%; max-height: 78vh; border-radius: 6px; box-shadow: 0 8px 28px rgba(0,0,0,0.45); }
  </style>
</head>
<body>
  <div class="bar">
    <strong id="recTitle">CDPDeck Recording</strong>
    <div class="meta">
      <span id="recMeta"></span>
      <span id="recUrl"></span>
    </div>
  </div>
  <div class="stage">
    <img id="frameImg" alt="Recorded frame" />
  </div>
  <div class="bar">
    <div class="controls">
      <button id="btnPlay" type="button">Play</button>
      <input id="scrubber" type="range" min="0" value="0" step="1" />
      <span id="counter">0 / 0</span>
      <span id="timeLabel">0.00s</span>
      <select id="speedSel" aria-label="Playback speed">
        <option value="0.5">0.5x</option>
        <option value="1" selected>1x</option>
        <option value="2">2x</option>
      </select>
    </div>
  </div>
  <script id="cdpdeck-manifest" type="application/json">${safeJson}</script>
  <script>
    const MANIFEST = JSON.parse(document.getElementById("cdpdeck-manifest").textContent);
    const img = document.getElementById("frameImg");
    const btnPlay = document.getElementById("btnPlay");
    const scrubber = document.getElementById("scrubber");
    const counter = document.getElementById("counter");
    const timeLabel = document.getElementById("timeLabel");
    const speedSel = document.getElementById("speedSel");
    const recTitle = document.getElementById("recTitle");
    const recMeta = document.getElementById("recMeta");
    const recUrl = document.getElementById("recUrl");

    recTitle.textContent = MANIFEST.title ? "CDPDeck: " + MANIFEST.title : "CDPDeck Recording (" + MANIFEST.recordingId + ")";
    recMeta.textContent = MANIFEST.frameCount + " frames | " + (MANIFEST.durationMs / 1000).toFixed(2) + "s";
    recUrl.textContent = MANIFEST.url || "";

    const frames = Array.isArray(MANIFEST.frames) ? MANIFEST.frames : [];
    scrubber.max = String(Math.max(0, frames.length - 1));

    let idx = 0;
    let playing = false;
    let timer = null;

    function render(i) {
      if (!frames.length) return;
      idx = Math.max(0, Math.min(frames.length - 1, i));
      const f = frames[idx];
      img.src = f.file;
      scrubber.value = String(idx);
      counter.textContent = (idx + 1) + " / " + frames.length;
      const elapsedSec = Math.max(0, (f.tsMs - frames[0].tsMs) / 1000);
      timeLabel.textContent = elapsedSec.toFixed(2) + "s";
    }

    function scheduleNext() {
      if (!playing || !frames.length) return;
      const speed = Number(speedSel.value) || 1;
      const durMs = Math.max(20, Math.round(((frames[idx].durationSec || 0.1) * 1000) / speed));
      timer = setTimeout(() => {
        if (idx >= frames.length - 1) {
          playing = false;
          btnPlay.textContent = "Play";
          return;
        }
        render(idx + 1);
        scheduleNext();
      }, durMs);
    }

    btnPlay.addEventListener("click", () => {
      if (!frames.length) return;
      if (playing) {
        playing = false;
        clearTimeout(timer);
        btnPlay.textContent = "Play";
      } else {
        if (idx >= frames.length - 1) render(0);
        playing = true;
        btnPlay.textContent = "Pause";
        scheduleNext();
      }
    });

    scrubber.addEventListener("input", () => {
      if (playing) {
        playing = false;
        clearTimeout(timer);
        btnPlay.textContent = "Play";
      }
      render(Number(scrubber.value));
    });

    render(0);
  </script>
</body>
</html>
`;
}

export function createRecorder({
  recordingsDir,
  ffmpegPath,
  logger = null,
  onAutoStop = null
}) {
  const resolvedRoot = path.resolve(recordingsDir);
  const active = new Map(); // recordingId -> session
  const finalizePromises = new Map(); // recordingId -> Promise
  const recentFinalized = new Map(); // recordingId -> { result, sessionId, tabId, expiresAt }

  let cachedFfmpeg = undefined;
  function getFfmpegBin() {
    if (cachedFfmpeg === undefined) {
      cachedFfmpeg = resolveFfmpegBin(ffmpegPath);
    }
    return cachedFfmpeg;
  }

  function pruneRecentFinalized() {
    const now = Date.now();
    for (const [id, entry] of recentFinalized.entries()) {
      if (entry.expiresAt <= now) {
        recentFinalized.delete(id);
      }
    }
  }

  function findActiveForSession(sessionId, tabId = undefined) {
    for (const session of active.values()) {
      if (session.sessionId !== sessionId) continue;
      if (tabId !== undefined && session.tabId !== null && session.tabId !== tabId) continue;
      return session;
    }
    return null;
  }

  function findActiveByTabId(tabId) {
    if (tabId == null) return null;
    for (const session of active.values()) {
      if (session.tabId === tabId) return session;
    }
    return null;
  }

  function prepareSession(params) {
    pruneRecentFinalized();
    const sessionId = params.sessionId;
    const requestedTabId = params.tabId;
    if (active.size >= MAX_CONCURRENT_RECORDINGS) {
      throw new BridgeError(
        ERROR_CODES.TOO_MANY_REQUESTS,
        `Too many concurrent recordings (max ${MAX_CONCURRENT_RECORDINGS}).`
      );
    }
    const existing = findActiveForSession(sessionId, requestedTabId);
    if (existing) {
      throw new BridgeError(
        ERROR_CODES.ALREADY_RECORDING,
        `Session ${sessionId} already has an active recording (${existing.recordingId}).`
      );
    }
    if (requestedTabId !== undefined && findActiveByTabId(requestedTabId)) {
      throw new BridgeError(
        ERROR_CODES.ALREADY_RECORDING,
        `Tab ${requestedTabId} is already being recorded.`
      );
    }

    const format = params.format || "mp4";
    const recordingId = `rec_${crypto.randomBytes(6).toString("hex")}`;
    const baseName = sanitizeBaseName(params.filename, format, sessionId, recordingId);

    fs.mkdirSync(resolvedRoot, { recursive: true });
    const tempDir = assertInsideDir(resolvedRoot, path.join(resolvedRoot, `.tmp-${recordingId}`));
    const framesDir = path.join(tempDir, "frames");
    fs.mkdirSync(framesDir, { recursive: true });

    const session = {
      recordingId,
      sessionId,
      tabId: requestedTabId ?? null,
      format,
      baseName,
      maxDurationSec: params.maxDurationSec || 180,
      tempDir,
      framesDir,
      url: "",
      title: "",
      startedAt: Date.now(),
      status: "starting",
      frameCount: 0,
      totalBytes: 0,
      width: 0,
      height: 0,
      frames: [],
      writeChain: Promise.resolve(),
      writeError: null,
      autoStopTimer: null,
      limitStopTriggered: false,
      finalizing: false
    };
    active.set(recordingId, session);
    return session;
  }

  function activateSession(recordingId, { tabId, url = "", title = "", startedAt = Date.now() } = {}) {
    const session = active.get(recordingId);
    if (!session) return null;
    for (const other of active.values()) {
      if (other.recordingId !== recordingId && other.tabId === tabId) {
        void discardSession(recordingId);
        throw new BridgeError(ERROR_CODES.ALREADY_RECORDING, `Tab ${tabId} is already being recorded.`);
      }
    }
    session.tabId = tabId;
    session.url = url;
    session.title = title;
    session.startedAt = startedAt;
    session.status = "recording";
    for (const [id, entry] of recentFinalized.entries()) {
      if (entry.sessionId === session.sessionId && (entry.tabId == null || entry.tabId === tabId)) {
        recentFinalized.delete(id);
      }
    }
    session.autoStopTimer = setTimeout(() => {
      if (typeof onAutoStop === "function") {
        void onAutoStop(recordingId, session.tabId, "max_duration");
      } else {
        void finalizeSession(recordingId, { reason: "max_duration" });
      }
    }, session.maxDurationSec * 1000);
    session.autoStopTimer.unref?.();
    return session;
  }

  async function discardSession(recordingId) {
    const session = active.get(recordingId);
    if (!session) return;
    if (session.autoStopTimer) {
      clearTimeout(session.autoStopTimer);
      session.autoStopTimer = null;
    }
    active.delete(recordingId);
    try {
      await session.writeChain;
    } catch {
      // ignore
    }
    await fs.promises.rm(session.tempDir, { recursive: true, force: true }).catch(() => {});
  }

  async function handleFrame({ recordingId, tabId, timestamp, width, height, data }) {
    const session = active.get(recordingId);
    if (!session || session.finalizing) {
      return { ack: true, orphan: true };
    }
    if (session.tabId != null && tabId != null && Number(tabId) !== session.tabId) {
      return { ack: true };
    }
    if (typeof data !== "string" || data.length === 0) {
      return { ack: true };
    }

    let stopReason = null;
    session.writeChain = session.writeChain
      .then(async () => {
        if (!active.has(recordingId) || session.finalizing || session.writeError) return;
        const buf = Buffer.from(data, "base64");
        if (buf.length === 0) return;
        if (
          session.frameCount >= MAX_FRAMES_PER_RECORDING ||
          session.totalBytes + buf.length > MAX_BYTES_PER_RECORDING
        ) {
          if (!session.limitStopTriggered) {
            session.limitStopTriggered = true;
            stopReason = "limit_reached";
          }
          return;
        }
        const index = session.frameCount + 1;
        const fileName = `frame-${String(index).padStart(6, "0")}.jpg`;
        const relFile = `frames/${fileName}`;
        const absFile = path.join(session.framesDir, fileName);
        await writeFileWithTimeout(absFile, buf, FRAME_WRITE_TIMEOUT_MS);

        session.frameCount = index;
        session.totalBytes += buf.length;
        if (Number.isFinite(width) && width > 0) session.width = Math.round(width);
        if (Number.isFinite(height) && height > 0) session.height = Math.round(height);
        session.frames.push({
          index,
          file: relFile,
          tsMs: normalizeTimestampMs(timestamp),
          width: session.width,
          height: session.height,
          bytes: buf.length
        });
      })
      .catch((err) => {
        const msg = err?.message || String(err);
        session.writeError = msg;
        if (!session.limitStopTriggered) {
          session.limitStopTriggered = true;
          stopReason = "write_error";
        }
        logger?.info?.(`Recorder write error (${recordingId}): ${msg}`);
      });

    await session.writeChain;
    return stopReason ? { ack: true, stopReason } : { ack: true };
  }

  async function runFinalize(session, reason, cacheRecent = true) {
    session.finalizing = true;
    if (session.autoStopTimer) {
      clearTimeout(session.autoStopTimer);
      session.autoStopTimer = null;
    }
    try {
      await session.writeChain;
    } catch {
      // ignore
    }
    active.delete(session.recordingId);
    const hasWriteError = Boolean(session.writeError) || reason === "write_error";
    const writeErrorMsg = session.writeError || (hasWriteError ? "Failed to persist recording frame." : null);

    const frameCount = session.frames.length;
    if (frameCount === 0) {
      await fs.promises.rm(session.tempDir, { recursive: true, force: true }).catch(() => {});
      const emptyRes = {
        ok: !hasWriteError,
        recordingId: session.recordingId,
        sessionId: session.sessionId,
        tabId: session.tabId,
        reason,
        ...(writeErrorMsg ? { writeError: writeErrorMsg } : {}),
        frameCount: 0,
        durationMs: 0,
        format: "frames",
        requestedFormat: session.format,
        outputPath: null,
        message: writeErrorMsg
          ? `Recording aborted due to write error: ${writeErrorMsg}`
          : "No frames were captured before recording stopped."
      };
      if (cacheRecent) {
        recentFinalized.set(session.recordingId, {
          result: emptyRes,
          sessionId: session.sessionId,
          tabId: session.tabId,
          expiresAt: Date.now() + RECENT_FINALIZED_TTL_MS
        });
      }
      return emptyRes;
    }

    const durations = computeFrameDurations(session.frames);
    const totalSec = durations.reduce((acc, d) => acc + d, 0);
    const spanMs = Math.max(0, session.frames[frameCount - 1].tsMs - session.frames[0].tsMs);
    const durationMs = Math.max(spanMs + Math.round(LAST_FRAME_SEC * 1000), Math.round(totalSec * 1000));
    const width = session.width || 0;
    const height = session.height || 0;

    let fallbackReason = null;
    const ffmpegBin = session.format !== "frames" ? getFfmpegBin() : null;
    if (session.format !== "frames" && !ffmpegBin) {
      fallbackReason = "ffmpeg not found on host; saved raw frames and offline HTML player.";
    }

    if (session.format !== "frames" && ffmpegBin) {
      const concatPath = path.join(session.tempDir, "concat.txt");
      await fs.promises.writeFile(concatPath, buildConcatManifest(session.frames, durations), "utf8");

      const ext = `.${session.format}`;
      const outputPath = reserveUniqueFile(resolvedRoot, session.baseName, ext);
      let args;
      if (session.format === "mp4") {
        args = [
          "-nostdin",
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "concat",
          "-safe",
          "0",
          "-i",
          "concat.txt",
          "-fps_mode",
          "vfr",
          "-vf",
          "scale=trunc(iw/2)*2:trunc(ih/2)*2",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          "-movflags",
          "+faststart",
          outputPath
        ];
      } else if (session.format === "webm") {
        args = [
          "-nostdin",
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "concat",
          "-safe",
          "0",
          "-i",
          "concat.txt",
          "-fps_mode",
          "vfr",
          "-c:v",
          "libvpx-vp9",
          "-b:v",
          "0",
          "-crf",
          "32",
          outputPath
        ];
      } else {
        args = [
          "-nostdin",
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "concat",
          "-safe",
          "0",
          "-i",
          "concat.txt",
          "-vf",
          "fps=12,scale=min(960\\,iw):-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse",
          outputPath
        ];
      }

      try {
        await runExecFile(ffmpegBin, args, {
          cwd: session.tempDir,
          timeout: FFMPEG_TIMEOUT_MS,
          maxBuffer: 4 * 1024 * 1024
        });
        const stat = await fs.promises.stat(outputPath);
        await fs.promises.rm(session.tempDir, { recursive: true, force: true }).catch(() => {});
        const wslPath = toWslPath(outputPath);
        const encodedRes = {
          ok: !hasWriteError,
          recordingId: session.recordingId,
          sessionId: session.sessionId,
          tabId: session.tabId,
          reason,
          ...(writeErrorMsg ? { writeError: writeErrorMsg } : {}),
          format: session.format,
          requestedFormat: session.format,
          encoder: "ffmpeg",
          outputPath,
          ...(wslPath ? { wslPath } : {}),
          frameCount,
          durationMs,
          width,
          height,
          bytes: stat.size
        };
        if (cacheRecent) {
          recentFinalized.set(session.recordingId, {
            result: encodedRes,
            sessionId: session.sessionId,
            tabId: session.tabId,
            expiresAt: Date.now() + RECENT_FINALIZED_TTL_MS
          });
        }
        return encodedRes;
      } catch (err) {
        await fs.promises.rm(outputPath, { force: true }).catch(() => {});
        fallbackReason = `ffmpeg failed (${err?.message || "unknown error"}); saved raw frames and offline HTML player.`;
        logger?.info?.(`Recorder ffmpeg fallback for ${session.recordingId}: ${fallbackReason}`);
      }
    }

    // Fallback or explicit format === "frames": materialize frames directory + manifest.json + offline player.html
    const framesWithDur = session.frames.map((f, i) => ({ ...f, durationSec: durations[i] }));
    const manifest = {
      recordingId: session.recordingId,
      sessionId: session.sessionId,
      tabId: session.tabId,
      url: session.url,
      title: session.title,
      startedAt: session.startedAt,
      reason,
      frameCount,
      durationMs,
      width,
      height,
      bytes: session.totalBytes,
      frames: framesWithDur
    };
    await fs.promises.writeFile(
      path.join(session.tempDir, "manifest.json"),
      JSON.stringify(manifest, null, 2) + "\n",
      "utf8"
    );
    await fs.promises.writeFile(
      path.join(session.tempDir, "player.html"),
      buildPlayerHtml(manifest),
      "utf8"
    );

    const finalDir = reserveUniqueDir(resolvedRoot, session.baseName);
    await moveDirContents(session.tempDir, finalDir);
    const playerHtmlPath = path.join(finalDir, "player.html");
    const wslPath = toWslPath(finalDir);
    const playerWslPath = toWslPath(playerHtmlPath);

    const framesRes = {
      ok: !hasWriteError,
      recordingId: session.recordingId,
      sessionId: session.sessionId,
      tabId: session.tabId,
      reason,
      ...(writeErrorMsg ? { writeError: writeErrorMsg } : {}),
      format: "frames",
      requestedFormat: session.format,
      ...(fallbackReason ? { fallbackReason } : {}),
      encoder: "frames-html",
      outputPath: finalDir,
      ...(wslPath ? { wslPath } : {}),
      playerHtmlPath,
      ...(playerWslPath ? { playerWslPath } : {}),
      frameCount,
      durationMs,
      width,
      height,
      bytes: session.totalBytes
    };
    if (cacheRecent) {
      recentFinalized.set(session.recordingId, {
        result: framesRes,
        sessionId: session.sessionId,
        tabId: session.tabId,
        expiresAt: Date.now() + RECENT_FINALIZED_TTL_MS
      });
    }
    return framesRes;
  }

  function finalizeSession(recordingId, { reason = "stopped", cacheRecent = true } = {}) {
    pruneRecentFinalized();
    if (finalizePromises.has(recordingId)) {
      return finalizePromises.get(recordingId);
    }
    const recent = recentFinalized.get(recordingId);
    if (recent && !active.has(recordingId)) {
      return Promise.resolve(recent.result);
    }
    const session = active.get(recordingId);
    if (!session) {
      return Promise.resolve(null);
    }
    const p = runFinalize(session, reason, cacheRecent).finally(() => {
      finalizePromises.delete(recordingId);
    });
    finalizePromises.set(recordingId, p);
    return p;
  }

  function consumeRecentFinalized(sessionId, tabId = undefined) {
    pruneRecentFinalized();
    for (const [id, entry] of Array.from(recentFinalized.entries()).reverse()) {
      if (entry.sessionId !== sessionId) continue;
      if (tabId !== undefined && entry.tabId !== tabId) continue;
      recentFinalized.delete(id);
      return entry.result;
    }
    return null;
  }

  function getStatus({ sessionId, tabId } = {}) {
    const recordings = [];
    for (const session of active.values()) {
      if (sessionId && session.sessionId !== sessionId) continue;
      if (tabId !== undefined && session.tabId !== tabId) continue;
      recordings.push({
        recordingId: session.recordingId,
        sessionId: session.sessionId,
        tabId: session.tabId,
        format: session.format,
        status: session.status,
        frameCount: session.frameCount,
        totalBytes: session.totalBytes,
        elapsedMs: Math.max(0, Date.now() - session.startedAt),
        maxDurationSec: session.maxDurationSec
      });
    }
    return {
      recording: recordings.length > 0,
      recordings
    };
  }

  async function handleExtensionDisconnect() {
    const ids = Array.from(active.keys());
    await Promise.allSettled(ids.map((id) => finalizeSession(id, { reason: "extension_disconnected" })));
  }

  return {
    prepareSession,
    activateSession,
    discardSession,
    handleFrame,
    finalizeSession,
    findActiveForSession,
    consumeRecentFinalized,
    getStatus,
    handleExtensionDisconnect,
    getFfmpegBin
  };
}
