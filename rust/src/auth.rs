use crate::crypto::{constant_time_hex_eq, hmac_sha256};
use rand::rngs::OsRng;
use rand::RngCore;
use serde::Deserialize;
use std::collections::HashSet;
use std::env;
use std::fs;
use std::path::{Component, Path, PathBuf};

pub fn normalize_lexical(path: &Path) -> PathBuf {
    let mut prefix_or_root: Vec<Component<'_>> = Vec::new();
    let mut stack: Vec<Component<'_>> = Vec::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(_) | Component::RootDir => {
                prefix_or_root.push(comp);
            }
            Component::CurDir => {}
            Component::ParentDir => {
                if let Some(last) = stack.last() {
                    if matches!(last, Component::Normal(_)) {
                        stack.pop();
                        continue;
                    }
                }
                if prefix_or_root.is_empty() {
                    stack.push(comp);
                }
            }
            Component::Normal(_) => {
                stack.push(comp);
            }
        }
    }
    let mut out = PathBuf::new();
    for c in prefix_or_root.into_iter().chain(stack) {
        out.push(c.as_os_str());
    }
    if out.as_os_str().is_empty() {
        PathBuf::from(".")
    } else {
        out
    }
}

pub const BRIDGE_PROTOCOL_VERSION: u64 = 2;

pub fn is_valid_hex64(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

pub fn generate_nonce() -> String {
    let mut buf = [0u8; 32];
    OsRng.fill_bytes(&mut buf);
    hex::encode(buf)
}

pub fn compute_hmac_proof(token: &str, message: &str) -> String {
    if !is_valid_hex64(token) {
        return String::new();
    }
    let key = token.to_ascii_lowercase();
    hex::encode(hmac_sha256(key.as_bytes(), message.as_bytes()))
}

pub fn verify_hmac_proof(provided: &str, expected: &str) -> bool {
    constant_time_hex_eq(provided, expected)
}

pub fn compute_peer_client_proof(token: &str, server_nonce: &str, client_nonce: &str) -> String {
    compute_hmac_proof(token, &format!("cdpdeck-v2:peer:{server_nonce}:{client_nonce}"))
}

pub fn compute_peer_server_proof(token: &str, server_nonce: &str, client_nonce: &str) -> String {
    compute_hmac_proof(token, &format!("cdpdeck-v2:leader:{server_nonce}:{client_nonce}"))
}

pub fn compute_extension_client_proof(
    token: &str,
    extension_id: &str,
    server_nonce: &str,
    client_nonce: &str,
) -> String {
    compute_hmac_proof(
        token,
        &format!("cdpdeck-v2:extension:{extension_id}:{server_nonce}:{client_nonce}"),
    )
}

pub fn compute_extension_server_proof(
    token: &str,
    extension_id: &str,
    server_nonce: &str,
    client_nonce: &str,
) -> String {
    compute_hmac_proof(
        token,
        &format!("cdpdeck-v2:leader-ext:{extension_id}:{server_nonce}:{client_nonce}"),
    )
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct RawConfigFile {
    port: Option<u16>,
    allowed_extension_ids: Option<Vec<String>>,
    token_file: Option<String>,
    version: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub config_path: PathBuf,
    pub port: u16,
    pub host: String,
    pub allowed_extension_ids: Vec<String>,
    pub token: String,
    pub version: String,
    pub heartbeat_ms: u64,
    pub dead_ms: u64,
    pub auth_timeout_ms: u64,
    pub log_dir: PathBuf,
    pub recordings_dir: PathBuf,
}

fn find_default_config_path() -> PathBuf {
    if let Ok(p) = env::var("CDPDECK_CONFIG") {
        if !p.trim().is_empty() {
            return PathBuf::from(p);
        }
    }
    if let Ok(exe) = env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            for cand in [
                exe_dir.join("config.json"),
                exe_dir.join("..").join("server").join("config.json"),
                exe_dir.join("..").join("config.json"),
            ] {
                if cand.exists() {
                    return cand;
                }
            }
        }
    }
    if let Ok(cwd) = env::current_dir() {
        let srv_cfg = cwd.join("server").join("config.json");
        if srv_cfg.exists() {
            return srv_cfg;
        }
    }
    PathBuf::from("server").join("config.json")
}

impl ServerConfig {
    pub fn load(config_override: Option<&Path>) -> Result<Self, String> {
        let config_path = normalize_lexical(&match config_override {
            Some(p) => p.to_path_buf(),
            None => find_default_config_path(),
        });

        let parsed: RawConfigFile = if config_path.exists() {
            let text = fs::read_to_string(&config_path)
                .map_err(|e| format!("Failed to read {}: {e}", config_path.display()))?;
            serde_json::from_str(&text)
                .map_err(|e| format!("Invalid JSON in {}: {e}", config_path.display()))?
        } else {
            RawConfigFile::default()
        };

        let config_dir = normalize_lexical(
            config_path
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or_else(|| Path::new(".")),
        );

        let port_env = env::var("CDPDECK_PORT")
            .ok()
            .filter(|s| !s.is_empty())
            .or_else(|| env::var("AGY_BRIDGE_PORT").ok().filter(|s| !s.is_empty()));
        let port = match port_env {
            Some(s) => s.parse::<u16>().unwrap_or(parsed.port.unwrap_or(19222)),
            None => parsed.port.unwrap_or(19222),
        };

        let allowed_extension_ids = parsed
            .allowed_extension_ids
            .unwrap_or_default()
            .into_iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();

        let token_file = normalize_lexical(&match parsed.token_file {
            Some(tf) if !tf.trim().is_empty() => config_dir.join(tf),
            _ => config_dir.join("..").join("token"),
        });

        let version = parsed
            .version
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string());

        let mut token = env::var("CDPDECK_TOKEN").unwrap_or_default();
        if token.is_empty() && token_file.exists() {
            if let Ok(raw) = fs::read_to_string(&token_file) {
                token = raw.trim().to_string();
            }
        }
        if !token.is_empty() && !is_valid_hex64(&token) {
            token.clear();
        }

        let heartbeat_ms = env::var("CDPDECK_HEARTBEAT_MS")
            .ok()
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(15_000)
            .max(50);
        let dead_ms = env::var("CDPDECK_DEAD_MS")
            .ok()
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(35_000)
            .max(heartbeat_ms + 50);
        let auth_timeout_ms = env::var("CDPDECK_AUTH_TIMEOUT_MS")
            .ok()
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(5_000)
            .max(50);

        let base_parent = normalize_lexical(&config_dir.join(".."));
        let log_dir = normalize_lexical(
            &env::var("CDPDECK_LOG_DIR")
                .ok()
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| base_parent.join("logs")),
        );
        let recordings_dir = normalize_lexical(
            &env::var("CDPDECK_RECORDINGS_DIR")
                .ok()
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| base_parent.join("recordings")),
        );

        Ok(Self {
            config_path,
            port,
            host: "127.0.0.1".to_string(),
            allowed_extension_ids,
            token,
            version,
            heartbeat_ms,
            dead_ms,
            auth_timeout_ms,
            log_dir,
            recordings_dir,
        })
    }
}

pub struct UpgradeVerdict {
    pub ok: bool,
    pub status: u16,
    #[allow(dead_code)]
    pub reason: String,
    pub pathname: String,
}

pub fn verify_upgrade(
    host: Option<&str>,
    raw_url: &str,
    origin: Option<&str>,
    port: u16,
    allowed_extension_ids: &[String],
) -> UpgradeVerdict {
    let host_hdr = host.unwrap_or("").trim().to_ascii_lowercase();
    let expected_ip = format!("127.0.0.1:{port}");
    let expected_local = format!("localhost:{port}");
    if host_hdr != expected_ip && host_hdr != expected_local {
        let shown = if host_hdr.is_empty() { "(missing)" } else { &host_hdr };
        return UpgradeVerdict {
            ok: false,
            status: 403,
            reason: format!("Forbidden Host: {shown}"),
            pathname: String::new(),
        };
    }

    let path_only = raw_url.split('?').next().unwrap_or("/");
    let pathname = if path_only.is_empty() { "/" } else { path_only };

    if pathname == "/extension" {
        let allowed: HashSet<String> = allowed_extension_ids
            .iter()
            .map(|id| format!("chrome-extension://{id}"))
            .collect();
        let orig = origin.unwrap_or("");
        if !allowed.contains(orig) {
            let shown = if orig.is_empty() { "(missing)" } else { orig };
            return UpgradeVerdict {
                ok: false,
                status: 403,
                reason: format!("Forbidden extension Origin: {shown}"),
                pathname: String::new(),
            };
        }
        return UpgradeVerdict {
            ok: true,
            status: 200,
            reason: String::new(),
            pathname: pathname.to_string(),
        };
    }

    if pathname == "/peer" {
        if let Some(orig) = origin {
            if !orig.is_empty() {
                return UpgradeVerdict {
                    ok: false,
                    status: 403,
                    reason: format!("Forbidden Origin on /peer: {orig}"),
                    pathname: String::new(),
                };
            }
        }
        return UpgradeVerdict {
            ok: true,
            status: 200,
            reason: String::new(),
            pathname: pathname.to_string(),
        };
    }

    UpgradeVerdict {
        ok: false,
        status: 403,
        reason: format!("Forbidden path: {pathname}"),
        pathname: String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verify_upgrade_security() {
        let ids = vec!["mmdegpmpnimlccajofokjlammaegafpo".to_string()];
        // Evil origin on /extension -> 403
        let v1 = verify_upgrade(Some("127.0.0.1:19222"), "/extension", Some("https://evil.com"), 19222, &ids);
        assert!(!v1.ok && v1.status == 403);
        // Missing origin on /extension -> 403
        let v2 = verify_upgrade(Some("127.0.0.1:19222"), "/extension", None, 19222, &ids);
        assert!(!v2.ok && v2.status == 403);
        // Valid origin on /extension -> 200
        let v3 = verify_upgrade(
            Some("127.0.0.1:19222"),
            "/extension",
            Some("chrome-extension://mmdegpmpnimlccajofokjlammaegafpo"),
            19222,
            &ids,
        );
        assert!(v3.ok && v3.pathname == "/extension");
        // Any origin on /peer -> 403
        let v4 = verify_upgrade(Some("127.0.0.1:19222"), "/peer", Some("http://localhost"), 19222, &ids);
        assert!(!v4.ok && v4.status == 403);
        // Valid /peer without origin -> 200
        let v5 = verify_upgrade(Some("localhost:19222"), "/peer", None, 19222, &ids);
        assert!(v5.ok && v5.pathname == "/peer");
    }

    #[test]
    fn hmac_proof_roundtrip() {
        let tok = "a".repeat(64);
        let p1 = compute_peer_client_proof(&tok, &"b".repeat(64), &"c".repeat(64));
        let p2 = compute_peer_client_proof(&tok, &"b".repeat(64), &"c".repeat(64));
        assert_eq!(p1.len(), 64);
        assert!(verify_hmac_proof(&p1, &p2));
        assert!(!verify_hmac_proof(&p1, &"0".repeat(64)));
    }

    #[test]
    fn normalizes_lexical_parent_segments() {
        assert_eq!(
            normalize_lexical(Path::new("/a/b/bin/../server/../recordings")),
            PathBuf::from("/a/b/recordings")
        );
        assert_eq!(
            normalize_lexical(Path::new("./server/./../recordings")),
            PathBuf::from("recordings")
        );
    }
}
