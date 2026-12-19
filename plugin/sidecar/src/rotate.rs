//! Exit rotation. WARP (daemon-free wireproxy first, Cloudflare app as fallback), Tor circuits via
//! SOCKS username isolation, or public proxy lists: test each candidate through Cloudflare's trace
//! endpoint, keep the first exit the session has not spent yet, and prove it through the real gate.

use crate::state::{Shared, Snapshot};
use crate::{tor, warp, warp_direct};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

const TRACE: &str = "https://www.cloudflare.com/cdn-cgi/trace";
const LISTS: [&str; 5] = [
    "https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=http&proxy_format=protocolipport&format=text",
    "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt",
    "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt",
    "https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/https/data.txt",
    "https://raw.githubusercontent.com/vakhov/fresh-proxy-list/master/https.txt",
];
const CANDIDATE_CAP: usize = 400;
const BATCH: usize = 24;

/// Rotate on the given mode ("AUTO" tries WARP, then the proxy lists, then Tor).
pub async fn rotate(st: Arc<Shared>, attempts: usize, mode: &str) -> Value {
    rotate_inner(st, attempts, mode, true).await
}

/// Establish a route for an explicit mode pick without throwing away a healthy cached profile.
pub async fn connect_mode(st: Arc<Shared>, mode: &str) -> Value {
    rotate_inner(st, 1, mode, false).await
}

async fn rotate_inner(st: Arc<Shared>, attempts: usize, mode: &str, force_new: bool) -> Value {
    if !st.is_enabled() {
        return json!({ "ok": false, "disabled": true, "message": "infinite is stopped" });
    }
    if !st.begin_rotate() {
        return json!({ "ok": false, "message": "rotation already running" });
    }
    let mode = mode.to_ascii_uppercase();
    let attempts = attempts.clamp(1, 60);
    let out = match mode.as_str() {
        "DIRECT" => json!({ "ok": false, "message": "mode is DIRECT" }),
        "WARP" => via_warp(&st, force_new, force_new).await,
        "TOR" => via_tor(&st, attempts, force_new).await,
        "PROXY" => via_lists(&st, attempts, force_new).await,
        "AUTO" => via_auto(&st, attempts).await,
        _ => json!({ "ok": false, "message": "mode must be AUTO, WARP, TOR, PROXY or DIRECT" }),
    };
    st.end_rotate();
    out
}

async fn via_auto(st: &Shared, attempts: usize) -> Value {
    let mut errors: Vec<String> = Vec::new();
    let mut tried = 0u64;

    if warp_direct::available() || warp::installed() {
        let first = via_warp(st, true, true).await;
        if first["ok"].as_bool() == Some(true) {
            return first;
        }
        errors.push(format!("WARP: {}", message_of(&first)));
    }

    let second = via_lists(st, attempts, true).await;
    tried += second["tried"].as_u64().unwrap_or(0);
    if second["ok"].as_bool() == Some(true) {
        let prev = second["message"].as_str().unwrap_or("new exit").to_string();
        let mut out = second;
        out["message"] = Value::String(if errors.is_empty() {
            prev
        } else {
            format!("proxy list exit after {}; {prev}", errors.join("; "))
        });
        return out;
    }
    errors.push(format!("proxy lists: {}", message_of(&second)));

    if tor::available() {
        let third = via_tor(st, attempts, true).await;
        if third["ok"].as_bool() == Some(true) {
            return third;
        }
        errors.push(format!("Tor: {}", message_of(&third)));
    } else {
        errors.push("Tor: binary not found".into());
    }

    json!({
        "ok": false,
        "tried": tried,
        "message": errors.join("; "),
    })
}

fn message_of(value: &Value) -> String {
    value["message"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("no clean exit")
        .to_string()
}

/// Applies a WARP route. With `force_new` a fresh free registration is made; without it a cached
/// profile (or a live tunnel) is reused. The previous exit is burned only for a rotation.
async fn via_warp(st: &Shared, force_new: bool, burn_prev: bool) -> Value {
    let prev = st.snapshot();
    if burn_prev && !prev.ip.is_empty() {
        st.burn(&prev.ip);
    }
    let blocked = st.burned_snapshot();

    if warp_direct::available() {
        let res = if force_new {
            warp_direct::rotate(&blocked).await
        } else {
            warp_direct::start(false, &blocked).await
        };
        let route = match res {
            Ok(r) => r,
            Err(e) => return json!({ "ok": false, "message": format!("WARP direct: {e}") }),
        };
        if route.ip.is_empty() {
            return json!({ "ok": false, "message": "WARP answered without an exit address" });
        }
        if st.is_burned(&route.ip) {
            return json!({
                "ok": false,
                "ip": route.ip,
                "message": format!("WARP handed back the spent exit {}", route.ip),
            });
        }
        if !commit_route(st, &prev, "WARP_DIRECT", &route.proxy, &route.ip).await {
            warp_direct::stop().await;
            return json!({
                "ok": false,
                "ip": route.ip,
                "message": format!("WARP exit {} does not answer through the gate", route.ip),
            });
        }
        return json!({
            "ok": true,
            "proxy": route.proxy,
            "ip": route.ip,
            "tried": 1,
            "message": format!("new WARP exit {}", route.ip),
        });
    }

    if warp::installed() {
        let res = if force_new {
            warp::rotate().await
        } else {
            warp::connect().await
        };
        let v = match res {
            Ok(v) => v,
            Err(e) => return json!({ "ok": false, "message": format!("WARP app: {e}") }),
        };
        let ip = v["ip"].as_str().unwrap_or("").to_string();
        let proxy = v["proxy"]
            .as_str()
            .unwrap_or("http://127.0.0.1:40000")
            .to_string();
        if ip.is_empty() {
            return json!({ "ok": false, "message": "WARP answered without an exit address" });
        }
        if st.is_burned(&ip) {
            return json!({
                "ok": false,
                "ip": ip,
                "message": format!("WARP handed back the spent exit {ip}"),
            });
        }
        if !commit_route(st, &prev, "WARP", &proxy, &ip).await {
            return json!({
                "ok": false,
                "ip": ip,
                "message": format!("WARP exit {ip} does not answer through the gate"),
            });
        }
        return json!({
            "ok": true,
            "proxy": proxy,
            "ip": ip,
            "tried": 1,
            "message": format!("new WARP exit {ip}"),
        });
    }

    json!({
        "ok": false,
        "message": "WARP unavailable: the wireproxy tunnel is missing and the Cloudflare WARP app is not installed"
    })
}

async fn via_lists(st: &Shared, attempts: usize, burn_prev: bool) -> Value {
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
    {
        Ok(c) => c,
        Err(e) => return json!({ "ok": false, "message": e.to_string() }),
    };

    let mut seen = HashSet::new();
    let mut candidates = Vec::new();
    for url in LISTS {
        let Ok(text) = fetch_text(&client, url).await else {
            continue;
        };
        for line in text.lines() {
            if let Some(proxy) = normalize(line) {
                if seen.insert(proxy.clone()) {
                    candidates.push(proxy);
                }
                if candidates.len() >= CANDIDATE_CAP {
                    break;
                }
            }
        }
        if candidates.len() >= CANDIDATE_CAP {
            break;
        }
    }

    if candidates.is_empty() {
        return json!({ "ok": false, "tried": 0, "message": "no candidates from the public lists" });
    }

    // What the machine's own exit answers. A "proxy" that reports this address is not a proxy.
    let direct_ip = trace(&client).await.unwrap_or_default();

    // Capture the route to restore if no candidate survives. The exit currently in use is the
    // one the limit (or this manual rotation) is spending: it is burned before probing starts.
    let prev = st.snapshot();
    if burn_prev {
        let spent = if prev.ip.is_empty() {
            direct_ip.clone()
        } else {
            prev.ip.clone()
        };
        if !spent.is_empty() {
            st.burn(&spent);
        }
    }

    let mut tried = 0usize;
    for chunk in candidates.chunks(BATCH) {
        let checks = chunk.iter().map(|p| check(p.clone()));
        let results = futures::future::join_all(checks).await;
        for result in results.into_iter().flatten() {
            let (proxy, ip) = result;
            tried += 1;
            if st.is_burned(&ip)
                || (!direct_ip.is_empty() && ip == direct_ip)
                || (!prev.ip.is_empty() && ip == prev.ip)
            {
                continue;
            }
            // Commit, then prove the real gate path carries a request end to end through it.
            st.set_route("PROXY", &proxy, &ip);
            if gate_exit().await.as_deref() != Some(ip.as_str()) {
                continue;
            }
            return json!({
                "ok": true,
                "proxy": proxy,
                "ip": ip,
                "tried": tried,
                "message": format!("new exit {ip}"),
            });
        }
        if tried >= attempts {
            break;
        }
    }

    // No candidate worked: leave the gate on the route it had.
    st.restore_snapshot(prev);
    json!({
        "ok": false,
        "tried": tried,
        "message": format!("no clean exit after {tried} candidates"),
    })
}

/// Applies a Tor exit: a fresh SOCKS username isolates a fresh circuit, and spent exits are
/// excluded through Tor's cookie-authenticated control port where possible.
async fn via_tor(st: &Shared, attempts: usize, burn_prev: bool) -> Value {
    let prev = st.snapshot();
    let mut blocked = st.burned_snapshot();
    if burn_prev {
        let spent = if prev.ip.is_empty() {
            trace_direct().await.unwrap_or_default()
        } else {
            prev.ip.clone()
        };
        if !spent.is_empty() {
            st.burn(&spent);
            if !blocked.iter().any(|b| b == &spent) {
                blocked.push(spent);
            }
        }
    }
    if !prev.ip.is_empty() && !blocked.iter().any(|b| b == &prev.ip) {
        blocked.push(prev.ip.clone());
    }

    if let Err(e) = tor::ensure().await {
        return json!({ "ok": false, "message": e });
    }
    let _ = tor::exclude_exits(&blocked).await;

    let tries = attempts.clamp(1, 8);
    let mut excluded = blocked;
    let mut tried = 0usize;
    for _ in 0..tries {
        tried += 1;
        let proxy = tor::next_proxy();
        st.set_route("TOR", &proxy, "");
        let exit = tokio::time::timeout(Duration::from_secs(14), gate_exit())
            .await
            .ok()
            .flatten();
        match exit {
            Some(ip)
                if !ip.is_empty()
                    && !st.is_burned(&ip)
                    && !excluded.iter().any(|b| b == &ip) =>
            {
                st.set_route("TOR", &proxy, &ip);
                return json!({
                    "ok": true,
                    "proxy": proxy,
                    "ip": ip,
                    "tried": tried,
                    "message": format!("new Tor exit {ip}"),
                });
            }
            Some(ip) if !ip.is_empty() => {
                if !excluded.iter().any(|b| b == &ip) {
                    excluded.push(ip.clone());
                    let _ = tor::exclude_exits(&excluded).await;
                }
            }
            _ => {}
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
    }

    st.restore_snapshot(prev);
    json!({
        "ok": false,
        "tried": tried,
        "message": format!("Tor did not give a clean exit after {tried} circuits"),
    })
}

/// Puts the route in state, proves it through the gate, and restores the previous snapshot on
/// failure. Does not touch the burned list; callers do that when the rotation starts.
async fn commit_route(
    st: &Shared,
    prev: &Snapshot,
    active: &str,
    proxy: &str,
    ip: &str,
) -> bool {
    st.set_route(active, proxy, ip);
    for attempt in 0..3 {
        if gate_exit().await.as_deref() == Some(ip) {
            return true;
        }
        let wait = if attempt == 0 { 300 } else { 700 };
        tokio::time::sleep(Duration::from_millis(wait)).await;
    }
    st.restore_snapshot(prev.clone());
    false
}

/// The exit the running gate actually gets right now.
async fn gate_exit() -> Option<String> {
    let proxy = format!("http://127.0.0.1:{}", crate::GATE_PORT);
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .proxy(reqwest::Proxy::all(&proxy).ok()?)
        .build()
        .ok()?;
    trace(&client).await
}

async fn fetch_text(client: &reqwest::Client, url: &str) -> Result<String, String> {
    let res = client.get(url).send().await.map_err(|e| e.to_string())?;
    if !res.status().is_success() {
        return Err(format!("status {}", res.status()));
    }
    let text = res.text().await.map_err(|e| e.to_string())?;
    if text.len() > 2_000_000 {
        return Err("list too large".into());
    }
    Ok(text)
}

/// Returns (proxy, exit ip) when the proxy carries the trace request end to end.
pub async fn check(proxy: String) -> Option<(String, String)> {
    // No `no_proxy()` here: env proxies are already removed at startup, and it would leave the
    // explicit route unused.
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(8))
        .proxy(reqwest::Proxy::all(&proxy).ok()?)
        .build()
        .ok()?;
    let ip = trace(&client).await?;
    Some((proxy, ip))
}

async fn trace_direct() -> Option<String> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(8))
        .build()
        .ok()?;
    trace(&client).await
}

async fn trace(client: &reqwest::Client) -> Option<String> {
    let res = client.get(TRACE).send().await.ok()?;
    if !res.status().is_success() {
        return None;
    }
    let text = res.text().await.ok()?;
    text.lines()
        .find_map(|l| l.strip_prefix("ip="))
        .map(str::trim)
        .filter(|ip| !ip.is_empty())
        .map(ToOwned::to_owned)
}

fn normalize(raw: &str) -> Option<String> {
    let text = raw.trim();
    if text.is_empty() || text.len() > 200 {
        return None;
    }
    let with_scheme = if text.contains("://") {
        text.to_string()
    } else {
        format!("http://{text}")
    };
    let lower = with_scheme.to_ascii_lowercase();
    if !lower.starts_with("http://") {
        return None;
    }
    let rest = &with_scheme["http://".len()..];
    let after_auth = rest.rsplit_once('@').map(|(_, r)| r).unwrap_or(rest);
    let authority = after_auth.split('/').next().unwrap_or(after_auth);
    let (host, port) = authority.rsplit_once(':')?;
    let port: u16 = port.parse().ok()?;
    if host.is_empty() || port == 0 {
        return None;
    }
    if host.chars().any(|c| c.is_whitespace()) {
        return None;
    }
    Some(format!("http://{authority}"))
}
