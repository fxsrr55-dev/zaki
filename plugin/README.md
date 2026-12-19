# OpenCode Infinite plugin

The OpenCode Infinite recovery engine as an OpenCode plugin for both the CLI/TUI and OpenCode
Desktop. When a free-tier model returns `provider.free-limit`, the plugin rotates the exit IP and
retries the same request inside the running session.

No Rune window, no Electron shell, no second app: thin TypeScript for the plugin surfaces plus one
small Rust sidecar that owns the route and the forward-proxy gate.

```text
opencode server
  └─ plugin server part (src/index.ts)
       ├─ retry hook: sees provider.free-limit, awaits rotation, retries in place
       ├─ events: session.step.failed / execution.failed rotate early
       │          session.execution.failed rotates and auto-resumes the same session
       ├─ /infinite: status | start | stop | new-ip | auto | warp | tor | proxy | direct | forget
       └─ sidecar (infinite-sidecar.exe)
            ├─ control API 127.0.0.1:18130
            └─ gate proxy 127.0.0.1:18131  <- HTTP_PROXY / HTTPS_PROXY
opencode CLI (TUI part, src/tui.tsx)
  └─ footer status, right-panel status block, /infinite-status dialog
OpenCode Desktop (Psychoscript GUI part, gui/plugin.toml + gui/init.js)
  └─ title bar status, Infinite side panel, commands and mode picker
```

## One-line command (Windows)

Copy this single line into PowerShell. It clones the repository into `%TEMP%\opencode-infinite` on
first use, then builds the sidecar, stages `wireproxy.exe` and `tor.exe`, registers the plugin and
opens OpenCode:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -Command '& { $d = Join-Path $env:TEMP "opencode-infinite"; if (-not (Test-Path $d)) { git clone --depth 1 https://gitlab.com/jekooo/opencode-infinite.git $d } else { git -C $d pull --ff-only --quiet }; Set-Location $d; & .\plugin\install.ps1 -Run }'
```

Already inside a clone of this repository? Run this one line from the repository root instead:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\plugin\install.ps1 -Run
```

The script builds the sidecar with Cargo, stages `wireproxy.exe` and `tor.exe` beside it (copying
them from an installed OpenCode Rune when present, otherwise downloading checksum-verified
releases), adds this folder to `%USERPROFILE%\.config\opencode\opencode.json` without touching any
other setting, and starts `opencode`. Inside a chat, run `/infinite status`, or `/infinite new-ip`
to rotate immediately.

Options:

- `-Smoke` checks the sidecar control API and tool availability before launching.
- `-SkipBuild` uses an existing `plugin\sidecar\bin\infinite-sidecar.exe`.
- `-SkipRegister` only builds and stages the binaries.
- `-NoRestart` leaves the OpenCode background service alone; by default the script restarts it so a
  running app picks up the current plugin instead of keeping an old server in memory.

The config backup is written once as `opencode.json.bak-opencode-infinite`.

## How it works

1. The server part starts the sidecar (or reuses one already listening), then sets `HTTP_PROXY`,
   `HTTPS_PROXY` and `ALL_PROXY` to `http://127.0.0.1:18131` in the server process. Bun reads these
   per request, so model calls go through the gate.
2. The gate is a forward proxy. It accepts `CONNECT host:443`, opens the tunnel directly, through
   an HTTP proxy, or through a SOCKS5h endpoint (Tor), and pipes bytes. TLS is never terminated.
3. On `provider.free-limit` the retry hook calls `POST /rotate`. The sidecar burns the exit that was
   spent, gets a new exit, proves it through `cloudflare.com/cdn-cgi/trace`, then re-proves it
   through the real gate before committing. The hook sets `{ retry: true, delay: 0 }` and the same
   request goes out on the new exit.
4. If retries are exhausted and the limit lands as a terminal `session.execution.failed`, the event
   subscription rotates again and sends the resume prompt to the same session.
5. Spent exits are kept in the state file (up to 200) and skipped on later rotations.
6. `/infinite stop` calls `POST /disable`: it marks recovery stopped, drops the route, stops the
   helper tunnels and makes the server answer `provider.free-limit` normally instead of retrying.
   `/infinite start` calls `POST /enable`, switches back to AUTO when stopped and picks a route if
   none is live. If the sidecar dies, the server part's watchdog restarts it and re-applies the
   gate environment, so `/infinite` commands do not keep failing with `ECONNREFUSED`.

## Modes

- `AUTO`: tries the built-in WARP tunnel first, then public proxy lists, then Tor. This is the
  default when no mode was chosen.
- `WARP`: uses the daemon-free Cloudflare WARP tunnel: registers a free WARP profile directly over
  HTTPS (`api.cloudflareclient.com`), writes a wireproxy config, and runs `wireproxy` on
  `127.0.0.1:40001`. Rotation registers a fresh free profile and swaps the tunnel. If the wireproxy
  binary is absent but the Cloudflare WARP app is installed, the app's `warp-cli` on port `40000`
  is used instead. No `CloudflareWARP` service or administrator rights are needed for the built-in
  tunnel.
- `TOR`: starts a private Tor daemon on loopback (`SocksPort 19050`, `ControlPort 19051`, cookie
  auth, Conflux disabled) and gives each rotation a fresh SOCKS username, so Tor isolates a new
  circuit immediately. Spent exits are excluded through the control port where possible. The gate
  speaks SOCKS5h to Tor directly, with no extra HTTP bridge.
- `PROXY`: public HTTP proxy lists only. Candidates are tested in parallel through the trace
  endpoint and the winner is verified through the gate.
- `DIRECT`: stops helper tunnels and lets the gate connect straight out.

`WARP` and `TOR` pick a route as soon as the mode is set, so the status line shows a live exit.
`PROXY` and `AUTO` acquire a route on the first rotation (limit hit or `/infinite new-ip`).

## Surfaces

### CLI

- Right panel (session sidebar, `sidebar.content`): an **Infinite** block at the top with `active`
  or `rotating...`, `MODE (ENGINE)`, `exit <ip>`, `spent <n>`; when stopped it shows
  `stopped - direct` and `/infinite start`. Toggle the sidebar with the session sidebar shortcut
  (`<leader>b` by default) when the terminal is narrow.
- Home footer `home.footer.status`: compact `infinite <MODE>[:<ENGINE>] <exit-ip>` or
  `infinite stopped`.
- `/infinite-status` opens a status dialog.
- `/infinite` server command works in any chat:
  - `/infinite` or `/infinite status`: enabled/stopped, mode, route engine, exit, proxy, tool
    availability, spent count
  - `/infinite start`: enable automatic recovery (AUTO when stopped) and establish an exit if none
    is live
  - `/infinite stop` (or `/infinite off`): disable automatic recovery, drop the route and stop
    helper tunnels; direct connection resumes
  - `/infinite new-ip`: rotate now on the current mode
  - `/infinite on` / `/infinite auto`: AUTO
  - `/infinite direct`: DIRECT (stops helper tunnels, keeps recovery enabled)
  - `/infinite warp`: WARP (built-in wireproxy tunnel, app fallback)
  - `/infinite tor`: TOR
  - `/infinite proxy`: PROXY
  - `/infinite forget`: clear spent exits

### Desktop

- Title bar item: `infinite <MODE>[:<ENGINE>] <exit-ip or rotating>` or `infinite stopped`.
- Infinite side panel: enabled/stopped, mode, route engine, exit, proxy, spent exits, WARP/Tor
  availability, and buttons Start, Stop, Rotate now, Auto, WARP, Tor, Proxies, Direct, Refresh.
- Commands: `Infinite: status`, `Infinite: rotate exit IP now`, `Infinite: set mode`.
- GUI half is CommonJS Psychoscript (`gui/init.js`, `entry = "init.js"` in `gui/plugin.toml`), as
  required by the Desktop plugin contract.

## Build and run manually

```powershell
cd plugin\sidecar
cargo build --release --locked
copy target\release\infinite-sidecar.exe bin\
```

The sidecar looks for itself in `plugin\sidecar\bin\infinite-sidecar.exe` (override with
`INFINITE_SIDECAR`). `wireproxy.exe` is found beside the sidecar or in an installed Rune resources
folder (`INFINITE_WIREPROXY` overrides); `tor.exe` is found under `sidecar\bin\tor`, an installed
Rune resources folder, or `PATH` (`INFINITE_TOR` overrides).

The sidecar control API:

| Method | Path | Purpose |
|---|---|---|
| GET | `/status` | enabled flag, requested mode, active engine, route, exit IP, spent count, availability |
| POST | `/rotate?attempts=N[&mode=...]` | find and apply a new exit (refused while stopped) |
| POST | `/mode?mode=AUTO\|WARP\|TOR\|PROXY\|DIRECT` | switch mode; WARP/TOR establish a route; non-DIRECT modes enable recovery |
| POST | `/enable` | enable recovery; a stopped session returns in AUTO |
| POST | `/disable` | disable recovery, drop the route and stop helper tunnels |
| POST | `/clear-burned` | forget spent exits |
| POST | `/stop` | shut down helper processes and the sidecar process itself |

## State and logs

`%APPDATA%\opencode-infinite-plugin\` on Windows (`~/.config/opencode-infinite-plugin/` elsewhere,
`INFINITE_STATE_DIR` overrides):

- `state.json`: enabled/stopped flag, requested mode, active route, spent exits
- `warp-direct.json`, `warp-direct.conf`, `warp-direct.log`: WARP profile, wireproxy config, log
- `tor/`: `torrc`, Tor data directory, `tor.log`, control cookie

## Update resilience and notes

- The plugin lives in its own folder and is referenced by `opencode.json`; updating OpenCode does
  not overwrite it.
- All integration points are documented plugin surfaces: server `Plugin.define`, TUI `./tui`,
  Desktop `./gui-experimental` -> `gui/plugin.toml`, and loopback HTTP to the sidecar.
- The sidecar is a standalone Rust binary; OpenCode upgrades do not touch it.
- The retry hook assumes the server runtime honours `HTTPS_PROXY` at request time (Bun builds do).
- Free public proxies are short-lived; the gate verifies each winner and the next limit rotates
  again if a route dies later.
- License: GPL-3.0-only, matching the upstream engine this plugin follows.
