# OpenCode Infinite plugin

## Session recovery (experimental)

Install the GUI and server from the same revision. In General, Timed retry uses the shared
sidecar auto preference. The server uses the provider wait time on quota errors and leaves
the route unchanged. Turn it off before a request to disable scheduling. A retry already handed
to OpenCode is controlled by the host. A missing or invalid delay requires manual action.
One attempt is allowed per session during the wait plus five minutes. Timers are in memory.
After a terminal failure the fallback needs a known idle session and a readable local
OpenCode service. It sends a synthetic continuation, never reverts chat history, and cancels
pending work on interruption, new execution, stream loss or plugin unload. No dedicated goal
restart is performed. The status panel reports the last observed activity across sessions.
Provider identity is available after a retry hook. Token totals are local observations.

For Linux NetworkManager only, set INFINITE_VPN_UUID to a VPN or WireGuard profile UUID
in the OpenCode server environment before launch. This opts into reconnecting that same
profile after a network error, including if you manually disconnected it after it was observed
active. Unset the variable and restart the server to disable. No quota error triggers a VPN
connection. No credentials or elevated commands are requested. Other platforms use manual VPN
controls. Run the offline tests with Node 24 from plugin/ using
`node tests/recovery.test.mjs` and `node tests/session-simulation.mjs`.

```text
infinite-sidecar.exe (Rust, plugin/sidecar)
  built from the vendored infinite-core + infinite-tokens engine
  control API 127.0.0.1:18130   <- plugin server, TUI and Desktop GUI
  gate proxy  127.0.0.1:18120   <- HTTP_PROXY / HTTPS_PROXY / ALL_PROXY

server half (src/index.ts)
  retry hook: bounded retry after a provider-specified wait
  events: usage accounting and idle-session recovery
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

- **General**: connection overview, usage details, timed retry, route preferences and interface options.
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

## Wallpaper on Desktop and in Kitty

In Infinite settings → Personalize, enter an absolute PNG or JPEG path on the sidecar machine
(up to 11 MiB), choose Save & preview and pick 10%, 20% or 35%. Off hides the image and keeps
the preview. Clear also removes the shared path. Start with a small PNG. The sidecar must
support GET /look/wallpaper-data. Keep the sidecar local and only choose non-sensitive images.
The official Desktop overlay is above the text. Opacity starts at zero and is saved locally.
The Infinite fork still reads its native wallpaper at startup. Leave the overlay off there.

From the plugin directory with Node 18+, run `node src/wallpaper.mjs check` to resolve the
shared PNG, or `node src/wallpaper.mjs kitty --shared` to open OpenCode in a new Kitty window.
You can substitute an absolute PNG path for --shared. This requires kitty and opencode on PATH.
Use a transparent TUI theme so the terminal background is visible. Closing the window discards
the terminal overrides. No terminal configuration files are edited.

Manual check on official Linux Desktop 2.6.7: load the GUI with a working sidecar, save a PNG,
check the preview, enable 20%, click the model selector, restart and verify persistence.
Switch Off and Clear. Repeat with a missing file and check that the old overlay disappears.
The visual smoke test used simulated sidecar responses. Live RPC and Kitty require separate checks.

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

- Desktop exposes window.overlay but no native wallpaper layer. Video and blur require the fork.
- `Theme` is read-only and there is no global zoom or host-window opacity setter: theme choice,
  zoom percent and native window opacity are stored/summarized rather than applied host-wide.
- Token totals come from `opencode.db`; the per-IP bucket needs the fork host's SSE usage stream,
  which the plugin API does not expose, so `ipTokens` stays empty in the plugin build.
- Win+H dictation is triggered through `Process.RunAsync` (`keybd_event`), so it needs Windows.

## License

GPL-3.0-only, matching the engine it bundles.
