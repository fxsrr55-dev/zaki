//! Personal mod: ProxyFB (`http://api.proxyfb.com`) rotating IPv4/proxy integration.
//!
//! Isolated from community code behind Cargo feature `personal-proxyfb` and persisted in its own
//! `personal-proxyfb.json` file so it can be detached cleanly when opening community MRs.

#![forbid(unsafe_code)]

use crate::engine::pinned::now_ms;
use crate::engine::{self, cancellable_sleep, is_cancelled};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

const API_CHANGE_PROXY: &str = "http://api.proxyfb.com/api/changeProxy.php";
const API_GET_PROXY: &str = "http://api.proxyfb.com/api/getProxy.php";
const API_GET_LOCATIONS: &str = "http://api.proxyfb.com/api/getLocations.php";
const MAX_INLINE_COOLDOWN_WAIT_SECS: u64 = 20;

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct ProxyFbConfig {
    pub enabled: bool,
    pub keys_text: String,
    pub location: String,
    pub active_key_index: usize,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ProxyFbStatus {
    pub ok: bool,
    pub reused: bool,
    pub stopped: bool,
    pub proxy: String,
    pub exit_ip: String,
    pub location: String,
    pub next_change_secs: Option<u64>,
    pub timeout_secs: Option<u64>,
    pub active_key: String,
    pub key_index: usize,
    pub key_count: usize,
    pub message: String,
    pub locations_note: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ParsedReply {
    pub success: bool,
    pub proxy: String,
    pub location: String,
    pub next_change_secs: Option<u64>,
    pub timeout_secs: Option<u64>,
    pub error_message: String,
}

static COOLDOWNS: OnceLock<Mutex<HashMap<String, f64>>> = OnceLock::new();
fn cooldowns() -> &'static Mutex<HashMap<String, f64>> {
    COOLDOWNS.get_or_init(|| Mutex::new(HashMap::new()))
}

static LAST_STATUS: OnceLock<Mutex<Option<ProxyFbStatus>>> = OnceLock::new();
fn last_status_slot() -> &'static Mutex<Option<ProxyFbStatus>> {
    LAST_STATUS.get_or_init(|| Mutex::new(None))
}

fn config_file() -> PathBuf {
    crate::host::state_dir().join("personal-proxyfb.json")
}

pub fn load_config() -> ProxyFbConfig {
    let Ok(raw) = std::fs::read_to_string(config_file()) else {
        return ProxyFbConfig::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

pub fn save_config(cfg: &ProxyFbConfig) -> Result<(), String> {
    let path = config_file();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    std::fs::write(path, text).map_err(|e| e.to_string())
}

pub fn parse_keys(raw: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    raw.split(|c: char| c.is_whitespace() || matches!(c, ',' | ';'))
        .map(str::trim)
        .filter(|k| !k.is_empty())
        .filter(|k| seen.insert((*k).to_string()))
        .map(ToOwned::to_owned)
        .collect()
}

pub fn is_enabled() -> bool {
    let cfg = load_config();
    cfg.enabled && !parse_keys(&cfg.keys_text).is_empty()
}

pub fn cached_status() -> Option<ProxyFbStatus> {
    last_status_slot().lock().ok().and_then(|g| g.clone())
}

fn cache_status(status: &ProxyFbStatus) {
    if let Ok(mut g) = last_status_slot().lock() {
        *g = Some(status.clone());
    }
}

pub fn mask_key(key: &str) -> String {
    let t = key.trim();
    if t.len() <= 8 {
        return "***".into();
    }
    format!("{}…{}", &t[..4], &t[t.len() - 4..])
}

pub fn normalize_proxy_url(raw: &str) -> String {
    let t = raw.trim();
    if t.is_empty() {
        return String::new();
    }
    if t.contains("://") {
        t.to_string()
    } else {
        format!("http://{t}")
    }
}

fn parse_u64_flex(v: &Value) -> Option<u64> {
    v.as_u64()
        .or_else(|| v.as_f64().filter(|n| n.is_finite() && *n >= 0.0).map(|n| n.round() as u64))
        .or_else(|| v.as_str().and_then(|s| s.trim().parse::<u64>().ok()))
}

fn parse_location_flex(v: &Value) -> String {
    v.as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| v.as_i64().map(|n| n.to_string()))
        .unwrap_or_default()
}

pub(crate) fn extract_cooldown_secs(msg: &str) -> Option<u64> {
    let lower = msg.to_ascii_lowercase();
    if !lower.contains("giay")
        && !lower.contains("giây")
        && !lower.contains("sec")
        && !lower.contains("cho")
        && !lower.contains("wait")
    {
        return None;
    }
    msg.split(|c: char| !c.is_ascii_digit())
        .filter(|tok| !tok.is_empty())
        .find_map(|tok| tok.parse::<u64>().ok())
        .filter(|&n| n > 0 && n <= 3600)
}

pub(crate) fn parse_api_reply(v: &Value) -> ParsedReply {
    let success = v["success"].as_bool() == Some(true);
    let proxy = v["proxy"].as_str().unwrap_or("").trim().to_string();
    let location = parse_location_flex(&v["location"]);
    let next_change_secs = parse_u64_flex(&v["next_change"]);
    let timeout_secs = parse_u64_flex(&v["timeout"]);
    let error_message = v["description"]
        .as_str()
        .or_else(|| v["message"].as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    ParsedReply {
        success,
        proxy,
        location,
        next_change_secs,
        timeout_secs,
        error_message,
    }
}

fn api_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| e.to_string())
}

fn record_cooldown(key: &str, secs: Option<u64>, at_ms: f64) {
    if let Ok(mut g) = cooldowns().lock() {
        match secs {
            Some(s) if s > 0 => {
                g.insert(key.to_string(), at_ms + (s as f64) * 1000.0);
            }
            _ => {
                g.remove(key);
            }
        }
    }
}

fn remaining_cooldown_ms(key: &str, now: f64) -> f64 {
    cooldowns()
        .lock()
        .ok()
        .and_then(|g| g.get(key).copied())
        .map(|until| (until - now).max(0.0))
        .unwrap_or(0.0)
}

/// Picks the next ready key starting at `start_idx` (modulo `keys.len()`), or the key whose
/// cooldown expires soonest. Returns `(index, wait_ms)`.
pub(crate) fn select_key_index(
    keys: &[String],
    start_idx: usize,
    wait_ms_fn: impl Fn(&str) -> f64,
) -> Option<(usize, f64)> {
    if keys.is_empty() {
        return None;
    }
    let len = keys.len();
    let mut best: Option<(usize, f64)> = None;
    for offset in 0..len {
        let idx = (start_idx + offset) % len;
        let wait = wait_ms_fn(&keys[idx]).max(0.0);
        if wait <= 0.0 {
            return Some((idx, 0.0));
        }
        if best.is_none_or(|(_, bwait)| wait < bwait) {
            best = Some((idx, wait));
        }
    }
    best
}

fn build_change_url(key: &str, location: &str) -> Result<String, String> {
    let mut url = reqwest::Url::parse(API_CHANGE_PROXY).map_err(|e| e.to_string())?;
    url.query_pairs_mut().append_pair("key", key.trim());
    let loc = location.trim();
    if !loc.is_empty() {
        url.query_pairs_mut().append_pair("location", loc);
    }
    Ok(url.into())
}

fn build_get_url(key: &str) -> Result<String, String> {
    let mut url = reqwest::Url::parse(API_GET_PROXY).map_err(|e| e.to_string())?;
    url.query_pairs_mut().append_pair("key", key.trim());
    Ok(url.into())
}

async fn fetch_json(url: &str) -> Result<Value, String> {
    let client = api_client()?;
    let resp = client.get(url).send().await.map_err(|e| e.to_string())?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    let body: Value = serde_json::from_str(&text).unwrap_or_else(|_| {
        serde_json::json!({
            "success": false,
            "message": format!("HTTP {} from ProxyFB: {}", status.as_u16(), text.trim()),
        })
    });
    if !status.is_success() && body["success"].as_bool() == Some(true) {
        return Err(format!("HTTP {} from ProxyFB", status.as_u16()));
    }
    Ok(body)
}

async fn apply_and_check_proxy(
    raw_proxy: &str,
    parsed: &ParsedReply,
    key: &str,
    key_idx: usize,
    key_count: usize,
    reused_reason: Option<&str>,
    cooldown_hint: Option<u64>,
) -> (ProxyFbStatus, bool) {
    let proxy_url = normalize_proxy_url(raw_proxy);
    engine::set_active_proxy(Some(proxy_url.clone()));
    let mut ip = String::new();
    for attempt in 0..3 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(600)).await;
        }
        if let Some(found) = engine::check_proxy_exit_ip(&proxy_url).await {
            ip = found;
            break;
        }
    }
    let verified = !ip.is_empty();
    let ip_display = if ip.is_empty() {
        raw_proxy.split(':').next().unwrap_or(raw_proxy).to_string()
    } else {
        ip.clone()
    };
    let next_secs = parsed.next_change_secs.or(cooldown_hint);
    let timeout_part = parsed
        .timeout_secs
        .map(|s| format!(" · TTL {s}s"))
        .unwrap_or_default();
    let next_part = next_secs
        .map(|s| format!(" · next {s}s"))
        .unwrap_or_default();
    let key_tag = if key_count > 1 {
        format!("Key {}/{} ({})", key_idx + 1, key_count, mask_key(key))
    } else {
        format!("Key {}", mask_key(key))
    };
    let message = match reused_reason {
        Some(reason) if !reason.trim().is_empty() => format!(
            "ProxyFB not ready for new IP ({}) — connected to existing proxy {ip_display} ({key_tag}{timeout_part}{next_part})",
            reason.trim()
        ),
        _ => format!("ProxyFB {ip_display} ({key_tag}{timeout_part}{next_part})"),
    };
    (
        ProxyFbStatus {
            ok: true,
            reused: reused_reason.is_some(),
            stopped: false,
            proxy: proxy_url,
            exit_ip: ip_display,
            location: parsed.location.clone(),
            next_change_secs: next_secs,
            timeout_secs: parsed.timeout_secs,
            active_key: mask_key(key),
            key_index: key_idx,
            key_count,
            message,
            locations_note: String::new(),
        },
        verified,
    )
}

async fn try_fallback_existing_proxy(
    cfg: &mut ProxyFbConfig,
    keys: &[String],
    preferred_idx: usize,
    reason: &str,
    cooldown_hint: Option<u64>,
) -> Option<ProxyFbStatus> {
    if !keys.is_empty() {
        let len = keys.len();
        for offset in 0..len {
            let idx = (preferred_idx + offset) % len;
            let key = &keys[idx];
            let Ok(url) = build_get_url(key) else {
                continue;
            };
            let Ok(body) = fetch_json(&url).await else {
                continue;
            };
            let parsed = parse_api_reply(&body);
            let wait_cd = parsed
                .next_change_secs
                .or_else(|| extract_cooldown_secs(&parsed.error_message));
            record_cooldown(key, wait_cd, now_ms());
            if parsed.success && !parsed.proxy.is_empty() {
                cfg.active_key_index = idx;
                let _ = save_config(cfg);
                let (st, _) = apply_and_check_proxy(
                    &parsed.proxy,
                    &parsed,
                    key,
                    idx,
                    len,
                    Some(reason),
                    cooldown_hint,
                )
                .await;
                cache_status(&st);
                return Some(st);
            }
        }
    }

    let mut candidates = Vec::new();
    if let Some(p) = engine::active_proxy()
        && !p.trim().is_empty()
    {
        candidates.push(p);
    }
    if let Some(cached) = cached_status()
        && !cached.proxy.trim().is_empty()
        && !candidates.iter().any(|c| c == &cached.proxy)
    {
        candidates.push(cached.proxy);
    }

    for candidate in candidates {
        let Some(ip) = engine::check_proxy_exit_ip(&candidate).await else {
            continue;
        };
        engine::set_active_proxy(Some(candidate.clone()));
        let idx = if keys.is_empty() {
            0
        } else {
            preferred_idx % keys.len()
        };
        let active_key = keys
            .get(idx)
            .map(|k| mask_key(k))
            .unwrap_or_default();
        let next_part = cooldown_hint
            .map(|s| format!(" · next {s}s"))
            .unwrap_or_default();
        let st = ProxyFbStatus {
            ok: true,
            reused: true,
            stopped: false,
            proxy: candidate,
            exit_ip: ip.clone(),
            location: String::new(),
            next_change_secs: cooldown_hint,
            timeout_secs: None,
            active_key,
            key_index: idx,
            key_count: keys.len(),
            message: format!(
                "ProxyFB not ready for new IP ({reason}) — kept working proxy {ip}{next_part}"
            ),
            locations_note: String::new(),
        };
        cache_status(&st);
        return Some(st);
    }
    None
}

async fn get_current_proxy_with_probe() -> Result<(ProxyFbStatus, bool), String> {
    let mut cfg = load_config();
    let keys = parse_keys(&cfg.keys_text);
    if keys.is_empty() {
        return Err("Enter at least one ProxyFB API key first.".into());
    }
    let idx = cfg.active_key_index % keys.len();
    let key = &keys[idx];
    let url = build_get_url(key)?;
    let body = fetch_json(&url).await?;
    let parsed = parse_api_reply(&body);
    let now = now_ms();
    record_cooldown(
        key,
        parsed
            .next_change_secs
            .or_else(|| extract_cooldown_secs(&parsed.error_message)),
        now,
    );
    if !parsed.success || parsed.proxy.is_empty() {
        let msg = if parsed.error_message.is_empty() {
            "ProxyFB returned no active proxy for this key.".to_string()
        } else {
            parsed.error_message
        };
        let st = ProxyFbStatus {
            ok: false,
            active_key: mask_key(key),
            key_index: idx,
            key_count: keys.len(),
            next_change_secs: parsed.next_change_secs,
            timeout_secs: parsed.timeout_secs,
            location: parsed.location,
            message: msg,
            ..Default::default()
        };
        cache_status(&st);
        return Ok((st, false));
    }
    cfg.active_key_index = idx;
    let _ = save_config(&cfg);
    let (st, verified) =
        apply_and_check_proxy(&parsed.proxy, &parsed, key, idx, keys.len(), None, None).await;
    cache_status(&st);
    Ok((st, verified))
}

pub async fn get_current_proxy() -> Result<ProxyFbStatus, String> {
    get_current_proxy_with_probe().await.map(|(st, _)| st)
}

pub async fn change_proxy(cancel_at: Option<u64>) -> Result<ProxyFbStatus, String> {
    if is_cancelled(cancel_at) {
        return Ok(ProxyFbStatus {
            ok: false,
            stopped: true,
            message: "Stopped.".into(),
            ..Default::default()
        });
    }
    let mut cfg = load_config();
    let keys = parse_keys(&cfg.keys_text);
    if keys.is_empty() {
        return Err("Enter at least one ProxyFB API key first.".into());
    }
    let start_idx = if keys.len() > 1 {
        (cfg.active_key_index + 1) % keys.len()
    } else {
        0
    };
    let now = now_ms();
    let (picked_idx, wait_ms) = select_key_index(&keys, start_idx, |k| remaining_cooldown_ms(k, now))
        .ok_or_else(|| "No ProxyFB API key configured.".to_string())?;

    if wait_ms > 0.0 {
        let wait_secs = (wait_ms / 1000.0).ceil() as u64;
        if wait_secs > MAX_INLINE_COOLDOWN_WAIT_SECS {
            let key = &keys[picked_idx];
            if let Some(fallback) = try_fallback_existing_proxy(
                &mut cfg,
                &keys,
                picked_idx,
                &format!("cooldown: wait {wait_secs}s"),
                Some(wait_secs),
            )
            .await
            {
                return Ok(fallback);
            }
            let st = ProxyFbStatus {
                ok: false,
                active_key: mask_key(key),
                key_index: picked_idx,
                key_count: keys.len(),
                next_change_secs: Some(wait_secs),
                message: format!(
                    "ProxyFB cooldown: wait {wait_secs}s before next change ({}).",
                    mask_key(key)
                ),
                ..Default::default()
            };
            cache_status(&st);
            return Ok(st);
        }
        if cancellable_sleep(Duration::from_millis(wait_ms.ceil() as u64), cancel_at).await {
            return Ok(ProxyFbStatus {
                ok: false,
                stopped: true,
                message: "Stopped.".into(),
                ..Default::default()
            });
        }
    }

    let len = keys.len();
    let mut last_err = String::new();
    let mut last_wait = None;
    for offset in 0..len {
        if is_cancelled(cancel_at) {
            return Ok(ProxyFbStatus {
                ok: false,
                stopped: true,
                message: "Stopped.".into(),
                ..Default::default()
            });
        }
        let idx = (picked_idx + offset) % len;
        let key = &keys[idx];
        let url = build_change_url(key, &cfg.location)?;
        let body = match fetch_json(&url).await {
            Ok(v) => v,
            Err(e) => {
                last_err = e;
                continue;
            }
        };
        let parsed = parse_api_reply(&body);
        let wait_cd = parsed
            .next_change_secs
            .or_else(|| extract_cooldown_secs(&parsed.error_message));
        record_cooldown(key, wait_cd, now_ms());
        if parsed.success && !parsed.proxy.is_empty() {
            cfg.active_key_index = idx;
            let _ = save_config(&cfg);
            let (st, _) =
                apply_and_check_proxy(&parsed.proxy, &parsed, key, idx, len, None, None).await;
            cache_status(&st);
            return Ok(st);
        }
        last_wait = wait_cd;
        last_err = if parsed.error_message.is_empty() {
            "ProxyFB refused changeProxy request.".to_string()
        } else {
            parsed.error_message
        };
    }

    let reason = if last_err.is_empty() {
        "changeProxy failed".to_string()
    } else {
        last_err.clone()
    };
    if let Some(fallback) =
        try_fallback_existing_proxy(&mut cfg, &keys, picked_idx, &reason, last_wait).await
    {
        return Ok(fallback);
    }

    let st = ProxyFbStatus {
        ok: false,
        stopped: is_cancelled(cancel_at),
        active_key: mask_key(&keys[picked_idx]),
        key_index: picked_idx,
        key_count: len,
        next_change_secs: last_wait,
        message: if last_err.is_empty() {
            "ProxyFB changeProxy failed.".into()
        } else {
            last_err
        },
        ..Default::default()
    };
    cache_status(&st);
    Ok(st)
}

pub async fn fetch_locations() -> Result<String, String> {
    let client = api_client()?;
    let resp = client
        .get(API_GET_LOCATIONS)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if let Ok(v) = serde_json::from_str::<Value>(&text) {
        if let Some(arr) = v.as_array().or_else(|| v["data"].as_array()) {
            let items: Vec<String> = arr
                .iter()
                .filter_map(|item| {
                    let id = item["id"]
                        .as_i64()
                        .map(|n| n.to_string())
                        .or_else(|| item["location"].as_i64().map(|n| n.to_string()))
                        .or_else(|| item["id"].as_str().map(ToOwned::to_owned))?;
                    let name = item["name"]
                        .as_str()
                        .or_else(|| item["label"].as_str())
                        .unwrap_or("");
                    Some(if name.is_empty() { id } else { format!("{id}={name}") })
                })
                .collect();
            if !items.is_empty() {
                return Ok(items.join(", "));
            }
        }
        let msg = v["message"]
            .as_str()
            .or_else(|| v["description"].as_str())
            .unwrap_or("")
            .trim();
        if !msg.is_empty() {
            return Err(format!("Locations API ({}): {msg}", status.as_u16()));
        }
    }
    Err(format!("Locations API returned HTTP {}", status.as_u16()))
}

fn status_to_engine_json(st: ProxyFbStatus) -> Value {
    if st.stopped {
        return serde_json::json!({
            "ok": false,
            "stopped": true,
            "message": "Stopped.",
        });
    }
    if st.ok {
        serde_json::json!({
            "ok": true,
            "ip": st.exit_ip,
            "reused": st.reused,
            "nextChangeSecs": st.next_change_secs,
            "message": st.message,
        })
    } else {
        serde_json::json!({
            "ok": false,
            "nextChangeSecs": st.next_change_secs,
            "message": st.message,
        })
    }
}

pub(crate) async fn engine_apply() -> Value {
    let mut fallback_cur: Option<ProxyFbStatus> = None;
    if let Ok((cur, verified)) = get_current_proxy_with_probe().await
        && cur.ok
    {
        if verified {
            return status_to_engine_json(cur);
        }
        fallback_cur = Some(cur);
    }
    match change_proxy(None).await {
        Ok(st) if st.ok => status_to_engine_json(st),
        Ok(st) => match fallback_cur {
            Some(cur) => status_to_engine_json(cur),
            None => status_to_engine_json(st),
        },
        Err(e) => match fallback_cur {
            Some(cur) => status_to_engine_json(cur),
            None => serde_json::json!({ "ok": false, "message": e }),
        },
    }
}

pub(crate) async fn engine_rotate(cancel_at: Option<u64>) -> Value {
    match change_proxy(cancel_at).await {
        Ok(st) => status_to_engine_json(st),
        Err(e) => serde_json::json!({ "ok": false, "message": e }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parse_keys_splits_and_deduplicates() {
        assert_eq!(
            parse_keys("k1, k2\nk1;  k3 \n"),
            vec!["k1".to_string(), "k2".to_string(), "k3".to_string()]
        );
    }

    #[test]
    fn parse_api_reply_handles_success_and_both_error_shapes() {
        let ok = parse_api_reply(&json!({
            "success": true,
            "proxy": "123.1.95.34:12345",
            "location": 1,
            "next_change": "120",
            "timeout": 641
        }));
        assert!(ok.success);
        assert_eq!(ok.proxy, "123.1.95.34:12345");
        assert_eq!(ok.location, "1");
        assert_eq!(ok.next_change_secs, Some(120));
        assert_eq!(ok.timeout_secs, Some(641));

        let err1 = parse_api_reply(&json!({
            "success": false,
            "description": "proxy not found! please try again or contact us."
        }));
        assert!(!err1.success);
        assert!(err1.error_message.contains("proxy not found"));

        let err2 = parse_api_reply(&json!({
            "statusCode": 404,
            "message": "Key không chính xác."
        }));
        assert!(!err2.success);
        assert!(err2.error_message.contains("Key"));
    }

    #[test]
    fn select_key_index_skips_cooled_keys_or_picks_soonest() {
        let keys = vec!["k0".to_string(), "k1".to_string(), "k2".to_string()];
        assert_eq!(
            select_key_index(&keys, 1, |k| if k == "k1" { 5000.0 } else { 0.0 }),
            Some((2, 0.0))
        );
        assert_eq!(
            select_key_index(&keys, 0, |k| match k {
                "k0" => 90_000.0,
                "k1" => 12_000.0,
                _ => 45_000.0,
            }),
            Some((1, 12_000.0))
        );
    }

    #[test]
    fn extract_cooldown_secs_reads_wait_seconds() {
        assert_eq!(extract_cooldown_secs("Vui long cho 45 giay nua"), Some(45));
        assert_eq!(extract_cooldown_secs("proxy not found!"), None);
    }

    #[test]
    fn status_to_engine_json_preserves_reused_and_cooldown() {
        let json = status_to_engine_json(ProxyFbStatus {
            ok: true,
            reused: true,
            exit_ip: "1.2.3.4".into(),
            next_change_secs: Some(75),
            message: "kept old proxy".into(),
            ..Default::default()
        });
        assert_eq!(json["ok"].as_bool(), Some(true));
        assert_eq!(json["reused"].as_bool(), Some(true));
        assert_eq!(json["nextChangeSecs"].as_u64(), Some(75));
        assert_eq!(json["ip"].as_str(), Some("1.2.3.4"));
    }
}
