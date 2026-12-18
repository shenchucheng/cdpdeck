use crate::auth::ServerConfig;
use crate::hub::BridgeHub;
use crate::logger::Logger;
use crate::peer::check_hub_health;
use crate::ws::now_ms;
use serde_json::json;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

fn resolve_state_file(cfg: &ServerConfig) -> PathBuf {
    if let Ok(p) = std::env::var("CDPDECK_DAEMON_STATE_FILE") {
        if !p.trim().is_empty() {
            return PathBuf::from(p);
        }
    }
    cfg.log_dir.join("..").join("daemon.json")
}

fn write_state_file(path: &Path, cfg: &ServerConfig, port: u16) {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let tmp = path.with_extension(format!("tmp.{}", std::process::id()));
    let body = serde_json::to_string_pretty(&json!({
        "pid": std::process::id(),
        "host": cfg.host,
        "port": port,
        "version": cfg.version,
        "startedAt": now_ms()
    }))
    .unwrap_or_default()
        + "\n";
    if fs::write(&tmp, body).is_ok() {
        let _ = fs::rename(&tmp, path);
    }
}

fn remove_own_state_file(path: &Path) {
    if let Ok(text) = fs::read_to_string(path) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&text) {
            if val.get("pid").and_then(|v| v.as_u64()) == Some(std::process::id() as u64) {
                let _ = fs::remove_file(path);
            }
        }
    }
}

pub fn run_daemon(config_override: Option<&Path>, port_override: Option<u16>) -> i32 {
    if let Some(p) = port_override {
        std::env::set_var("CDPDECK_PORT", p.to_string());
    }
    let cfg = match ServerConfig::load(config_override) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("{{\"code\":\"INTERNAL\",\"message\":{:?},\"retryable\":false}}", e);
            return 1;
        }
    };
    let logger = Logger::new(Some(&cfg.log_dir));
    let state_file = resolve_state_file(&cfg);
    let idle_sec = std::env::var("CDPDECK_DAEMON_IDLE_SEC")
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);

    let last_activity = Arc::new(AtomicU64::new(now_ms()));
    let shutdown_flag = Arc::new(AtomicBool::new(false));
    let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
    let done_tx_mutex = Arc::new(std::sync::Mutex::new(Some(done_tx)));

    let trigger_shutdown = {
        let sf = Arc::clone(&shutdown_flag);
        let dtx = Arc::clone(&done_tx_mutex);
        Arc::new(move || {
            if !sf.swap(true, Ordering::SeqCst) {
                if let Some(tx) = dtx.lock().unwrap().take() {
                    let _ = tx.send(());
                }
            }
        })
    };

    let activity_cb = {
        let la = Arc::clone(&last_activity);
        Arc::new(move || {
            la.store(now_ms(), Ordering::SeqCst);
        })
    };

    let hub = BridgeHub::new(
        cfg.clone(),
        logger.clone(),
        Some(trigger_shutdown.clone()),
        Some(activity_cb),
    );

    if let Err(err) = hub.start() {
        if err.kind() == std::io::ErrorKind::AddrInUse {
            let health = check_hub_health(&cfg.host, cfg.port, 1200);
            if health.ok {
                logger.info(&format!(
                    "Daemon port {} already served by healthy CDPDeck hub; exiting cleanly.",
                    cfg.port
                ));
                return 0;
            }
            logger.info(&format!(
                "PORT_CONFLICT: port {} is occupied by a non-CDPDeck process.",
                cfg.port
            ));
            eprintln!(
                "{{\"code\":\"PORT_CONFLICT\",\"message\":\"Port {} is already in use by another process.\",\"retryable\":false}}",
                cfg.port
            );
            return 1;
        }
        logger.info(&format!("Daemon failed to start: {err}"));
        return 1;
    }

    let bound_port = hub.local_port();
    write_state_file(&state_file, &cfg, bound_port);

    if idle_sec > 0 {
        let hub_idle = hub.clone();
        let la = Arc::clone(&last_activity);
        let sf = Arc::clone(&shutdown_flag);
        let trig = Arc::clone(&trigger_shutdown);
        let lg = logger.clone();
        thread::spawn(move || {
            while !sf.load(Ordering::SeqCst) {
                thread::sleep(Duration::from_secs(1));
                let idle_ms = now_ms().saturating_sub(la.load(Ordering::SeqCst));
                if idle_ms >= idle_sec * 1000 {
                    let st = hub_idle.get_status();
                    let active_recs = st["activeRecordings"]
                        .as_array()
                        .map(|a| !a.is_empty())
                        .unwrap_or(false);
                    if active_recs {
                        la.store(now_ms(), Ordering::SeqCst);
                        continue;
                    }
                    lg.info(&format!("Daemon idle for {idle_sec}s; shutting down cleanly."));
                    trig();
                    break;
                }
            }
        });
    }

    // Block until daemon_shutdown or shutdown signal
    let _ = done_rx.recv();
    logger.info("Daemon shutting down (peer_request).");
    hub.stop();
    remove_own_state_file(&state_file);
    0
}
