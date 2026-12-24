// Look settings the fork's Personalization tab owned, stored through the plugin Store.
// CommonJS: required by gui/init.js and gui/settings.js.

const DEFAULT_LOOK = Object.freeze({
    dialogOpacity: 95,
    modalW: 1120,
    modalH: 840,
    bgPath: "",
    bgOpacity: 78,
    bgBlur: 0,
    bgFit: "fill",
    bgPaused: false,
    accentColor: "",
    textColor: "",
    composerColor: "",
    composerOpacity: 100,
    composerBorder: "",
    recoveryColor: "",
    recoveryOpacity: 100,
    rainbowTarget: "text",
    showAllModes: false,
    verboseStatus: false,
    winDictation: false,
    uiFont: "",
    codeFont: "",
    terminalFont: "",
});

const STORE_KEY = "infinite.look";

// The fields OpenCode Rune's host look file (infinite-look.json) and native Personalization
// dialog own. Fonts stay plugin-only.
const HOST_KEYS = Object.freeze([
    "dialogOpacity",
    "modalW",
    "modalH",
    "bgPath",
    "bgOpacity",
    "bgBlur",
    "bgFit",
    "bgPaused",
    "accentColor",
    "textColor",
    "composerColor",
    "composerOpacity",
    "composerBorder",
    "recoveryColor",
    "recoveryOpacity",
    "rainbowTarget",
    "showAllModes",
    "verboseStatus",
    "winDictation",
]);

// Picks the host-owned fields present in `raw`, so a plugin look or a partial toggle can be
// posted to the sidecar /look endpoint without sending plugin-only fields.
function hostPatch(raw) {
    const out = {};
    if (!raw || typeof raw !== "object") return out;
    for (const key of HOST_KEYS) {
        if (raw[key] !== undefined) out[key] = raw[key];
    }
    return out;
}

const BG_PATH_EXT = /\.(png|jpe?g|gif|webp|bmp|svg|mp4|m4v|webm|mov)$/i;

// Mirrors the sidecar's /look bgPath validation: empty, or an absolute image/video path.
// Anything else is dropped here so a look edit never fails on the host with a 400.
function normalizeBgPath(raw) {
    const text = String(raw ?? "").trim();
    if (!text || text.includes("\0")) return "";
    const absolute = /^[A-Za-z]:[\\/]/.test(text) || text.startsWith("/") || text.startsWith("\\\\");
    if (!absolute) return "";
    return BG_PATH_EXT.test(text) ? text : "";
}

function normalize(raw) {
    const out = { ...DEFAULT_LOOK };
    if (!raw || typeof raw !== "object") return out;
    for (const key of Object.keys(DEFAULT_LOOK)) {
        if (raw[key] === undefined || raw[key] === null) continue;
        const fallback = DEFAULT_LOOK[key];
        if (typeof fallback === "boolean") out[key] = raw[key] === true;
        else if (typeof fallback === "number") {
            const n = Number(raw[key]);
            if (Number.isFinite(n)) out[key] = n;
        } else if (key === "bgPath") out[key] = normalizeBgPath(raw[key]);
        else if (key === "bgFit") out[key] = raw[key] === "fit" ? "fit" : "fill";
        else out[key] = String(raw[key]);
    }
    return out;
}

function clamp(value, min, max) {
    if (!Number.isFinite(value)) return min;
    return Math.max(min, Math.min(max, value));
}

function step(value, delta, min, max) {
    return clamp(Math.round((Number(value) || 0) + delta), min, max);
}

function parseHex(raw) {
    const text = String(raw ?? "").trim();
    if (!/^#[0-9a-fA-F]{6}$/.test(text)) return null;
    return Math.floor(parseInt(text.slice(1), 16) & 0xffffff);
}

// True when a 6-digit hex color was given; invalid colors fall back to the theme token.
function hexOr(ui, raw, fallback) {
    const n = parseHex(raw);
    return n == null ? fallback : ui.hex(raw.trim());
}

const SWATCHES = [
    ["White", "#ffffff"],
    ["Gray", "#a1a1aa"],
    ["Red", "#ef4444"],
    ["Orange", "#f97316"],
    ["Amber", "#f59e0b"],
    ["Green", "#22c55e"],
    ["Blue", "#3b82f6"],
    ["Violet", "#8b5cf6"],
    ["Pink", "#ec4899"],
    ["Charcoal", "#18181b"],
];

module.exports = { DEFAULT_LOOK, STORE_KEY, HOST_KEYS, hostPatch, normalize, normalizeBgPath, clamp, step, parseHex, hexOr, SWATCHES };
