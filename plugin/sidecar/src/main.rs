//! Control API for the OpenCode plugin, plus the forward-proxy gate it points traffic at.
//!
//! GET /status enabled flag, mode, active route engine, exit ip, burn count, tool availability
//! POST /rotate?attempts=N[&mode=...] find and apply a new exit
//! POST /mode?mode=AUTO|WARP|TOR|PROXY|DIRECT switch mode and, for WARP/TOR, establish a route
//! POST /enable turn automatic recovery on (stopped -> AUTO); POST /disable stop it and drop the route
//! POST /clear-burned forget spent exits
//! POST /stop shut helper processes and the sidecar down

mod gate;
mod proc;
mod rotate;
mod state;
mod tor;
mod warp;
mod warp_direct;

use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::timeout;

pub const CONTROL_PORT: u16 = 18130;
pub const GATE_PORT: u16 = 18131;

#[tokio::main]
async fn main() {
    // The gate and the checks own routing. Proxy variables from the shell or from WARP would
    // silently send every check out the same exit and make every candidate look alive.
    for key in [
        "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy",
    ] {
        std::env::remove_var(key);
    }

    let st = state::Shared::load();

    let gate_state = st.clone();
    tokio::spawn(async move { gate::serve(gate_state, GATE_PORT).await });

    let listener = match TcpListener::bind(("127.0.0.1", CONTROL_PORT)).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("control bind 127.0.0.1:{CONTROL_PORT}: {e}");
            std::process::exit(1);
        }
    };

    println!(
        "infinite-sidecar up: control http://127.0.0.1:{CONTROL_PORT} gate http://127.0.0.1:{GATE_PORT}"
    );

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

async fn handle(mut sock: TcpStream, st: Arc<state::Shared>) -> std::io::Result<()> {
    let mut buf = [0u8; 8192];
    let n = match timeout(Duration::from_secs(10), sock.read(&mut buf)).await {
        Ok(Ok(n)) if n > 0 => n,
        _ => return Ok(()),
    };
    let text = String::from_utf8_lossy(&buf[..n]);
    let mut lines = text.split("\r\n");
    let first = lines.next().unwrap_or("");
    let mut parts = first.split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("/");
    if method == "OPTIONS" {
        respond(&mut sock, 204, &json!({})).await?;
        return Ok(());
    }
    let (path, query) = match target.split_once('?') {
        Some((p, q)) => (p, q),
        None => (target, ""),
    };

    if method == "POST" && path == "/stop" {
        let body = json!({ "ok": true, "message": "stopping" });
        respond(&mut sock, 200, &body).await?;
        warp_direct::stop().await;
        tor::stop().await;
        warp::disconnect().await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        std::process::exit(0);
    }

    let result: Value = match (method, path) {
        ("GET", "/status") => st.status(),
        ("GET", "/check") => {
            let proxy = param(query, "proxy").unwrap_or_default();
            match rotate::check(proxy.clone()).await {
                Some((_, ip)) => json!({ "ok": true, "proxy": proxy, "ip": ip }),
                None => json!({ "ok": false, "proxy": proxy, "message": "proxy did not answer" }),
            }
        }
        ("POST", "/rotate") => {
            let attempts = param(query, "attempts")
                .and_then(|v| v.parse::<usize>().ok())
                .unwrap_or(15);
            let mode = param(query, "mode")
                .or_else(|| st.status()["mode"].as_str().map(ToOwned::to_owned))
                .unwrap_or_else(|| "AUTO".into());
            rotate::rotate(st.clone(), attempts, &mode).await
        }
        ("POST", "/mode") => {
            let mut mode = param(query, "mode")
                .unwrap_or_else(|| "AUTO".into())
                .trim()
                .to_ascii_uppercase();
            if mode == "WARP_DIRECT" {
                mode = "WARP".into();
            }
            match mode.as_str() {
                "WARP" | "TOR" => {
                    let prev = st.snapshot();
                    let set = st.set_mode(&mode);
                    if set["ok"].as_bool() != Some(true) {
                        set
                    } else {
                        let res = rotate::connect_mode(st.clone(), &mode).await;
                        if res["ok"].as_bool() == Some(true) {
                            res
                        } else {
                            st.restore_snapshot(prev);
                            res
                        }
                    }
                }
                "PROXY" | "AUTO" => st.set_mode(&mode),
                "DIRECT" => {
                    stop_tunnels().await;
                    st.set_mode("DIRECT")
                }
                _ => json!({ "ok": false, "message": "mode must be AUTO, WARP, TOR, PROXY or DIRECT" }),
            }
        }
        ("POST", "/enable") => st.enable(),
        ("POST", "/disable") => {
            stop_tunnels().await;
            st.disable()
        }
        ("POST", "/clear-burned") => st.clear_burned(),
        _ => json!({ "ok": false, "message": "not found" }),
    };

    let status = if result["ok"].as_bool() == Some(true) {
        200
    } else {
        500
    };
    respond(&mut sock, status, &result).await
}

async fn stop_tunnels() {
    warp_direct::stop().await;
    tor::stop().await;
    warp::disconnect().await;
}

async fn respond(sock: &mut TcpStream, status: u16, body: &Value) -> std::io::Result<()> {
    let text = body.to_string();
    let reason = match status {
        200 => "OK",
        204 => "No Content",
        _ => "Error",
    };
    let cors = "Access-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type\r\n";
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\n{cors}Content-Length: {}\r\nConnection: close\r\n\r\n",
        text.len()
    );
    sock.write_all(head.as_bytes()).await?;
    sock.write_all(text.as_bytes()).await?;
    let _ = sock.shutdown().await;
    Ok(())
}

fn param(query: &str, key: &str) -> Option<String> {
    query.split('&').find_map(|pair| {
        let (k, v) = pair.split_once('=')?;
        if k == key {
            Some(v.replace("%20", " "))
        } else {
            None
        }
    })
}
