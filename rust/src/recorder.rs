use crate::errors::{BridgeError, ErrorCode};
use crate::logger::Logger;
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use rand::rngs::OsRng;
use rand::RngCore;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const MAX_FRAMES_PER_RECORDING: usize = 5000;
pub const MAX_BYTES_PER_RECORDING: usize = 250 * 1024 * 1024;
pub const MAX_CONCURRENT_RECORDINGS: usize = 4;
pub const RECENT_FINALIZED_TTL_MS: u64 = 10 * 60 * 1000;

const MIN_FRAME_SEC: f64 = 0.033;
const MAX_FRAME_SEC: f64 = 5.0;
const LAST_FRAME_SEC: f64 = 0.25;
const FFMPEG_TIMEOUT_MS: u64 = 50_000;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub fn to_wsl_path(p: &str) -> Option<String> {
    let bytes = p.as_bytes();
    if bytes.len() < 3 || !bytes[0].is_ascii_alphabetic() || bytes[1] != b':' || (bytes[2] != b'\\' && bytes[2] != b'/') {
        return None;
    }
    let drive = (bytes[0] as char).to_ascii_lowercase();
    let rest = p[3..].replace('\\', "/");
    Some(format!("/mnt/{drive}/{rest}"))
}

fn test_executable(bin: &str) -> bool {
    if bin.trim().is_empty() {
        return false;
    }
    Command::new(bin)
        .arg("-version")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

pub fn resolve_ffmpeg_bin(explicit: Option<&str>) -> Option<String> {
    if let Some(ex) = explicit {
        if ex.is_empty() {
            return None;
        }
        return if test_executable(ex) {
            Some(ex.to_string())
        } else {
            None
        };
    }
    if let Ok(env_bin) = std::env::var("CDPDECK_FFMPEG_PATH") {
        if env_bin.is_empty() {
            return None;
        }
        return if test_executable(&env_bin) {
            Some(env_bin)
        } else {
            None
        };
    }
    if test_executable("ffmpeg") {
        return Some("ffmpeg".to_string());
    }
    if cfg!(windows) {
        let mut candidates: Vec<PathBuf> = Vec::new();
        if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
            let winget_root = PathBuf::from(local_app_data)
                .join("Microsoft")
                .join("WinGet")
                .join("Packages");
            if let Ok(pkgs) = fs::read_dir(winget_root) {
                for pkg in pkgs.flatten() {
                    let name = pkg.file_name().to_string_lossy().to_string();
                    if !name.to_ascii_lowercase().starts_with("gyan.ffmpeg") {
                        continue;
                    }
                    let pkg_dir = pkg.path();
                    if let Ok(subs) = fs::read_dir(&pkg_dir) {
                        for sub in subs.flatten() {
                            let exe = sub.path().join("bin").join("ffmpeg.exe");
                            if exe.exists() {
                                candidates.push(exe);
                            }
                        }
                    }
                    let direct = pkg_dir.join("bin").join("ffmpeg.exe");
                    if direct.exists() {
                        candidates.push(direct);
                    }
                }
            }
        }
        candidates.push(PathBuf::from("C:\\ffmpeg\\bin\\ffmpeg.exe"));
        for c in candidates {
            let s = c.to_string_lossy().to_string();
            if test_executable(&s) {
                return Some(s);
            }
        }
    }
    None
}

fn sanitize_base_name(
    raw_name: Option<&str>,
    format: &str,
    session_id: &str,
    recording_id: &str,
) -> Result<String, BridgeError> {
    if let Some(raw) = raw_name.filter(|s| !s.is_empty()) {
        let valid_chars = raw.len() <= 64
            && raw
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'));
        if !valid_chars || raw == "." || raw == ".." || raw.contains("..") {
            return Err(BridgeError::new(
                ErrorCode::INVALID_PARAMS,
                "filename must match /^[A-Za-z0-9._-]{1,64}$/ without '..'.",
            ));
        }
        let lower = raw.to_ascii_lowercase();
        let ext = format!(".{format}");
        if format != "frames" && lower.ends_with(&ext) && raw.len() > ext.len() {
            return Ok(raw[..raw.len() - ext.len()].to_string());
        }
        return Ok(raw.to_string());
    }
    let ts = crate::logger::iso_now()
        .replace(['-', ':'], "")
        .split('.')
        .next()
        .unwrap_or("rec")
        .replace('T', "-");
    let sid_short = &session_id[..session_id.len().min(8)];
    let rec_tail = recording_id.strip_prefix("rec_").unwrap_or(recording_id);
    let rec_short = &rec_tail[..rec_tail.len().min(6)];
    Ok(format!("cdpdeck-{ts}-{sid_short}-{rec_short}"))
}

fn assert_inside_dir(base_dir: &Path, candidate: &Path) -> Result<PathBuf, BridgeError> {
    let resolved_base = fs::canonicalize(base_dir).unwrap_or_else(|_| base_dir.to_path_buf());
    // candidate may not exist yet, inspect parent + file_name
    let parent = candidate.parent().unwrap_or(base_dir);
    let resolved_parent = fs::canonicalize(parent).unwrap_or_else(|_| parent.to_path_buf());
    let rel_no_parent = candidate
        .strip_prefix(base_dir)
        .map(|rel| rel.components().all(|c| !matches!(c, Component::ParentDir)))
        .unwrap_or(false);
    let rel_ok = resolved_parent == resolved_base
        && rel_no_parent
        && candidate
            .file_name()
            .and_then(|n| n.to_str())
            .map(|n| !n.is_empty() && n != "." && n != ".." && !n.contains(".."))
            .unwrap_or(false);
    if !rel_ok {
        return Err(BridgeError::new(
            ErrorCode::INVALID_PARAMS,
            "Recording output path escapes recordingsDir.",
        ));
    }
    Ok(candidate.to_path_buf())
}

fn reserve_unique_file(recordings_dir: &Path, base_name: &str, ext: &str) -> Result<PathBuf, BridgeError> {
    for n in 0..1000 {
        let suffix = if n == 0 { String::new() } else { format!("-{n}") };
        let cand = recordings_dir.join(format!("{base_name}{suffix}{ext}"));
        let checked = assert_inside_dir(recordings_dir, &cand)?;
        match OpenOptions::new().write(true).create_new(true).open(&checked) {
            Ok(_) => return Ok(checked),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => {
                return Err(BridgeError::new(
                    ErrorCode::INTERNAL,
                    format!("Failed to reserve recording file: {e}"),
                ))
            }
        }
    }
    Err(BridgeError::new(
        ErrorCode::INTERNAL,
        "Unable to reserve unique recording output file.",
    ))
}

fn reserve_unique_dir(recordings_dir: &Path, base_name: &str) -> Result<PathBuf, BridgeError> {
    for n in 0..1000 {
        let suffix = if n == 0 { String::new() } else { format!("-{n}") };
        let cand = recordings_dir.join(format!("{base_name}{suffix}"));
        let checked = assert_inside_dir(recordings_dir, &cand)?;
        match fs::create_dir(&checked) {
            Ok(_) => return Ok(checked),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => {
                return Err(BridgeError::new(
                    ErrorCode::INTERNAL,
                    format!("Failed to reserve recording directory: {e}"),
                ))
            }
        }
    }
    Err(BridgeError::new(
        ErrorCode::INTERNAL,
        "Unable to reserve unique recording output directory.",
    ))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameRecord {
    pub index: usize,
    pub file: String,
    pub ts_ms: u64,
    pub width: u32,
    pub height: u32,
    pub bytes: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_sec: Option<f64>,
}

pub fn compute_frame_durations(frames: &[FrameRecord]) -> Vec<f64> {
    let mut durations = Vec::with_capacity(frames.len());
    for i in 0..frames.len() {
        if i + 1 < frames.len() {
            let delta = (frames[i + 1].ts_ms as f64 - frames[i].ts_ms as f64) / 1000.0;
            let clamped = if delta.is_finite() {
                delta.clamp(MIN_FRAME_SEC, MAX_FRAME_SEC)
            } else {
                LAST_FRAME_SEC
            };
            durations.push((clamped * 1000.0).round() / 1000.0);
        } else {
            durations.push(LAST_FRAME_SEC);
        }
    }
    durations
}

pub fn build_concat_manifest(frames: &[FrameRecord], durations: &[f64]) -> String {
    let mut lines = vec!["ffconcat version 1.0".to_string()];
    for (i, f) in frames.iter().enumerate() {
        let safe_file = f.file.replace('\'', "'\\''");
        lines.push(format!("file '{safe_file}'"));
        lines.push(format!("duration {:.3}", durations[i]));
    }
    if let Some(last) = frames.last() {
        let safe_last = last.file.replace('\'', "'\\''");
        lines.push(format!("file '{safe_last}'"));
    }
    lines.join("\n") + "\n"
}

fn build_player_html(manifest: &Value) -> String {
    let safe_json = serde_json::to_string(manifest)
        .unwrap_or_else(|_| "{}".to_string())
        .replace('<', "\\u003c")
        .replace('>', "\\u003e")
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029");

    format!(
        r#"<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>CDPDeck Recording Player</title>
  <style>
    * {{ box-sizing: border-box; margin: 0; padding: 0; }}
    body {{
      background: #0f172a;
      color: #e2e8f0;
      font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      display: flex;
      flex-direction: column;
      min-height: 100vh;
      padding: 16px;
      gap: 12px;
    }}
    .bar {{
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      background: #1e293b;
      border: 1px solid #334155;
      border-radius: 10px;
      padding: 10px 14px;
    }}
    .controls {{ display: flex; align-items: center; gap: 10px; flex: 1; min-width: 280px; }}
    button, select {{
      background: #0f172a;
      color: #f8fafc;
      border: 1px solid #475569;
      border-radius: 6px;
      padding: 5px 10px;
      font-size: 12px;
      cursor: pointer;
    }}
    button:hover {{ background: #334155; }}
    input[type="range"] {{ flex: 1; accent-color: #3b82f6; }}
    .meta {{ font-size: 12px; color: #94a3b8; display: flex; gap: 12px; flex-wrap: wrap; }}
    .stage {{
      flex: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      background: #020617;
      border: 1px solid #1e293b;
      border-radius: 10px;
      padding: 12px;
      overflow: auto;
    }}
    img {{ max-width: 100%; max-height: 78vh; border-radius: 6px; box-shadow: 0 8px 28px rgba(0,0,0,0.45); }}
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
  <script id="cdpdeck-manifest" type="application/json">{safe_json}</script>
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

    function render(i) {{
      if (!frames.length) return;
      idx = Math.max(0, Math.min(frames.length - 1, i));
      const f = frames[idx];
      img.src = f.file;
      scrubber.value = String(idx);
      counter.textContent = (idx + 1) + " / " + frames.length;
      const elapsedSec = Math.max(0, (f.tsMs - frames[0].tsMs) / 1000);
      timeLabel.textContent = elapsedSec.toFixed(2) + "s";
    }}

    function scheduleNext() {{
      if (!playing || !frames.length) return;
      const speed = Number(speedSel.value) || 1;
      const durMs = Math.max(20, Math.round(((frames[idx].durationSec || 0.1) * 1000) / speed));
      timer = setTimeout(() => {{
        if (idx >= frames.length - 1) {{
          playing = false;
          btnPlay.textContent = "Play";
          return;
        }}
        render(idx + 1);
        scheduleNext();
      }}, durMs);
    }}

    btnPlay.addEventListener("click", () => {{
      if (!frames.length) return;
      if (playing) {{
        playing = false;
        clearTimeout(timer);
        btnPlay.textContent = "Play";
      }} else {{
        if (idx >= frames.length - 1) render(0);
        playing = true;
        btnPlay.textContent = "Pause";
        scheduleNext();
      }}
    }});

    scrubber.addEventListener("input", () => {{
      if (playing) {{
        playing = false;
        clearTimeout(timer);
        btnPlay.textContent = "Play";
      }}
      render(Number(scrubber.value));
    }});

    render(0);
  </script>
</body>
</html>
"#
    )
}

#[derive(Clone)]
#[allow(dead_code)]
pub struct SessionSnapshot {
    pub recording_id: String,
    pub session_id: String,
    pub tab_id: Option<u64>,
    pub format: String,
    pub max_duration_sec: u64,
    pub started_at: u64,
    pub url: String,
    pub title: String,
}

#[derive(Clone)]
struct RecordingSession {
    recording_id: String,
    session_id: String,
    tab_id: Option<u64>,
    format: String,
    base_name: String,
    max_duration_sec: u64,
    temp_dir: PathBuf,
    frames_dir: PathBuf,
    started_at: u64,
    url: String,
    title: String,
    frames: Vec<FrameRecord>,
    total_bytes: usize,
    width: u32,
    height: u32,
    active: bool,
    write_error: Option<String>,
    last_frame_mono_ms: u64,
    auto_stop_gen: u64,
}

#[derive(Clone)]
struct RecentEntry {
    result: Value,
    session_id: String,
    tab_id: Option<u64>,
    expires_at: u64,
}

pub struct FrameAck {
    pub orphan: bool,
    pub stop_reason: Option<String>,
}

type AutoStopCb = Arc<dyn Fn(String, Option<u64>, String) + Send + Sync>;

struct RecorderInner {
    root_dir: PathBuf,
    ffmpeg_override: Option<Option<String>>,
    cached_ffmpeg: Option<Option<String>>,
    logger: Option<Logger>,
    on_auto_stop: Option<AutoStopCb>,
    active: HashMap<String, RecordingSession>,
    finalized_cache: Vec<RecentEntry>,
    in_flight_finalize: HashMap<String, Value>,
    gen_seq: u64,
}

#[derive(Clone)]
pub struct RecorderManager {
    inner: Arc<Mutex<RecorderInner>>,
}

impl RecorderManager {
    pub fn new(
        recordings_dir: &Path,
        ffmpeg_override: Option<Option<String>>,
        logger: Option<Logger>,
        on_auto_stop: Option<AutoStopCb>,
    ) -> Self {
        let root_dir = recordings_dir.to_path_buf();
        Self {
            inner: Arc::new(Mutex::new(RecorderInner {
                root_dir,
                ffmpeg_override,
                cached_ffmpeg: None,
                logger,
                on_auto_stop,
                active: HashMap::new(),
                finalized_cache: Vec::new(),
                in_flight_finalize: HashMap::new(),
                gen_seq: 1,
            })),
        }
    }

    fn prune_recent(inner: &mut RecorderInner) {
        let now = now_ms();
        inner.finalized_cache.retain(|e| e.expires_at > now);
    }

    fn get_ffmpeg(inner: &mut RecorderInner) -> Option<String> {
        if let Some(ref cached) = inner.cached_ffmpeg {
            return cached.clone();
        }
        let resolved = match &inner.ffmpeg_override {
            Some(Some(p)) => resolve_ffmpeg_bin(Some(p.as_str())),
            Some(None) => None,
            None => resolve_ffmpeg_bin(None),
        };
        inner.cached_ffmpeg = Some(resolved.clone());
        resolved
    }

    pub fn prepare_session(&self, params: &Value) -> Result<SessionSnapshot, BridgeError> {
        let mut inner = self.inner.lock().unwrap();
        Self::prune_recent(&mut inner);

        let sid = params
            .get("sessionId")
            .and_then(|v| v.as_str())
            .ok_or_else(|| BridgeError::new(ErrorCode::INVALID_PARAMS, "sessionId is required."))?;
        let req_tab_id = params.get("tabId").and_then(|v| v.as_u64());

        if inner.active.len() >= MAX_CONCURRENT_RECORDINGS {
            return Err(BridgeError::new(
                ErrorCode::TOO_MANY_REQUESTS,
                format!("Too many concurrent recordings (max {MAX_CONCURRENT_RECORDINGS})."),
            ));
        }

        if let Some(existing) = inner.active.values().find(|s| {
            s.session_id == sid && (req_tab_id.is_none() || s.tab_id.is_none() || s.tab_id == req_tab_id)
        }) {
            return Err(BridgeError::new(
                ErrorCode::ALREADY_RECORDING,
                format!(
                    "Session {sid} already has an active recording ({}).",
                    existing.recording_id
                ),
            ));
        }

        let format = params
            .get("format")
            .and_then(|v| v.as_str())
            .unwrap_or("mp4")
            .to_string();
        let max_duration_sec = params
            .get("maxDurationSec")
            .and_then(|v| v.as_u64())
            .unwrap_or(180)
            .clamp(5, 600);

        let mut rand_bytes = [0u8; 6];
        OsRng.fill_bytes(&mut rand_bytes);
        let recording_id = format!("rec_{}", hex::encode(rand_bytes));
        let base_name = sanitize_base_name(
            params.get("filename").and_then(|v| v.as_str()),
            &format,
            sid,
            &recording_id,
        )?;

        fs::create_dir_all(&inner.root_dir).map_err(|e| {
            BridgeError::new(ErrorCode::INTERNAL, format!("Failed to create recordingsDir: {e}"))
        })?;
        let temp_dir = inner.root_dir.join(format!(".tmp-{recording_id}"));
        let frames_dir = temp_dir.join("frames");
        fs::create_dir_all(&frames_dir).map_err(|e| {
            BridgeError::new(ErrorCode::INTERNAL, format!("Failed to create temp frames dir: {e}"))
        })?;

        let sess = RecordingSession {
            recording_id: recording_id.clone(),
            session_id: sid.to_string(),
            tab_id: req_tab_id,
            format: format.clone(),
            base_name,
            max_duration_sec,
            temp_dir,
            frames_dir,
            started_at: now_ms(),
            url: String::new(),
            title: String::new(),
            frames: Vec::new(),
            total_bytes: 0,
            width: 0,
            height: 0,
            active: false,
            write_error: None,
            last_frame_mono_ms: 0,
            auto_stop_gen: 0,
        };
        inner.active.insert(recording_id.clone(), sess);

        Ok(SessionSnapshot {
            recording_id,
            session_id: sid.to_string(),
            tab_id: req_tab_id,
            format,
            max_duration_sec,
            started_at: now_ms(),
            url: String::new(),
            title: String::new(),
        })
    }

    pub fn activate_session(
        &self,
        recording_id: &str,
        tab_id: u64,
        url: &str,
        title: &str,
        started_at: u64,
    ) -> Result<(), BridgeError> {
        let (max_dur, gen, cb) = {
            let mut inner = self.inner.lock().unwrap();
            let duplicate = inner
                .active
                .values()
                .any(|s| s.recording_id != recording_id && s.tab_id == Some(tab_id));
            if duplicate {
                return Err(BridgeError::new(
                    ErrorCode::ALREADY_RECORDING,
                    format!("Tab {tab_id} is already being recorded."),
                ));
            }
            let sid_for_clear = inner.active.get(recording_id).map(|s| s.session_id.clone());
            if let Some(sid) = sid_for_clear {
                inner
                    .finalized_cache
                    .retain(|e| !(e.session_id == sid && (e.tab_id.is_none() || e.tab_id == Some(tab_id))));
            }
            inner.gen_seq += 1;
            let gen = inner.gen_seq;
            let sess = inner.active.get_mut(recording_id).ok_or_else(|| {
                BridgeError::new(ErrorCode::NOT_RECORDING, "Recording session disappeared.")
            })?;
            sess.tab_id = Some(tab_id);
            sess.url = url.to_string();
            sess.title = title.to_string();
            sess.started_at = started_at;
            sess.active = true;
            sess.auto_stop_gen = gen;
            (sess.max_duration_sec, gen, inner.on_auto_stop.clone())
        };

        if let Some(cb) = cb {
            let inner_arc = Arc::clone(&self.inner);
            let rid = recording_id.to_string();
            thread::spawn(move || {
                thread::sleep(Duration::from_secs(max_dur));
                let should_fire = {
                    let g = inner_arc.lock().unwrap();
                    g.active
                        .get(&rid)
                        .map(|s| s.active && s.auto_stop_gen == gen)
                        .unwrap_or(false)
                };
                if should_fire {
                    cb(rid, Some(tab_id), "max_duration".to_string());
                }
            });
        }

        Ok(())
    }

    pub fn discard_session(&self, recording_id: &str) {
        let temp_dir = {
            let mut inner = self.inner.lock().unwrap();
            inner.active.remove(recording_id).map(|s| s.temp_dir)
        };
        if let Some(td) = temp_dir {
            let _ = fs::remove_dir_all(td);
        }
    }

    pub fn handle_frame(&self, msg: &Value) -> FrameAck {
        let rec_id = msg.get("recordingId").and_then(|v| v.as_str()).unwrap_or("");
        if rec_id.is_empty() {
            return FrameAck {
                orphan: true,
                stop_reason: None,
            };
        }

        let msg_tab_id = msg.get("tabId").and_then(|v| v.as_u64());
        let data_b64 = msg.get("data").and_then(|v| v.as_str()).unwrap_or("");
        let buf = B64.decode(data_b64).unwrap_or_default();
        if buf.is_empty() {
            return FrameAck {
                orphan: false,
                stop_reason: None,
            };
        }

        let (file_path, frame_index, stop_reason, log_info) = {
            let mut inner = self.inner.lock().unwrap();
            let Some(sess) = inner.active.get_mut(rec_id) else {
                return FrameAck {
                    orphan: true,
                    stop_reason: None,
                };
            };
            if !sess.active {
                return FrameAck {
                    orphan: true,
                    stop_reason: None,
                };
            }
            if let (Some(st), Some(mt)) = (sess.tab_id, msg_tab_id) {
                if st != mt {
                    return FrameAck {
                        orphan: false,
                        stop_reason: None,
                    };
                }
            }
            if sess.write_error.is_some() {
                return FrameAck {
                    orphan: false,
                    stop_reason: Some("write_error".to_string()),
                };
            }
            if sess.frames.len() >= MAX_FRAMES_PER_RECORDING {
                return FrameAck {
                    orphan: false,
                    stop_reason: Some("max_frames".to_string()),
                };
            }
            if sess.total_bytes.saturating_add(buf.len()) > MAX_BYTES_PER_RECORDING {
                return FrameAck {
                    orphan: false,
                    stop_reason: Some("max_bytes".to_string()),
                };
            }

            let cdp_ts_ms = msg
                .get("timestamp")
                .and_then(|v| v.as_f64())
                .filter(|t| t.is_finite() && *t > 0.0)
                .map(|t| (t * 1000.0).round() as u64);

            let mut ts_ms = cdp_ts_ms.unwrap_or_else(now_ms);
            if sess.last_frame_mono_ms > 0 && ts_ms < sess.last_frame_mono_ms {
                ts_ms = sess.last_frame_mono_ms + 33;
            }
            sess.last_frame_mono_ms = ts_ms;

            let idx = sess.frames.len() + 1;
            let file_name = format!("frame-{idx:06}.jpg");
            let file_path = sess.frames_dir.join(&file_name);
            let width = msg.get("width").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
            let height = msg.get("height").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
            if width > sess.width {
                sess.width = width;
            }
            if height > sess.height {
                sess.height = height;
            }
            sess.total_bytes += buf.len();
            sess.frames.push(FrameRecord {
                index: idx,
                file: format!("frames/{file_name}"),
                ts_ms,
                width,
                height,
                bytes: buf.len(),
                duration_sec: None,
            });
            let stop_reason = if sess.frames.len() >= MAX_FRAMES_PER_RECORDING {
                Some("max_frames".to_string())
            } else if sess.total_bytes >= MAX_BYTES_PER_RECORDING {
                Some("max_bytes".to_string())
            } else {
                None
            };
            (file_path, idx, stop_reason, inner.logger.clone())
        };

        // Write JPEG outside lock
        if let Err(err) = fs::write(&file_path, &buf) {
            let mut inner = self.inner.lock().unwrap();
            if let Some(sess) = inner.active.get_mut(rec_id) {
                if sess.write_error.is_none() {
                    sess.write_error = Some(err.to_string());
                }
                if let Some(ref f) = sess.frames.get(frame_index - 1) {
                    sess.total_bytes = sess.total_bytes.saturating_sub(f.bytes);
                }
                sess.frames.truncate(frame_index - 1);
            }
            if let Some(ref lg) = log_info {
                lg.info(&format!("Recorder frame write error for {rec_id}: {err}"));
            }
            return FrameAck {
                orphan: false,
                stop_reason: Some("write_error".to_string()),
            };
        }

        FrameAck {
            orphan: false,
            stop_reason,
        }
    }

    pub fn find_active_for_session(&self, session_id: &str, tab_id: Option<u64>) -> Option<SessionSnapshot> {
        let inner = self.inner.lock().unwrap();
        inner
            .active
            .values()
            .find(|s| {
                s.session_id == session_id && (tab_id.is_none() || s.tab_id.is_none() || s.tab_id == tab_id)
            })
            .map(|s| SessionSnapshot {
                recording_id: s.recording_id.clone(),
                session_id: s.session_id.clone(),
                tab_id: s.tab_id,
                format: s.format.clone(),
                max_duration_sec: s.max_duration_sec,
                started_at: s.started_at,
                url: s.url.clone(),
                title: s.title.clone(),
            })
    }

    pub fn consume_recent_finalized(&self, session_id: &str, tab_id: Option<u64>) -> Option<Value> {
        let mut inner = self.inner.lock().unwrap();
        Self::prune_recent(&mut inner);
        if let Some(pos) = inner.finalized_cache.iter().rposition(|e| {
            e.session_id == session_id && (tab_id.is_none() || e.tab_id.is_none() || e.tab_id == tab_id)
        }) {
            return Some(inner.finalized_cache.remove(pos).result);
        }
        None
    }

    pub fn get_status(&self, session_id: Option<&str>, tab_id: Option<u64>) -> Value {
        let inner = self.inner.lock().unwrap();
        let now = now_ms();
        let mut recs: Vec<Value> = Vec::new();
        for s in inner.active.values() {
            if let Some(sid) = session_id {
                if s.session_id != sid {
                    continue;
                }
            }
            if let Some(tid) = tab_id {
                if s.tab_id != Some(tid) {
                    continue;
                }
            }
            recs.push(json!({
                "recordingId": s.recording_id,
                "sessionId": s.session_id,
                "tabId": s.tab_id,
                "format": s.format,
                "frameCount": s.frames.len(),
                "bytes": s.total_bytes,
                "elapsedSec": ((now.saturating_sub(s.started_at)) as f64 / 1000.0).round() as u64,
                "maxDurationSec": s.max_duration_sec,
                "url": s.url,
                "title": s.title
            }));
        }
        json!({
            "recording": !recs.is_empty(),
            "recordings": recs
        })
    }

    pub fn active_recording_ids(&self) -> Vec<(String, Option<u64>)> {
        let inner = self.inner.lock().unwrap();
        inner
            .active
            .values()
            .map(|s| (s.recording_id.clone(), s.tab_id))
            .collect()
    }

    pub fn handle_extension_disconnect(&self) {
        let items = self.active_recording_ids();
        for (rid, _) in items {
            let _ = self.finalize_session(&rid, "extension_disconnected", true);
        }
    }

    pub fn finalize_session(
        &self,
        recording_id: &str,
        reason: &str,
        cache_recent: bool,
    ) -> Result<Option<Value>, BridgeError> {
        let (sess, ffmpeg_bin, root_dir, logger) = {
            let mut inner = self.inner.lock().unwrap();
            if let Some(cached) = inner.in_flight_finalize.get(recording_id).cloned() {
                return Ok(Some(cached));
            }
            let Some(mut sess) = inner.active.remove(recording_id) else {
                return Ok(None);
            };
            sess.active = false;
            let ff = Self::get_ffmpeg(&mut inner);
            (sess, ff, inner.root_dir.clone(), inner.logger.clone())
        };

        let result = Self::materialize_session(&sess, &root_dir, ffmpeg_bin.as_deref(), reason, logger.as_ref())?;

        let mut inner = self.inner.lock().unwrap();
        inner.in_flight_finalize.insert(recording_id.to_string(), result.clone());
        if cache_recent {
            inner.finalized_cache.push(RecentEntry {
                result: result.clone(),
                session_id: sess.session_id.clone(),
                tab_id: sess.tab_id,
                expires_at: now_ms() + RECENT_FINALIZED_TTL_MS,
            });
        }
        // Keep cache tidy
        if inner.in_flight_finalize.len() > 64 {
            inner.in_flight_finalize.clear();
        }
        Ok(Some(result))
    }

    fn materialize_session(
        sess: &RecordingSession,
        root_dir: &Path,
        ffmpeg_bin: Option<&str>,
        reason: &str,
        logger: Option<&Logger>,
    ) -> Result<Value, BridgeError> {
        let durations = compute_frame_durations(&sess.frames);
        let concat_txt = build_concat_manifest(&sess.frames, &durations);
        let _ = fs::write(sess.temp_dir.join("concat.txt"), &concat_txt);

        let frame_count = sess.frames.len();
        let total_dur_sec: f64 = durations.iter().sum();
        let duration_ms = (total_dur_sec * 1000.0).round() as u64;
        let has_write_err = sess.write_error.is_some();

        let mut fallback_reason: Option<String> = None;

        if frame_count > 0 && sess.format != "frames" {
            if let Some(ff_bin) = ffmpeg_bin {
                let ext = format!(".{}", sess.format);
                let out_file = reserve_unique_file(root_dir, &sess.base_name, &ext)?;
                let out_str = out_file.to_string_lossy().to_string();

                let mut args: Vec<&str> = vec![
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
                ];
                if sess.format == "mp4" {
                    args.extend([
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
                    ]);
                } else if sess.format == "webm" {
                    args.extend([
                        "-fps_mode",
                        "vfr",
                        "-c:v",
                        "libvpx-vp9",
                        "-b:v",
                        "0",
                        "-crf",
                        "32",
                    ]);
                } else {
                    args.extend([
                        "-vf",
                        "fps=12,scale=min(960\\,iw):-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse",
                    ]);
                }
                args.push(&out_str);

                match run_ffmpeg_with_timeout(ff_bin, &args, &sess.temp_dir, FFMPEG_TIMEOUT_MS) {
                    Ok(()) => {
                        let size = fs::metadata(&out_file).map(|m| m.len()).unwrap_or(0);
                        let _ = fs::remove_dir_all(&sess.temp_dir);
                        let wsl_path = to_wsl_path(&out_str);
                        let mut obj = json!({
                            "ok": !has_write_err,
                            "recordingId": sess.recording_id,
                            "sessionId": sess.session_id,
                            "tabId": sess.tab_id,
                            "reason": reason,
                            "format": sess.format,
                            "requestedFormat": sess.format,
                            "encoder": "ffmpeg",
                            "outputPath": out_str,
                            "frameCount": frame_count,
                            "durationMs": duration_ms,
                            "width": sess.width,
                            "height": sess.height,
                            "bytes": size
                        });
                        if let Some(ref we) = sess.write_error {
                            obj["writeError"] = Value::String(we.clone());
                        }
                        if let Some(wp) = wsl_path {
                            obj["wslPath"] = Value::String(wp);
                        }
                        return Ok(obj);
                    }
                    Err(err_msg) => {
                        let _ = fs::remove_file(&out_file);
                        let fb = format!(
                            "ffmpeg failed ({err_msg}); saved raw frames and offline HTML player."
                        );
                        if let Some(lg) = logger {
                            lg.info(&format!("Recorder ffmpeg fallback for {}: {fb}", sess.recording_id));
                        }
                        fallback_reason = Some(fb);
                    }
                }
            } else {
                fallback_reason = Some(
                    "ffmpeg not found; saved raw frames and offline HTML player (install ffmpeg to enable MP4/WebM/GIF export).".to_string(),
                );
            }
        }

        // Fallback or format == "frames"
        let frames_with_dur: Vec<FrameRecord> = sess
            .frames
            .iter()
            .enumerate()
            .map(|(i, f)| {
                let mut cloned = f.clone();
                cloned.duration_sec = Some(durations[i]);
                cloned
            })
            .collect();

        let manifest = json!({
            "recordingId": sess.recording_id,
            "sessionId": sess.session_id,
            "tabId": sess.tab_id,
            "url": sess.url,
            "title": sess.title,
            "startedAt": sess.started_at,
            "reason": reason,
            "frameCount": frame_count,
            "durationMs": duration_ms,
            "width": sess.width,
            "height": sess.height,
            "bytes": sess.total_bytes,
            "frames": frames_with_dur
        });

        let _ = fs::write(
            sess.temp_dir.join("manifest.json"),
            serde_json::to_string_pretty(&manifest).unwrap_or_default() + "\n",
        );
        let player_html = build_player_html(&manifest);
        let _ = fs::write(sess.temp_dir.join("player.html"), player_html);

        let final_dir = reserve_unique_dir(root_dir, &sess.base_name)?;
        move_dir_contents(&sess.temp_dir, &final_dir)
            .map_err(|e| BridgeError::new(ErrorCode::INTERNAL, format!("Failed moving recording dir: {e}")))?;

        let final_str = final_dir.to_string_lossy().to_string();
        let player_path = final_dir.join("player.html").to_string_lossy().to_string();
        let wsl_path = to_wsl_path(&final_str);
        let mut obj = json!({
            "ok": !has_write_err,
            "recordingId": sess.recording_id,
            "sessionId": sess.session_id,
            "tabId": sess.tab_id,
            "reason": reason,
            "format": "frames",
            "requestedFormat": sess.format,
            "encoder": "frames-html",
            "outputPath": final_str,
            "playerHtmlPath": player_path,
            "frameCount": frame_count,
            "durationMs": duration_ms,
            "width": sess.width,
            "height": sess.height,
            "bytes": sess.total_bytes
        });
        if let Some(ref we) = sess.write_error {
            obj["writeError"] = Value::String(we.clone());
        }
        if let Some(fb) = fallback_reason {
            obj["fallbackReason"] = Value::String(fb);
        }
        if let Some(wp) = wsl_path {
            obj["wslPath"] = Value::String(wp);
        }
        Ok(obj)
    }
}

fn run_ffmpeg_with_timeout(bin: &str, args: &[&str], cwd: &Path, timeout_ms: u64) -> Result<(), String> {
    let mut cmd = Command::new(bin);
    cmd.args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }

    let mut child = cmd.spawn().map_err(|e| format!("Failed spawning {bin}: {e}"))?;
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let out = child.wait_with_output().ok();
                if status.success() {
                    return Ok(());
                }
                let stderr = out
                    .map(|o| String::from_utf8_lossy(&o.stderr).trim().to_string())
                    .unwrap_or_default();
                let msg = if stderr.is_empty() {
                    format!("Exited with code {:?}", status.code())
                } else {
                    stderr.chars().rev().take(400).collect::<String>().chars().rev().collect()
                };
                return Err(msg);
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("Process {bin} timed out after {timeout_ms}ms"));
                }
                thread::sleep(Duration::from_millis(20));
            }
            Err(e) => return Err(format!("Wait error: {e}")),
        }
    }
}

fn move_dir_contents(src_dir: &Path, dst_dir: &Path) -> std::io::Result<()> {
    for entry in fs::read_dir(src_dir)? {
        let entry = entry?;
        let src_path = entry.path();
        let dst_path = dst_dir.join(entry.file_name());
        if fs::rename(&src_path, &dst_path).is_err() {
            copy_recursive(&src_path, &dst_path)?;
            if src_path.is_dir() {
                fs::remove_dir_all(&src_path)?;
            } else {
                fs::remove_file(&src_path)?;
            }
        }
    }
    let _ = fs::remove_dir_all(src_dir);
    Ok(())
}

fn copy_recursive(src: &Path, dst: &Path) -> std::io::Result<()> {
    if src.is_dir() {
        fs::create_dir_all(dst)?;
        for entry in fs::read_dir(src)? {
            let entry = entry?;
            copy_recursive(&entry.path(), &dst.join(entry.file_name()))?;
        }
    } else {
        fs::copy(src, dst)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_to_wsl_conversion() {
        assert_eq!(
            to_wsl_path("C:\\Users\\demo\\recordings\\clip.mp4").as_deref(),
            Some("/mnt/c/Users/demo/recordings/clip.mp4")
        );
        assert_eq!(to_wsl_path("/tmp/clip.mp4"), None);
    }

    #[test]
    fn frames_fallback_and_xss_safe_player_html() {
        let dir = std::env::temp_dir().join(format!("cdpdeck-rs-rec-{}", now_ms()));
        let rec = RecorderManager::new(&dir, Some(None), None, None);
        let sess = rec
            .prepare_session(&json!({
                "sessionId": "s1",
                "format": "mp4",
                "filename": "demo_safe"
            }))
            .unwrap();
        rec.activate_session(&sess.recording_id, 99, "https://example.com", "</script><script>alert(1)</script>", 1000)
            .unwrap();

        let fake_jpg = B64.encode([0xffu8, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
        let ack1 = rec.handle_frame(&json!({
            "recordingId": sess.recording_id,
            "tabId": 99,
            "timestamp": 100.0,
            "width": 800,
            "height": 600,
            "data": fake_jpg
        }));
        assert!(!ack1.orphan && ack1.stop_reason.is_none());

        let orphan = rec.handle_frame(&json!({
            "recordingId": "rec_missing",
            "tabId": 99,
            "data": fake_jpg
        }));
        assert!(orphan.orphan);

        let res = rec.finalize_session(&sess.recording_id, "stopped", true).unwrap().unwrap();
        assert_eq!(res["ok"], Value::Bool(true));
        assert_eq!(res["encoder"], Value::String("frames-html".to_string()));
        assert_eq!(res["requestedFormat"], Value::String("mp4".to_string()));
        assert_eq!(res["frameCount"], Value::from(1));

        let html = fs::read_to_string(res["playerHtmlPath"].as_str().unwrap()).unwrap();
        assert!(!html.contains("</script><script>alert(1)</script>"));
        assert!(html.contains("\\u003c/script\\u003e"));

        // consumeRecentFinalized works newest-first
        assert!(rec.consume_recent_finalized("s1", Some(99)).is_some());
        assert!(rec.consume_recent_finalized("s1", Some(99)).is_none());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn concat_clamps_durations() {
        let frames = vec![
            FrameRecord { index: 1, file: "frames/f1.jpg".into(), ts_ms: 1000, width: 10, height: 10, bytes: 5, duration_sec: None },
            FrameRecord { index: 2, file: "frames/f2.jpg".into(), ts_ms: 1005, width: 10, height: 10, bytes: 5, duration_sec: None },
            FrameRecord { index: 3, file: "frames/f3.jpg".into(), ts_ms: 20000, width: 10, height: 10, bytes: 5, duration_sec: None },
        ];
        let durs = compute_frame_durations(&frames);
        assert_eq!(durs, vec![0.033, 5.0, 0.25]);
    }

    #[test]
    fn allows_recordings_dir_with_parent_segments() {
        let root = std::env::temp_dir().join(format!("cdpdeck-rs-dotdot-{}", now_ms()));
        let rec_dir = root.join("sub").join("..").join("recordings");
        let rec = RecorderManager::new(&rec_dir, Some(None), None, None);
        let sess = rec
            .prepare_session(&json!({ "sessionId": "s1", "format": "frames", "filename": "dotdot_ok" }))
            .unwrap();
        rec.activate_session(&sess.recording_id, 77, "https://example.com", "Demo", 1000)
            .unwrap();
        let fake_jpg = B64.encode([0xffu8, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
        rec.handle_frame(&json!({
            "recordingId": sess.recording_id,
            "tabId": 77,
            "timestamp": 100.0,
            "width": 100,
            "height": 100,
            "data": fake_jpg
        }));
        let res = rec.finalize_session(&sess.recording_id, "stopped", true).unwrap().unwrap();
        assert_eq!(res["ok"], Value::Bool(true));
        assert_eq!(res["frameCount"], Value::from(1));
        assert!(assert_inside_dir(&rec_dir, &rec_dir.join("../evil")).is_err());
        let _ = fs::remove_dir_all(&root);
    }
}
