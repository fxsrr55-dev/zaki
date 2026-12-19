//! Tor helper: starts a private Tor daemon on loopback, waits for bootstrap, and gives each
//! rotation a fresh SOCKS username (Tor isolates circuits by SOCKS auth, so a new name means a new
//! exit immediately without NEWNYM's ten-second rate limit).

use crate::proc;
use crate::state;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

pub const TOR_SOCKS_PORT: u16 = 19050;
pub const TOR_CONTROL_PORT: u16 = 19051;

static RUNNING: OnceLock<Mutex<Option<Child>>> = OnceLock::new();
static START_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
static CIRCUIT_SEQ: AtomicU64 = AtomicU64::new(0);

fn running_lock() -> &'static Mutex<Option<Child>> {
    RUNNING.get_or_init(|| Mutex::new(None))
}

fn start_lock() -> &'static tokio::sync::Mutex<()> {
    START_LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

fn tor_dir() -> PathBuf {
    state::state_dir().join("tor")
}

fn cookie_path() -> PathBuf {
    tor_dir().join("control_auth_cookie")
}

fn log_path() -> PathBuf {
    tor_dir().join("tor.log")
}

fn exe_name() -> &'static str {
    if cfg!(windows) {
        "tor.exe"
    } else {
        "tor"
    }
}

fn push_if_file(out: &mut Option<PathBuf>, path: PathBuf) {
    if out.is_none() && path.is_file() {
        *out = Some(path);
    }
}

fn portable_dirs(out: &mut Option<PathBuf>, root: &Path) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    let mut versions: Vec<PathBuf> = entries.filter_map(|e| e.ok().map(|e| e.path())).collect();
    versions.sort();
    versions.reverse();
    let rels: [&[&str]; 5] = [
        &["resources", "tor", "Tor", "tor.exe"],
        &["resources", "tor", "tor.exe"],
        &["tor", "Tor", "tor.exe"],
        &["resources", "tor", "tor"],
        &["resources", "tor", "Tor", "tor"],
    ];
    for version in versions {
        for rel in rels {
            let mut p = version.clone();
            for part in rel {
                p.push(part);
            }
            push_if_file(out, p);
        }
    }
}

pub fn find_exe() -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("INFINITE_TOR").map(PathBuf::from) {
        if p.is_file() {
            return Some(p);
        }
    }
    let mut found = None;
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            for rel in [
                vec![exe_name().to_string()],
                vec!["tor".into(), exe_name().to_string()],
                vec!["tor".into(), "Tor".into(), exe_name().to_string()],
                vec!["Tor".into(), exe_name().to_string()],
                vec!["Tor".into(), "tor".into()],
            ] {
                let mut p = dir.to_path_buf();
                for part in rel {
                    p.push(part);
                }
                push_if_file(&mut found, p);
            }
            if let Some(parent) = dir.parent() {
                for rel in [
                    vec!["tor".into(), "Tor".into(), exe_name().to_string()],
                    vec!["tor".into(), exe_name().to_string()],
                ] {
                    let mut p = parent.to_path_buf();
                    for part in rel {
                        p.push(part);
                    }
                    push_if_file(&mut found, p);
                }
            }
        }
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from) {
        for p in [
            local
                .join("Programs")
                .join("OpenCode Rune")
                .join("resources")
                .join("tor")
                .join("Tor")
                .join("tor.exe"),
            local
                .join("Programs")
                .join("OpenCode Rune")
                .join("resources")
                .join("tor")
                .join("tor.exe"),
        ] {
            push_if_file(&mut found, p);
        }
        portable_dirs(&mut found, &local.join("rune-opencode-portable"));
    }
    if found.is_none() {
        found = proc::on_path("tor");
    }
    found
}

pub fn available() -> bool {
    find_exe().is_some()
}

/// A new SOCKS username means a new Tor circuit/exit. Tor ignores the password but requires one.
pub fn next_proxy() -> String {
    let n = CIRCUIT_SEQ.fetch_add(1, Ordering::SeqCst) + 1;
    format!("socks5h://oi{n}:x@127.0.0.1:{TOR_SOCKS_PORT}")
}

fn is_alive() -> bool {
    let Ok(mut guard) = running_lock().lock() else {
        return false;
    };
    let Some(child) = guard.as_mut() else {
        return false;
    };
    match child.try_wait() {
        Ok(None) => true,
        _ => {
            *guard = None;
            false
        }
    }
}

fn stop_child_now() {
    let child = running_lock().lock().ok().and_then(|mut g| g.take());
    if let Some(mut child) = child {
        if child.try_wait().ok().flatten().is_none() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn bootstrapped() -> bool {
    std::fs::read_to_string(log_path())
        .map(|t| t.to_ascii_lowercase().contains("bootstrapped 100%"))
        .unwrap_or(false)
}

async fn socks_port_open() -> bool {
    tokio::time::timeout(
        Duration::from_millis(600),
        tokio::net::TcpStream::connect(("127.0.0.1", TOR_SOCKS_PORT)),
    )
    .await
    .map(|r| r.is_ok())
    .unwrap_or(false)
}

fn tail_log() -> String {
    proc::tail(&log_path(), 3)
}

/// Starts Tor if it is not already running and waits for bootstrap (up to 90 s).
pub async fn ensure() -> Result<(), String> {
    let _guard = start_lock().lock().await;
    if is_alive() && bootstrapped() && socks_port_open().await {
        return Ok(());
    }
    stop_child_now();
    tokio::task::spawn_blocking(|| {
        proc::kill_lingering(TOR_SOCKS_PORT, &["tor.exe", "tor"]);
        proc::kill_lingering(TOR_CONTROL_PORT, &["tor.exe", "tor"]);
    })
    .await
    .ok();

    let exe = find_exe().ok_or_else(|| {
        "Tor binary not found. Install Tor or place tor.exe beside the sidecar (INFINITE_TOR overrides the path)."
            .to_string()
    })?;
    let dir = tor_dir();
    std::fs::create_dir_all(&dir).map_err(|e| format!("Tor data directory: {e}"))?;
    let _ = std::fs::remove_file(cookie_path());
    let _ = std::fs::remove_file(log_path());

    let slash = |p: &Path| p.to_string_lossy().replace('\\', "/");
    let rc = dir.join("torrc");
    let data = dir.join("data");
    let lines = [
        format!("Log notice file {}", slash(&log_path())),
        // Explicit flags: isolate by SOCKS credentials only. Conflux multipath would keep several
        // exits alive under the same username and make the reported exit drift from the gate's.
        format!("SocksPort 127.0.0.1:{TOR_SOCKS_PORT} IsolateSOCKSAuth"),
        "ConfluxEnabled 0".to_string(),
        format!("ControlPort 127.0.0.1:{TOR_CONTROL_PORT}"),
        "CookieAuthentication 1".to_string(),
        format!("CookieAuthFile {}", slash(&cookie_path())),
        format!("DataDirectory {}", slash(&data)),
        String::new(),
    ];
    std::fs::write(&rc, lines.join("\n")).map_err(|e| format!("Tor torrc: {e}"))?;

    let mut cmd = Command::new(&exe);
    cmd.args(["-f", &rc.to_string_lossy()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    cmd.creation_flags(proc::CREATE_NO_WINDOW);
    let child = cmd.spawn().map_err(|e| format!("Tor could not start: {e}"))?;
    if let Ok(mut g) = running_lock().lock() {
        *g = Some(child);
    }

    let deadline = Instant::now() + Duration::from_secs(90);
    while Instant::now() < deadline {
        if !is_alive() {
            stop().await;
            let said = tail_log();
            return Err(if said.is_empty() {
                "Tor stopped while starting. Another program may be using its port.".into()
            } else {
                format!("Tor stopped while starting: {said}")
            });
        }
        if bootstrapped() && socks_port_open().await {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    stop().await;
    let said = tail_log();
    Err(if said.is_empty() {
        "Tor did not finish connecting in 90 s.".into()
    } else {
        format!("Tor did not finish connecting in 90 s: {said}")
    })
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Tells the running Tor to avoid exits we have already spent. Best-effort: the caller can still
/// rotate through SOCKS username isolation if the control port refuses the request.
pub async fn exclude_exits(ips: &[String]) -> Result<(), String> {
    let parsed: Vec<String> = ips
        .iter()
        .filter(|ip| {
            !ip.is_empty()
                && ip
                    .bytes()
                    .all(|c| c.is_ascii_digit() || c == b'.' || c == b':')
        })
        .cloned()
        .collect();
    let cookie = cookie_path();
    tokio::task::spawn_blocking(move || {
        let raw = std::fs::read(&cookie).map_err(|e| format!("Tor cookie: {e}"))?;
        let mut sock = TcpStream::connect(("127.0.0.1", TOR_CONTROL_PORT))
            .map_err(|e| format!("Tor control connect: {e}"))?;
        let _ = sock.set_read_timeout(Some(Duration::from_secs(6)));
        let _ = sock.set_write_timeout(Some(Duration::from_secs(6)));
        let setconf = if parsed.is_empty() {
            "SETCONF ExcludeExitNodes".to_string()
        } else {
            format!("SETCONF ExcludeExitNodes={}", parsed.join(","))
        };
        let payload = format!("AUTHENTICATE {}\r\n{setconf}\r\nQUIT\r\n", hex(&raw));
        sock.write_all(payload.as_bytes())
            .map_err(|e| format!("Tor control write: {e}"))?;
        let mut reply = String::new();
        let _ = sock.read_to_string(&mut reply);
        let ok_lines = reply.lines().filter(|l| l.starts_with("250 OK")).count();
        if ok_lines >= 2 {
            Ok(())
        } else {
            Err(format!("Tor refused the exclude request: {}", reply.trim()))
        }
    })
    .await
    .unwrap_or_else(|e| Err(format!("Tor control task: {e}")))
}

/// Stops the Tor process this sidecar started and any leftover tor.exe holding its ports.
pub async fn stop() {
    stop_child_now();
    tokio::task::spawn_blocking(|| {
        proc::kill_lingering(TOR_SOCKS_PORT, &["tor.exe", "tor"]);
        proc::kill_lingering(TOR_CONTROL_PORT, &["tor.exe", "tor"]);
    })
    .await
    .ok();
}
