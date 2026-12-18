use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

const DEFAULT_MAX_BYTES: u64 = 1024 * 1024;
const MAX_LOG_FILES: usize = 5;

fn sanitize_token(val: &str, max_len: usize) -> String {
    let cleaned: String = val
        .chars()
        .map(|c| if matches!(c, '\r' | '\n' | '\t') { ' ' } else { c })
        .take(max_len)
        .collect();
    if cleaned.is_empty() {
        "-".to_string()
    } else {
        cleaned
    }
}

pub fn iso_now() -> String {
    let dur = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let total_secs = dur.as_secs();
    let millis = dur.subsec_millis();
    // Civil date from unix seconds (Howard Hinnant algorithm)
    let days = (total_secs / 86_400) as i64;
    let rem = total_secs % 86_400;
    let hour = rem / 3_600;
    let min = (rem % 3_600) / 60;
    let sec = rem % 60;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };

    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}.{millis:03}Z")
}

#[derive(Clone)]
pub struct Logger {
    file_path: Option<PathBuf>,
    max_bytes: u64,
    lock: Arc<Mutex<()>>,
}

impl Logger {
    pub fn new(log_dir: Option<&Path>) -> Self {
        let dir = log_dir
            .filter(|d| !d.as_os_str().is_empty())
            .map(|d| d.to_path_buf())
            .or_else(|| {
                std::env::var("CDPDECK_LOG_DIR")
                    .ok()
                    .filter(|s| !s.is_empty())
                    .map(PathBuf::from)
            });

        let file_path = dir.as_ref().map(|d| {
            let _ = fs::create_dir_all(d);
            prune_old_logs(d, MAX_LOG_FILES.saturating_sub(1));
            d.join(format!("cdpdeck-{}.log", std::process::id()))
        });

        Self {
            file_path,
            max_bytes: DEFAULT_MAX_BYTES,
            lock: Arc::new(Mutex::new(())),
        }
    }

    fn write_line(&self, line: &str) {
        let clean = sanitize_token(line, 512);
        let _guard = self.lock.lock().ok();
        let _ = writeln!(std::io::stderr(), "[cdpdeck] {clean}");
        let Some(ref fp) = self.file_path else {
            return;
        };
        let full_line = format!("{} [pid:{}] {}\n", iso_now(), std::process::id(), clean);
        if let Ok(meta) = fs::metadata(fp) {
            if meta.len().saturating_add(full_line.len() as u64) > self.max_bytes {
                let rotated = PathBuf::from(format!("{}.1", fp.display()));
                let _ = fs::rename(fp, rotated);
            }
        }
        if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(fp) {
            let _ = f.write_all(full_line.as_bytes());
        }
    }

    pub fn info(&self, msg: &str) {
        self.write_line(msg);
    }

    pub fn event(&self, req_id: &str, role: &str, method: &str, duration_ms: Option<u128>, code: &str) {
        let dur = match duration_ms {
            Some(ms) => format!("{ms}ms"),
            None => "-".to_string(),
        };
        self.write_line(&format!(
            "req={} role={} method={} dur={} code={}",
            sanitize_token(req_id, 48),
            sanitize_token(role, 24),
            sanitize_token(method, 40),
            dur,
            sanitize_token(code, 32)
        ));
    }
}

fn prune_old_logs(target_dir: &Path, keep_count: usize) {
    let Ok(entries) = fs::read_dir(target_dir) else {
        return;
    };
    let mut files: Vec<(PathBuf, SystemTime)> = entries
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            if !name.starts_with("cdpdeck-") || !name.contains(".log") {
                return None;
            }
            let meta = e.metadata().ok()?;
            let mtime = meta.modified().unwrap_or(UNIX_EPOCH);
            Some((e.path(), mtime))
        })
        .collect();

    files.sort_by(|a, b| b.1.cmp(&a.1));
    for (old_path, _) in files.into_iter().skip(keep_count) {
        let _ = fs::remove_file(old_path);
    }
}
