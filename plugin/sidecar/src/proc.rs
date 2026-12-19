//! Shared process helpers: locate a binary on PATH, clear a port only when the process listening
//! on it is one of ours, and tail a log file for error messages.

use std::path::PathBuf;
use std::process::Command;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Resolve a bare executable name from PATH. Windows also tries the `.exe` suffix.
pub fn on_path(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    let names: Vec<String> = if cfg!(windows) && !name.to_ascii_lowercase().ends_with(".exe") {
        vec![format!("{name}.exe"), name.to_string()]
    } else {
        vec![name.to_string()]
    };
    for dir in std::env::split_paths(&path) {
        for candidate in &names {
            let p = dir.join(candidate);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

/// Image name (lower case) of the process with this PID, from `tasklist`. Windows only.
#[cfg(windows)]
fn process_image(pid: &str) -> Option<String> {
    let filter = format!("PID eq {pid}");
    let mut cmd = Command::new("tasklist");
    cmd.args(["/FI", filter.as_str(), "/FO", "CSV", "/NH"]);
    cmd.creation_flags(CREATE_NO_WINDOW);
    let out = cmd.output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    let first = text.lines().next()?.trim().trim_start_matches('"').to_string();
    let name = first.split('"').next()?.to_ascii_lowercase();
    if name.is_empty() {
        None
    } else {
        Some(name)
    }
}

/// Frees `port` by killing the process listening on it, but only when its image name contains one
/// of `names` (`tor`, `wireproxy`). Whatever else holds the port is somebody else's program and is
/// left alone; the caller then fails to bind and says so instead of killing it.
pub fn kill_lingering(port: u16, names: &[&str]) {
    #[cfg(windows)]
    {
        let mut cmd = Command::new("netstat");
        cmd.args(["-ano", "-p", "tcp"]);
        cmd.creation_flags(CREATE_NO_WINDOW);
        if let Ok(out) = cmd.output() {
            let needle = format!("127.0.0.1:{port}");
            let wildcard = format!("0.0.0.0:{port}");
            let mut killed = Vec::new();
            for line in String::from_utf8_lossy(&out.stdout).lines() {
                if !line.contains("LISTENING") {
                    continue;
                }
                if !line.contains(&needle) && !line.contains(&wildcard) {
                    continue;
                }
                let Some(pid) = line.split_whitespace().last() else {
                    continue;
                };
                if pid == "0" || killed.iter().any(|p: &String| p == pid) {
                    continue;
                }
                if process_image(pid).is_some_and(|image| names.iter().any(|n| image.contains(n))) {
                    killed.push(pid.to_string());
                    let mut k = Command::new("taskkill");
                    k.args(["/PID", pid, "/F", "/T"]);
                    k.creation_flags(CREATE_NO_WINDOW);
                    let _ = k.output();
                }
            }
        }
    }
    #[cfg(not(windows))]
    {
        if let Ok(out) = Command::new("lsof")
            .args(["-ti", &format!("tcp:{port}"), "-sTCP:LISTEN"])
            .output()
        {
            for pid in String::from_utf8_lossy(&out.stdout).split_whitespace() {
                let image = Command::new("ps")
                    .args(["-p", pid, "-o", "comm="])
                    .output()
                    .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_ascii_lowercase())
                    .unwrap_or_default();
                if !image.is_empty() && names.iter().any(|n| image.contains(n)) {
                    let _ = Command::new("kill").args(["-9", pid]).output();
                }
            }
        }
    }
}

/// Last `count` non-empty lines of a log, for one-line error messages.
pub fn tail(path: &std::path::Path, count: usize) -> String {
    let Ok(text) = std::fs::read_to_string(path) else {
        return String::new();
    };
    let lines: Vec<&str> = text.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    let start = lines.len().saturating_sub(count);
    lines[start..].join(" / ")
}
