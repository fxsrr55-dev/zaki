//! Control API for the OpenCode Infinite plugin, backed by the full `infinite-core` engine.
//!
//! The plugin's TypeScript/JS surfaces own the UI; this binary owns the route, the tunnels and the
//! forward-proxy gate. It speaks loopback HTTP on 127.0.0.1:18130 and the gate listens on
//! 127.0.0.1:18120 (started by `infinite-core` itself).
//!
//! Compatibility routes used by the existing plugin surfaces:
//!   GET  /status              mode, active route, exit ip, proxy, burn count, tool flags
//!   POST /rotate?attempts=N   rotate until a clean exit answers
//!   POST /mode?mode=...       AUTO | WARP | TOR | PROXY | SOCKS | MULLVAD | WINDSCRIBE |
//!                             PSIPHON | LANTERN | URNETWORK | NONE (DIRECT alias)
//!   POST /clear-burned        forget spent exits
//!   POST /stop                shut helper processes and the sidecar down
//!
//! Engine routes that the full UI calls:
//!   GET  /options, POST /options           read/write the saved settings
//!   GET  /env                              service environment (proxy + config content)
//!   POST /check-ip                         live exit address check
//!   GET  /diagnostics                      recent status + WARP/Tor log tails
//!   POST /prepare, POST /cancel            boot-time tunnel start, cancel a running rotation
//!   POST /stop-forever                     stop continuous rotation and turn the option off
//!   POST /proxy/fetch-list                 fetch a remote proxy list URL
//!   POST /tokens/record                    record live session token usage against active IP
//!   POST /dictate                          trigger Windows voice typing (Win+H)
//!   POST /request-limit-recovery           hand a free-limit session to the watch loop
//!   POST /auto-route?on=1|0, POST /auto-connect
//!   POST /force-unlock, GET /lock-holder
//!   GET  /providers, POST /providers/{ensure,save,deepai-login}
//!   GET  /agents-md, POST /agents-md/{enabled,content,reset,preset,preset/delete}
//!   GET  /look, POST /look                read/write the Rune host look (wallpaper + colors)
//!
//! Every route needs `Authorization: Bearer <token>`; the token is `control.token` in the plugin's
//! state directory, created on first start with 32 random bytes. The server plugin reads the file
//! and hands it to the desktop GUI over RPC, because a Psychoscript GUI half has no filesystem.

mod auth;
mod engine_http;
mod host_look;

use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Semaphore;
use tokio::time::{timeout, timeout_at, Instant};

pub const CONTROL_PORT: u16 = 18130;
const MAX_CONNECTIONS: usize = 64;
const READ_DEADLINE: Duration = Duration::from_secs(10);
const WRITE_DEADLINE: Duration = Duration::from_secs(10);
const MAX_HEAD_BYTES: usize = 64 * 1024;
const MAX_BODY_BYTES: usize = 4 * 1024 * 1024;
const MAX_WALLPAPER_BYTES: u64 = 64 * 1024 * 1024;
const MAX_WALLPAPER_DATA_BYTES: u64 = 11 * 1024 * 1024;

#[tokio::main]
async fn main() {
    // The gate and the checks own routing. Proxy variables from the shell or from WARP would
    // silently send every check out the same exit and make every candidate look alive.
    // SAFETY: called before any thread is spawned, so no other thread reads the environment.
    unsafe {
        for key in [
            "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy",
        ] {
            std::env::remove_var(key);
        }
    }

    engine_http::host_paths_from_env();
    sync_sidecar_from_service_json();
    infinite_core::agents_md::start_refresh();

    // Clean any leftover probe sessions once the host URL is wired.
    tokio::spawn(async {
        let _ = infinite_core::engine::cleanup_probe_sessions().await;
    });

    // Ensure DeepAI/OmniRoute provider settings and boot the saved route without blocking control.
    tokio::spawn(async {
        let _ = infinite_core::providers::ensure_providers().await;
        if let Err(err) = infinite_core::engine::prepare_mode().await {
            eprintln!("prepare_mode: {err}");
        }
    });

    // Keep the token readout current from opencode.db when no SSE feed is wired.
    tokio::spawn(async {
        loop {
            tokio::time::sleep(Duration::from_secs(15)).await;
            let _ = tokio::task::spawn_blocking(engine_http::refresh_token_stats).await;
        }
    });

    let port = std::env::var("INFINITE_CONTROL_PORT")
        .ok()
        .and_then(|v| v.trim().parse::<u16>().ok())
        .filter(|p| *p != 0)
        .unwrap_or(CONTROL_PORT);
    let listener = match TcpListener::bind(("127.0.0.1", port)).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("control bind 127.0.0.1:{port}: {e}");
            std::process::exit(1);
        }
    };

    println!(
        "infinite-sidecar up: control http://127.0.0.1:{port} gate http://127.0.0.1:18120"
    );

    let state = Arc::new(engine_http::State::new());
    // No token, no control API: a sidecar that cannot tell its owner from any other process on
    // the machine must not answer at all.
    let token = match auth::ControlToken::load_or_create(&infinite_core::host::state_dir()) {
        Ok(token) => Arc::new(token),
        Err(error) => {
            eprintln!("control token: {error}");
            std::process::exit(1);
        }
    };

    // Full fork watch loop: SSE `/api/event` free-limit detection + token counting, and the 15 s
    // connection watchdog. `request_limit_recovery` hands limit events to it instead of rotating
    // twice from the plugin. The sidecar is the engine here, so a "restart" is a no-op.
    let status_slot = state.status_slot();
    infinite_core::watch::set_limit_recovery_hook(Arc::new(|result| {
        engine_http::record_watch_rotation(result);
    }));
    infinite_core::watch::start_background_watch(
        Arc::new(host_endpoint),
        Arc::new(|| {}),
        Arc::new(move |ev| {
            if let Ok(mut g) = status_slot.lock() {
                *g = Some(ev);
            }
        }),
    );

    let semaphore = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    loop {
        let (sock, _) = match listener.accept().await {
            Ok(x) => x,
            Err(e) => {
                eprintln!("control accept: {e}");
                tokio::time::sleep(Duration::from_millis(100)).await;
                continue;
            }
        };
        let permit = match semaphore.clone().acquire_owned().await {
            Ok(p) => p,
            Err(_) => break,
        };
        let state = state.clone();
        let token = token.clone();
        tokio::spawn(async move {
            let _permit = permit;
            let _ = handle(sock, state, token).await;
        });
    }
}

fn service_json_path() -> PathBuf {
    host_look::env_nonempty("XDG_STATE_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| infinite_core::host::home_dir().join(".local").join("state"))
        .join("opencode")
        .join("service.json")
}

fn read_service_endpoint() -> Option<(String, Option<String>)> {
    let raw = std::fs::read_to_string(service_json_path()).ok()?;
    let val = serde_json::from_str::<Value>(&raw).ok()?;
    let url = val["url"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.trim_end_matches('/').to_string())?;
    let password = val["password"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    Some((url, password))
}

/// Host endpoint the watch loop talks to: env overrides for lab runs, otherwise `service.json`
/// re-read on every call so a restarted host with a new port/password is picked up.
fn host_endpoint() -> Option<(String, Option<String>)> {
    let url = std::env::var("INFINITE_HOST_URL")
        .ok()
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty());
    if let Some(url) = url {
        let password = std::env::var("INFINITE_HOST_PASSWORD")
            .ok()
            .filter(|s| !s.is_empty());
        return Some((url, password));
    }
    read_service_endpoint()
}

fn sync_sidecar_from_service_json() {
    if let Some((url, password)) = host_endpoint() {
        let _ = infinite_core::engine::set_sidecar(Some(url), password);
    }
}

struct Request {
    method: String,
    path: String,
    query: String,
    body: Value,
    host: String,
    origin: Option<String>,
    authorization: Option<String>,
}

fn host_is_loopback(host: &str) -> bool {
    let h = host.trim();
    if h.is_empty() {
        return false;
    }
    let name = match h.strip_prefix('[') {
        Some(rest) => rest.split(']').next().unwrap_or(""),
        None => h.split(':').next().unwrap_or(""),
    };
    matches!(
        name.to_ascii_lowercase().as_str(),
        "127.0.0.1" | "localhost" | "::1"
    )
}

fn ext_mime(ext: &str, allow_video: bool, allow_svg: bool) -> Option<&'static str> {
    match ext {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "bmp" => Some("image/bmp"),
        "svg" if allow_svg => Some("image/svg+xml"),
        "mp4" | "m4v" if allow_video => Some("video/mp4"),
        "webm" if allow_video => Some("video/webm"),
        "mov" if allow_video => Some("video/quicktime"),
        _ => None,
    }
}

/// Resolves a wallpaper path from the host look file. Only regular, absolute image/video files
/// with an allowed extension are served, so a tampered look file cannot turn the control API
/// into a file-read endpoint.
fn resolve_wallpaper(
    raw: &str,
    allow_video: bool,
    allow_svg: bool,
    max_bytes: u64,
    messages: WallpaperErrors,
) -> Result<(Vec<u8>, &'static str), (u16, &'static str)> {
    let path = Path::new(raw.trim());
    if !path.is_absolute() {
        return Err(messages.unavailable);
    }
    // Canonicalize first so the extension check applies to the real target, not a symlink name.
    let canonical = std::fs::canonicalize(path).map_err(|_| messages.unavailable)?;
    let ext = canonical
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let mime = ext_mime(&ext, allow_video, allow_svg).ok_or(messages.bad_extension)?;
    let meta = std::fs::metadata(&canonical).map_err(|_| messages.unavailable)?;
    if !meta.is_file() {
        return Err(messages.unavailable);
    }
    if meta.len() > max_bytes {
        return Err(messages.too_large);
    }
    let bytes = std::fs::read(&canonical).map_err(|_| messages.read_failed)?;
    Ok((bytes, mime))
}

#[derive(Clone, Copy)]
struct WallpaperErrors {
    bad_extension: (u16, &'static str),
    unavailable: (u16, &'static str),
    too_large: (u16, &'static str),
    read_failed: (u16, &'static str),
}

async fn handle(
    mut sock: TcpStream,
    state: Arc<engine_http::State>,
    token: Arc<auth::ControlToken>,
) -> std::io::Result<()> {
    let req = match read_request(&mut sock).await {
        Ok(r) => r,
        Err((0, _)) => return Ok(()),
        Err((status, message)) => {
            let _ = respond(&mut sock, status, &json!({ "ok": false, "message": message })).await;
            return Ok(());
        }
    };
    // Browser pages always attach Origin to cross-origin requests; refusing them and requiring a
    // loopback Host blocks drive-by pages and DNS rebinding from reaching the control API.
    if req.origin.is_some() {
        respond(
            &mut sock,
            403,
            &json!({ "ok": false, "message": "browser origins are not allowed" }),
        )
        .await?;
        return Ok(());
    }
    if !host_is_loopback(&req.host) {
        respond(&mut sock, 403, &json!({ "ok": false, "message": "invalid host" })).await?;
        return Ok(());
    }
    // The token is the only thing that separates this API from every other process on the machine,
    // so it is checked before the router sees the request. Nothing is unauthenticated, OPTIONS
    // included: a browser never gets here, and the desktop host sends the header on every call.
    if !token.authorized(req.authorization.as_deref()) {
        respond(
            &mut sock,
            401,
            &json!({ "ok": false, "message": "control token required" }),
        )
        .await?;
        return Ok(());
    }
    if req.method == "OPTIONS" {
        respond(&mut sock, 204, &Value::Null).await?;
        return Ok(());
    }

    if req.method == "GET" && req.path == "/look/wallpaper" {
        let look = host_look::get().ok().unwrap_or(Value::Null);
        let raw_path = look["look"]["bgPath"].as_str().unwrap_or("").trim().to_string();
        if raw_path.is_empty() {
            respond(&mut sock, 404, &json!({ "ok": false, "message": "no wallpaper set" })).await?;
            return Ok(());
        }
        let errors = WallpaperErrors {
            bad_extension: (404, "wallpaper file unavailable"),
            unavailable: (404, "wallpaper file unavailable"),
            too_large: (404, "wallpaper file unavailable"),
            read_failed: (404, "could not read wallpaper"),
        };
        let loaded = tokio::task::spawn_blocking(move || {
            resolve_wallpaper(&raw_path, true, true, MAX_WALLPAPER_BYTES, errors)
        })
        .await;
        match loaded {
            Ok(Ok((bytes, mime))) => respond_bytes(&mut sock, 200, mime, &bytes).await?,
            Ok(Err((status, message))) => {
                respond(&mut sock, status, &json!({ "ok": false, "message": message })).await?
            }
            Err(_) => {
                respond(
                    &mut sock,
                    500,
                    &json!({ "ok": false, "message": "wallpaper read task failed" }),
                )
                .await?
            }
        }
        return Ok(());
    }

    if req.method == "GET" && req.path == "/look/wallpaper-data" {
        let look = host_look::get().ok().unwrap_or(Value::Null);
        let raw_path = look["look"]["bgPath"].as_str().unwrap_or("").trim().to_string();
        if raw_path.is_empty() {
            respond(&mut sock, 404, &json!({ "ok": false, "message": "No wallpaper set." })).await?;
            return Ok(());
        }
        let errors = WallpaperErrors {
            bad_extension: (400, "Use a PNG, JPG, GIF, WebP, BMP, or SVG image file."),
            unavailable: (404, "Wallpaper file not found."),
            too_large: (400, "Wallpaper file exceeds 11 MiB limit for plugin display."),
            read_failed: (404, "Could not read wallpaper file."),
        };
        let raw_for_task = raw_path.clone();
        let loaded = tokio::task::spawn_blocking(move || {
            resolve_wallpaper(&raw_for_task, false, true, MAX_WALLPAPER_DATA_BYTES, errors)
        })
        .await;
        match loaded {
            Ok(Ok((bytes, mime))) => {
                let b64 = encode_base64(&bytes);
                let data_url = format!("data:{mime};base64,{b64}");
                respond(
                    &mut sock,
                    200,
                    &json!({
                        "ok": true,
                        "path": raw_path,
                        "mime": mime,
                        "bytes": bytes.len(),
                        "dataUrl": data_url
                    }),
                )
                .await?
            }
            Ok(Err((status, message))) => {
                respond(&mut sock, status, &json!({ "ok": false, "message": message })).await?
            }
            Err(_) => {
                respond(
                    &mut sock,
                    500,
                    &json!({ "ok": false, "message": "wallpaper read task failed" }),
                )
                .await?
            }
        }
        return Ok(());
    }

    if req.method == "POST" && req.path == "/stop" {
        respond(&mut sock, 200, &json!({ "ok": true, "message": "stopping" })).await?;
        let _ = infinite_core::engine::shutdown_children();
        infinite_core::engine::restore_warp_client_mode().await;
        let _ = infinite_core::engine::cut_to_none().await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        std::process::exit(0);
    }

    let (status, result) =
        engine_http::dispatch(&req.method, &req.path, &req.query, &req.body, &state).await;
    respond(&mut sock, status, &result).await
}

async fn read_request(sock: &mut TcpStream) -> Result<Request, (u16, &'static str)> {
    let deadline = Instant::now() + READ_DEADLINE;
    let mut buf: Vec<u8> = Vec::with_capacity(8192);
    let mut chunk = [0u8; 8192];
    let (head_end, sep_len);
    loop {
        let n = match timeout_at(deadline, sock.read(&mut chunk)).await {
            Ok(Ok(n)) if n > 0 => n,
            Ok(Ok(_)) | Ok(Err(_)) => return Err((0, "")),
            Err(_) => return Err((408, "request timed out")),
        };
        buf.extend_from_slice(&chunk[..n]);
        if let Some(found) = find_head_end(&buf) {
            // A read can carry the terminator past the cap; reject on the actual header span
            // rather than on the read size that happened to contain it.
            if found.0 + found.1 > MAX_HEAD_BYTES {
                return Err((431, "request headers too large"));
            }
            (head_end, sep_len) = found;
            break;
        }
        if buf.len() > MAX_HEAD_BYTES {
            return Err((431, "request headers too large"));
        }
    }
    let head = String::from_utf8_lossy(&buf[..head_end]).into_owned();
    let mut lines = head.lines();
    let first = lines.next().unwrap_or("");
    let mut parts = first.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let target = parts.next().unwrap_or("");
    if method.is_empty() || !target.starts_with('/') {
        return Err((400, "bad request line"));
    }
    let (path, query) = match target.split_once('?') {
        Some((p, q)) => (p.to_string(), q.to_string()),
        None => (target.to_string(), String::new()),
    };

    let mut content_length: Option<usize> = None;
    let mut chunked = false;
    let mut host = String::new();
    let mut origin: Option<String> = None;
    let mut authorization: Option<String> = None;
    for line in lines {
        let Some((k, v)) = line.split_once(':') else {
            continue;
        };
        let key = k.trim().to_ascii_lowercase();
        let value = v.trim();
        match key.as_str() {
            "content-length" => {
                let parsed = value
                    .parse::<usize>()
                    .map_err(|_| (400, "invalid Content-Length"))?;
                if let Some(previous) = content_length {
                    if previous != parsed {
                        return Err((400, "conflicting Content-Length headers"));
                    }
                }
                content_length = Some(parsed);
            }
            // The desktop host's HTTP client sends no-body POSTs as `Transfer-Encoding: chunked`
            // with a lone terminating chunk, so accept chunked framing instead of rejecting it.
            "transfer-encoding" => {
                let mut codings = value.split(',').map(str::trim).filter(|s| !s.is_empty());
                match (codings.next(), codings.next()) {
                    (Some(c), None) if c.eq_ignore_ascii_case("identity") => {}
                    (Some(c), None) if c.eq_ignore_ascii_case("chunked") && !chunked => {
                        chunked = true
                    }
                    _ => return Err((400, "Transfer-Encoding is not supported")),
                }
            }
            "host" => host = value.to_string(),
            "origin" => origin = Some(value.to_string()),
            "authorization" => authorization = Some(value.to_string()),
            _ => {}
        }
    }
    // Both framings at once is a classic smuggling ambiguity; reject rather than pick a winner.
    if chunked && content_length.is_some() {
        return Err((400, "Transfer-Encoding and Content-Length cannot be combined"));
    }
    let content_length = content_length.unwrap_or(0);
    if content_length > MAX_BODY_BYTES {
        return Err((413, "request body too large"));
    }

    let tail = &buf[head_end + sep_len..];
    let body_bytes = if chunked {
        read_chunked_body(sock, tail, deadline).await?
    } else {
        let mut body_bytes = tail.to_vec();
        while body_bytes.len() < content_length {
            let want = (content_length - body_bytes.len()).min(chunk.len());
            let n = match timeout_at(deadline, sock.read(&mut chunk[..want])).await {
                Ok(Ok(n)) if n > 0 => n,
                Ok(Ok(_)) => return Err((400, "request body truncated")),
                Ok(Err(_)) => return Err((400, "request body read failed")),
                Err(_) => return Err((408, "request timed out")),
            };
            body_bytes.extend_from_slice(&chunk[..n]);
        }
        body_bytes.truncate(content_length);
        body_bytes
    };
    let body = if body_bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&body_bytes).map_err(|_| (400, "invalid JSON body"))?
    };

    Ok(Request {
        method,
        path,
        query,
        body,
        host,
        origin,
        authorization,
    })
}

fn find_crlf(buf: &[u8], from: usize) -> Option<usize> {
    if from + 1 >= buf.len() {
        return None;
    }
    buf[from..]
        .windows(2)
        .position(|w| w == b"\r\n")
        .map(|i| from + i)
}

async fn read_more_chunk(
    sock: &mut TcpStream,
    wire: &mut Vec<u8>,
    chunk: &mut [u8],
    deadline: Instant,
) -> Result<(), (u16, &'static str)> {
    let n = match timeout_at(deadline, sock.read(chunk)).await {
        Ok(Ok(n)) if n > 0 => n,
        Ok(Ok(_)) => return Err((400, "request body truncated")),
        Ok(Err(_)) => return Err((400, "request body read failed")),
        Err(_) => return Err((408, "request timed out")),
    };
    wire.extend_from_slice(&chunk[..n]);
    Ok(())
}

async fn read_chunked_body(
    sock: &mut TcpStream,
    initial: &[u8],
    deadline: Instant,
) -> Result<Vec<u8>, (u16, &'static str)> {
    // MAX_BODY_BYTES gates the decoded output only. The raw wire buffer is compacted as
    // framing is consumed, so per-chunk size lines and CRLFs never count against the body cap
    // and memory stays bounded by one in-flight chunk plus the decoded body.
    let mut wire: Vec<u8> = initial.to_vec();
    let mut pos = 0usize;
    let mut out: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        // Drop consumed framing once it is worth the memmove; keeps one-byte chunks amortized O(n).
        if pos >= 64 * 1024 {
            wire.drain(..pos);
            pos = 0;
        }
        let line_end = loop {
            if let Some(end) = find_crlf(&wire, pos) {
                break end;
            }
            if wire.len() - pos > 64 {
                return Err((400, "invalid chunk header"));
            }
            read_more_chunk(sock, &mut wire, &mut chunk, deadline).await?;
        };
        let size_text = std::str::from_utf8(&wire[pos..line_end])
            .map_err(|_| (400, "invalid chunk size"))?;
        let size_text = size_text.split(';').next().unwrap_or("").trim();
        if size_text.is_empty() || !size_text.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err((400, "invalid chunk size"));
        }
        let size =
            usize::from_str_radix(size_text, 16).map_err(|_| (400, "invalid chunk size"))?;
        let data_start = line_end + 2;
        if size == 0 {
            // Trailer section ends with an empty line; trailers are ignored, not parsed.
            let mut cursor = data_start;
            loop {
                while wire.len() < cursor + 2 {
                    read_more_chunk(sock, &mut wire, &mut chunk, deadline).await?;
                }
                if wire[cursor] == b'\r' && wire[cursor + 1] == b'\n' {
                    return Ok(out);
                }
                if cursor - data_start > MAX_HEAD_BYTES {
                    return Err((431, "request trailers too large"));
                }
                match find_crlf(&wire, cursor) {
                    Some(end) => cursor = end + 2,
                    None => {
                        if wire.len() - data_start > MAX_HEAD_BYTES {
                            return Err((431, "request trailers too large"));
                        }
                        read_more_chunk(sock, &mut wire, &mut chunk, deadline).await?;
                    }
                }
            }
        }
        let decoded_end = out
            .len()
            .checked_add(size)
            .ok_or((413, "request body too large"))?;
        if decoded_end > MAX_BODY_BYTES {
            return Err((413, "request body too large"));
        }
        let needed = data_start
            .checked_add(size)
            .and_then(|v| v.checked_add(2))
            .ok_or((413, "request body too large"))?;
        while wire.len() < needed {
            read_more_chunk(sock, &mut wire, &mut chunk, deadline).await?;
        }
        if &wire[data_start + size..needed] != b"\r\n" {
            return Err((400, "invalid chunk terminator"));
        }
        out.extend_from_slice(&wire[data_start..data_start + size]);
        pos = needed;
    }
}

fn find_head_end(buf: &[u8]) -> Option<(usize, usize)> {
    let crlf = buf.windows(4).position(|w| w == b"\r\n\r\n").map(|p| (p, 4));
    let lf = buf.windows(2).position(|w| w == b"\n\n").map(|p| (p, 2));
    match (crlf, lf) {
        (Some(a), Some(b)) => Some(if a.0 <= b.0 { a } else { b }),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    }
}

fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    let mut i = 0;
    while i < input.len() {
        let b0 = input[i] as u32;
        let b1 = if i + 1 < input.len() { input[i + 1] as u32 } else { 0 };
        let b2 = if i + 2 < input.len() { input[i + 2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        out.push(if i + 1 < input.len() {
            TABLE[((triple >> 6) & 0x3f) as usize] as char
        } else {
            '='
        });
        out.push(if i + 2 < input.len() {
            TABLE[(triple & 0x3f) as usize] as char
        } else {
            '='
        });
        i += 3;
    }
    out
}

async fn write_with_deadline(sock: &mut TcpStream, bytes: &[u8]) -> std::io::Result<()> {
    match timeout(WRITE_DEADLINE, sock.write_all(bytes)).await {
        Ok(result) => result,
        Err(_) => Err(std::io::Error::new(
            std::io::ErrorKind::TimedOut,
            "write timed out",
        )),
    }
}

async fn finish_response(sock: &mut TcpStream) {
    let _ = timeout(Duration::from_secs(2), sock.shutdown()).await;
}

async fn respond_bytes(
    sock: &mut TcpStream,
    status: u16,
    content_type: &str,
    bytes: &[u8],
) -> std::io::Result<()> {
    let reason = if status == 200 { "OK" } else { "Error" };
    let cache = if content_type.starts_with("text/html") {
        "no-store"
    } else {
        "private, max-age=60"
    };
    let csp = if content_type == "image/svg+xml" {
        "Content-Security-Policy: default-src 'none'; sandbox\r\n"
    } else {
        ""
    };
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nX-Content-Type-Options: nosniff\r\n{csp}Cache-Control: {cache}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        bytes.len()
    );
    write_with_deadline(sock, head.as_bytes()).await?;
    write_with_deadline(sock, bytes).await?;
    finish_response(sock).await;
    Ok(())
}

async fn respond(sock: &mut TcpStream, status: u16, body: &Value) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        204 => "No Content",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        408 => "Request Timeout",
        413 => "Payload Too Large",
        431 => "Request Header Fields Too Large",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        _ => "Error",
    };
    if status == 204 {
        let head = "HTTP/1.1 204 No Content\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n";
        write_with_deadline(sock, head.as_bytes()).await?;
        finish_response(sock).await;
        return Ok(());
    }
    let text = body.to_string();
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nX-Content-Type-Options: nosniff\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        text.len()
    );
    write_with_deadline(sock, head.as_bytes()).await?;
    write_with_deadline(sock, text.as_bytes()).await?;
    finish_response(sock).await;
    Ok(())
}
