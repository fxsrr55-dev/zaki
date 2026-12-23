//! HTTP routing for the sidecar control API, on top of the `infinite-core` engine.

use infinite_core::engine as eng;
use infinite_core::providers;
use infinite_core::{agents_md, host, vpn_clients, warp_direct};
use serde_json::{json, Value};
use std::sync::{Mutex, OnceLock};

pub struct State {
    last: std::sync::Arc<Mutex<Option<eng::StatusEvent>>>,
}

impl State {
    pub fn new() -> Self {
        State {
            last: std::sync::Arc::new(Mutex::new(None)),
        }
    }

    /// Shared slot the watch loop's status callback writes into and `/status` reads.
    pub fn status_slot(&self) -> std::sync::Arc<Mutex<Option<eng::StatusEvent>>> {
        self.last.clone()
    }
}

/// Where the plugin keeps everything it owns: `%APPDATA%\opencode-infinite-plugin` on Windows
/// (`~/.config/opencode-infinite-plugin` elsewhere), matching the state directory the slim
/// sidecar documented. `INFINITE_STATE_DIR` overrides it for smoke runs and packaged tests and
/// isolates the token database too, so a test never reads or boots the machine's real route.
pub fn host_paths_from_env() {
    let mut paths = host::HostPaths::default();
    let default_dir = || {
        if cfg!(target_os = "windows") {
            std::env::var_os("APPDATA")
                .map(std::path::PathBuf::from)
                .unwrap_or_else(|| host::home_dir().join("AppData").join("Roaming"))
                .join("opencode-infinite-plugin")
        } else {
            host::home_dir().join(".config").join("opencode-infinite-plugin")
        }
    };
    let isolated = std::env::var("INFINITE_STATE_DIR")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(std::path::PathBuf::from);
    let dir = isolated.clone().unwrap_or_else(default_dir);
    paths.state_dir = Some(dir.clone());
    paths.user_data_dir = Some(dir.clone());
    if isolated.is_some() {
        paths.data_dir = Some(dir);
    }
    host::set_host_paths(paths);
}

fn history_file() -> std::path::PathBuf {
    host::state_dir().join("infinite-history.json")
}

fn read_history(path: &std::path::Path) -> Result<Vec<Value>, String> {
    match std::fs::read_to_string(path) {
        Ok(raw) => serde_json::from_str::<Vec<Value>>(&raw)
            .map_err(|e| format!("history file is not valid JSON: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(format!("could not read history file: {e}")),
    }
}

fn quarantine_history(path: &std::path::Path) -> Result<std::path::PathBuf, String> {
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let backup = path.with_file_name(format!(
        "infinite-history.json.corrupt.{}.{nonce}",
        std::process::id()
    ));
    std::fs::rename(path, &backup)
        .map_err(|e| format!("could not quarantine {}: {e}", path.display()))?;
    Ok(backup)
}

fn load_history() -> Result<Vec<Value>, String> {
    read_history(&history_file())
}

fn append_history(path: &std::path::Path, item: Value) -> Result<(), String> {
    let mut items = match read_history(path) {
        Ok(items) => items,
        Err(e) if e.contains("not valid JSON") => {
            let backup = quarantine_history(path)?;
            return Err(format!(
                "history file was malformed ({e}); moved to {}",
                backup.display()
            ));
        }
        Err(e) => return Err(e),
    };
    items.push(item);
    if items.len() > 100 {
        let drop = items.len() - 100;
        items.drain(0..drop);
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("could not create history directory: {e}"))?;
    }
    let text = serde_json::to_string(&items).map_err(|e| format!("could not encode history: {e}"))?;
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = path.with_file_name(format!(
        ".infinite-history.json.{}.{nonce}.tmp",
        std::process::id()
    ));
    std::fs::write(&tmp, &text).map_err(|e| format!("could not write {}: {e}", tmp.display()))?;
    if let Err(e) = std::fs::rename(&tmp, path) {
        // Keep the temporary file: the new event is still on disk for recovery.
        return Err(format!(
            "could not replace {}: {e}; kept {}",
            path.display(),
            tmp.display()
        ));
    }
    Ok(())
}

fn history_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

/// The last ten connection changes, matching the fork's "Recent connection changes" card.
fn record_history(mode: &str, ok: bool, ip: &str) {
    let _guard = history_lock().lock().unwrap_or_else(|e| e.into_inner());
    let at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    if let Err(e) = append_history(
        &history_file(),
        json!({ "at": at, "mode": mode, "ok": ok, "ip": ip }),
    ) {
        eprintln!("history: {e}");
    }
}

fn record_result(mode: &str, result: &Value) {
    let ok = result["ok"].as_bool() == Some(true);
    let ip = result["ip"].as_str().unwrap_or("");
    let reported = result["mode"].as_str().filter(|s| !s.is_empty()).unwrap_or(mode);
    record_history(reported, ok, ip);
    if ok {
        mark_recovered("rotation");
    }
}

fn now_ms_u64() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn events_file() -> std::path::PathBuf {
    host::state_dir().join("infinite-limit-events.json")
}

fn events_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn load_limit_events() -> Vec<Value> {
    std::fs::read_to_string(events_file())
        .ok()
        .and_then(|raw| serde_json::from_str::<Vec<Value>>(&raw).ok())
        .unwrap_or_default()
}

fn write_limit_events(events: &[Value]) {
    let path = events_file();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(text) = serde_json::to_string(events) {
        let _ = std::fs::write(path, text);
    }
}

fn record_limit_event(session_id: &str) {
    let _guard = events_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut events = load_limit_events();
    // The plugin retry hook and failed-event handler can both report the same limit; one open
    // event per session keeps the timeline and recovery averages honest.
    if events.iter().any(|ev| {
        ev["recoveredAt"].is_null() && ev["sessionID"].as_str() == Some(session_id)
    }) {
        return;
    }
    events.push(json!({
        "at": now_ms_u64(),
        "sessionID": session_id,
        "kind": "limit",
        "recoveredAt": Value::Null,
        "recoveryMs": Value::Null,
    }));
    if events.len() > 200 {
        let drop = events.len() - 200;
        events.drain(0..drop);
    }
    write_limit_events(&events);
}

fn mark_recovered(reason: &str) {
    let _guard = events_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut events = load_limit_events();
    let at = now_ms_u64();
    let mut changed = false;
    for ev in &mut events {
        if ev["recoveredAt"].is_null() {
            let started = ev["at"].as_u64().unwrap_or(at);
            ev["recoveredAt"] = json!(at);
            ev["recoveryMs"] = json!(at.saturating_sub(started));
            ev["reason"] = json!(reason);
            changed = true;
        }
    }
    if changed {
        write_limit_events(&events);
    }
}

/// Watch-loop rotations bypass the control HTTP rotate routes; record their result so limit
/// events settle and connection history / exit health stay complete.
pub(crate) fn record_watch_rotation(result: &Value) {
    if result["ok"].as_bool() != Some(true) {
        return;
    }
    let mode = eng::get_mode()
        .ok()
        .and_then(|m| m.as_str().map(ToOwned::to_owned))
        .unwrap_or_else(|| "AUTO".into());
    record_result(&mode, result);
}

/// Dashboard summary: limit timeline, latest recovery duration and per-exit success rates.
fn dashboard_extra() -> Value {
    let events = load_limit_events();
    let history = load_history().unwrap_or_default();
    let mut exits: std::collections::BTreeMap<String, (u64, u64)> = std::collections::BTreeMap::new();
    for item in &history {
        let ip = item["ip"].as_str().filter(|s| !s.is_empty()).unwrap_or("unknown");
        let ok = item["ok"].as_bool() == Some(true);
        let slot = exits.entry(ip.to_string()).or_insert((0, 0));
        slot.0 += u64::from(ok);
        slot.1 += 1;
    }
    let exit_stats: Vec<Value> = exits
        .into_iter()
        .map(|(ip, (ok, total))| {
            json!({
                "ip": ip,
                "ok": ok,
                "total": total,
                "successRate": if total == 0 { 0.0 } else { ok as f64 / total as f64 },
            })
        })
        .collect();
    let recovered: Vec<&Value> = events
        .iter()
        .filter(|e| e["recoveryMs"].as_u64().is_some())
        .collect();
    let avg_recovery_ms = if recovered.is_empty() {
        Value::Null
    } else {
        let sum: u64 = recovered.iter().filter_map(|e| e["recoveryMs"].as_u64()).sum();
        json!(sum / recovered.len() as u64)
    };
    let latest_recovery_ms = recovered.last().and_then(|e| e["recoveryMs"].as_u64());
    let open = events.iter().filter(|e| e["recoveredAt"].is_null()).count();
    json!({
        "limitEvents": events,
        "limitEventCount": events.len(),
        "openLimitEvents": open,
        "latestRecoveryMs": latest_recovery_ms,
        "avgRecoveryMs": avg_recovery_ms,
        "perExit": exit_stats,
    })
}

/// Sidecar-owned token tracker. The engine's own tracker expects the host's SSE stream; the
/// sidecar has no OpenCode server URL, so it reconciles the same `opencode.db` usage rows on a
/// timer instead. All-time totals come from the DB; per-IP buckets stay empty without the SSE
/// stream's usage events.
static TOKEN_TRACKER: OnceLock<u64> = OnceLock::new();

fn token_tracker_id() -> u64 {
    *TOKEN_TRACKER.get_or_init(|| {
        infinite_tokens::tracker_create()
            .unwrap_or(1.0)
            .max(1.0) as u64
    })
}

fn token_store_file() -> String {
    host::user_data_dir()
        .join("infinite-tokens.json")
        .to_string_lossy()
        .into_owned()
}

fn token_db_file() -> String {
    host::data_dir()
        .join("opencode.db")
        .to_string_lossy()
        .into_owned()
}

/// Re-reads session token totals from `opencode.db` and returns the current stats shape.
pub fn refresh_token_stats() -> Value {
    let id = token_tracker_id() as f64;
    let store = token_store_file();
    let db = token_db_file();
    if infinite_tokens::tracker_reconcile(id, store.clone(), Some(db.clone())).unwrap_or(false) {
        let _ = infinite_tokens::tracker_flush(id, store.clone());
    }
    let ip = eng::known_ip()
        .ok()
        .and_then(|v| v.as_str().map(ToOwned::to_owned))
        .unwrap_or_default();
    let res = infinite_tokens::tracker_get_stats(id, store.clone(), Some(db), ip.clone())
        .unwrap_or(Value::Null);
    if res["dirty"].as_bool() == Some(true) {
        let _ = infinite_tokens::tracker_flush(id, store);
    }
    res["stats"].clone()
}

/// The engine answers `undefined` with `{"$undefined":true}` (a JS shim); JSON consumers expect
/// `null`, so normalise on the way out.
fn clean(value: Value) -> Value {
    match value {
        Value::Object(map) => {
            if map.len() == 1 && map.get("$undefined").and_then(Value::as_bool) == Some(true) {
                return Value::Null;
            }
            Value::Object(map.into_iter().map(|(k, v)| (k, clean(v))).collect())
        }
        Value::Array(items) => Value::Array(items.into_iter().map(clean).collect()),
        other => other,
    }
}

fn ok(value: Value) -> (u16, Value) {
    (200, clean(value))
}

fn err(message: String) -> (u16, Value) {
    (500, json!({ "ok": false, "message": message }))
}

fn done(result: Result<Value, String>) -> (u16, Value) {
    match result {
        Ok(v) => {
            let v = clean(v);
            let is_obj = v.is_object();
            if is_obj && v.get("ok").is_some() {
                let status = if v["ok"].as_bool() == Some(false) {
                    502
                } else {
                    200
                };
                (status, v)
            } else if is_obj {
                let mut o = v;
                o["ok"] = Value::Bool(true);
                (200, o)
            } else {
                (200, json!({ "ok": true, "result": v }))
            }
        }
        Err(e) => err(e),
    }
}

pub fn param(query: &str, key: &str) -> Option<String> {
    query.split('&').find_map(|pair| {
        let (k, v) = pair.split_once('=')?;
        if k == key {
            Some(decode(v))
        } else {
            None
        }
    })
}

fn query_bool(query: &str, key: &str) -> Result<Option<bool>, String> {
    let Some(raw) = param(query, key) else {
        return Ok(None);
    };
    match raw.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "on" | "yes" => Ok(Some(true)),
        "0" | "false" | "off" | "no" => Ok(Some(false)),
        _ => Err(format!("invalid boolean value for {key}: {raw}")),
    }
}

fn decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(h), Some(l)) = (hi, lo) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(if bytes[i] == b'+' { b' ' } else { bytes[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn mode_of(value: Option<String>) -> Result<String, String> {
    let raw = value.unwrap_or_default().trim().to_ascii_uppercase();
    if raw.is_empty() {
        return Err("mode is required".into());
    }
    let mode = match raw.as_str() {
        "DIRECT" | "OFF" => "NONE",
        other => other,
    };
    match mode {
        "AUTO" | "WARP" | "TOR" | "PROXY" | "SOCKS" | "MULLVAD" | "WINDSCRIBE" | "PSIPHON"
        | "LANTERN" | "URNETWORK" | "NONE" => Ok(mode.to_string()),
        _ => Err(format!("unknown mode: {raw}")),
    }
}

async fn status(state: &State) -> Value {
    let options = eng::get_options().unwrap_or_else(|_| json!({}));
    let route = eng::get_mode()
        .ok()
        .and_then(|v| v.as_str().map(ToOwned::to_owned))
        .unwrap_or_else(|| "NONE".into());
    let auto_route = options["autoRoute"].as_bool().unwrap_or(false);
    let mode = if auto_route {
        "AUTO".to_string()
    } else {
        route.clone()
    };
    let ip = eng::known_ip()
        .ok()
        .and_then(|v| v.as_str().map(ToOwned::to_owned))
        .unwrap_or_default();
    let proxy = eng::upstream_url();
    let warp_direct_ready = warp_direct::available()
        .ok()
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let last = state.last.lock().ok().and_then(|g| g.clone());
    let burned = options["burned"].as_u64().unwrap_or(0);
    // NONE has no exit route to rotate, so a recovery flag still winding down from the left mode
    // must not be reported as active.
    let recovering = route != "NONE" && eng::is_recovering();
    let rotating = eng::is_rotating();
    // The slot keeps the last attempt number after a rotation ends. Report it only while something
    // is running or waiting, or the pill freezes on a stale "1/?".
    let busy = rotating || recovering;
    json!({
        "ok": true,
        "mode": mode,
        "active": route,
        "ip": ip,
        "proxy": proxy,
        "rotating": rotating,
        "recovering": recovering,
        "burned": burned,
        "warp": eng::warp_client_installed(),
        "warp_direct": warp_direct_ready,
        "tor": eng::get_mode().ok().and_then(|v| v.as_str().map(|s| s == "TOR")).unwrap_or(false),
        "routes": {
            "wireproxy": warp_direct_ready,
            "tor": eng::tor_installed(),
            "psiphon": eng::psiphon_installed(),
            "lantern": eng::lantern_installed(),
            "mullvad": vpn_clients::installed_exe("mullvad").is_some(),
            "windscribe": vpn_clients::installed_exe("windscribe").is_some(),
        },
        "gate": "http://127.0.0.1:18120",
        "control": "http://127.0.0.1:18130",
        "options": options,
        "message": last.as_ref().map(|e| e.message.clone()).unwrap_or_default(),
        "attempt": if busy { last.as_ref().and_then(|e| e.attempt) } else { None },
        "budget": if busy { last.as_ref().and_then(|e| e.budget) } else { None },
        "forever": last.as_ref().map(|e| e.forever).unwrap_or(false),
        "statusIp": last.as_ref().and_then(|e| e.ip.clone()),
    })
}

pub async fn dispatch(
    method: &str,
    path: &str,
    query: &str,
    body: &Value,
    state: &State,
) -> (u16, Value) {
    match (method, path) {
        ("GET", "/status") => ok(status(state).await),

        ("GET", "/options") => ok(eng::get_options().unwrap_or_else(|_| json!({}))),
        ("POST", "/options") => {
            let next = if body.is_object() {
                body.clone()
            } else {
                return (400, json!({ "ok": false, "message": "JSON object body required" }));
            };
            match eng::set_options(next).await {
                Ok(_) => ok(json!({ "ok": true, "options": clean(eng::get_options().unwrap_or_else(|_| json!({}))) })),
                Err(e) => err(e),
            }
        }

        ("GET", "/env") => match eng::service_env() {
            Ok(v) => {
                let mut env = clean(v);
                if let Some(proxy) = env.get("HTTP_PROXY").and_then(Value::as_str).map(ToOwned::to_owned) {
                    env["ALL_PROXY"] = Value::String(proxy.clone());
                    env["all_proxy"] = Value::String(proxy);
                }
                (200, env)
            }
            Err(e) => err(e),
        },

        ("GET", "/tokens") => {
            let stats = tokio::task::spawn_blocking(refresh_token_stats)
                .await
                .unwrap_or(Value::Null);
            let extra = dashboard_extra();
            ok(json!({
                "ok": true,
                "allTime": stats["allTime"],
                "ip": stats["ip"],
                "ipTokens": stats["ipTokens"],
                "ipCount": stats["ipCount"],
                "limitEvents": extra["limitEvents"],
                "openLimitEvents": extra["openLimitEvents"],
                "latestRecoveryMs": extra["latestRecoveryMs"],
                "avgRecoveryMs": extra["avgRecoveryMs"],
                "perExit": extra["perExit"],
            }))
        }

        ("GET", "/dashboard") => {
            let stats = tokio::task::spawn_blocking(refresh_token_stats)
                .await
                .unwrap_or(Value::Null);
            let extra = dashboard_extra();
            ok(json!({
                "ok": true,
                "allTime": stats["allTime"],
                "ip": stats["ip"],
                "ipTokens": stats["ipTokens"],
                "ipCount": stats["ipCount"],
                "limitEvents": extra["limitEvents"],
                "openLimitEvents": extra["openLimitEvents"],
                "latestRecoveryMs": extra["latestRecoveryMs"],
                "avgRecoveryMs": extra["avgRecoveryMs"],
                "perExit": extra["perExit"],
            }))
        }

        ("GET", "/export") => {
            let stats = tokio::task::spawn_blocking(refresh_token_stats)
                .await
                .unwrap_or(Value::Null);
            let extra = dashboard_extra();
            let history = load_history().unwrap_or_default();
            ok(json!({
                "ok": true,
                "exportedAt": now_ms_u64(),
                "tokens": {
                    "allTime": stats["allTime"],
                    "ip": stats["ip"],
                    "ipTokens": stats["ipTokens"],
                    "ipCount": stats["ipCount"],
                },
                "history": history,
                "limitEvents": extra["limitEvents"],
                "perExit": extra["perExit"],
            }))
        }

        ("POST", "/tokens/record") => {
            let session_id = body["sessionID"].as_str().unwrap_or("").trim().to_string();
            let raw_tokens = body.get("tokens").cloned().unwrap_or(Value::Null);
            if session_id.is_empty() || !raw_tokens.is_object() {
                return (400, json!({ "ok": false, "message": "sessionID and tokens object are required" }));
            }
            let ip = body["ip"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .or_else(|| eng::known_ip().ok().and_then(|v| v.as_str().map(ToOwned::to_owned)))
                .unwrap_or_default();
            let id = token_tracker_id() as f64;
            let store = token_store_file();
            let db = token_db_file();
            match infinite_tokens::tracker_record_usage(
                id,
                store.clone(),
                Some(db),
                session_id,
                raw_tokens,
                ip,
            ) {
                Ok(res) => {
                    if res["dirty"].as_bool() == Some(true) {
                        let _ = infinite_tokens::tracker_flush(id, store);
                    }
                    ok(json!({ "ok": true, "applied": res["applied"].as_bool().unwrap_or(false) }))
                }
                Err(e) => err(e),
            }
        }

        ("GET", "/history") => match load_history() {
            Ok(history) => ok(json!({ "ok": true, "history": history })),
            Err(e) => err(e),
        },

        ("POST", "/defaults") => {
            let mut next = eng::get_options().unwrap_or_else(|_| json!({}));
            if let Some(obj) = next.as_object_mut() {
                obj.insert("auto".into(), Value::Bool(true));
                obj.insert("rotateForever".into(), Value::Bool(false));
                obj.insert("autoResumeGoal".into(), Value::Bool(false));
                obj.insert("country".into(), Value::String(String::new()));
                obj.insert("custom".into(), Value::String(String::new()));
            }
            match eng::set_options(next).await {
                Ok(_) => ok(json!({ "ok": true, "options": clean(eng::get_options().unwrap_or_else(|_| json!({}))) })),
                Err(e) => err(e),
            }
        }

        ("POST", "/rotate") | ("POST", "/new-ip") => match eng::new_ip().await {
            Ok(v) => {
                let mode = eng::get_mode().ok().and_then(|m| m.as_str().map(ToOwned::to_owned)).unwrap_or_else(|| "NONE".into());
                record_result(&mode, &v);
                ok(clean(v))
            }
            Err(e) => err(e),
        },

        ("POST", "/mode") => {
            let mode = match mode_of(
                param(query, "mode").or_else(|| body["mode"].as_str().map(ToOwned::to_owned)),
            ) {
                Ok(m) => m,
                Err(message) => return (400, json!({ "ok": false, "message": message })),
            };
            if mode == "AUTO" {
                if let Err(e) = eng::set_auto_route(true) {
                    return err(e);
                }
                return match eng::auto_connect().await {
                    Ok(v) => {
                        record_result("AUTO", &v);
                        ok(clean(v))
                    }
                    Err(e) => err(e),
                };
            }
            if let Err(e) = eng::set_auto_route(false) {
                return err(e);
            }
            match eng::switch_mode(mode.clone()).await {
                Ok(v) => {
                    record_result(&mode, &v);
                    ok(clean(v))
                }
                Err(e) => err(e),
            }
        }

        ("POST", "/clear-burned") => done(eng::clear_burned().await),
        ("POST", "/check-ip") => done(eng::check_ip().await),
        ("GET", "/diagnostics") => done(eng::diagnostics_logs()),
        ("POST", "/prepare") => done(eng::prepare_mode().await),
        ("POST", "/cancel") => {
            eng::cancel_rotation();
            let cleared = if !eng::is_rotating() {
                eng::force_unlock(None)
                    .ok()
                    .and_then(|v| v.as_str().map(ToOwned::to_owned))
                    .unwrap_or_default()
            } else {
                String::new()
            };
            let msg = if cleared.is_empty() {
                "Cancelled pending connection change.".to_string()
            } else {
                format!("Cancelled pending change and cleared lock ({cleared}).")
            };
            eng::clear_status();
            ok(json!({ "ok": true, "message": msg }))
        }
        ("POST", "/stop-forever") => done(eng::stop_rotate_forever()),
        ("POST", "/proxy/fetch-list") => {
            let url = body["url"]
                .as_str()
                .map(ToOwned::to_owned)
                .or_else(|| param(query, "url"))
                .unwrap_or_default();
            let trimmed = url.trim();
            if !trimmed.to_ascii_lowercase().starts_with("http://")
                && !trimmed.to_ascii_lowercase().starts_with("https://")
            {
                return (400, json!({ "ok": false, "message": "an http(s) URL is required" }));
            }
            done(eng::fetch_list(url).await)
        }
        ("POST", "/dictate") => {
            let res = tokio::task::spawn_blocking(infinite_core::dictate::voice_typing)
                .await
                .map_err(|e| e.to_string())
                .and_then(|r| r);
            done(res)
        }
        ("POST", "/request-limit-recovery") => {
            let session_id = body["sessionID"].as_str().unwrap_or("").trim().to_string();
            if session_id.is_empty() {
                return (400, json!({ "ok": false, "message": "sessionID is required" }));
            }
            // Record first: a fast rotation can finish and settle the event before the handler
            // returns, and the event must exist for that recovery to attach to.
            record_limit_event(&session_id);
            let handled = infinite_core::watch::request_limit_recovery(&session_id);
            ok(json!({ "ok": true, "handled": handled }))
        }
        ("POST", "/auto-route") => {
            let on = match query_bool(query, "on") {
                Ok(Some(v)) => v,
                Ok(None) => body["on"].as_bool().unwrap_or(true),
                Err(message) => return (400, json!({ "ok": false, "message": message })),
            };
            done(eng::set_auto_route(on))
        }
        ("POST", "/auto-connect") => match eng::auto_connect().await {
            Ok(v) => {
                record_result("AUTO", &v);
                ok(clean(v))
            }
            Err(e) => err(e),
        },
        ("POST", "/force-unlock") => {
            let res = eng::force_unlock(None);
            eng::clear_status();
            done(res)
        }
        ("GET", "/lock-holder") => done(eng::lock_holder(None)),

        ("GET", "/providers") => done(providers::provider_status().await),
        ("POST", "/providers/ensure") => done(providers::ensure_providers().await),
        ("POST", "/providers/save") => {
            let deepai_key = body["deepaiKey"].as_str().unwrap_or("").to_string();
            let omniroute_url = body["omnirouteUrl"].as_str().unwrap_or("").to_string();
            let omniroute_key = body["omnirouteKey"].as_str().unwrap_or("").to_string();
            let refresh_omni = body["refreshOmni"].as_bool().unwrap_or(false);
            done(providers::save_providers(deepai_key, omniroute_url, omniroute_key, refresh_omni).await)
        }
        ("POST", "/providers/deepai-login") => done(providers::deepai_login().await),

        ("GET", "/agents-md") => done(Ok(agents_md::state())),
        ("POST", "/agents-md/enabled") => {
            let value = match query_bool(query, "value") {
                Ok(Some(v)) => v,
                Ok(None) => body["enabled"].as_bool().unwrap_or(false),
                Err(message) => return (400, json!({ "ok": false, "message": message })),
            };
            match agents_md::set_enabled(value) {
                Ok(()) => ok(json!({ "ok": true, "state": clean(agents_md::state()) })),
                Err(e) => err(e),
            }
        }
        ("POST", "/agents-md/content") => match agents_md::set_content(body["content"].as_str().unwrap_or("")) {
            Ok(()) => ok(json!({ "ok": true, "state": clean(agents_md::state()) })),
            Err(e) => err(e),
        },
        ("POST", "/agents-md/reset") => match agents_md::reset_content() {
            Ok(()) => ok(json!({ "ok": true, "state": clean(agents_md::state()) })),
            Err(e) => err(e),
        },
        ("POST", "/agents-md/preset") => {
            let name = body["name"].as_str().unwrap_or("").to_string();
            let content = body["content"].as_str().unwrap_or("").to_string();
            match agents_md::save_preset(&name, &content) {
                Ok(_) => ok(json!({ "ok": true, "state": clean(agents_md::state()) })),
                Err(e) => err(e),
            }
        }
        ("POST", "/agents-md/preset/delete") => {
            let id = param(query, "id").or_else(|| body["id"].as_str().map(ToOwned::to_owned)).unwrap_or_default();
            match agents_md::delete_preset(&id) {
                Ok(_) => ok(json!({ "ok": true, "state": clean(agents_md::state()) })),
                Err(e) => err(e),
            }
        }
        ("GET", "/agents-md/preset") => {
            let id = param(query, "id").unwrap_or_default();
            match agents_md::preset_content(&id) {
                Some(content) => ok(json!({ "ok": true, "content": content })),
                None => (404, json!({ "ok": false, "message": "preset not found" })),
            }
        }

        ("GET", "/look") => match crate::host_look::get() {
            Ok(v) => (200, v),
            Err(e) => (e.status(), json!({ "ok": false, "message": e.message() })),
        },
        ("POST", "/look") => match crate::host_look::set(body) {
            Ok(v) => (200, v),
            Err(e) => (e.status(), json!({ "ok": false, "message": e.message() })),
        },

        _ => (404, json!({ "ok": false, "message": "not found" })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn malformed_history_is_quarantined_not_overwritten() {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "infinite-history-test-{}-{nonce}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("infinite-history.json");
        let corrupt = "[{\"at\":1,\"mode\":\"WARP\"";
        std::fs::write(&path, corrupt).unwrap();

        let err = append_history(&path, json!({ "at": 2, "mode": "TOR", "ok": true, "ip": "" }))
            .unwrap_err();
        assert!(err.contains("malformed"), "{err}");
        assert!(!path.exists(), "corrupt history must not be overwritten in place");
        let backups: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.path())
            .collect();
        assert_eq!(backups.len(), 1);
        assert_eq!(std::fs::read_to_string(&backups[0]).unwrap(), corrupt);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn boolean_query_accepts_known_values_and_rejects_others() {
        assert_eq!(query_bool("on=1", "on"), Ok(Some(true)));
        assert_eq!(query_bool("on=TRUE", "on"), Ok(Some(true)));
        assert_eq!(query_bool("on=off", "on"), Ok(Some(false)));
        assert_eq!(query_bool("on=YES", "on"), Ok(Some(true)));
        assert_eq!(query_bool("", "on"), Ok(None));
        assert!(query_bool("on=maybe", "on").is_err());
    }

}
