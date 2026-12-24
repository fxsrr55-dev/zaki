// The Infinite settings dialog: macOS Settings / Linear-style 2-pane layout with a pinned left
// navigation sidebar and clean divider-separated grouped rows on the right.
// Standalone AGENTS.md (Auto JB) dialog uses the same section primitives.
// CommonJS: required by gui/init.js.

const fmt = require("./format");
const glass = require("./glass");
const lookMod = require("./look");

const DEFAULT_AGENTS_MAX_CHARS = 750000;

function positiveNumber(first, second) {
    for (const value of [first, second]) {
        if (value == null || value === "") continue;
        const n = Number(value);
        if (Number.isFinite(n) && n > 0) return n;
    }
    return NaN;
}

// Current render context populated by renderSettings / renderAgents so helpers stay concise.
let _glassLook = lookMod.DEFAULT_LOOK;
let _glassState = null;

function tc(ui, kind) {
    return glass.glassText(ui, kind, _glassLook, _glassState);
}

function titleStyle(ui, extra) {
    return { size: 13, weight: "semibold", color: tc(ui, "strong"), ...(extra || {}) };
}

function group(ui, key, title, hint, rows) {
    return glass.sectionGroup(ui, key, title, hint, rows, _glassLook, _glassState);
}

function row(ui, key, title, description, control) {
    return glass.settingRow(ui, key, title, description, control, _glassLook, _glassState);
}

function block(ui, key, children) {
    return glass.settingBlock(ui, key, children);
}

function toggleRow(ui, id, title, description, checked, onChange, disabled) {
    return glass.inlineToggleRow(ui, id, title, description, checked, onChange, disabled, _glassLook, _glassState);
}

function pageHead(ui, key, title, description) {
    return glass.pageHeader(ui, key, title, description, _glassLook, _glassState);
}

function statRow(ui, key, label, value) {
    return glass.statGridRow(ui, key, label, value, _glassLook, _glassState);
}

function button(ui, key, text, opts) {
    const o = opts || {};
    const active = o.variant === "primary" || o.pressed === true;
    return glass.glassChip(ui, key, text, active, !!o.disabled, o.onPress, o.help, _glassLook, _glassState, {
        minW: o.minW !== undefined ? o.minW : active ? 68 : undefined,
    });
}

function chip(ui, key, label, active, disabled, onPress, help) {
    return glass.glassChip(ui, key, label, active, disabled, onPress, help, _glassLook, _glassState);
}

function checkboxRow(ui, key, label, checked, onChange, disabled) {
    return ui.row(
        { key, w: "full", gap: 10, align: "center" },
        [
            ui.text(label, { size: 13, color: tc(ui, "base"), grow: 1, minW: 0 }),
            glass.glassSwitch(ui, `${key}-switch`, label, checked, onChange, disabled, _glassLook, _glassState),
        ],
    );
}

function field(ui, editor, placeholder, opts) {
    const o = opts || {};
    return ui.field({
        key: o.key,
        editor,
        placeholder,
        help: o.help || o.label || placeholder,
        secure: !!o.secure,
        multiline: !!o.multiline,
        mono: !!o.mono,
        disabled: !!o.disabled,
        w: o.w,
        minH: o.minH,
        h: o.h,
    });
}

function multilineField(ui, opts) {
    const o = opts || {};
    const inner = ui.field({
        key: o.key,
        editor: o.editor,
        placeholder: o.placeholder,
        help: o.help || o.label || o.placeholder,
        multiline: true,
        mono: o.mono !== false,
        disabled: !!o.disabled,
        opacity: o.disabled ? 0.55 : 1,
        h: o.h,
        w: "full",
    });
    return glass.glassMultilineShell(
        ui,
        o.key ? `${o.key}-shell` : undefined,
        inner,
        { w: o.w || "full", disabled: !!o.disabled },
        _glassLook,
        _glassState,
    );
}

function readEditor(editors, name) {
    const ed = editors[name];
    return ed ? ed.Text() : "";
}

function setEditor(editors, name, text) {
    const ed = editors[name];
    if (ed && ed.Text() !== text) ed.SetText(text || "");
}

function swatches(ui, editors, name, onPick) {
    return ui.row({ w: "full", gap: 6, wrap: true, align: "center" }, lookMod.SWATCHES.map(([label, hex]) =>
        ui.box({
            key: `${name}-sw-${hex}`,
            w: 20,
            h: 20,
            radius: 10,
            fill: ui.hex(hex),
            border: tc(ui, "weak"),
            borderWidth: 1,
            label,
            help: `${label} ${hex}`,
            cursor: "pointer",
            pressScale: 0.9,
            onPress: () => {
                setEditor(editors, name, hex);
                onPick(hex);
            },
        }),
    ));
}

function colorBlock(ui, editors, name, title, hint, onApply, onClear) {
    return block(ui, `inf-color-${name}`, [
        ui.row({ w: "full", gap: 12, wrap: true, align: "center" }, [
            ui.col({ grow: 1, minW: 0, gap: 2 }, [
                ui.text(title, titleStyle(ui)),
                hint ? ui.text(hint, { size: 12, color: tc(ui, "weak"), wrap: true }) : null,
            ].filter(Boolean)),
            ui.row({ gap: 6, align: "center", shrink: false }, [
                ui.box({ w: 112 }, [field(ui, editors[name], "#rrggbb", { label: title, w: "full" })]),
                button(ui, `${name}-apply`, "Apply", { variant: "primary", onPress: () => onApply(readEditor(editors, name).trim()) }),
                button(ui, `${name}-theme`, "Default", { onPress: () => onClear() }),
            ]),
        ]),
        swatches(ui, editors, name, (hex) => onApply(hex)),
    ]);
}

// ---------------------------------------------------------------- Sidebar

function sidebar(ui, state, actions) {
    const active = state.settingsTab || "basic";
    const pick = (id) => actions.setSettingsTab(id);
    const s = state.status;
    const sum = fmt.statusSummary(s, _glassLook);
    const g = glass.palette(ui, _glassLook, _glassState);

    const statusBadge = ui.col(
        {
            key: "inf-sb-status",
            w: "full",
            px: 10,
            py: 9,
            gap: 3,
            radius: 10,
            fill: g.rowFill,
            hover: g.rowHover,
            align: "start",
            role: "button",
            label: sum.text,
            help: "Open Status dialog",
            cursor: "pointer",
            hoverTransition: 0.15,
            onPress: () => actions.openStatus(),
        },
        [
            ui.row({ w: "full", gap: 7, align: "center" }, [
                ui.box({ key: "inf-sb-dot", w: 8, h: 8, radius: 4, fill: sum.dot, shrink: false }),
                ui.text(s ? (s.mode || "NONE") : "Offline", {
                    size: 12,
                    weight: "semibold",
                    color: tc(ui, "strong"),
                    noWrap: true,
                    grow: 1,
                }),
            ]),
            ui.text(s && s.ip ? s.ip : s ? sum.text : "Sidecar offline", {
                size: 11,
                color: tc(ui, "weak"),
                tabular: true,
                truncate: true,
                maxLines: 1,
            }),
        ],
    );

    const brand = ui.col({ key: "inf-sb-brand", w: "full", px: 10, pb: 8, gap: 1 }, [
        ui.text("Infinite", { size: 16, weight: "semibold", color: tc(ui, "strong") }),
        ui.text("Made by R1ch4rd and jekooo", { size: 11, color: tc(ui, "weak") }),
    ]);

    return glass.sidebarPanel(ui, "inf-settings-sidebar", [
        brand,
        glass.navGroup(ui, "inf-nav-conn", "Connection", [
            ["basic", "General"],
            ["advanced", "WARP & Routing"],
            ["proxies", "Proxies"],
        ], active, pick, _glassLook, _glassState),
        glass.navGroup(ui, "inf-nav-int", "Integrations", [
            ["providers", "Providers"],
        ], active, pick, _glassLook, _glassState),
        glass.navGroup(ui, "inf-nav-look", "Appearance", [
            ["personalization", "Personalize"],
        ], active, pick, _glassLook, _glassState),
        glass.navGroup(ui, "inf-nav-sys", "System", [
            ["system", "History & Reset"],
        ], active, pick, _glassLook, _glassState),
        ui.box({ grow: 1, minH: 8 }),
        statusBadge,
    ], _glassLook, _glassState);
}

// ---------------------------------------------------------------- General (basic)

function basicPage(view, env) {
    const { ui, state, look, editors, actions } = env;
    const opt = state.options || {};
    const busy = !!state.busy;

    return ui.col({ key: "inf-tab-basic", w: "full", gap: 22 }, [
        pageHead(ui, "inf-head-basic", "Connection",
            "Live service status and recovery preferences"),
        group(ui, "inf-health", "Connection overview", "Last observed activity across sessions", [
            row(ui, "health-provider", "Provider", state.health?.provider || "Waiting for a retry event",
                ui.text(state.status?.active || state.status?.mode || "Offline", { size: 12, weight: "semibold" })),
            row(ui, "health-vpn", "VPN profile", state.health?.vpn || "Unavailable",
                ui.text(state.status?.ip || "IP unavailable", { size: 12 })),
            row(ui, "health-usage", "Recorded tokens", state.tokensStale ? "Last update failed" : "All tracked usage · remaining quota unknown",
                button(ui, "usage-open", String(state.tokens?.allTime?.total ?? "—") + " · Details", { onPress: () => actions.openUsage() })),
        ]),
        group(ui, "inf-recovery", "Session recovery", state.health?.detail || "Waiting for server status", [
            toggleRow(ui, "inf-t-auto", "Timed retry",
                "One retry when the provider gives a wait time. Otherwise resume manually.",
                opt.auto !== false, (on) => actions.saveOptions({ auto: on }), busy || !state.status),
        ]),
        group(ui, "inf-card-attempts", "Rotation tuning", "", [
            row(ui, "inf-row-country", "Exit country",
                "Two-letter code (e.g. ES, DE). Leave empty for any country.", [
                    ui.box({ w: 88, shrink: false }, [field(ui, editors.country, "Any", { label: "Country", w: "full" })]),
                    button(ui, "inf-country-save", "Save", {
                        variant: "primary",
                        minW: 68,
                        disabled: busy,
                        onPress: () => actions.saveOptions({ country: readEditor(editors, "country").trim().toUpperCase() }),
                    }),
                ]),
            row(ui, "inf-row-attempts", "Attempts per rotation",
                "IPs to test before stopping (15-50, default 15).", [
                    ui.box({ w: 72, shrink: false }, [field(ui, editors.attempts, "15", { label: "Attempts", w: "full", disabled: !!opt.rotateForever })]),
                    button(ui, "inf-attempts-save", "Save", {
                        variant: "primary",
                        minW: 68,
                        disabled: busy || !!opt.rotateForever,
                        onPress: () => {
                            const raw = parseInt(readEditor(editors, "attempts").trim(), 10);
                            const attempts = Number.isFinite(raw) ? Math.max(15, Math.min(50, raw)) : 15;
                            actions.saveOptions({ attempts });
                        },
                    }),
                ]),
            toggleRow(ui, "inf-cb-rotate-forever", "Rotate until it works",
                "Keeps rotating indefinitely until a clean IP succeeds.",
                !!opt.rotateForever, (on) => actions.saveOptions({ rotateForever: on }), busy),
        ]),
        group(ui, "inf-card-modes", "Interface", "", [
            toggleRow(ui, "inf-t-all", "Show every connection mode",
                look.showAllModes
                    ? "Advanced mode is on: every connection mode shows in the bottom bar and Status."
                    : "Advanced mode is off: only Auto and None show in the bottom bar.",
                look.showAllModes, (on) => actions.toggleLook({ showAllModes: on })),
            toggleRow(ui, "inf-t-verbose", "Full status detail",
                "Shows IP, timings, and resumed state in the bottom-right corner.",
                look.verboseStatus, (on) => actions.toggleLook({ verboseStatus: on })),
            toggleRow(ui, "inf-t-dictate", "Voice dictation (Win+H)",
                "Shows the microphone shortcut in Status, the bottom bar, and composer pill.",
                look.winDictation, (on) => actions.toggleLook({ winDictation: on })),
        ]),
    ]);
}

// ---------------------------------------------------------------- WARP & Routing (advanced)

function warpPage(view, env) {
    const { ui, state, actions } = env;
    const opt = state.options || {};
    const busy = !!state.busy;

    const engineDesc = [
        ["auto", "Automatic", "Uses the Cloudflare app when installed, built-in tunnel otherwise."],
        ["builtin", "Built into OpenCode", "Nothing to install: self-registered tunnel that rotates per request."],
        ["client", "Cloudflare app", "Uses the installed WARP client proxy on port 40000 with built-in fallback."],
    ];

    return ui.col({ key: "inf-tab-advanced", w: "full", gap: 22 }, [
        pageHead(ui, "inf-head-warp", "WARP & Routing",
            "Choose the WARP backend and control how tunnel failures and chaining behave."),
        group(ui, "inf-card-warp", "WARP engine", "", [
            block(ui, "inf-warp-list", engineDesc.map(([val, title, hint]) =>
                glass.glassSelectRow(ui, `inf-warp-${val}`, title, hint,
                    (opt.warpEngine || "auto") === val,
                    () => actions.saveOptions({ warpEngine: val }),
                    _glassLook, _glassState),
            )),
            toggleRow(ui, "inf-t-warp-stable", "Reinforced WARP for restrictive networks",
                "Fixes WARP dropping on some Wi-Fi networks: more Cloudflare endpoints, safe MTU, and key recovery.",
                !!opt.warpStable, (on) => actions.saveOptions({ warpStable: on }), busy),
        ]),
        group(ui, "inf-card-routing", "Routing", "", [
            toggleRow(ui, "inf-t-failclosed", "Fail closed",
                "Requests fail instead of leaking directly if the tunnel drops.",
                !!opt.failClosed, (on) => actions.saveOptions({ failClosed: on }), busy),
            toggleRow(ui, "inf-t-chain", "Send proxies through WARP",
                "Chains proxy, SOCKS5, Psiphon, Lantern, and Tor traffic through the built-in WARP tunnel.",
                !!opt.chainProxiesViaWarp, (on) => actions.saveOptions({ chainProxiesViaWarp: on }), busy),
        ]),
    ]);
}

// ---------------------------------------------------------------- Proxies

function proxiesPage(view, env) {
    const { ui, state, editors, actions } = env;
    const busy = !!state.busy;

    return ui.col({ key: "inf-tab-proxies", w: "full", gap: 22 }, [
        pageHead(ui, "inf-head-proxies", "Proxies",
            "Custom HTTP/HTTPS proxy lists, Change-IP URL, SOCKS5 bridges, and VPN server lists."),
        group(ui, "inf-card-proxies", "HTTP / HTTPS proxies",
            "Supports host:port, host:port:user:pass, or http://user:pass@host:port. Empty uses the free list.", [
                block(ui, "inf-proxy-url-blk", [
                    ui.text("From a URL", titleStyle(ui)),
                    ui.row({ w: "full", gap: 8, align: "center" }, [
                        ui.box({ grow: 1, minW: 0 }, [
                            field(ui, editors.proxyListUrl, "https://example.com/proxies.txt", { label: "Proxy list URL", w: "full" }),
                        ]),
                        button(ui, "inf-fetch-proxy-list", "Fetch", {
                            variant: "primary",
                            disabled: busy,
                            onPress: () => actions.fetchProxyList(readEditor(editors, "proxyListUrl")),
                        }),
                        button(ui, "inf-use-free-list", "Use free list", {
                            disabled: busy,
                            onPress: () => actions.useFreeProxyList(),
                        }),
                    ]),
                ]),
                block(ui, "inf-proxy-list-blk", [
                    ui.row({ w: "full", align: "center" }, [
                        ui.col({ grow: 1, minW: 0, gap: 1 }, [
                            ui.text("Your list", titleStyle(ui)),
                            ui.text("One per line, or separated by spaces/commas.", { size: 11, color: tc(ui, "weak") }),
                        ]),
                        button(ui, "inf-save-proxyList", "Save list", {
                            variant: "primary",
                            disabled: busy,
                            onPress: () => actions.saveOptions({ custom: readEditor(editors, "proxyList") }),
                        }),
                    ]),
                    multilineField(ui, {
                        key: "inf-f-proxyList",
                        editor: editors.proxyList,
                        placeholder: "127.0.0.1:8080\nhttp://user:password@host:3128",
                        label: "Your list",
                        mono: true,
                        h: 108,
                        w: "full",
                    }),
                ]),
                block(ui, "inf-proxy-rot-blk", [
                    ui.text("Change-IP URL (optional)", titleStyle(ui)),
                    ui.row({ w: "full", gap: 8, align: "center" }, [
                        ui.box({ grow: 1, minW: 0 }, [
                            field(ui, editors.rotateUrl, "https://provider.example/rotate?key=...", { label: "Change IP URL", w: "full" }),
                        ]),
                        button(ui, "inf-save-rotate-url", "Save", {
                            variant: "primary",
                            disabled: busy,
                            onPress: () => actions.saveOptions({ rotateUrl: readEditor(editors, "rotateUrl").trim() }),
                        }),
                    ]),
                ]),
            ]),
        group(ui, "inf-card-socks", "SOCKS5", "", [
            block(ui, "inf-socks-blk", [
                ui.row({ w: "full", align: "center" }, [
                    ui.col({ grow: 1, minW: 0, gap: 1 }, [
                        ui.text("SOCKS5 servers", titleStyle(ui)),
                        ui.text("One per line: host:port or socks5://user:password@host:1080.", { size: 11, color: tc(ui, "weak") }),
                    ]),
                    button(ui, "inf-save-socksList", "Save", {
                        variant: "primary",
                        disabled: busy,
                        onPress: () => actions.saveOptions({ socks: readEditor(editors, "socksList") }),
                    }),
                ]),
                multilineField(ui, {
                    key: "inf-f-socksList",
                    editor: editors.socksList,
                    placeholder: "host:port\nsocks5://user:password@host:1080",
                    label: "SOCKS5 servers",
                    mono: true,
                    h: 96,
                    w: "full",
                }),
            ]),
        ]),
        group(ui, "inf-card-vpn", "VPN locations", "", [
            block(ui, "inf-vpn-blk", [
                ui.row({ w: "full", align: "center" }, [
                    ui.col({ grow: 1, minW: 0, gap: 1 }, [
                        ui.text("Mullvad & Windscribe servers", titleStyle(ui)),
                        ui.text("Locations each VPN app rotates through.", { size: 11, color: tc(ui, "weak") }),
                    ]),
                    button(ui, "inf-save-vpnLocations", "Save", {
                        variant: "primary",
                        disabled: busy,
                        onPress: () => actions.saveOptions({ vpnLocations: readEditor(editors, "vpnLocations") }),
                    }),
                ]),
                multilineField(ui, {
                    key: "inf-f-vpnLocations",
                    editor: editors.vpnLocations,
                    placeholder: "Mullvad: se, de, nl   Windscribe: US-East, UK",
                    label: "VPN locations",
                    mono: true,
                    h: 84,
                    w: "full",
                }),
            ]),
        ]),
    ]);
}

// ---------------------------------------------------------------- Personalize

function personalizationPage(view, env) {
    const { ui, state, look, editors, actions } = env;
    const theme = state.theme || { name: "Theme", scheme: "dark" };

    return ui.col({ key: "inf-tab-personalization", w: "full", gap: 22 }, [
        pageHead(ui, "inf-head-pers", "Personalize",
            "Wallpaper and native theme colors."),
        group(ui, "inf-wall", "Wallpaper · Desktop",
            "Experimental overlay above the interface. Use a local PNG or JPEG up to 11 MiB.", [
            block(ui, "inf-wall-content", [
                field(ui, editors.wallpaperPath, "Absolute image path", { w: "full", label: "Wallpaper" }),
                ui.row({ gap: 8 }, [
                    button(ui, "wall-save", "Save & preview", { onPress: () => actions.saveWallpaper(readEditor(editors, "wallpaperPath").trim()) }),
                    button(ui, "wall-clear", "Clear", { onPress: () => actions.saveWallpaper("") }),
                ]),
                ...(state.wallImage ? [ui.image({ src: state.wallImage.src, w: "full", h: 140, fit: look.bgFit === "fit" ? "contain" : "cover" })] : []),
                ui.text(state.hostLookOk === false ? state.hostLookNote : state.wallMessage || state.hostLookNote || "Choose an image and set the overlay opacity.", { size: 12 }),
                ui.row({ gap: 8 }, ["fill", "fit"].map(mode =>
                    button(ui, "wall-scale-" + mode, mode === "fill" ? "Cover" : "Fit", {
                        pressed: look.bgFit === mode, onPress: () => actions.toggleLook({ bgFit: mode }),
                    }))),
                ui.row({ gap: 8 }, [0, 10, 20, 35].map(n =>
                    button(ui, "wall-opacity-" + n, n ? n + "%" : "Off", {
                        pressed: state.wallOpacity === n, onPress: () => actions.wallOpacity(n),
                    }))),
            ]),
        ]),
        group(ui, "inf-pers-theme", "Theme", "", [
            row(ui, "inf-pers-theme-cur", "Active OpenCode theme",
                "Switch between built-in themes, 8 Infinite presets, or Infinite Custom in Settings -> Appearance -> Theme.",
                ui.text(`${theme.name || "Theme"} (${theme.scheme || "dark"})`, {
                    size: 12,
                    weight: "semibold",
                    color: tc(ui, "strong"),
                })),
        ]),
        group(ui, "inf-pers-colors", "Primary color (whole OpenCode)",
            "Updates the 'Infinite Custom' theme live and colors plugin switches and active pills.", [
                colorBlock(ui, editors, "accentColor", "Primary color",
                    "Pick a color, then select 'Infinite Custom' in Settings -> Appearance -> Theme.",
                    (hex) => {
                        actions.toggleLook({ accentColor: hex });
                        if (!state.theme || state.theme.id !== "opencode-infinite:custom") {
                            actions.toast("Saved. Select 'Infinite Custom' once in Settings -> Appearance -> Theme to auto-apply to all of OpenCode.");
                        }
                    },
                    () => actions.toggleLook({ accentColor: "" })),
                colorBlock(ui, editors, "textColor", "Text color",
                    "Optional override for plugin text and 'Infinite Custom' ink.",
                    (hex) => actions.toggleLook({ textColor: hex }),
                    () => actions.toggleLook({ textColor: "" })),
            ]),
        group(ui, "inf-pers-look", "Backup & reset", "", [
            block(ui, "inf-look-blk", [
                multilineField(ui, {
                    key: "inf-look-json",
                    editor: editors.lookJson,
                    placeholder: "{\"accentColor\":\"#38bdf8\", ...}",
                    help: "Look JSON",
                    mono: true,
                    h: 92,
                    w: "full",
                }),
                ui.row({ w: "full", gap: 8, wrap: true, align: "center" }, [
                    button(ui, "inf-look-export", "Export", { onPress: () => actions.exportLook() }),
                    button(ui, "inf-look-import", "Import", { onPress: () => actions.importLook(readEditor(editors, "lookJson")) }),
                    button(ui, "inf-look-reset", "Reset look", { onPress: () => actions.resetLook() }),
                    state.lookNote
                        ? ui.text(state.lookNote, { size: 12, color: state.lookNoteOk === false ? tc(ui, "danger") : tc(ui, "weak") })
                        : null,
                ].filter(Boolean)),
            ]),
        ]),
    ]);
}

// ---------------------------------------------------------------- Providers

function providersPage(view, env) {
    const { ui, state, editors, actions } = env;
    const prov = state.providers || {};
    const busy = !!state.busy;

    const deepListed = prov.deepai === true;
    const deepKey = prov.deepaiKey === true;
    const omniListed = prov.omniroute === true;
    const omniKey = prov.omnirouteKey === true;

    const deepLabel = !deepListed ? "not listed" : deepKey ? "connected" : "sign in needed";
    const omniLabel = !omniListed ? "not listed" : omniKey ? "configured" : "key needed";

    const deepRows = [
        row(ui, "inf-deepai-row", `DeepAI · ${deepLabel}`,
            "Browser sign-in saves the account key automatically.", [
                button(ui, "inf-deepai-login", busy ? "Waiting…" : deepKey ? "Sign in again" : "Login with DeepAI", {
                    variant: "primary",
                    disabled: busy,
                    onPress: () => actions.deepaiLogin(),
                }),
                button(ui, "inf-deepai-manual", state.deepaiManualKey ? "Hide key" : "Use API key", {
                    disabled: busy,
                    onPress: () => actions.toggleDeepaiManualKey(),
                }),
            ]),
    ];
    if (state.deepaiManualKey) {
        deepRows.push(block(ui, "inf-deepai-key-blk", [
            field(ui, editors.deepaiKey,
                deepKey ? "Leave empty to keep the saved key" : "DeepAI API key",
                { key: "inf-f-deepai", secure: true, w: "full" }),
        ]));
    }

    return ui.col({ key: "inf-tab-providers", w: "full", gap: 22 }, [
        pageHead(ui, "inf-head-prov", "Providers",
            "Connect DeepAI or any OpenAI-compatible OmniRoute endpoint."),
        group(ui, "inf-card-deepai", "DeepAI", "", deepRows),
        group(ui, "inf-card-omniroute", `OmniRoute · ${omniLabel}`, "", [
            block(ui, "inf-omni-blk", [
                ui.text("Endpoint URL", titleStyle(ui)),
                field(ui, editors.omniUrl, prov.omnirouteUrl || "http://127.0.0.1:20128/v1", { label: "OmniRoute URL", w: "full" }),
                ui.text("API key", titleStyle(ui)),
                field(ui, editors.omniKey,
                    omniKey ? "Leave empty to keep the saved key" : "OmniRoute API key",
                    { key: "inf-f-omni-key", secure: true, w: "full" }),
                checkboxRow(ui, "inf-omni-refresh", "Refresh OmniRoute models after saving",
                    state.refreshOmni !== false, (on) => actions.setRefreshOmni(on), busy),
            ]),
        ]),
        ui.row({ w: "full", gap: 8, wrap: true, align: "center" }, [
            button(ui, "inf-prov-save", busy ? "Saving…" : "Save providers", {
                variant: "primary",
                disabled: busy,
                onPress: () => actions.saveProviders({
                    deepaiKey: readEditor(editors, "deepaiKey").trim(),
                    omnirouteUrl: readEditor(editors, "omniUrl").trim(),
                    omnirouteKey: readEditor(editors, "omniKey").trim(),
                    refreshOmni: state.refreshOmni !== false,
                }),
            }),
            button(ui, "inf-prov-refresh", "Refresh", {
                disabled: busy,
                onPress: () => actions.providersLoad(),
            }),
            button(ui, "inf-prov-ensure", "Ensure", {
                disabled: busy,
                onPress: () => actions.ensureProviders(),
                help: "Writes any missing provider config into opencode.json.",
            }),
            state.providersNote
                ? ui.text(String(state.providersNote), {
                    size: 12,
                    color: state.providersNoteOk ? tc(ui, "weak") : tc(ui, "danger"),
                    wrap: true,
                })
                : null,
        ].filter(Boolean)),
    ]);
}

// ---------------------------------------------------------------- History & Reset (system)

function systemPage(view, env) {
    const { ui, state, actions } = env;
    const busy = !!state.busy;
    const history = state.history || [];

    const historyRows = history.length
        ? history.slice().reverse().map((h, i) =>
            ui.box({ key: `inf-hist-row-${i}`, w: "full", px: 14, py: 8 }, [
                ui.text(fmt.historyLine(h), {
                    key: `inf-hist-${i}`,
                    size: 12,
                    color: h.ok ? tc(ui, "base") : tc(ui, "danger"),
                }),
            ]))
        : [ui.box({ key: "inf-hist-empty", w: "full", px: 14, py: 12 }, [
            ui.text("No connection changes recorded yet.", { size: 12, color: tc(ui, "weak") }),
        ])];

    return ui.col({ key: "inf-tab-system", w: "full", gap: 22 }, [
        pageHead(ui, "inf-head-sys", "History & Reset",
            "Maintenance tools, used exit pool, rotation lock, and recent connection changes."),
        group(ui, "inf-card-maint", "Maintenance", "", [
            row(ui, "inf-card-used", "Used exit IPs",
                `IPs spent this run: ${(state.status && state.status.burned) || 0}. Forget to reuse them immediately.`,
                button(ui, "inf-clear-burned", "Forget used IPs", { onPress: () => actions.clearBurned() })),
            row(ui, "inf-card-lock", "Rotation lock",
                state.lockHolder ? `Held by: ${state.lockHolder}` : "Idle (click Check to refresh).", [
                    button(ui, "inf-lock-check", "Check lock", { onPress: () => actions.loadLockHolder() }),
                    button(ui, "inf-lock-force", "Force unlock", { onPress: () => actions.forceUnlock() }),
                ]),
            row(ui, "inf-card-reset", "Restore defaults",
                "Restores the free proxy list, turns Auto-rotate on, and clears look overrides.",
                button(ui, "inf-restore-defaults", "Restore defaults", {
                    disabled: busy,
                    onPress: () => actions.restoreDefaults(),
                })),
        ]),
        group(ui, "inf-card-history", "Recent connection changes",
            "Last ten changes on this computer.", historyRows),
    ]);
}

// ---------------------------------------------------------------- AGENTS.md (standalone dialog)

function agentsTab(view, env) {
    const { ui, state, editors, actions } = env;
    const ag = state.agents || {};
    const busy = !!state.busy;
    const presets = Array.isArray(ag.presets) ? ag.presets : [];
    const bundled = Array.isArray(ag.bundled) ? ag.bundled : [];
    // `active` is the preset id: "default", "custom", "repo:<name>", "local:<name>" or a saved id.
    const activeId = String(ag.active || "default");
    const activePreset = presets.concat(bundled).find((p) => p && String(p.id) === activeId);
    const activeName =
        activeId === "default"
            ? "Default"
            : activeId === "custom"
              ? "Custom"
              : activePreset && activePreset.name
                ? String(activePreset.name)
                : activeId;
    const maxChars = positiveNumber(ag.max, ag.maxChars) || DEFAULT_AGENTS_MAX_CHARS;
    const chars = readEditor(editors, "agentsContent").length;
    const activeIsSavedPreset = presets.some((p) => p && String(p.id) === activeId);

    const presetChips = [
        chip(ui, "inf-ag-preset-default", "Default", activeId === "default", busy,
            () => actions.agentsLoadPreset("default"), "Default instructions"),
        ...bundled.map((p) => {
            const id = p && p.id ? String(p.id) : "";
            if (!id) return null;
            const name = p.name ? String(p.name) : id;
            return chip(ui, `inf-ag-preset-${id}`, name, id === activeId, busy,
                () => actions.agentsLoadPreset(id), `Bundled preset: ${name}`);
        }),
        ...presets.map((p) => {
            const id = p && p.id ? String(p.id) : "";
            if (!id) return null;
            const name = p.name ? String(p.name) : id;
            return chip(ui, `inf-ag-preset-${id}`, name, id === activeId, busy,
                () => actions.agentsLoadPreset(id), p.description || name);
        }),
    ].filter(Boolean);

    const children = [
        group(ui, "inf-card-agents", "Status & Presets", "", [
            toggleRow(ui, "inf-agents-enabled", "Auto JB on",
                "Every request carries the instructions below while enabled.",
                ag.enabled === true, (on) => actions.agentsSetEnabled(on), busy),
            block(ui, "inf-ag-presets-blk", [
                ui.row({ w: "full", align: "center" }, [
                    ui.text("Presets", titleStyle(ui)),
                    ui.box({ grow: 1 }),
                    ui.row({ gap: 6, align: "center" }, [
                        ui.box({
                            w: 6,
                            h: 6,
                            radius: 3,
                            fill: activeId === "custom" ? tc(ui, "warning") : tc(ui, "success"),
                            shrink: false,
                        }),
                        ui.text(`Active: ${activeName}`, { size: 12, weight: "medium", color: tc(ui, "strong") }),
                    ]),
                ]),
                ui.row({ w: "full", gap: 6, wrap: true, align: "center" }, presetChips),
            ]),
        ]),
        group(ui, "inf-card-agents-editor", "Instructions", "", [
            block(ui, "inf-ag-editor-blk", [
                multilineField(ui, {
                    key: "inf-ag-content",
                    editor: editors.agentsContent,
                    placeholder: "The instructions sent with every request while AGENTS.md is on.",
                    help: "AGENTS.md instructions",
                    mono: true,
                    h: 280,
                    w: "full",
                }),
                ui.row({ w: "full", gap: 8, wrap: true, align: "center" }, [
                    button(ui, "inf-ag-save", "Save", {
                        variant: "primary",
                        disabled: busy,
                        onPress: () => {
                            const content = readEditor(editors, "agentsContent");
                            if (content.length > maxChars) {
                                actions.toast(`Instructions are too long (${content.length} / ${maxChars}).`, "error");
                                return;
                            }
                            actions.agentsSaveContent(content);
                        },
                    }),
                    button(ui, "inf-ag-reset", "Reset", {
                        disabled: busy,
                        onPress: () => actions.agentsReset(),
                    }),
                    activeIsSavedPreset
                        ? button(ui, "inf-ag-delete", "Delete preset", {
                              disabled: busy,
                              onPress: () => actions.agentsDeletePreset(activeId),
                          })
                        : null,
                    ui.box({ grow: 1 }),
                    ui.text(`${chars} / ${maxChars}`, {
                        size: 12,
                        tabular: true,
                        color: chars > maxChars ? tc(ui, "danger") : tc(ui, "weak"),
                    }),
                ].filter(Boolean)),
            ]),
            row(ui, "inf-card-agents-new", "Save as preset",
                "Stores the editor contents under this name.", [
                    ui.box({ w: 200 }, [field(ui, editors.agentsName, "Preset name", { label: "Preset name", w: "full" })]),
                    button(ui, "inf-ag-save-preset", "Save preset", {
                        variant: "primary",
                        disabled: busy,
                        onPress: () => {
                            const name = readEditor(editors, "agentsName").trim();
                            if (!name) {
                                actions.toast("Name the preset first.", "error");
                                return;
                            }
                            const content = readEditor(editors, "agentsContent");
                            if (content.length > maxChars) {
                                actions.toast(`Instructions are too long (${content.length} / ${maxChars}).`, "error");
                                return;
                            }
                            actions.agentsSavePreset(name, content);
                        },
                    }),
                ]),
        ]),
    ];

    if (ag.localFolder) {
        children.push(ui.text(`Local presets folder: ${ag.localFolder}`, {
            size: 12, color: tc(ui, "weak"), wrap: true,
        }));
    }
    if (state.agentsNote) {
        children.push(ui.text(String(state.agentsNote), {
            size: 12,
            color: state.agentsNoteOk ? tc(ui, "success") : tc(ui, "danger"),
            wrap: true,
        }));
    }
    return ui.col({ key: "inf-tab-agents", w: "full", gap: 14 }, children);
}

// ---------------------------------------------------------------- Dispatch

function renderPage(view, env, tab) {
    switch (tab) {
        case "advanced": return warpPage(view, env);
        case "proxies": return proxiesPage(view, env);
        case "personalization": return personalizationPage(view, env);
        case "providers": return providersPage(view, env);
        case "system": return systemPage(view, env);
        default: return basicPage(view, env);
    }
}

function renderSettings(view, env) {
    const { ui, state, look, actions } = env;
    _glassLook = look || lookMod.DEFAULT_LOOK;
    _glassState = state || null;
    const ink = glass.palette(ui, _glassLook, _glassState);
    const active = state.settingsTab || "basic";

    const rightPane = ui.col(
        {
            key: `inf-pane-${active}`,
            grow: 1,
            minW: 0,
            h: "full",
            minH: 0,
            scrollY: true,
            px: 30,
            py: 22,
            color: ink.textBase,
            align: "start",
        },
        [
            ui.col({ key: `inf-pane-inner-${active}`, w: "full", maxW: 760, gap: 22 }, [
                renderPage(view, env, active),
            ]),
        ],
    );

    return ui.row(
        {
            key: "inf-settings-root",
            w: "full",
            grow: 1,
            minH: 0,
            h: "full",
            gap: 0,
        },
        [sidebar(ui, state, actions), rightPane],
    );
}

function renderAgents(view, env) {
    const { ui, state, look } = env;
    _glassLook = look || lookMod.DEFAULT_LOOK;
    _glassState = state || null;
    return ui.col(
        { key: "inf-agents-root", w: "full", gap: 16, px: 24, py: 20, color: tc(ui, "base") },
        [agentsTab(view, env)],
    );
}

// Settings search index entries.
const SEARCH_ENTRIES = [
    { id: "inf-t-auto", title: "Auto-rotate on free limit", description: "Change IP when a limit error shows up", keywords: "infinite auto rotate retry" },
    { id: "inf-row-country", title: "Exit country", description: "Two-letter proxy country", keywords: "infinite country geo" },
    { id: "inf-row-attempts", title: "Attempts per rotation", description: "IPs to try per rotation", keywords: "infinite attempts rotate until it works" },
    { id: "inf-t-all", title: "Show every connection mode", description: "Bottom bar connection modes", keywords: "infinite warp tor proxy socks mullvad windscribe psiphon lantern urnetwork" },
    { id: "inf-card-warp", title: "WARP engine", description: "Automatic, built-in tunnel, Cloudflare app", keywords: "infinite warp engine advanced" },
    { id: "inf-card-proxies", title: "Proxies", description: "Proxy list, URL fetch, Change-IP URL", keywords: "infinite proxy list url socks5" },
    { id: "inf-card-socks", title: "SOCKS5 servers", description: "SOCKS5 list through bridge", keywords: "infinite socks" },
    { id: "inf-card-vpn", title: "VPN locations", description: "Mullvad and Windscribe servers", keywords: "infinite mullvad windscribe vpn" },
    { id: "inf-card-providers", title: "Providers", description: "DeepAI and OmniRoute", keywords: "infinite providers deepai omniroute key" },
    { id: "inf-pers-colors", title: "Primary color", description: "Theme color for all of OpenCode", keywords: "infinite look accent color theme" },
    { id: "inf-card-history", title: "Recent connection changes", description: "Last ten changes", keywords: "infinite history reset lock" },
    { id: "inf-card-agents", title: "AGENTS.md", description: "Auto JB instructions and presets", keywords: "infinite agents auto jb instructions preset" },
];

module.exports = { renderSettings, renderAgents, SEARCH_ENTRIES, setEditor, readEditor };
