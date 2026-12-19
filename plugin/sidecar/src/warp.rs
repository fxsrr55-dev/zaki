//! WARP through the Cloudflare app's own CLI. The app stays the person's app: mode is set to
//! proxy, the proxy port is fixed at 40000, and the gate talks to it like any other HTTP proxy.

use serde_json::Value;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tokio::process::Command;

pub const PORT: u16 = 40000;
const REG_BLOCK_MS: u64 = 15 * 60_000;

static REG_BLOCKED_UNTIL: AtomicU64 = AtomicU64::new(0);

fn exe() -> String {
    if cfg!(windows) {
        let fixed = r"C:\Program Files\Cloudflare\Cloudflare WARP\warp-cli.exe";
        if Path::new(fixed).exists() {
            return fixed.into();
        }
    }
    if cfg!(target_os = "macos") {
        for c in [
            "/Applications/Cloudflare WARP.app/Contents/MacOS/warp-cli",
            "/usr/local/bin/warp-cli",
            "/opt/homebrew/bin/warp-cli",
        ] {
            if Path::new(c).exists() {
                return c.into();
            }
        }
    }
    "warp-cli".into()
}

pub fn installed() -> bool {
    Path::new(&exe()).exists()
}

async fn run(args: &[&str]) -> (bool, String) {
    let mut cmd = Command::new(exe());
    cmd.args(["--accept-tos"]);
    cmd.args(args);
    cmd.stdin(std::process::Stdio::null());
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);
    match tokio::time::timeout(Duration::from_secs(25), cmd.output()).await {
        Ok(Ok(out)) => {
            let text = format!(
                "{}{}",
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr)
            );
            (out.status.success(), text)
        }
        _ => (false, "warp-cli did not answer".into()),
    }
}

fn refused(text: &str) -> bool {
    let l = text.to_ascii_lowercase();
    l.contains("429") || l.contains("rate limit") || l.contains("too many requests")
}

fn registration_free(show: &str) -> bool {
    show.lines().any(|l| {
        let l = l.to_ascii_lowercase();
        l.contains("account type") && l.contains("free")
    })
}

pub fn blocked() -> bool {
    now_ms() < REG_BLOCKED_UNTIL.load(Ordering::Relaxed)
}

fn mark_blocked() {
    REG_BLOCKED_UNTIL.store(now_ms() + REG_BLOCK_MS, Ordering::Relaxed);
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

async fn ensure_registration() -> Result<(), String> {
    let (show_ok, show_out) = run(&["registration", "show"]).await;
    if show_ok {
        return Ok(());
    }
    if show_out.contains("Unable to connect to the CloudflareWARP daemon")
        || show_out.contains("daemon is not running")
    {
        return Err(
            "Cloudflare WARP daemon is not running (CloudflareWARP service stopped or disabled). \
             Start WARP, or use AUTO/proxy mode."
                .into(),
        );
    }
    if blocked() {
        return Err("Cloudflare is refusing new WARP registrations from this network (HTTP 429)".into());
    }
    let (ok, out) = run(&["registration", "new"]).await;
    if ok {
        return Ok(());
    }
    if out.contains("Unable to connect to the CloudflareWARP daemon") {
        return Err("Cloudflare WARP daemon is not running (CloudflareWARP service stopped or disabled).".into());
    }
    if refused(&out) {
        mark_blocked();
    }
    Err(format!("could not create a WARP registration: {}", out.trim()))
}

async fn connect_once() -> Result<(), String> {
    let port = PORT.to_string();
    run(&["mode", "proxy"]).await;
    run(&["proxy", "port", &port]).await;
    let (ok, out) = run(&["connect"]).await;
    if ok {
        Ok(())
    } else {
        Err(format!("warp-cli connect failed: {}", out.trim()))
    }
}

/// Waits until the WARP proxy answers a trace request and returns the exit address.
pub async fn wait_exit(seconds: u64) -> Result<String, String> {
    let deadline = std::time::Instant::now() + Duration::from_secs(seconds);
    while std::time::Instant::now() < deadline {
        if let Some(ip) = trace().await {
            return Ok(ip);
        }
        tokio::time::sleep(Duration::from_millis(400)).await;
    }
    Err("WARP does not answer on 127.0.0.1:40000".into())
}

async fn trace() -> Option<String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(6))
        .proxy(reqwest::Proxy::all(format!("http://127.0.0.1:{PORT}")).ok()?)
        .build()
        .ok()?;
    let res = client
        .get("https://www.cloudflare.com/cdn-cgi/trace")
        .send()
        .await
        .ok()?;
    let text = res.text().await.ok()?;
    let warp = text
        .lines()
        .find_map(|l| l.strip_prefix("warp="))
        .map(str::trim)?;
    if warp == "off" {
        return None;
    }
    text.lines()
        .find_map(|l| l.strip_prefix("ip="))
        .map(str::trim)
        .map(ToOwned::to_owned)
}

pub async fn connect() -> Result<Value, String> {
    ensure_registration().await?;
    connect_once().await?;
    let ip = wait_exit(30).await?;
    Ok(serde_json::json!({ "ok": true, "ip": ip, "proxy": format!("http://127.0.0.1:{PORT}") }))
}

pub async fn rotate() -> Result<Value, String> {
    let _ = run(&["disconnect"]).await;
    // A free registration is thrown away to get a new address. WARP+ and Teams are the person's
    // enrollment: those rotate by reconnecting only.
    let show = run(&["registration", "show"]).await;
    if show.0 && registration_free(&show.1) && !blocked() {
        let _ = run(&["registration", "delete"]).await;
        let (ok, out) = run(&["registration", "new"]).await;
        if !ok && refused(&out) {
            mark_blocked();
        }
    }
    connect_once().await?;
    let ip = wait_exit(30).await?;
    Ok(serde_json::json!({ "ok": true, "ip": ip, "proxy": format!("http://127.0.0.1:{PORT}") }))
}

/// Puts the app back on a direct connection; proxy mode is left as it was set.
pub async fn disconnect() {
    let _ = run(&["disconnect"]).await;
}
