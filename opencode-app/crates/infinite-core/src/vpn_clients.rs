//! The Rust port of `vpn-clients.ts`.

#![forbid(unsafe_code)]

use crate::engine::pinned;
use crate::js_shim as js;
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::Command;

const MULLVAD_DEFAULT: [&str; 8] = ["se", "de", "nl", "ch", "no", "fi", "ro", "at"];

fn client_exes(client: &str) -> &'static [&'static str] {
    if cfg!(target_os = "windows") {
        match client {
            "MULLVAD" => &[r"C:\Program Files\Mullvad VPN\resources\mullvad.exe"],
            "WINDSCRIBE" => &[r"C:\Program Files\Windscribe\windscribe-cli.exe"],
            _ => &[],
        }
    } else if cfg!(target_os = "macos") {
        match client {
            "MULLVAD" => &[
                "/Applications/Mullvad VPN.app/Contents/Resources/mullvad",
                "/usr/local/bin/mullvad",
                "mullvad",
            ],
            "WINDSCRIBE" => &[
                "/Applications/Windscribe.app/Contents/MacOS/windscribe-cli",
                "/usr/local/bin/windscribe-cli",
                "windscribe-cli",
            ],
            _ => &[],
        }
    } else {
        match client {
            "MULLVAD" => &["/usr/bin/mullvad", "/usr/local/bin/mullvad", "mullvad"],
            "WINDSCRIBE" => &[
                "/usr/bin/windscribe-cli",
                "/usr/local/bin/windscribe-cli",
                "windscribe-cli",
            ],
            _ => &[],
        }
    }
}

fn name_of(client: &str) -> Option<&'static str> {
    match client {
        "MULLVAD" => Some("Mullvad"),
        "WINDSCRIBE" => Some("Windscribe"),
        _ => None,
    }
}

fn command_path(client: &str) -> Result<String, String> {
    let candidates = client_exes(client);
    if candidates.is_empty() {
        return Err(format!("TypeError: unknown client {client}"));
    }
    Ok(candidates
        .iter()
        .find(|p| Path::new(p).exists())
        .or_else(|| candidates.last())
        .copied()
        .unwrap_or_default()
        .to_string())
}

fn run_cli(exe: &str, args: &[&str]) -> (bool, String) {
    let mut cmd = Command::new(exe);
    cmd.args(args);
    #[cfg(target_os = "windows")]
    cmd.creation_flags(0x0800_0000);
    match cmd.output() {
        Ok(o) => (
            o.status.success(),
            format!(
                "{}{}",
                String::from_utf8_lossy(&o.stdout),
                String::from_utf8_lossy(&o.stderr)
            ),
        ),
        Err(_) => (false, String::new()),
    }
}

/// Port of `clientName` (`vpn-clients.ts:50`).
pub fn client_name(client: String) -> Result<serde_json::Value, String> {
    Ok(name_of(&client)
        .map(|s| serde_json::Value::String(s.to_string()))
        .unwrap_or_else(js::undefined))
}

/// Port of `installed` (`vpn-clients.ts:52`).
pub async fn installed(client: String) -> Result<serde_json::Value, String> {
    Ok(serde_json::Value::Bool(
        std::fs::metadata(command_path(&client)?).is_ok(),
    ))
}

/// Is the client connected right now? `mullvad status` prints "Connected" while up and
/// "Disconnected" otherwise; `windscribe-cli status` prints "Connect state: Connected".
/// Any other answer (binary missing, daemon down) means "not ours to stop", so a VPN the person
/// runs on their own is never disconnected by a switch to None.
pub fn is_connected(client: &str) -> bool {
    let Ok(exe) = command_path(client) else {
        return false;
    };
    if std::fs::metadata(&exe).is_err() {
        return false;
    }
    let (_, out) = run_cli(&exe, &["status"]);
    let text = out.to_ascii_lowercase();
    // "disconnected" contains "connected"; drop it before looking for the state word.
    text.replace("disconnected", "").contains("connected")
}

/// Port of `pickLocation` (`vpn-clients.ts:60`).
pub fn pick_location(
    client: String,
    locations: Vec<String>,
    current: Option<String>,
) -> Result<Option<String>, String> {
    let pool: Vec<String> = if !locations.is_empty() {
        locations
    } else if client == "MULLVAD" {
        MULLVAD_DEFAULT.iter().map(|s| (*s).to_string()).collect()
    } else {
        Vec::new()
    };
    let others: Vec<String> = pool
        .iter()
        .filter(|i| current.as_ref() != Some(*i))
        .cloned()
        .collect();
    let list = if others.is_empty() { &pool } else { &others };
    if list.is_empty() {
        return Ok(None);
    }
    let idx = (pinned::random() * (list.len() as f64)).floor() as usize;
    Ok(Some(list[idx.min(list.len() - 1)].clone()))
}

/// Port of `connectClient` (`vpn-clients.ts:67`).
pub async fn connect_client(
    client: String,
    location: Option<String>,
) -> Result<serde_json::Value, String> {
    let name = name_of(&client).ok_or_else(|| format!("TypeError: unknown client {client}"))?;
    let exe = command_path(&client)?;
    if std::fs::metadata(&exe).is_err() {
        return Ok(
            serde_json::json!({ "ok": false, "message": format!("{name} is not installed.") }),
        );
    }
    let loc = location.as_deref().filter(|s| !s.is_empty());
    let (ok, out, connected_msg, fail_prefix) = if client == "MULLVAD" {
        if let Some(l) = loc {
            let (set_ok, set_out) = run_cli(&exe, &["relay", "set", "location", l]);
            if !set_ok {
                let d = set_out.trim();
                return Ok(serde_json::json!({
                    "ok": false,
                    "message": format!("Mullvad refused {l}: {}", if d.is_empty() { "unknown error" } else { d })
                }));
            }
        }
        let (ok, out) = run_cli(&exe, &["connect", "--wait"]);
        let suffix = loc.map(|l| format!(" ({l})")).unwrap_or_default();
        (
            ok,
            out,
            format!("Mullvad connected{suffix}"),
            "Mullvad did not connect",
        )
    } else {
        let target = loc.unwrap_or("best");
        let (ok, out) = run_cli(&exe, &["connect", target]);
        (
            ok,
            out,
            format!("Windscribe connected ({target})"),
            "Windscribe did not connect",
        )
    };
    if ok {
        Ok(serde_json::json!({ "ok": true, "message": connected_msg }))
    } else {
        let d = out.trim();
        Ok(serde_json::json!({
            "ok": false,
            "message": format!("{fail_prefix}: {}", if d.is_empty() { "unknown error" } else { d })
        }))
    }
}

/// Port of `disconnectClient` (`vpn-clients.ts:87`).
pub async fn disconnect_client(client: String) -> Result<serde_json::Value, String> {
    let name = name_of(&client).ok_or_else(|| format!("TypeError: unknown client {client}"))?;
    let exe = command_path(&client)?;
    if std::fs::metadata(&exe).is_err() {
        return Ok(
            serde_json::json!({ "ok": true, "message": format!("{name} is not installed; nothing to disconnect.") }),
        );
    }
    let (ok, _) = run_cli(&exe, &["disconnect"]);
    let msg = if ok {
        format!("{name} disconnected.")
    } else {
        format!("{name} did not disconnect.")
    };
    Ok(serde_json::json!({ "ok": ok, "message": msg }))
}

#[cfg(test)]
mod tests {
    use super::{client_name, pick_location};

    #[test]
    fn picks_distinct_location_and_names() {
        assert_eq!(client_name("MULLVAD".into()).unwrap(), "Mullvad");
        assert_eq!(
            pick_location(
                "MULLVAD".into(),
                vec!["se".into(), "de".into()],
                Some("se".into())
            )
            .unwrap()
            .as_deref(),
            Some("de")
        );
        assert_eq!(
            pick_location("WINDSCRIBE".into(), vec![], None).unwrap(),
            None
        );
    }
}
