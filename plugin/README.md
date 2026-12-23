# OpenCode Infinite plugin

The full OpenCode Infinite engine, UI and feature set as an installable OpenCode plugin for the
CLI/TUI, the server and OpenCode Desktop. No patched fork: install the plugin and OpenCode keeps
its own UI plus every Infinite surface.

```text
infinite-sidecar.exe (Rust, plugin/sidecar)
  built from the vendored infinite-core + infinite-tokens engine
  control API 127.0.0.1:18130   <- plugin server, TUI and Desktop GUI
  gate proxy  127.0.0.1:18120   <- HTTP_PROXY / HTTPS_PROXY / ALL_PROXY

server half (src/index.ts)
  retry hook: provider.free-limit -> rotate (when auto is on) -> same request retries
  events: session.step.failed / session.execution.failed rotate early and auto-resume
          (synthetic "continue" marker, no visible user bubble)
  /infinite command for modes, IP, diagnostics and Auto JB

TUI half (src/tui.tsx)
  footer + sidebar status, status dialog, mode picker, commands and /infinite

Desktop GUI half (gui/plugin.toml + gui/init.js, CommonJS Psychoscript)
  bottom bar, status dialog/panel, token readout + dialog, composer pill, titlebar item,
  settings dialog (Basic, Advanced, Personalization, Providers, AGENTS.md), commands,
  Win+H voice dictation
```

## Install

### From a release (Windows x64, no Rust toolchain needed)

The release archive `opencode-infinite-plugin-<version>.zip` ships the plugin sources, the
prebuilt `infinite-sidecar.exe`, the DeepAI native addon, and the helper binaries (`wireproxy.exe`,
`tor.exe` with its pluggable transports, `psiphon-tunnel-core.exe`). The bootstrap installer resolves the
latest `plugin-v*` release, checks the archive's SHA-256 against `SHA256SUMS` at the release tag,
extracts to `%LOCALAPPDATA%\Programs\opencode-infinite-plugin` and runs
`plugin\install.ps1 -SkipBuild`:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -Command "iwr https://gitlab.com/jekooo/opencode-infinite/-/raw/main/plugin/install-release.ps1 -UseBasicParsing -OutFile $env:TEMP\install-oc-infinite-plugin.ps1; & $env:TEMP\install-oc-infinite-plugin.ps1 -Run"
```

Or download `opencode-infinite-plugin-<version>.zip` from the
[plugin v0.5.0 release](https://gitlab.com/jekooo/opencode-infinite/-/releases/plugin-v0.5.0),
extract it and run:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\plugin\install.ps1 -Run
```

The prebuilt sidecar is already newer than the shipped sources, so `install.ps1` skips the Cargo
build (pass `-SkipBuild` to force it). Both scripts keep the bundled `wireproxy.exe`, `tor.exe`,
its pluggable transports, `psiphon-tunnel-core.exe` and the Auto JB `agents\*.md` presets beside the
sidecar; when a helper is missing (source installs), wireproxy and Tor are copied from an installed
OpenCode Rune or downloaded checksum-verified, and Psiphon is downloaded from its pinned release.
The scripts add the plugin folder to
`%USERPROFILE%\.config\opencode\opencode.json` without touching other settings, and with `-Run`
start `opencode`.

Options:

- `-Smoke` checks the sidecar control API before launching.
- `-SkipBuild` uses an existing `plugin\sidecar\bin\infinite-sidecar.exe`.
- `-SkipRegister` only builds and stages the binaries.

`install-release.ps1` also accepts `-Version <x.y.z>` and `-InstallDir <path>`; the default install
folder is `%LOCALAPPDATA%\Programs\opencode-infinite-plugin`.

### From a clone of this repository (builds the sidecar with Cargo)

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\plugin\install.ps1 -Run
```

The script builds `plugin\sidecar` with Cargo (`cargo build --release --locked`) and stages it as
`plugin\sidecar\bin\infinite-sidecar.exe` before the shared staging and registration steps above.

The config backup is written once as `opencode.json.bak-opencode-infinite`.

## Modes

- `AUTO`: first working route across WARP, public proxies, Tor and the other configured routes;
  moving on when a route runs out of clean exits. Default on a fresh state.
- `WARP`: built-in Cloudflare WARP tunnel, or the Cloudflare app when selected in Advanced.
- `TOR`: private Tor daemon on loopback (`SocksPort 19050`, `ControlPort 19051`).
- `PROXY`: your proxy list, or the public list when empty; optional Change-IP URL.
- `SOCKS`: your SOCKS5 servers through a local bridge.
- `MULLVAD`, `WINDSCRIBE`: installed app server switchers.
- `PSIPHON`, `LANTERN`, `URNETWORK`: bundled route adapters.
- `NONE`: direct connection, no proxy.

## `/infinite` commands

| Command | Effect |
|---|---|
| `/infinite` or `/infinite status` | mode, route, exit IP, proxy, options, gate/control ports |
| `/infinite new-ip` | rotate the current route to a fresh exit IP |
| `/infinite check` | probe the live exit IP |
| `/infinite on` / `auto` | switch to AUTO |
| `/infinite off` / `direct` / `none` | switch to NONE |
| `/infinite warp` / `tor` / `proxy` / `socks` | switch to that mode |
| `/infinite mullvad` / `windscribe` / `psiphon` / `lantern` / `urnetwork` | switch to that mode |
| `/infinite forget` | forget used exit IPs |
| `/infinite diagnostics` | print the engine log |
| `/infinite agents [on\|off]` | Auto JB status or toggle |
| `/infinite tokens` | token totals per IP, limit events, recovery times and exit health |
| `/infinite dashboard` | dashboard summary of tokens, limit timeline and per-exit success rates |
| `/infinite export` | JSON export of token totals, connection history, limit events and exit stats |

## Desktop settings dialog

The Infinite settings open in their own modal dialog (`Settings` button, composer pill, titlebar
commands, `/infinite-settings`), not in OpenCode's Settings page. All fork tabs live there:

- **Basic**: Advanced mode (show every connection mode), Auto-rotate, Exit country, Reinforced
  WARP, Auto-rotate attempts 15-50, Rotate until it works, Goal auto-resume, Recent connection
  changes, Restore defaults, Status detail, Voice dictation.
- **Advanced**: WARP engine auto/builtin/client, Reinforced WARP, Fail closed, chain proxies via
  WARP, proxy list, Change-IP URL, SOCKS5 servers, forget used exits, VPN locations.
- **Personalization**: look settings persisted through the plugin Store (colors, fonts, zoom,
  sounds, window opacity/size, background path/opacity/blur/fit, rainbow target, export/import).
  Host-owned fields are also written to OpenCode Rune's `infinite-look.json` through the sidecar
  `/look` endpoint. Stock Rune 2.67.0 reads that file at launch only: close and reopen Rune to
  apply a change made here (Rune's own Personalization dialog applies its own edits immediately).
- **Providers**: DeepAI key + login, OmniRoute URL/key, ensure, refresh, status.
- **AGENTS.md**: Auto JB on/off, bundled and saved presets, instruction editor, save/reset/preset
  save/delete.

## Wallpaper with stock OpenCode Rune 2.67.0

The wallpaper is a host feature: OpenCode Rune paints the picture or video behind the window from
its own look file. The plugin cannot paint behind the window itself, so it writes the host fields
into that file and lets Rune read them:

1. In **Settings -> Infinite -> Personalization** set the background path, interface opacity,
   blur, fit and pause state. Each change is merged into
   `%APPDATA%\rune-opencode\infinite\infinite-look.json` (stable channel
   `%APPDATA%\rune-opencode.stable\infinite\infinite-look.json`); unknown keys are preserved and
   values are clamped like the host's `load_look`.
2. **Close and reopen OpenCode Rune.** Stock Rune reads the look file once at launch and has no
   watcher, so the new background appears on the next start.
3. Rune's own **Personalization** tab still applies its edits live. Do not touch those controls
   between a plugin-side write and the restart: Rune saves its in-memory look on each of its own
   edits and would overwrite the pending plugin values.
4. Rune's own **Import** button preserves the background path the running window already has and
   rewrites the look file, so it cannot apply a pending background path — restart for that.
5. Official `ai.opencode.desktop` 2.6.6 has no native infinite wallpaper renderer. The file is
   still written there, but nothing paints it.

An `/look` write returns the exact path in `path`, so the plugin panel shows which Rune profile
it wrote.

## Sidecar control API (127.0.0.1:18130)

Every request needs `Authorization: Bearer <token>`. The sidecar creates `control.token` (32 random
bytes as 64 lowercase hex characters) in its state directory on first start. The server plugin reads
the file and hands the token to the Desktop GUI over the `opencode.infinite` RPC (`control`), because
a Psychoscript GUI half has no filesystem access; the TUI and `install.ps1 -Smoke` read the file.

| Method | Path | Purpose |
|---|---|---|
| GET | `/status` | mode, active route, exit IP, proxy, rotating/recovering, burned count, options |
| GET/POST | `/options` | read or replace the full saved option set (POST merges omitted keys to defaults) |
| GET | `/env` | service env (proxy vars + Auto JB config content) |
| GET | `/tokens` | token stats (`allTime`, `ipTokens`, `ip`, `ipCount`), open limit events, recovery timings and per-exit success rates; totals reconcile from `opencode.db` every 15 s |
| GET | `/dashboard` | dashboard summary: token totals, limit events timeline, recovery timings and per-exit success rates |
| GET | `/export` | JSON export of token totals, last 100 connection changes, limit events and per-exit stats |
| GET | `/history` | last 100 connection changes |
| POST | `/defaults` | restore default options |
| POST | `/rotate`, `/new-ip` | find and apply a fresh exit IP |
| POST | `/mode?mode=...` | switch mode (AUTO calls auto-connect) |
| POST | `/clear-burned` | forget used exit IPs |
| POST | `/check-ip` | live exit IP check |
| GET | `/diagnostics` | engine log + route tails |
| POST | `/prepare`, `/cancel` | boot tunnel start, cancel running rotation |
| POST | `/auto-route?on=1\|0`, `/auto-connect` | Auto routing controls |
| POST | `/force-unlock`, GET `/lock-holder` | rotation lock controls |
| GET/POST | `/providers*` | provider status, ensure, save, DeepAI login |
| GET/POST | `/agents-md*` | Auto JB state, content, presets, enabled toggle |
| GET/POST | `/look` | read or merge/update OpenCode Rune's host `infinite-look.json` (clamped, unknown keys preserved) |
| POST | `/stop` | stop helper processes and the sidecar |

## State and logs

`%APPDATA%\opencode-infinite-plugin\` on Windows (`~/.config/opencode-infinite-plugin/`
elsewhere, `INFINITE_STATE_DIR` overrides all three paths for tests):

- `infinite.json`: options and spent exits
- `infinite-tokens.json`: token totals reconciled from `opencode.db`
- `infinite-history.json`: last 10 connection changes
- `state.json`, `warp-direct.*`, `tor/`: route state, WARP profile/config/log, Tor config/data

## Build manually

```powershell
cd plugin\sidecar
cargo build --release --locked
copy target\release\infinite-sidecar.exe bin\
```

Environment overrides: `INFINITE_SIDECAR` (binary path), `INFINITE_STATE_DIR` (isolated state),
`INFINITE_WIREPROXY`, `INFINITE_TOR`.

## Runtime refresh

The sidecar runs inside the host process, so the plugin re-syncs `/env` before each prompt, after
mode, rotation and Auto JB commands, and on the 10 s watchdog; unload or sidecar loss restores the
original process values. The host reads `OPENCODE_CONFIG_CONTENT` only at server start, so Auto JB
instructions are also carried into model requests through the session `context` hook, and skipped
when the host instruction loader already includes the same file.

## Known limits of the plugin API

- No window-backdrop hook in the plugin API, so the plugin writes the background image/video
  path, opacity, blur, fit and pause state into OpenCode Rune's host look file
  (`%APPDATA%\rune-opencode\infinite\infinite-look.json`, stable channel
  `%APPDATA%\rune-opencode.stable\infinite\infinite-look.json`). Stock Rune 2.67.0 paints the
  wallpaper from that file at launch only: apply a plugin-side edit by closing and reopening
  Rune (Rune's own Personalization dialog edits live; its Import keeps the running window's
  background and rewrites the file). Live plugin writes would need a watcher in the Rune host.
  Official `ai.opencode.desktop` 2.6.6 has no native infinite wallpaper renderer, so the file is
  written but not painted there.
- `Theme` is read-only and there is no global zoom or host-window opacity setter: theme choice,
  zoom percent and native window opacity are stored/summarized rather than applied host-wide.
- Token totals come from `opencode.db`; the per-IP bucket needs the fork host's SSE usage stream,
  which the plugin API does not expose, so `ipTokens` stays empty in the plugin build.
- Auto-resume of paused `/goal` chats is owned by the fork engine; the plugin's auto-resume runs
  on `session.execution.failed` after a successful rotation (when Auto-rotate is on). A synthetic
  `continue` (`ctx.session.synthetic`, `metadata.autoResume = true`) wakes the session without an
  extra user bubble. Rotation always skips the new-IP probe (about 3 to 4 s instead of about 7 s);
  if the new IP is already limited the next failure rotates again, and the retry hook still retries
  the same request immediately when the host invokes it. Trailing `continue` turns that failed
  without returning content are reverted back to the first barren `continue` before the next resume;
  a `continue` that produced output is never reverted. The engine waits for the session to go idle
  and retries `revert/stage` on HTTP 409 so cleanup is not skipped while the session is active.
- Win+H dictation is triggered through `Process.RunAsync` (`keybd_event`), so it needs Windows.

## License

GPL-3.0-only, matching the engine it bundles.
