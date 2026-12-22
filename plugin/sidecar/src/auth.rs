//! Bearer auth for the loopback control API. The token lives beside state.json and is readable
//! only by the user. Native clients read that file; the Desktop GUI asks the server plugin for it
//! over RPC, because a Psychoscript GUI half has no filesystem access.

use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::Path;
use std::time::Duration;

pub const TOKEN_FILE: &str = "control.token";
const TOKEN_BYTES: usize = 32;
const TOKEN_HEX_LEN: usize = TOKEN_BYTES * 2;

#[derive(Clone)]
pub struct ControlToken {
    value: String,
}

impl ControlToken {
    pub fn load_or_create(dir: &Path) -> io::Result<Self> {
        let path = dir.join(TOKEN_FILE);
        if let Some(value) = read_valid(&path) {
            return Ok(Self { value });
        }
        fs::create_dir_all(dir)?;
        match create_token_file(&path) {
            Ok(value) => Ok(Self { value }),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                // Another sidecar may be writing the file right now; only the port owner survives,
                // so both must agree on the token it created.
                for _ in 0..50 {
                    if let Some(value) = read_valid(&path) {
                        return Ok(Self { value });
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
                Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("control token {} is unreadable or malformed", path.display()),
                ))
            }
            Err(error) => Err(error),
        }
    }

    pub fn matches(&self, candidate: &str) -> bool {
        constant_time_eq(self.value.as_bytes(), candidate.as_bytes())
    }

    /// `header` is the raw `Authorization` value; `None` when the request carried no such header.
    pub fn authorized(&self, header: Option<&str>) -> bool {
        bearer_token(header).is_some_and(|candidate| self.matches(candidate))
    }
}

fn read_valid(path: &Path) -> Option<String> {
    let text = fs::read_to_string(path).ok()?;
    let token = text.trim();
    valid_token(token).then(|| token.to_owned())
}

fn valid_token(token: &str) -> bool {
    token.len() == TOKEN_HEX_LEN && token.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn create_token_file(path: &Path) -> io::Result<String> {
    let mut bytes = [0u8; TOKEN_BYTES];
    getrandom::fill(&mut bytes).map_err(|error| io::Error::other(error.to_string()))?;
    let value: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    if let Err(error) = file
        .write_all(format!("{value}\n").as_bytes())
        .and_then(|_| file.sync_all())
    {
        drop(file);
        let _ = fs::remove_file(path);
        return Err(error);
    }
    Ok(value)
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b) {
        diff |= x ^ y;
    }
    diff == 0
}

fn bearer_token(header: Option<&str>) -> Option<&str> {
    let (scheme, token) = header?.trim().split_once(' ')?;
    let token = token.trim();
    (scheme.eq_ignore_ascii_case("bearer") && !token.is_empty()).then_some(token)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "infinite-auth-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn creates_a_private_token_and_reuses_it() {
        let dir = temp_dir("reuse");
        let first = ControlToken::load_or_create(&dir).unwrap();
        assert!(valid_token(&first.value));
        let token_file = dir.join(TOKEN_FILE);
        assert_eq!(fs::read_to_string(&token_file).unwrap().trim(), first.value);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&token_file).unwrap().permissions().mode() & 0o777, 0o600);
        }
        let second = ControlToken::load_or_create(&dir).unwrap();
        assert_eq!(second.value, first.value);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_missing_wrong_and_malformed_credentials() {
        let dir = temp_dir("reject");
        let token = ControlToken::load_or_create(&dir).unwrap();
        assert!(token.authorized(Some(&format!("Bearer {}", token.value))));
        assert!(token.authorized(Some(&format!("bearer   {}", token.value))));
        assert!(!token.authorized(None));
        assert!(!token.authorized(Some(&format!("Basic {}", token.value))));
        assert!(!token.authorized(Some(&format!("Bearer {}0", token.value))));
        assert!(!token.authorized(Some("Bearer")));
        assert!(!token.authorized(Some("")));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn refuses_to_use_a_corrupt_token_file() {
        let dir = temp_dir("corrupt");
        fs::write(dir.join(TOKEN_FILE), "not-a-token").unwrap();
        let error = ControlToken::load_or_create(&dir).err().unwrap();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn token_comparison_is_exact() {
        assert!(constant_time_eq(b"abc", b"abc"));
        assert!(!constant_time_eq(b"abc", b"abd"));
        assert!(!constant_time_eq(b"abc", b"ab"));
    }
}
