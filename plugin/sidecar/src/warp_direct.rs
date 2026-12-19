//! Daemon-free WARP: register a free Cloudflare WARP profile directly over HTTPS, write a
//! wireproxy config, and run wireproxy on loopback as an HTTP proxy. Rotation throws the free
//! profile away, registers a new one, and swaps the tunnel. No Cloudflare WARP service is needed.

use crate::proc;
use crate::state;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use x25519_dalek::{PublicKey, StaticSecret};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

pub const PORT: u16 = 40001;
const TRACE: &str = "https://www.cloudflare.com/cdn-cgi/trace";
const REG_URL: &str = "https://api.cloudflareclient.com/v0a2158/reg";
const REG_BLOCK_MS: u64 = 15 * 60_000;
const DEFAULT_WARP_HOST: &str = "engage.cloudflareclient.com:2408";

const WARP_ENDPOINTS: [&str; 12] = [
    "162.159.192.1:2408",
    "162.159.195.1:2408",
    "162.159.192.1:4198",
    "162.159.192.1:1701",
    "188.114.97.1:4500",
    "162.159.192.1:4500",
    "162.159.193.1:2408",
    "188.114.96.1:2408",
    "162.159.192.1:500",
    "162.159.193.1:500",
    "162.159.193.1:4500",
    "162.159.192.1:854",
];

static RUNNING: OnceLock<Mutex<Option<Child>>> = OnceLock::new();
static REG_BLOCKED_UNTIL: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Debug)]
pub struct RouteInfo {
    pub proxy: String,
    pub ip: String,
}

fn running_lock() -> &'static Mutex<Option<Child>> {
    RUNNING.get_or_init(|| Mutex::new(None))
}

fn dir() -> PathBuf {
    state::state_dir()
}

fn state_file() -> PathBuf {
    dir().join("warp-direct.json")
}

fn conf_file() -> PathBuf {
    dir().join("warp-direct.conf")
}

fn log_file() -> PathBuf {
    dir().join("warp-direct.log")
}

fn exe_names() -> Vec<String> {
    if cfg!(windows) {
        vec!["wireproxy.exe".into()]
    } else if cfg!(target_os = "linux") {
        let arch = if cfg!(target_arch = "aarch64") {
            "arm64"
        } else {
            "x64"
        };
        vec![format!("wireproxy-linux-{arch}"), "wireproxy".into()]
    } else {
        let arch = if cfg!(target_arch = "aarch64") {
            "arm64"
        } else {
            "x64"
        };
        vec![format!("wireproxy-darwin-{arch}"), "wireproxy".into()]
    }
}

fn push_if_file(out: &mut Option<PathBuf>, path: PathBuf) {
    if out.is_none() && path.is_file() {
        *out = Some(path);
    }
}

fn portable_dirs(out: &mut Option<PathBuf>, root: &Path, names: &[String]) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    let mut versions: Vec<PathBuf> = entries.filter_map(|e| e.ok().map(|e| e.path())).collect();
    versions.sort();
    versions.reverse();
    let rels: [&[&str]; 2] = [&["resources", "bin"], &["bin"]];
    for version in versions {
        for name in names {
            for rel in rels {
                let mut p = version.clone();
                for part in rel {
                    p.push(part);
                }
                p.push(name);
                push_if_file(out, p);
            }
        }
    }
}

pub fn find_exe() -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("INFINITE_WIREPROXY").map(PathBuf::from) {
        if p.is_file() {
            return Some(p);
        }
    }
    let names = exe_names();
    let mut found = None;
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            for name in &names {
                push_if_file(&mut found, exe_dir.join(name));
                push_if_file(&mut found, exe_dir.join("bin").join(name));
                if let Some(parent) = exe_dir.parent() {
                    push_if_file(&mut found, parent.join(name));
                    push_if_file(&mut found, parent.join("bin").join(name));
                }
            }
        }
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from) {
        for name in &names {
            push_if_file(
                &mut found,
                local
                    .join("Programs")
                    .join("OpenCode Rune")
                    .join("resources")
                    .join("bin")
                    .join(name),
            );
        }
        portable_dirs(&mut found, &local.join("rune-opencode-portable"), &names);
    }
    if found.is_none() {
        for name in &names {
            if let Some(p) = proc::on_path(name) {
                found = Some(p);
                break;
            }
        }
    }
    found
}

pub fn available() -> bool {
    find_exe().is_some()
}

fn route_proxy() -> String {
    format!("http://127.0.0.1:{PORT}")
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn iso_now() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let (h, m, s) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let mo = if mp < 10 { mp + 3 } else { mp - 9 };
    let yr = if mo <= 2 { y + 1 } else { y };
    format!("{yr:04}-{mo:02}-{d:02}T{h:02}:{m:02}:{s:02}.000Z")
}

fn registration_blocked() -> bool {
    now_ms() < REG_BLOCKED_UNTIL.load(Ordering::Relaxed)
}

fn mark_registration_blocked() {
    REG_BLOCKED_UNTIL.store(now_ms() + REG_BLOCK_MS, Ordering::Relaxed);
}

fn read_profile() -> Option<Value> {
    let text = std::fs::read_to_string(state_file()).ok()?;
    let stored: Value = serde_json::from_str(&text).ok()?;
    let p = stored.get("profile")?;
    let has = ["privateKey", "address", "peerKey", "endpoint"]
        .into_iter()
        .all(|k| {
            p.get(k)
                .and_then(|v| v.as_str())
                .is_some_and(|s| !s.is_empty())
        });
    has.then(|| p.clone())
}

fn write_profile(profile: &Value) {
    let _ = std::fs::create_dir_all(dir());
    let stored = json!({ "profile": profile, "registeredAt": iso_now() });
    let text = serde_json::to_string_pretty(&stored).unwrap_or_default();
    let tmp = state_file().with_extension("json.tmp");
    if std::fs::write(&tmp, &text).is_err() || std::fs::rename(&tmp, state_file()).is_err() {
        let _ = std::fs::remove_file(&tmp);
        let _ = std::fs::write(state_file(), text);
    }
}

async fn register() -> Result<Value, String> {
    if registration_blocked() {
        return Err(
            "Cloudflare is refusing new WARP registrations from this network right now (HTTP 429). Try again later."
                .into(),
        );
    }
    let secret = StaticSecret::random_from_rng(rand_core::OsRng);
    let public = PublicKey::from(&secret);
    let pubkey = STANDARD.encode(public.as_bytes());
    let privkey = STANDARD.encode(secret.to_bytes());
    let payload = json!({
        "key": pubkey,
        "install_id": "",
        "fcm_token": "",
        "tos": iso_now(),
        "model": "PC",
        "serial_number": "",
        "locale": "en_US",
        "type": if cfg!(windows) { "Windows" } else if cfg!(target_os = "macos") { "macOS" } else { "Linux" },
        "warp_enabled": true
    });
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(25))
        .build()
        .map_err(|e| format!("WARP registration client: {e}"))?;
    let resp = client
        .post(REG_URL)
        .header("Content-Type", "application/json")
        .header("CF-Client-Version", "a-6.10-2158")
        .header("User-Agent", "okhttp/3.12.1")
        .header("Accept", "application/json")
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("Could not reach Cloudflare to register WARP: {e}"))?;
    let status = resp.status().as_u16();
    let body: Value = resp.json().await.unwrap_or(Value::Null);
    if status == 429 {
        mark_registration_blocked();
    }
    let addr = body["config"]["interface"]["addresses"]["v4"]
        .as_str()
        .unwrap_or("");
    let addr6 = body["config"]["interface"]["addresses"]["v6"]
        .as_str()
        .unwrap_or("");
    let pk = body["config"]["peers"][0]["public_key"]
        .as_str()
        .unwrap_or("");
    let ep = body["config"]["peers"][0]["endpoint"]["host"]
        .as_str()
        .unwrap_or("");
    if !(200..300).contains(&status) || addr.is_empty() || pk.is_empty() || ep.is_empty() {
        return Err(if status == 429 {
            "Cloudflare refused the WARP registration (HTTP 429); try again in about 15 minutes.".into()
        } else {
            format!("Cloudflare refused the WARP registration (HTTP {status}).")
        });
    }
    Ok(json!({
        "privateKey": privkey,
        "address": addr,
        "address6": addr6,
        "peerKey": pk,
        "endpoint": ep,
    }))
}

fn build_conf(profile: &Value, endpoint: &str, port: u16) -> String {
    let pk = profile["privateKey"].as_str().unwrap_or("");
    let addr = profile["address"].as_str().unwrap_or("");
    let peer = profile["peerKey"].as_str().unwrap_or("");
    let addr6 = profile["address6"].as_str().filter(|s| !s.is_empty());
    let address = match addr6 {
        Some(a6) => format!("{addr}/32, {a6}/128"),
        None => format!("{addr}/32"),
    };
    format!(
        "# Generated by OpenCode Infinite. Delete this file to force a new registration.\n[Interface]\nAddress = {address}\nPrivateKey = {pk}\nDNS = 1.1.1.1\nMTU = 1280\n\n[Peer]\nPublicKey = {peer}\nEndpoint = {endpoint}\nAllowedIPs = 0.0.0.0/0, ::/0\nPersistentKeepalive = 15\n\n[HTTP]\nBindAddress = 127.0.0.1:{port}\n"
    )
}

fn endpoint_candidates(saved_ep: &str) -> Vec<String> {
    let mut endpoints = Vec::with_capacity(WARP_ENDPOINTS.len() + 1);
    if !saved_ep.is_empty() && saved_ep != DEFAULT_WARP_HOST {
        endpoints.push(saved_ep.to_string());
    }
    for ep in WARP_ENDPOINTS {
        if ep != saved_ep && !endpoints.iter().any(|e| e == ep) {
            endpoints.push(ep.to_string());
        }
    }
    endpoints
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

fn stop_child() {
    let child = running_lock().lock().ok().and_then(|mut g| g.take());
    if let Some(mut child) = child {
        if child.try_wait().ok().flatten().is_none() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

async fn clean_port() {
    tokio::task::spawn_blocking(|| proc::kill_lingering(PORT, &["wireproxy"]))
        .await
        .ok();
}

fn handshake_unanswered(log: &str) -> bool {
    log.contains("Handshake did not complete") && !log.contains("Received handshake response")
}

/// Fetches the Cloudflare trace through wireproxy and only accepts it when WARP is actually on.
async fn trace_through() -> Option<String> {
    let proxy = route_proxy();
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(6))
        .proxy(reqwest::Proxy::all(&proxy).ok()?)
        .build()
        .ok()?;
    let res = client.get(TRACE).send().await.ok()?;
    if !res.status().is_success() {
        return None;
    }
    let text = res.text().await.ok()?;
    let ip = text
        .lines()
        .find_map(|l| l.strip_prefix("ip="))
        .map(str::trim)
        .filter(|ip| !ip.is_empty())?
        .to_string();
    let warp = text.lines().find_map(|l| l.strip_prefix("warp=")).map(str::trim)?;
    if warp == "off" {
        return None;
    }
    Some(ip)
}

async fn try_start_profile(
    exe: &Path,
    profile: &Value,
    blocked: &[String],
) -> Result<RouteInfo, String> {
    let saved_ep = profile["endpoint"].as_str().unwrap_or("");
    let endpoints = endpoint_candidates(saved_ep);
    let mut last_reason = String::from("no endpoint answered");
    for ep in &endpoints {
        stop_child();
        let _ = std::fs::create_dir_all(dir());
        let mut prof = profile.clone();
        prof["endpoint"] = Value::String(ep.clone());
        let conf = build_conf(&prof, ep, PORT);
        if let Err(e) = std::fs::write(conf_file(), conf) {
            return Err(format!("WARP config write: {e}"));
        }
        let _ = std::fs::write(log_file(), "");
        let log_out = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(log_file())
            .ok();
        let mut cmd = Command::new(exe);
        cmd.args(["-c", &conf_file().to_string_lossy()])
            .stdin(Stdio::null());
        match log_out.and_then(|f| f.try_clone().ok().map(|f2| (f, f2))) {
            Some((f, f2)) => {
                cmd.stdout(Stdio::from(f)).stderr(Stdio::from(f2));
            }
            None => {
                cmd.stdout(Stdio::null()).stderr(Stdio::null());
            }
        }
        #[cfg(windows)]
        cmd.creation_flags(proc::CREATE_NO_WINDOW);
        let child = cmd
            .spawn()
            .map_err(|e| format!("WARP tunnel could not start: {e}"))?;
        if let Ok(mut g) = running_lock().lock() {
            *g = Some(child);
        }
        let started = Instant::now();
        let deadline = started + Duration::from_secs(12);
        while Instant::now() < deadline {
            if !is_alive() {
                last_reason = format!("wireproxy exited: {}", proc::tail(&log_file(), 2));
                break;
            }
            let log = std::fs::read_to_string(log_file()).unwrap_or_default();
            if started.elapsed() > Duration::from_secs(5) && handshake_unanswered(&log) {
                last_reason = format!("{ep}: handshake did not complete");
                break;
            }
            if started.elapsed() > Duration::from_secs(7) && log.contains("i/o timeout") {
                last_reason = format!("{ep}: i/o timeout");
                break;
            }
            if log.contains("Received handshake response") {
                if let Some(ip) = trace_through().await {
                    if blocked.iter().any(|b| b == &ip) {
                        stop_child();
                        return Err(format!("WARP handed back the spent exit {ip}"));
                    }
                    write_profile(&prof);
                    return Ok(RouteInfo {
                        proxy: route_proxy(),
                        ip,
                    });
                }
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        stop_child();
    }
    let said = proc::tail(&log_file(), 2);
    if !said.is_empty() {
        last_reason = format!("{last_reason}; log: {said}");
    }
    Err(format!(
        "Cloudflare did not answer the WARP handshake or HTTPS check on any endpoint ({last_reason})"
    ))
}

/// Starts wireproxy using the cached profile unless `force_new` is set. With `force_new`, a fresh
/// free registration is obtained before the old tunnel is stopped, so a 429 leaves the old route
/// running. Exits listed in `blocked` are never accepted.
pub async fn start(force_new: bool, blocked: &[String]) -> Result<RouteInfo, String> {
    let exe = find_exe().ok_or_else(|| {
        "The WARP tunnel (wireproxy) is missing. Put wireproxy.exe beside the sidecar or set INFINITE_WIREPROXY."
            .to_string()
    })?;
    let _ = std::fs::create_dir_all(dir());

    let mut do_new = force_new;
    if !force_new && is_alive() {
        if let Some(ip) = trace_through().await {
            if !blocked.iter().any(|b| b == &ip) {
                return Ok(RouteInfo {
                    proxy: route_proxy(),
                    ip,
                });
            }
            do_new = true;
        }
    }

    if do_new {
        // Register before stopping at the live tunnel: a 429 or outage keeps the old route intact.
        let fresh = register().await?;
        stop_child();
        clean_port().await;
        match try_start_profile(&exe, &fresh, blocked).await {
            Ok(route) => return Ok(route),
            Err(err) => {
                // Best effort: put the previous profile back so the route that was live keeps working.
                if let Some(prev) = read_profile() {
                    let _ = try_start_profile(&exe, &prev, &[]).await;
                }
                return Err(err);
            }
        }
    }

    if let Some(prev) = read_profile() {
        stop_child();
        clean_port().await;
        match try_start_profile(&exe, &prev, blocked).await {
            Ok(route) => return Ok(route),
            Err(prev_err) => {
                let fresh = register().await.map_err(|e| {
                    format!("cached WARP profile failed ({prev_err}); fresh registration failed: {e}")
                })?;
                stop_child();
                clean_port().await;
                return try_start_profile(&exe, &fresh, blocked).await;
            }
        }
    }

    stop_child();
    clean_port().await;
    let fresh = register().await?;
    try_start_profile(&exe, &fresh, blocked).await
}

/// Rotation: force a new free registration and swap the tunnel to it.
pub async fn rotate(blocked: &[String]) -> Result<RouteInfo, String> {
    start(true, blocked).await
}

/// Stops the wireproxy process this sidecar started and any leftover wireproxy holding its port.
pub async fn stop() {
    stop_child();
    clean_port().await;
}
