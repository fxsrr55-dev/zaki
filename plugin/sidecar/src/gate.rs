//! Forward proxy the OpenCode server points at with HTTPS_PROXY.
//!
//! HTTPS model traffic arrives as `CONNECT host:443`. The gate opens the tunnel either directly
//! or through the route picked by rotation, then pipes bytes. No TLS is terminated here.
//! Routes are HTTP proxy URLs (`http://host:port`) or SOCKS5 URLs (`socks5h://user:pass@host:port`);
//! SOCKS routes resolve the target name through the proxy, which is what Tor needs.

use crate::state::Shared;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::timeout;

const HEAD_MAX: usize = 16 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const HEAD_TIMEOUT: Duration = Duration::from_secs(20);

pub async fn serve(st: Arc<Shared>, port: u16) {
    let listener = match TcpListener::bind(("127.0.0.1", port)).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("gate bind 127.0.0.1:{port}: {e}");
            return;
        }
    };
    loop {
        let (sock, _) = match listener.accept().await {
            Ok(x) => x,
            Err(_) => continue,
        };
        let st = st.clone();
        tokio::spawn(async move {
            let _ = handle(sock, st).await;
        });
    }
}

async fn handle(mut client: TcpStream, st: Arc<Shared>) -> std::io::Result<()> {
    let mut buf = vec![0u8; HEAD_MAX];
    let n = match timeout(HEAD_TIMEOUT, client.read(&mut buf)).await {
        Ok(Ok(n)) if n > 0 => n,
        _ => return Ok(()),
    };
    buf.truncate(n);

    let head_end = find_head_end(&buf).unwrap_or(n);
    let head = String::from_utf8_lossy(&buf[..head_end]).into_owned();
    let mut lines = head.split("\r\n");
    let first = lines.next().unwrap_or("");
    let mut parts = first.split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("");

    let rest = buf[head_end..].to_vec();

    if method.eq_ignore_ascii_case("CONNECT") {
        connect_tunnel(client, target, &st, rest).await
    } else if method.is_empty() || target.is_empty() {
        Ok(())
    } else {
        forward_plain(client, target, &st, &head, rest).await
    }
}

fn find_head_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n").map(|i| i + 4)
}

async fn connect_tunnel(
    mut client: TcpStream,
    target: &str,
    st: &Shared,
    rest: Vec<u8>,
) -> std::io::Result<()> {
    let mut upstream = match open_tunnel(target, st).await {
        Some(s) => s,
        None => {
            let _ = client
                .write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
                .await;
            return Ok(());
        }
    };
    client
        .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
        .await?;
    if !rest.is_empty() {
        upstream.write_all(&rest).await?;
    }
    let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
    Ok(())
}

async fn open_tunnel(target: &str, st: &Shared) -> Option<TcpStream> {
    match st.current_proxy() {
        Some(proxy) => {
            let opened = if is_socks_url(&proxy) {
                socks_connect(&proxy, target).await
            } else {
                chain_connect(&proxy, target).await
            };
            match opened {
                Ok(s) => Some(s),
                Err(e) => {
                    eprintln!("gate: route {proxy} failed for {target}: {e}");
                    None
                }
            }
        }
        None => match timeout(CONNECT_TIMEOUT, TcpStream::connect(target)).await {
            Ok(Ok(s)) => Some(s),
            _ => None,
        },
    }
}

async fn forward_plain(
    mut client: TcpStream,
    target: &str,
    st: &Shared,
    head: &str,
    rest: Vec<u8>,
) -> std::io::Result<()> {
    let route = st.current_proxy();
    let mut upstream = if let Some(proxy) = route.clone() {
        if is_socks_url(&proxy) {
            let Some((host, port)) = http_target_authority(target) else {
                return Ok(());
            };
            let authority = format_authority(&host, port);
            match socks_connect(&proxy, &authority).await {
                Ok(s) => s,
                Err(e) => {
                    eprintln!("gate: route {proxy} failed for {authority}: {e}");
                    return Ok(());
                }
            }
        } else {
            let (host, port) = match parse_authority(&proxy) {
                Some(x) => x,
                None => return Ok(()),
            };
            match timeout(CONNECT_TIMEOUT, TcpStream::connect((host.as_str(), port))).await {
                Ok(Ok(s)) => s,
                _ => return Ok(()),
            }
        }
    } else {
        let (host, port) = match http_target_authority(target) {
            Some(x) => x,
            None => return Ok(()),
        };
        match timeout(CONNECT_TIMEOUT, TcpStream::connect((host.as_str(), port))).await {
            Ok(Ok(s)) => s,
            _ => return Ok(()),
        }
    };

    let through_http_proxy = matches!(route.as_deref(), Some(p) if !is_socks_url(p));
    let out = if through_http_proxy {
        head.as_bytes().to_vec()
    } else {
        rewrite_origin_form(head).into_bytes()
    };
    upstream.write_all(&out).await?;
    if !rest.is_empty() {
        upstream.write_all(&rest).await?;
    }
    let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
    Ok(())
}

/// `GET http://host/path HTTP/1.1` -> `GET /path HTTP/1.1` for direct and SOCKS connections.
fn rewrite_origin_form(head: &str) -> String {
    let mut lines = head.split("\r\n");
    let first = lines.next().unwrap_or("");
    let mut parts = first.split_whitespace();
    let method = parts.next().unwrap_or("GET");
    let url = parts.next().unwrap_or("/");
    let version = parts.next().unwrap_or("HTTP/1.1");
    let lower = url.to_ascii_lowercase();
    let path = if lower.starts_with("http://") || lower.starts_with("https://") {
        let after_scheme = &url[url.find("://").map(|i| i + 3).unwrap_or(0)..];
        match after_scheme.find(['/', '?']) {
            Some(i) if after_scheme.as_bytes()[i] == b'?' => format!("/{}", &after_scheme[i..]),
            Some(i) => after_scheme[i..].to_string(),
            None => "/".to_string(),
        }
    } else {
        url.to_string()
    };
    let mut out = format!("{method} {path} {version}");
    for line in lines {
        out.push_str("\r\n");
        out.push_str(line);
    }
    out
}

fn http_target_authority(target: &str) -> Option<(String, u16)> {
    let lower = target.to_ascii_lowercase();
    let rest = if lower.starts_with("http://") {
        &target["http://".len()..]
    } else if lower.starts_with("https://") {
        &target["https://".len()..]
    } else {
        target
    };
    let authority = rest
        .split(['/', '?'])
        .next()
        .unwrap_or(rest)
        .rsplit_once('@')
        .map(|(_, r)| r)
        .unwrap_or(rest);
    parse_host_port(authority, 80)
}

fn is_socks_url(proxy: &str) -> bool {
    let lower = proxy.to_ascii_lowercase();
    lower.starts_with("socks5h://") || lower.starts_with("socks5://")
}

async fn chain_connect(proxy: &str, target: &str) -> Result<TcpStream, String> {
    let (host, port) = parse_authority(proxy).ok_or_else(|| "bad proxy url".to_string())?;
    let mut sock = timeout(CONNECT_TIMEOUT, TcpStream::connect((host.as_str(), port)))
        .await
        .map_err(|_| "connect timeout".to_string())?
        .map_err(|e| e.to_string())?;

    let auth = proxy_auth(proxy);
    let mut req = format!("CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n");
    if let Some(value) = auth {
        req.push_str(&format!("Proxy-Authorization: Basic {value}\r\n"));
    }
    req.push_str("\r\n");
    sock.write_all(req.as_bytes())
        .await
        .map_err(|e| e.to_string())?;

    let mut buf = [0u8; 4096];
    let mut seen = Vec::new();
    loop {
        let n = timeout(CONNECT_TIMEOUT, sock.read(&mut buf))
            .await
            .map_err(|_| "proxy reply timeout".to_string())?
            .map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("proxy closed".into());
        }
        seen.extend_from_slice(&buf[..n]);
        if find_head_end(&seen).is_some() || seen.len() > HEAD_MAX {
            break;
        }
    }
    let text = String::from_utf8_lossy(&seen);
    let status = text.lines().next().unwrap_or("");
    if status.contains(" 200") {
        Ok(sock)
    } else {
        Err(format!("proxy refused: {status}"))
    }
}

struct SocksUrl {
    host: String,
    port: u16,
    user: Option<String>,
    pass: String,
}

fn parse_socks_url(proxy: &str) -> Result<SocksUrl, String> {
    let lower = proxy.to_ascii_lowercase();
    let rest = if lower.starts_with("socks5h://") {
        &proxy["socks5h://".len()..]
    } else if lower.starts_with("socks5://") {
        &proxy["socks5://".len()..]
    } else {
        return Err("not a socks url".into());
    };
    let rest = rest.split('/').next().unwrap_or(rest);
    let (userinfo, hostport) = match rest.rsplit_once('@') {
        Some((u, h)) => (Some(u), h),
        None => (None, rest),
    };
    let (host, port) = parse_host_port(hostport, 0).ok_or_else(|| "bad socks address".to_string())?;
    if port == 0 {
        return Err("bad socks port".into());
    }
    let (user, pass) = match userinfo {
        Some(info) => match info.split_once(':') {
            Some((u, p)) => (Some(percent_decode(u)), percent_decode(p)),
            None => (Some(percent_decode(info)), String::new()),
        },
        None => (None, String::new()),
    };
    Ok(SocksUrl {
        host,
        port,
        user,
        pass,
    })
}

/// SOCKS5 CONNECT with optional RFC 1929 username/password auth. Host names are sent as domain
/// names so the proxy (Tor) resolves them.
async fn socks_connect(proxy: &str, target: &str) -> Result<TcpStream, String> {
    let cfg = parse_socks_url(proxy)?;
    let (thost, tport) = parse_host_port(target, 0).ok_or_else(|| "bad target".to_string())?;
    if tport == 0 {
        return Err("bad target port".into());
    }
    let mut sock = timeout(CONNECT_TIMEOUT, TcpStream::connect((cfg.host.as_str(), cfg.port)))
        .await
        .map_err(|_| "socks connect timeout".to_string())?
        .map_err(|e| e.to_string())?;

    let greeting: &[u8] = if cfg.user.is_some() {
        &[5, 2, 0, 2]
    } else {
        &[5, 1, 0]
    };
    timeout(CONNECT_TIMEOUT, sock.write_all(greeting))
        .await
        .map_err(|_| "socks greeting timeout".to_string())?
        .map_err(|e| e.to_string())?;

    let mut rep = [0u8; 2];
    timeout(CONNECT_TIMEOUT, sock.read_exact(&mut rep))
        .await
        .map_err(|_| "socks greeting reply timeout".to_string())?
        .map_err(|e| e.to_string())?;
    if rep[0] != 5 {
        return Err("socks bad version".into());
    }
    if rep[1] == 2 {
        let Some(user) = cfg.user.as_deref() else {
            return Err("socks asked for auth without credentials".into());
        };
        let (Ok(ulen), Ok(plen)) = (u8::try_from(user.len()), u8::try_from(cfg.pass.len())) else {
            return Err("socks credentials too long".into());
        };
        let mut auth = vec![1, ulen];
        auth.extend_from_slice(user.as_bytes());
        auth.push(plen);
        auth.extend_from_slice(cfg.pass.as_bytes());
        timeout(CONNECT_TIMEOUT, sock.write_all(&auth))
            .await
            .map_err(|_| "socks auth timeout".to_string())?
            .map_err(|e| e.to_string())?;
        timeout(CONNECT_TIMEOUT, sock.read_exact(&mut rep))
            .await
            .map_err(|_| "socks auth reply timeout".to_string())?
            .map_err(|e| e.to_string())?;
        if rep[1] != 0 {
            return Err("socks auth refused".into());
        }
    } else if rep[1] != 0 {
        return Err("socks no acceptable auth method".into());
    }

    let mut req = vec![5, 1, 0];
    if let Ok(ip4) = thost.parse::<std::net::Ipv4Addr>() {
        req.push(1);
        req.extend_from_slice(&ip4.octets());
    } else if let Ok(ip6) = thost.parse::<std::net::Ipv6Addr>() {
        req.push(4);
        req.extend_from_slice(&ip6.octets());
    } else {
        if thost.is_empty() || thost.len() > 255 {
            return Err("socks target name invalid".into());
        }
        req.push(3);
        req.push(thost.len() as u8);
        req.extend_from_slice(thost.as_bytes());
    }
    req.extend_from_slice(&tport.to_be_bytes());
    timeout(CONNECT_TIMEOUT, sock.write_all(&req))
        .await
        .map_err(|_| "socks request timeout".to_string())?
        .map_err(|e| e.to_string())?;

    let mut hdr = [0u8; 4];
    timeout(CONNECT_TIMEOUT, sock.read_exact(&mut hdr))
        .await
        .map_err(|_| "socks reply timeout".to_string())?
        .map_err(|e| e.to_string())?;
    if hdr[0] != 5 || hdr[1] != 0 {
        return Err(format!("socks refused: code {}", hdr[1]));
    }
    match hdr[3] {
        1 => {
            let mut skip = [0u8; 4 + 2];
            timeout(CONNECT_TIMEOUT, sock.read_exact(&mut skip))
                .await
                .map_err(|_| "socks reply timeout".to_string())?
                .map_err(|e| e.to_string())?;
        }
        4 => {
            let mut skip = [0u8; 16 + 2];
            timeout(CONNECT_TIMEOUT, sock.read_exact(&mut skip))
                .await
                .map_err(|_| "socks reply timeout".to_string())?
                .map_err(|e| e.to_string())?;
        }
        3 => {
            let mut len = [0u8; 1];
            timeout(CONNECT_TIMEOUT, sock.read_exact(&mut len))
                .await
                .map_err(|_| "socks reply timeout".to_string())?
                .map_err(|e| e.to_string())?;
            let mut skip = vec![0u8; len[0] as usize + 2];
            timeout(CONNECT_TIMEOUT, sock.read_exact(&mut skip))
                .await
                .map_err(|_| "socks reply timeout".to_string())?
                .map_err(|e| e.to_string())?;
        }
        _ => return Err("socks bad reply address type".into()),
    }
    Ok(sock)
}

fn proxy_auth(proxy: &str) -> Option<String> {
    let rest = proxy.split("://").nth(1).unwrap_or(proxy);
    let (userinfo, _) = rest.rsplit_once('@')?;
    let decoded = percent_decode(userinfo);
    Some(base64(decoded.as_bytes()))
}

fn base64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((data.len() + 2) / 3 * 4);
    for chunk in data.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            T[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            T[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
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
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn format_authority(host: &str, port: u16) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

/// `host:port` or `[v6]:port`, or a scheme URL; `default_port` is used when no port is present.
fn parse_host_port(value: &str, default_port: u16) -> Option<(String, u16)> {
    let rest = value.split("://").nth(1).unwrap_or(value);
    let after_auth = rest.rsplit_once('@').map(|(_, r)| r).unwrap_or(rest);
    let after_path = after_auth.split('/').next().unwrap_or(after_auth);
    if let Some(stripped) = after_path.strip_prefix('[') {
        let (host, tail) = stripped.split_once(']')?;
        let port = match tail.strip_prefix(':') {
            Some(p) => p.parse().ok()?,
            None => default_port,
        };
        if host.is_empty() || port == 0 {
            return None;
        }
        return Some((host.to_string(), port));
    }
    match after_path.rsplit_once(':') {
        Some((host, port)) => {
            let port: u16 = port.parse().ok()?;
            if host.is_empty() || port == 0 {
                return None;
            }
            Some((host.to_string(), port))
        }
        None => {
            if after_path.is_empty() || default_port == 0 {
                return None;
            }
            Some((after_path.to_string(), default_port))
        }
    }
}

/// `user:pass@host:port` or `host:port` -> (host, port).
pub fn parse_authority(value: &str) -> Option<(String, u16)> {
    parse_host_port(value, 0)
}
