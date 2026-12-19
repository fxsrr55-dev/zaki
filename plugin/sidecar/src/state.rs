//! Shared state: the requested mode, the route the gate actually sends traffic through, and the
//! exits already spent. Requested mode survives rotation; active route is what the gate uses.

use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Mutex;

pub const BURNED_MAX: usize = 200;
pub const MODES: [&str; 5] = ["AUTO", "WARP", "TOR", "PROXY", "DIRECT"];

#[derive(Clone, Debug, Default)]
pub struct Snapshot {
    pub mode: String,
    pub active: String,
    pub proxy: Option<String>,
    pub ip: String,
}

#[derive(Default)]
pub struct Inner {
    pub enabled: bool,
    pub mode: String,
    pub active: String,
    pub proxy: Option<String>,
    pub ip: String,
    pub burned: Vec<String>,
    pub rotating: bool,
}

pub struct Shared {
    pub inner: Mutex<Inner>,
    pub path: PathBuf,
}

pub fn state_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("INFINITE_STATE_DIR") {
        return PathBuf::from(dir);
    }
    if cfg!(windows) {
        let base = std::env::var_os("APPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("."));
        base.join("opencode-infinite-plugin")
    } else {
        let base = std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))
            .unwrap_or_else(|| PathBuf::from("."));
        base.join("opencode-infinite-plugin")
    }
}

fn valid_mode(value: &str) -> Option<String> {
    MODES
        .iter()
        .find(|m| **m == value)
        .map(|m| (*m).to_string())
}

impl Shared {
    pub fn load() -> std::sync::Arc<Self> {
        let path = state_dir().join("state.json");
        let mut inner = Inner {
            enabled: true,
            mode: "AUTO".into(),
            ..Inner::default()
        };
        if let Ok(text) = std::fs::read_to_string(&path) {
            if let Ok(v) = serde_json::from_str::<Value>(&text) {
                inner.enabled = v["enabled"].as_bool().unwrap_or(true);
                inner.mode = v["mode"]
                    .as_str()
                    .and_then(valid_mode)
                    .unwrap_or_else(|| "AUTO".into());
                inner.active = v["active"].as_str().unwrap_or("").to_string();
                inner.proxy = v["proxy"]
                    .as_str()
                    .filter(|p| !p.is_empty())
                    .map(ToOwned::to_owned);
                inner.ip = v["ip"].as_str().unwrap_or("").to_string();
                inner.burned = v["burned"]
                    .as_array()
                    .map(|a| {
                        a.iter()
                            .filter_map(|x| x.as_str().map(ToOwned::to_owned))
                            .collect()
                    })
                    .unwrap_or_default();
                if !inner.enabled {
                    inner.mode = "DIRECT".into();
                    inner.active.clear();
                    inner.proxy = None;
                    inner.ip.clear();
                } else if inner.mode == "DIRECT" {
                    inner.active.clear();
                    inner.proxy = None;
                    inner.ip.clear();
                }
                // WARP-direct and Tor helper processes are children of this sidecar. After a
                // restart the stale local port must not capture traffic; requested mode stays.
                // The WARP app daemon is outside this process but its proxy may still be stopping,
                // so it is cleared too; proxy-list routes are stateless and survive.
                if matches!(inner.active.as_str(), "WARP" | "WARP_DIRECT" | "TOR") {
                    inner.active.clear();
                    inner.proxy = None;
                    inner.ip.clear();
                }
            }
        }
        std::sync::Arc::new(Self {
            inner: Mutex::new(inner),
            path,
        })
    }

    pub fn save(&self, inner: &Inner) {
        if let Some(dir) = self.path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let v = json!({
            "enabled": inner.enabled,
            "mode": inner.mode,
            "active": inner.active,
            "proxy": inner.proxy,
            "ip": inner.ip,
            "burned": inner.burned,
        });
        let tmp = self.path.with_extension("json.tmp");
        let text = serde_json::to_string_pretty(&v).unwrap_or_default();
        if std::fs::write(&tmp, &text).is_err() || std::fs::rename(&tmp, &self.path).is_err() {
            let _ = std::fs::remove_file(&tmp);
            let _ = std::fs::write(&self.path, text);
        }
    }

    /// Route the gate should use. `None` means direct.
    pub fn current_proxy(&self) -> Option<String> {
        let g = self.inner.lock().ok()?;
        if g.mode == "DIRECT" {
            return None;
        }
        g.proxy.clone().filter(|p| !p.is_empty())
    }

    pub fn snapshot(&self) -> Snapshot {
        match self.inner.lock() {
            Ok(g) => Snapshot {
                mode: g.mode.clone(),
                active: g.active.clone(),
                proxy: g.proxy.clone(),
                ip: g.ip.clone(),
            },
            Err(_) => Snapshot {
                mode: "AUTO".into(),
                ..Snapshot::default()
            },
        }
    }

    pub fn restore_snapshot(&self, snap: Snapshot) {
        if let Ok(mut g) = self.inner.lock() {
            g.mode = if valid_mode(&snap.mode).is_some() {
                snap.mode
            } else {
                "AUTO".into()
            };
            g.active = snap.active;
            g.proxy = snap.proxy.filter(|p| !p.is_empty());
            g.ip = snap.ip;
            self.save(&g);
        }
    }

    pub fn is_burned(&self, ip: &str) -> bool {
        self.inner
            .lock()
            .map(|g| g.burned.iter().any(|b| b == ip))
            .unwrap_or(false)
    }

    pub fn burned_snapshot(&self) -> Vec<String> {
        self.inner
            .lock()
            .map(|g| g.burned.clone())
            .unwrap_or_default()
    }

    pub fn burn(&self, ip: &str) {
        if ip.is_empty() {
            return;
        }
        if let Ok(mut g) = self.inner.lock() {
            if g.burned.iter().any(|b| b == ip) {
                return;
            }
            g.burned.push(ip.to_string());
            if g.burned.len() > BURNED_MAX {
                let drop_n = g.burned.len() - BURNED_MAX;
                g.burned.drain(..drop_n);
            }
            self.save(&g);
        }
    }

    /// Records the route in use without changing the requested mode.
    pub fn set_route(&self, active: &str, proxy: &str, ip: &str) {
        if let Ok(mut g) = self.inner.lock() {
            g.active = active.to_string();
            g.proxy = Some(proxy.to_string());
            g.ip = ip.to_string();
            self.save(&g);
        }
    }

    fn compatible(mode: &str, active: &str) -> bool {
        match mode {
            "AUTO" => !active.is_empty(),
            "DIRECT" => false,
            "PROXY" => active == "PROXY",
            "TOR" => active == "TOR",
            "WARP" => active == "WARP" || active == "WARP_DIRECT",
            _ => false,
        }
    }

    pub fn set_mode(&self, mode: &str) -> Value {
        let Some(mode) = valid_mode(mode) else {
            return json!({ "ok": false, "message": "mode must be AUTO, WARP, TOR, PROXY or DIRECT" });
        };
        if let Ok(mut g) = self.inner.lock() {
            if g.mode != mode && !Self::compatible(&mode, &g.active) {
                g.active.clear();
                g.proxy = None;
                g.ip.clear();
            }
            if mode != "DIRECT" {
                g.enabled = true;
            }
            g.mode = mode.clone();
            self.save(&g);
            return json!({
                "ok": true,
                "enabled": g.enabled,
                "mode": g.mode,
                "active": g.active,
                "proxy": g.proxy,
                "ip": g.ip,
            });
        }
        json!({ "ok": false, "message": "state lock poisoned" })
    }

    pub fn is_enabled(&self) -> bool {
        self.inner.lock().map(|g| g.enabled).unwrap_or(false)
    }

    /// `/infinite start`: turn automatic recovery on. A stopped session comes back in AUTO mode;
    /// an already active mode is kept.
    pub fn enable(&self) -> Value {
        if let Ok(mut g) = self.inner.lock() {
            g.enabled = true;
            if g.mode == "DIRECT" {
                g.mode = "AUTO".into();
            }
            self.save(&g);
            return json!({
                "ok": true,
                "enabled": true,
                "mode": g.mode,
                "active": g.active,
                "proxy": g.proxy,
                "ip": g.ip,
                "message": "infinite started",
            });
        }
        json!({ "ok": false, "message": "state lock poisoned" })
    }

    /// `/infinite stop`: turn automatic recovery off and drop the live route.
    pub fn disable(&self) -> Value {
        if let Ok(mut g) = self.inner.lock() {
            g.enabled = false;
            g.mode = "DIRECT".into();
            g.active.clear();
            g.proxy = None;
            g.ip.clear();
            self.save(&g);
            return json!({
                "ok": true,
                "enabled": false,
                "mode": "DIRECT",
                "active": "",
                "proxy": null,
                "ip": "",
                "message": "infinite stopped",
            });
        }
        json!({ "ok": false, "message": "state lock poisoned" })
    }

    pub fn clear_burned(&self) -> Value {
        if let Ok(mut g) = self.inner.lock() {
            g.burned.clear();
            self.save(&g);
            return json!({ "ok": true, "message": "used exits forgotten" });
        }
        json!({ "ok": false, "message": "state lock poisoned" })
    }

    pub fn begin_rotate(&self) -> bool {
        match self.inner.lock() {
            Ok(mut g) => {
                if g.rotating {
                    false
                } else {
                    g.rotating = true;
                    true
                }
            }
            Err(_) => false,
        }
    }

    pub fn end_rotate(&self) {
        if let Ok(mut g) = self.inner.lock() {
            g.rotating = false;
        }
    }

    pub fn status(&self) -> Value {
        let g = match self.inner.lock() {
            Ok(g) => g,
            Err(_) => return json!({ "ok": false, "message": "state lock poisoned" }),
        };
        json!({
            "ok": true,
            "enabled": g.enabled,
            "mode": g.mode,
            "active": g.active,
            "proxy": g.proxy,
            "ip": g.ip,
            "burned": g.burned.len(),
            "rotating": g.rotating,
            "warp": crate::warp::installed(),
            "warp_direct": crate::warp_direct::available(),
            "tor": crate::tor::available(),
            "gate": format!("http://127.0.0.1:{}", crate::GATE_PORT),
            "control": format!("http://127.0.0.1:{}", crate::CONTROL_PORT),
        })
    }
}
