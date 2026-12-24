// Status dialog/panel content and token readouts for the Desktop GUI half. CommonJS, required
// by gui/init.js. Every value comes from the sidecar control API on 127.0.0.1:18130.

const fmt = require("./format");
const glass = require("./glass");

let _glassLook = null;
let _glassState = null;

function tc(ui, kind) {
    return glass.glassText(ui, kind, _glassLook, _glassState);
}

function card(ui, key, title, hint, children) {
    return glass.glassCard(ui, key, title, hint, children, _glassLook, _glassState);
}

function button(ui, key, text, opts) {
    const o = opts || {};
    const active = o.variant === "primary" || o.pressed === true;
    return glass.glassChip(ui, key, text, active, !!o.disabled, o.onPress, o.help, _glassLook, _glassState, {
        minW: o.minW !== undefined ? o.minW : active ? 76 : undefined,
    });
}

function statLine(ui, label, value, color) {
    return ui.row({ w: "full", gap: 8, align: "center" }, [
        ui.text(label, { size: 12, color: tc(ui, "weak"), w: 110, shrink: false }),
        ui.text(String(value ?? "-"), { size: 12, color: color || tc(ui, "base"), tabular: true, selectable: true, wrap: true }),
    ]);
}

function tokenCompact(value) {
    if (value === undefined || value === null || value === "" || !Number.isFinite(Number(value))) return "not available";
    return fmt.formatCompact(value);
}

function tokenExact(value) {
    if (value === undefined || value === null || value === "" || !Number.isFinite(Number(value))) return "not available";
    return fmt.formatExact(value);
}

// Compact metric tile for the 2-column token grid.
function statTile(ui, key, label, value, hint) {
    return ui.col(
        {
            key,
            w: "full",
            px: 12,
            py: 9,
            gap: 2,
            radius: 9,
            fill: "surface-1",
            border: "border-weak",
            borderWidth: 1,
        },
        [
            ui.text(label, { size: 11, color: tc(ui, "weak"), noWrap: true }),
            ui.text(String(value ?? "-"), {
                size: 13,
                weight: "semibold",
                color: tc(ui, "strong"),
                tabular: true,
                selectable: true,
                noWrap: true,
            }),
            hint ? ui.text(hint, { size: 11, color: tc(ui, "weak"), tabular: true, wrap: true }) : null,
        ].filter(Boolean),
    );
}

const ROUTE_INFO = {
    AUTO: ["Auto", "Tries WARP, public proxies and Tor in order; moves on when a route runs out of clean IPs."],
    WARP: ["WARP", "Cloudflare WARP tunnel, built into OpenCode."],
    TOR: ["Tor", "Tor network. Changes exit node on rotation."],
    PROXY: ["Proxy", "Your proxy list, or the free list when empty."],
    SOCKS: ["SOCKS5", "Your SOCKS5 servers through a local bridge."],
    MULLVAD: ["Mullvad", "Mullvad app server switcher."],
    WINDSCRIBE: ["Windscribe", "Windscribe app server switcher."],
    PSIPHON: ["Psiphon", "Psiphon network. Changes exit country on rotation."],
    LANTERN: ["Lantern", "Lantern network. Changes server on rotation."],
    URNETWORK: ["URnetwork", "URnetwork. Residential exits."],
    NONE: ["None", "Direct connection, no proxy."],
};

function routeReadiness(id, status, options) {
    const routes = (status && status.routes) || null;
    if (id === "NONE") return { ready: true, detail: "Direct connection, no proxy." };
    if (id === "AUTO") return { ready: true, detail: ROUTE_INFO.AUTO[1] };
    if (id === "WARP") {
        const declared = options.warpEngine;
        const engine = declared === "builtin" || declared === "client" ? declared : "auto";
        const builtinReady = !!routes && routes.wireproxy === true;
        const clientReady = !!status && status.warp === true;
        const ready = engine === "builtin" ? builtinReady
            : engine === "client" ? clientReady
            : builtinReady || clientReady;
        const engineLabel = engine === "auto"
            ? "Automatic (Cloudflare app or built-in tunnel)"
            : engine === "client" ? "Cloudflare app" : "Built-in tunnel";
        return {
            ready,
            detail: ready
                ? `Engine: ${engineLabel}`
                : engine === "builtin"
                  ? "Built-in tunnel (wireproxy) is missing; open Advanced to pick another engine."
                  : engine === "client"
                    ? "Cloudflare WARP app is not installed; install it or open Advanced to pick another engine."
                    : "No WARP engine is available; install the Cloudflare app or check the built-in tunnel.",
        };
    }
    if (id === "TOR") {
        const ready = !!routes && routes.tor === true;
        return {
            ready,
            detail: !ready
                ? "Tor binary is not staged in plugin/sidecar/bin/tor."
                : status.tor
                  ? "Tor is the active route."
                  : "Starts Tor when selected.",
        };
    }
    if (id === "PROXY") {
        const custom = typeof options.custom === "string" ? options.custom : "";
        const n = custom.split(/\s+/).filter(Boolean).length;
        const hasRotateUrl = typeof options.rotateUrl === "string" && options.rotateUrl.length > 0;
        return {
            ready: true,
            detail: n ? `${n} proxies in your list${hasRotateUrl ? " with a Change-IP URL" : ""}`
                : "Free public proxy list (set your own list in Advanced).",
        };
    }
    if (id === "SOCKS") {
        const socks = typeof options.socks === "string" ? options.socks : "";
        const n = socks.split(/\s+/).filter(Boolean).length;
        return n
            ? { ready: true, detail: `${n} SOCKS5 servers configured` }
            : { ready: false, detail: "Add SOCKS5 servers in Advanced first." };
    }
    if (id === "MULLVAD" || id === "WINDSCRIBE") {
        const key = id === "MULLVAD" ? "mullvad" : "windscribe";
        const hasApp = !!routes && routes[key] === true;
        const locations = typeof options.vpnLocations === "string" ? options.vpnLocations : "";
        return {
            ready: hasApp,
            detail: hasApp
                ? `${ROUTE_INFO[id][1]}${locations ? ` Locations: ${locations}` : ""}`
                : `${ROUTE_INFO[id][0]} app is not installed on this computer.`,
        };
    }
    if (id === "PSIPHON" || id === "LANTERN") {
        const key = id === "PSIPHON" ? "psiphon" : "lantern";
        const ready = !!routes && routes[key] === true;
        return {
            ready,
            detail: ready
                ? ROUTE_INFO[id][1]
                : `${ROUTE_INFO[id][0]} helper is not bundled in plugin/sidecar/bin.`,
        };
    }
    return { ready: true, detail: ROUTE_INFO[id] ? ROUTE_INFO[id][1] : id };
}

function diagnosticsText(state, look) {
    const s = state.status;
    const o = state.options || {};
    const lines = ["OpenCode Infinite diagnostics"];
    if (s) {
        lines.push(`mode: ${s.mode} (active route ${s.active || "NONE"})`);
        lines.push(`exit IP: ${s.ip || "(none yet)"}`);
        lines.push(`proxy: ${s.proxy || "(direct)"}`);
        lines.push(`rotating: ${s.rotating ? "yes" : "no"}, recovering: ${s.recovering ? "yes" : "no"}`);
        lines.push(`spent exits: ${s.burned}`);
        lines.push(`gate: ${s.gate}, control: ${s.control}`);
        if (s.message) lines.push(`message: ${s.message}`);
    } else {
        lines.push("sidecar: not answering on 127.0.0.1:18130");
    }
    lines.push(`options: auto=${o.auto !== false} attempts=${o.attempts ?? 15} country=${o.country || "(any)"} warpEngine=${o.warpEngine || "auto"} warpStable=${!!o.warpStable} failClosed=${!!o.failClosed} chainProxiesViaWarp=${!!o.chainProxiesViaWarp} rotateForever=${!!o.rotateForever} autoResumeGoal=${!!o.autoResumeGoal}`);
    lines.push(`look: showAllModes=${!!look.showAllModes} verboseStatus=${!!look.verboseStatus} winDictation=${!!look.winDictation}`);
    if (state.diagnostics) {
        lines.push("--- engine log ---");
        lines.push(String(state.diagnostics));
    }
    return lines.join("\n");
}

function limitRows(ui, t) {
    const limitEvents = t && Array.isArray(t.limitEvents) ? t.limitEvents : [];
    return limitEvents.length
        ? limitEvents.slice(-8).reverse().map((e, i) =>
              ui.text(fmt.limitEventLine(e), { key: `inf-limit-${i}`, size: 12, color: e.recoveredAt ? tc(ui, "weak") : tc(ui, "warning"), wrap: true }),
          )
        : [ui.text("No limit events recorded yet.", { size: 12, color: tc(ui, "weak") })];
}

function renderStatus(view, env, kind) {
    const { ui, state, look, actions } = env;
    _glassLook = look || null;
    _glassState = state || null;
    const g = glass.palette(ui, _glassLook, _glassState);
    const s = state.status;
    const opt = state.options || {};
    const busy = !!state.busy;
    const compact = kind === "panel";
    if (!s) {
        return ui.col({ key: "inf-status-offline", w: "full", gap: 10, pad: 16 }, [
            ui.text("OpenCode Infinite", { size: 16, weight: "semibold" }),
            ui.text("Sidecar is not answering on 127.0.0.1:18130.", { size: 13, color: tc(ui, "danger") }),
            ui.text("Start the OpenCode server with the plugin enabled, or check that sidecar/bin/infinite-sidecar.exe exists.",
                { size: 12, color: tc(ui, "weak"), wrap: true }),
            ui.row({ w: "full", gap: 8 }, [
                button(ui, "inf-offline-refresh", "Retry", { variant: "primary", onPress: () => actions.load(true) }),
            ]),
        ]);
    }

    const sum = fmt.statusSummary(s, look);
    const actionNote = state.actionMessage || s.message || "";
    const modeLine = `${s.mode}${s.active && s.active !== s.mode ? ` \u00b7 active route ${s.active}` : ""}`;

    // Hero: state, exit IP, primary actions in one surface.
    const hero = ui.col(
        {
            key: "inf-status-hero",
            w: "full",
            px: 16,
            py: 14,
            gap: 12,
            radius: 12,
            fill: g.cardGradient[0],
            border: g.cardBorder,
            borderWidth: 1,
        },
        [
            ui.row({ w: "full", gap: 10, align: "center" }, [
                ui.box({ key: "inf-live-dot", w: 10, h: 10, radius: 5, fill: sum.dot, shrink: false }),
                ui.col({ grow: 1, minW: 0, gap: 2 }, [
                    ui.text(sum.text, { size: 15, weight: "semibold", color: tc(ui, "strong"), wrap: true }),
                    ui.text(modeLine, { size: 12, color: tc(ui, "weak"), wrap: true }),
                ]),
            ]),
            ui.row({ w: "full", gap: 10, align: "start" }, [
                ui.col({ grow: 1, minW: 0, gap: 2 }, [
                    ui.text("Exit IP", { size: 11, color: tc(ui, "weak") }),
                    ui.text(s.ip || "(none yet)", {
                        size: 14,
                        weight: "semibold",
                        color: s.ip ? tc(ui, "strong") : tc(ui, "weak"),
                        tabular: true,
                        selectable: true,
                        wrap: true,
                    }),
                ]),
                ui.col({ grow: 1, minW: 0, gap: 2 }, [
                    ui.text("Proxy", { size: 11, color: tc(ui, "weak") }),
                    ui.text(s.proxy || "(direct)", { size: 12, color: tc(ui, "base"), tabular: true, wrap: true }),
                ]),
            ]),
            ui.row({ key: "inf-status-actions", w: "full", gap: 6, wrap: true, align: "center" }, [
                button(ui, "inf-conn-fix", "Fix connection", {
                    variant: "primary",
                    disabled: busy || !!s.rotating,
                    help: "Finds a working route: runs auto-connect in Auto, otherwise rotates the current route.",
                    onPress: () => actions.fixConnection(),
                }),
                button(ui, "inf-newip", "Change IP", {
                    disabled: busy,
                    help: "Same connection, a different exit IP, checked before it is used. Keeps your chat and sign-in.",
                    onPress: () => actions.newIp(),
                }),
                button(ui, "inf-conn-stop", "Stop", {
                    help: "Stops the running connection change so another mode can be chosen without waiting for the lock.",
                    onPress: () => actions.stopRotation(),
                }),
                button(ui, "inf-checkip", "Check IP", {
                    disabled: busy,
                    help: "Probes the exit IP currently in use.",
                    onPress: () => actions.checkIp(),
                }),
                button(ui, "inf-status-refresh", "Refresh", { onPress: () => actions.load(true) }),
                button(ui, "inf-status-copy", "Copy diagnostics", {
                    help: "Copies the mode, the options, the route list and the engine log as text.",
                    onPress: () => actions.copyDiagnostics(),
                }),
            ]),
            actionNote
                ? ui.text(actionNote, { size: 12, color: s.ok === false || state.actionOk === false ? tc(ui, "danger") : tc(ui, "weak"), wrap: true })
                : null,
        ].filter(Boolean),
    );

    const routes = fmt.MODES.filter(([id]) => look.showAllModes || id === "AUTO" || id === "NONE" || id === "WARP" || id === "TOR").map(([id, label]) => {
        const info = routeReadiness(id, s, opt);
        const active = (s.mode || "NONE") === id;
        const missingProgram = !info.ready && (id === "MULLVAD" || id === "WINDSCRIBE" || id === "PSIPHON" || id === "LANTERN");
        const needsSettings = !info.ready && !missingProgram && id === "SOCKS";
        const unavailable = !info.ready && !missingProgram && !needsSettings;
        return ui.row(
            {
                key: `inf-diag-${id}`,
                w: "full",
                px: 16,
                py: 10,
                gap: 10,
                align: "center",
                fill: active ? g.rowActiveFill : undefined,
                hover: active ? undefined : g.rowHover,
                hoverTransition: 0.15,
            },
            [
                ui.box({
                    key: `inf-diag-dot-${id}`,
                    w: 3,
                    h: 24,
                    radius: 999,
                    fill: active ? ui.hex(g.accent) : ui.hex("#00000000"),
                    shrink: false,
                }),
                ui.col({ grow: 1, minW: 0, gap: 2 }, [
                    ui.row({ gap: 7, align: "center" }, [
                        ui.text(label, { size: 13, weight: active ? "semibold" : "medium", color: tc(ui, "strong") }),
                        active ? ui.text("in use", { size: 11, weight: "medium", color: tc(ui, "success") }) : null,
                        busy ? ui.text("busy", { size: 11, weight: "medium", color: tc(ui, "warning") }) : null,
                    ].filter(Boolean)),
                    ui.text(info.detail, { size: 12, color: tc(ui, "weak"), wrap: true }),
                ]),
                active
                    ? null
                    : missingProgram
                      ? ui.text("Not installed", { size: 12, color: tc(ui, "weak") })
                      : unavailable
                        ? ui.text("Not available", { size: 12, color: tc(ui, "weak") })
                        : button(ui, `inf-use-${id}`, needsSettings ? "Settings" : "Use", {
                              disabled: (busy && id !== "NONE") || (!info.ready && !needsSettings),
                              onPress: () =>
                                  needsSettings
                                      ? actions.openSettingsTab("advanced")
                                      : actions.setMode(id),
                          }),
            ].filter(Boolean),
        );
    });

    const history = state.history || [];
    const historyLines = history.length
        ? history.slice().reverse().map((h, i) =>
              ui.text(fmt.historyLine(h), { key: `inf-hist-${i}`, size: 12, color: h.ok ? tc(ui, "weak") : tc(ui, "danger"), wrap: true }),
          )
        : [ui.text("No changes yet.", { size: 12, color: tc(ui, "weak") })];

    const t = state.tokens || null;
    const tokenLines = t
        ? [
              statLine(ui, "All time", `${tokenCompact(t.allTime?.total)} (${tokenExact(t.allTime?.total)})`),
              statLine(ui, "Input", tokenExact(t.allTime?.input)),
              statLine(ui, "Output", tokenExact(t.allTime?.output)),
              statLine(ui, "Reasoning", tokenExact(t.allTime?.reasoning)),
              statLine(ui, "Cache read", tokenExact(t.allTime?.cacheRead)),
              statLine(ui, "Cache write", tokenExact(t.allTime?.cacheWrite)),
              statLine(ui, "This IP", `${tokenCompact(t.ipTokens?.total)} (${tokenExact(t.ipTokens?.total)})${t.ip ? ` \u00b7 ${t.ip}` : ""}`),
              statLine(ui, "IP changes", t.ipCount != null && Number.isFinite(Number(t.ipCount)) ? t.ipCount : "not available"),
              statLine(ui, "Open limit events", t.openLimitEvents != null ? t.openLimitEvents : 0),
              statLine(ui, "Last recovery", fmt.formatDuration(t.latestRecoveryMs)),
              statLine(ui, "Avg recovery", fmt.formatDuration(t.avgRecoveryMs)),
          ]
        : [ui.text("Token statistics not loaded yet.", { size: 12, color: tc(ui, "weak") })];



    const perExit = t && Array.isArray(t.perExit) ? t.perExit : [];
    const exitLines = perExit.length
        ? perExit.slice(0, 8).map((e, i) => {
              const rate = Number(e.successRate);
              const pct = Number.isFinite(rate) ? `${Math.round(rate * 100)}%` : "n/a";
              return ui.text(`${e.ip || "unknown"} \u00b7 ok ${e.ok ?? 0}/${e.total ?? 0} \u00b7 ${pct}`, {
                  key: `inf-exit-${i}`,
                  size: 12,
                  color: tc(ui, "weak"),
                  tabular: true,
                  wrap: true,
              });
          })
        : [ui.text("No exit history yet.", { size: 12, color: tc(ui, "weak") })];

    const detailsChildren = [
        statLine(ui, "Spent exits", s.burned),
        statLine(ui, "Rotating", s.rotating ? "yes" : "no"),
        statLine(ui, "Recovering", s.recovering ? "yes" : "no"),
        statLine(ui, "Gate", s.gate || "http://127.0.0.1:18120"),
        statLine(ui, "WARP tunnel", s.warp_direct ? "ready" : "not available"),
        statLine(ui, "Tor", s.tor ? "active" : "not active"),
    ];

    const children = [
        hero,
        card(ui, "inf-card-routes", "Routes", "What works on this computer, and the fix if something does not.", [
            ui.col({ w: "full", gap: 0 }, routes),
            look.showAllModes
                ? null
                : ui.row({ w: "full", gap: 8, align: "center", wrap: true }, [
                      ui.text("More options (SOCKS5, Psiphon, Lantern, URnetwork, Mullvad, Windscribe) show with Advanced mode.",
                          { size: 12, color: tc(ui, "weak"), wrap: true, grow: 1 }),
                      button(ui, "inf-show-all", "Advanced mode", { onPress: () => actions.toggleLook({ showAllModes: true }) }),
                  ]),
        ].filter(Boolean)),
        card(ui, "inf-card-live", "Live route", "Engine state behind the summary.", detailsChildren),
        card(ui, "inf-card-tokens", "Tokens", "Usage the engine watched on this machine.", tokenLines),
        card(ui, "inf-card-limit-events", "Limit events & recovery", "Provider limit hits and how long recovery took.", limitRows(ui, t)),
        card(ui, "inf-card-exit-health", "Exit health", "Success rate per exit IP from connection history.", exitLines),
        card(ui, "inf-card-history", "Recent connection changes", "The last ten changes on this computer.", historyLines),
        card(ui, "inf-card-shortcuts", "More", "", [
            ui.row({ w: "full", gap: 6, wrap: true, align: "center" }, [
                button(ui, "inf-open-settings", "Settings", { onPress: () => actions.openSettingsTab("basic") }),
                button(ui, "inf-open-agents", "Auto JB", { onPress: () => actions.openAgents() }),
                button(ui, "inf-open-providers", "Providers", { onPress: () => actions.openSettingsTab("providers") }),
                button(ui, "inf-toggle-all", look.showAllModes ? "Fewer modes" : "Show every mode", {
                    onPress: () => actions.toggleLook({ showAllModes: !look.showAllModes }),
                }),
                look.winDictation ? button(ui, "inf-dictate", "Voice typing (Win+H)", { onPress: () => actions.dictate() }) : null,
            ].filter(Boolean)),
        ]),
        state.diagnostics
            ? card(ui, "inf-card-diaglog", "Engine log", "", [
                  ui.text(String(state.diagnostics), { size: 11, mono: true, color: tc(ui, "weak"), selectable: true, wrap: true }),
              ])
            : null,
    ].filter(Boolean);

    const content = ui.col({ key: "inf-status-root", w: "full", gap: 12, pad: compact ? 12 : 14, scrollY: !compact }, children);
    if (compact) {
        return glass.wrapSurface(
            ui,
            "inf-status-panel-glass",
            look,
            state,
            null,
            ui.col({ key: "inf-status-panel-scroll", w: "full", grow: 1, minH: 0, scrollY: true }, [content]),
            { radius: 0, borderWidth: 0 },
        );
    }
    return content;
}

function renderTokens(view, env) {
    const { ui, state, look, actions } = env;
    _glassLook = look || null;
    _glassState = state || null;
    const t = state.tokens;
    const tiles = t
        ? [
              statTile(ui, "inf-tk-total", "All time", tokenCompact(t.allTime?.total), tokenExact(t.allTime?.total)),
              statTile(ui, "inf-tk-ip", "This IP", tokenCompact(t.ipTokens?.total), `${tokenExact(t.ipTokens?.total)}${t.ip ? ` \u00b7 ${t.ip}` : ""}`),
              statTile(ui, "inf-tk-input", "Input", tokenCompact(t.allTime?.input), tokenExact(t.allTime?.input)),
              statTile(ui, "inf-tk-output", "Output", tokenCompact(t.allTime?.output), tokenExact(t.allTime?.output)),
              statTile(ui, "inf-tk-reasoning", "Reasoning", tokenCompact(t.allTime?.reasoning), tokenExact(t.allTime?.reasoning)),
              statTile(ui, "inf-tk-cache-read", "Cache read", tokenCompact(t.allTime?.cacheRead), tokenExact(t.allTime?.cacheRead)),
              statTile(ui, "inf-tk-cache-write", "Cache write", tokenCompact(t.allTime?.cacheWrite), tokenExact(t.allTime?.cacheWrite)),
              statTile(ui, "inf-tk-ipcount", "IP changes", t.ipCount != null && Number.isFinite(Number(t.ipCount)) ? t.ipCount : "not available", "Exit switches this run"),
          ]
        : [ui.text("Token statistics not loaded yet.", { size: 12, color: tc(ui, "weak") })];
    const perExit = t && Array.isArray(t.perExit) ? t.perExit : [];
    const exitLines = perExit.length
        ? perExit.slice(0, 12).map((e, i) => {
              const rate = Number(e.successRate);
              const pct = Number.isFinite(rate) ? `${Math.round(rate * 100)}%` : "n/a";
              return ui.text(`${e.ip || "unknown"} \u00b7 ok ${e.ok ?? 0}/${e.total ?? 0} \u00b7 ${pct}`, {
                  key: `inf-tk-exit-${i}`,
                  size: 12,
                  color: tc(ui, "weak"),
                  tabular: true,
                  wrap: true,
              });
          })
        : [ui.text("No exit history yet.", { size: 12, color: tc(ui, "weak") })];

    const summary = t
        ? [
              ui.row({ w: "full", gap: 8, wrap: true, align: "center" }, [
                  statTile(ui, "inf-tk-open-limits", "Open limit events", t.openLimitEvents != null ? t.openLimitEvents : 0, "Still recovering"),
                  statTile(ui, "inf-tk-latest-rec", "Last recovery", fmt.formatDuration(t.latestRecoveryMs), "Most recent limit recovery"),
                  statTile(ui, "inf-tk-avg-rec", "Avg recovery", fmt.formatDuration(t.avgRecoveryMs), "Across recovered events"),
              ]),
          ]
        : [];

    return ui.col({ key: "inf-tokens-body", w: "full", gap: 12 }, [
        ui.row({ w: "full", gap: 6, align: "center", wrap: true }, [
            button(ui, "inf-tokens-refresh", "Refresh", { onPress: () => actions.loadTokens() }),
            button(ui, "inf-tokens-reset-ip", "Start a new IP bucket", {
                disabled: true,
                help: "The fork resets the IP bucket when the exit IP changes; the sidecar follows the same rule.",
            }),
        ]),
        state.tokensStale ? ui.text("Refresh failed. Displayed counts may be out of date.", { size: 12 }) : null,
        t && state.tokenBase != null ? ui.text(
            "Since first sample or counter reset: " + tokenExact(t.allTime.total - state.tokenBase)
            + " tokens across tracked activity. This is not the provider's remaining quota.",
            { size: 12, wrap: true }) : null,
        t
            ? ui.col({ key: "inf-tokens-grid", w: "full", cols: 2, gap: 8 }, tiles)
            : tiles[0],
        ...summary,
        t
            ? card(ui, "inf-tk-limit-card", "Limit events & recovery", "Provider limit hits and recovery durations.", limitRows(ui, t))
            : null,
        t ? card(ui, "inf-tk-exit-card", "Exit health", "Success rate per exit IP.", exitLines) : null,
    ].filter(Boolean));
}

module.exports = { renderStatus, renderTokens, diagnosticsText, ROUTE_INFO };
