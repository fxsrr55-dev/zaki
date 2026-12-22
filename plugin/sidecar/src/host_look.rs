//! The OpenCode Rune host look file (`%APPDATA%\rune-opencode\infinite\infinite-look.json`).
//!
//! The fork's Personalization tab paints the wallpaper and colors from this file; the plugin's
//! Desktop GUI owns the same fields in its Store. `GET /look` reads it, `POST /look` merges a
//! patch into it (unknown keys preserved, numbers clamped like the host's `load_look`), and
//! writes it atomically. Stock Rune 2.67.0 reads the file at launch only, so a write takes effect
//! after Rune is closed and reopened (or immediately when made inside Rune's own Personalization tab).

use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

pub const LOOK_FILE_NAME: &str = "infinite-look.json";

/// Fields `opencode-feature-infinite`'s `LookSettings` reads and writes. Plugin-only fields
/// (fonts) are ignored on the way to the host.
const HOST_KEYS: &[&str] = &[
    "dialogOpacity",
    "modalW",
    "modalH",
    "bgPath",
    "bgOpacity",
    "bgBlur",
    "bgFit",
    "bgPaused",
    "accentColor",
    "textColor",
    "composerColor",
    "composerOpacity",
    "composerBorder",
    "recoveryColor",
    "recoveryOpacity",
    "rainbowTarget",
    "showAllModes",
    "verboseStatus",
    "winDictation",
];

#[derive(Debug)]
pub enum LookError {
    BadRequest(String),
    Io(String),
}

impl LookError {
    pub fn message(&self) -> &str {
        match self {
            LookError::BadRequest(s) | LookError::Io(s) => s,
        }
    }

    pub fn status(&self) -> u16 {
        match self {
            LookError::BadRequest(_) => 400,
            LookError::Io(_) => 500,
        }
    }
}

fn lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

pub(crate) fn env_nonempty(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// Candidate Rune data folders, newest channel profile first. Rune's `dirs.rs` names a release
/// `rune-opencode` (latest/dev), `rune-opencode.stable` or `rune-opencode.beta`.
fn rune_data_roots() -> Vec<PathBuf> {
    let names = ["rune-opencode", "rune-opencode.stable", "rune-opencode.beta"];
    let base = if cfg!(target_os = "windows") {
        std::env::var_os("APPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                std::env::var_os("USERPROFILE")
                    .map(PathBuf::from)
                    .unwrap_or_else(|| PathBuf::from("."))
                    .join("AppData")
                    .join("Roaming")
            })
    } else if cfg!(target_os = "macos") {
        std::env::var_os("HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("."))
            .join("Library")
            .join("Application Support")
    } else {
        std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                std::env::var_os("HOME")
                    .map(PathBuf::from)
                    .unwrap_or_else(|| PathBuf::from("."))
                    .join(".local")
                    .join("share")
            })
    };
    names.iter().map(|n| base.join(n)).collect()
}

/// The host look file this sidecar writes. Explicit overrides for tests/isolated runs, then the
/// Rune profile that already has an `infinite` folder (newest wins), then `rune-opencode`.
pub fn look_file() -> PathBuf {
    if let Some(file) = env_nonempty("INFINITE_HOST_LOOK_FILE") {
        return PathBuf::from(file);
    }
    if let Some(dir) = env_nonempty("INFINITE_HOST_LOOK_DIR") {
        return PathBuf::from(dir).join(LOOK_FILE_NAME);
    }
    let roots = rune_data_roots();
    let mut best: Option<(PathBuf, SystemTime)> = None;
    for root in &roots {
        let dir = root.join("infinite");
        if !dir.is_dir() {
            continue;
        }
        let file = dir.join(LOOK_FILE_NAME);
        let stamp = std::fs::metadata(&file)
            .and_then(|m| m.modified())
            .or_else(|_| std::fs::metadata(&dir).and_then(|m| m.modified()))
            .unwrap_or(UNIX_EPOCH);
        if best.as_ref().is_none_or(|(_, t)| stamp > *t) {
            best = Some((file, stamp));
        }
    }
    best.map(|(file, _)| file)
        .unwrap_or_else(|| roots[0].join("infinite").join(LOOK_FILE_NAME))
}

fn read_object(path: &Path) -> Result<(Map<String, Value>, bool), LookError> {
    let raw = match std::fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok((Map::new(), false)),
        Err(e) => return Err(LookError::Io(format!("could not read {}: {e}", path.display()))),
    };
    let value: Value = serde_json::from_str(&raw)
        .map_err(|e| LookError::Io(format!("{} is not valid JSON: {e}", path.display())))?;
    let Value::Object(map) = value else {
        return Err(LookError::Io(format!("{} is not a JSON object", path.display())));
    };
    Ok((map, true))
}

fn coerce(key: &str, value: &Value) -> Result<Value, String> {
    let percent = |v: &Value| -> Result<Value, String> {
        let n = v.as_f64().ok_or_else(|| format!("{key} must be a number"))?;
        Ok(json!(n.clamp(0.0, 100.0).round() as u8))
    };
    let flag = |v: &Value| -> Result<Value, String> {
        v.as_bool()
            .map(Value::Bool)
            .ok_or_else(|| format!("{key} must be true or false"))
    };
    let text = |v: &Value| -> Result<Value, String> {
        v.as_str()
            .map(|s| Value::String(s.to_string()))
            .ok_or_else(|| format!("{key} must be a string"))
    };
    match key {
        "dialogOpacity" | "bgOpacity" | "bgBlur" | "composerOpacity" | "recoveryOpacity" => {
            percent(value)
        }
        "modalW" => {
            let n = value.as_f64().ok_or_else(|| "modalW must be a number".to_string())?;
            Ok(json!((n as f32).clamp(420.0, 1280.0)))
        }
        "modalH" => {
            let n = value.as_f64().ok_or_else(|| "modalH must be a number".to_string())?;
            Ok(json!((n as f32).clamp(320.0, 960.0)))
        }
        "bgFit" => match value.as_str() {
            Some("fit") => Ok(json!("fit")),
            Some("fill") => Ok(json!("fill")),
            _ => Err("bgFit must be \"fill\" or \"fit\"".into()),
        },
        "rainbowTarget" => match value.as_str() {
            Some("background") => Ok(json!("background")),
            Some("text") => Ok(json!("text")),
            _ => Err("rainbowTarget must be \"text\" or \"background\"".into()),
        },
        "bgPaused" | "showAllModes" | "verboseStatus" | "winDictation" => flag(value),
        "bgPath" => {
            let s = value
                .as_str()
                .ok_or_else(|| "bgPath must be a string".to_string())?;
            let trimmed = s.trim();
            if trimmed.is_empty() {
                return Ok(json!(""));
            }
            if trimmed.contains('\0') {
                return Err("bgPath contains a NUL byte".into());
            }
            let path = Path::new(trimmed);
            if !path.is_absolute() {
                return Err("bgPath must be an absolute path".into());
            }
            let ext = path
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            match ext.as_str() {
                "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "svg" | "mp4" | "m4v"
                | "webm" | "mov" => Ok(json!(trimmed)),
                _ => Err("bgPath must be an image or video file".into()),
            }
        }
        "accentColor" | "textColor" | "composerColor" | "composerBorder" | "recoveryColor" => {
            text(value)
        }
        _ => Err(format!("unknown host look field: {key}")),
    }
}

/// Copies only host-owned fields from a patch into `target`. Returns how many fields were set.
fn merge_patch(target: &mut Map<String, Value>, patch: &Map<String, Value>) -> Result<usize, String> {
    let mut applied = 0usize;
    for (key, value) in patch {
        if !HOST_KEYS.contains(&key.as_str()) {
            continue;
        }
        target.insert(key.clone(), coerce(key, value)?);
        applied += 1;
    }
    Ok(applied)
}

fn write_atomic(path: &Path, text: &str) -> Result<(), LookError> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| LookError::Io(format!("could not create {}: {e}", parent.display())))?;
    }
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = path.with_file_name(format!(".{LOOK_FILE_NAME}.{}.{nonce}.tmp", std::process::id()));
    std::fs::write(&tmp, text)
        .map_err(|e| LookError::Io(format!("could not write {}: {e}", tmp.display())))?;
    let mut last_err = None;
    for _ in 0..8 {
        match std::fs::rename(&tmp, path) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last_err = Some(e);
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
        }
    }
    let _ = std::fs::remove_file(&tmp);
    // Never fall back to a direct write: truncating in place can leave a half-written look file
    // if the write fails midway, and the rename only fails while something holds the destination.
    Err(LookError::Io(format!(
        "could not replace {}: {}",
        path.display(),
        last_err.map(|e| e.to_string()).unwrap_or_default()
    )))
}

pub fn get() -> Result<Value, LookError> {
    let _guard = lock().lock().unwrap_or_else(|e| e.into_inner());
    let path = look_file();
    let (look, exists) = read_object(&path)?;
    Ok(json!({
        "ok": true,
        "path": path.to_string_lossy(),
        "exists": exists,
        "look": Value::Object(look),
    }))
}

pub fn set(body: &Value) -> Result<Value, LookError> {
    let Value::Object(patch) = body else {
        return Err(LookError::BadRequest("JSON object body required".into()));
    };
    let _guard = lock().lock().unwrap_or_else(|e| e.into_inner());
    let path = look_file();
    let (mut look, _) = read_object(&path)?;
    let applied = merge_patch(&mut look, patch).map_err(LookError::BadRequest)?;
    if applied == 0 {
        return Ok(json!({
            "ok": true,
            "path": path.to_string_lossy(),
            "look": Value::Object(look),
            "saved": false,
            "message": "no host look fields in the patch",
        }));
    }
    let text = serde_json::to_string_pretty(&Value::Object(look.clone()))
        .map_err(|e| LookError::Io(format!("could not encode look: {e}")))?;
    write_atomic(&path, &text)?;
    Ok(json!({
        "ok": true,
        "path": path.to_string_lossy(),
        "look": Value::Object(look),
        "saved": true,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn merge_keeps_unknown_keys_and_clamps() {
        let mut target = json!({ "bgOpacity": 7, "futureKey": { "keep": true } })
            .as_object()
            .unwrap()
            .clone();
        let patch = json!({
            "bgPath": "C:/pics/wall.gif",
            "bgOpacity": 140,
            "bgBlur": 3.6,
            "bgFit": "fit",
            "bgPaused": true,
            "modalW": 9999.0,
            "modalH": 100.0,
            "rainbowTarget": "background",
            "showAllModes": true,
            "uiFont": "Inter",
            "unknown": 1
        })
        .as_object()
        .unwrap()
        .clone();
        let applied = merge_patch(&mut target, &patch).unwrap();
        assert_eq!(applied, 9);
        assert_eq!(target["bgOpacity"], json!(100));
        assert_eq!(target["bgBlur"], json!(4));
        assert_eq!(target["modalW"], json!(1280.0));
        assert_eq!(target["modalH"], json!(320.0));
        assert_eq!(target["futureKey"], json!({ "keep": true }));
        assert!(target.get("uiFont").is_none());
        assert!(target.get("unknown").is_none());
    }

    #[test]
    fn invalid_values_fail_closed() {
        let mut target = Map::new();
        assert!(merge_patch(&mut target, json!({ "bgFit": "stretch" }).as_object().unwrap()).is_err());
        assert!(merge_patch(&mut target, json!({ "bgOpacity": "high" }).as_object().unwrap()).is_err());
        assert!(merge_patch(&mut target, json!({ "showAllModes": 1 }).as_object().unwrap()).is_err());
        assert!(merge_patch(&mut target, json!({ "bgPath": "relative.png" }).as_object().unwrap()).is_err());
        assert!(merge_patch(&mut target, json!({ "bgPath": "C:/pics/evil.exe" }).as_object().unwrap()).is_err());
        assert!(target.is_empty());
    }

    #[test]
    fn read_set_get_round_trip_preserves_unknowns() {
        let dir = std::env::temp_dir().join(format!("infinite-host-look-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join(LOOK_FILE_NAME);
        std::fs::write(&file, r#"{"bgPath":"old.png","keepMe":42}"#).unwrap();

        // Exercise the file helpers directly; env overrides are global and already covered by smoke tests.
        let (mut look, exists) = read_object(&file).unwrap();
        assert!(exists);
        let applied = merge_patch(&mut look, json!({ "bgPath": "C:/pics/new.gif", "bgOpacity": 7 }).as_object().unwrap()).unwrap();
        assert_eq!(applied, 2);
        let text = serde_json::to_string_pretty(&Value::Object(look.clone())).unwrap();
        write_atomic(&file, &text).unwrap();
        let (again, exists) = read_object(&file).unwrap();
        assert!(exists);
        assert_eq!(again["bgPath"], json!("C:/pics/new.gif"));
        assert_eq!(again["bgOpacity"], json!(7));
        assert_eq!(again["keepMe"], json!(42));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
