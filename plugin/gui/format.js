// Display helpers shared by the Desktop GUI half: the fork's mode list, token counters and
// connection history labels. CommonJS, required by init/settings/status modules.

const MODES = [
    ["AUTO", "Auto", "Tries WARP, Psiphon and Lantern in that order and uses the first that works."],
    ["WARP", "WARP", "Cloudflare WARP tunnel, built into OpenCode."],
    ["TOR", "Tor", "Tor network. Changes exit node on rotation."],
    ["PROXY", "Proxy", "Your proxy list, or the free list when empty."],
    ["SOCKS", "SOCKS5", "Your SOCKS5 servers through a local bridge."],
    ["MULLVAD", "Mullvad", "Mullvad app server switcher."],
    ["WINDSCRIBE", "Windscribe", "Windscribe app server switcher."],
    ["PSIPHON", "Psiphon", "Psiphon network. Changes exit country on rotation."],
    ["LANTERN", "Lantern", "Lantern network. Changes server on rotation."],
    ["URNETWORK", "URnetwork", "URnetwork. Residential exits."],
    ["NONE", "None", "Direct connection, no proxy."],
];

const MODE_LABELS = Object.fromEntries(MODES.map(([id, label]) => [id, label]));

// The fork's `MODES` order puts None last; the bottom bar keeps Auto first and None beside it.
const BAR_MODES_BASIC = ["AUTO", "NONE"];
const BAR_MODES_ALL = ["AUTO", "WARP", "TOR", "PROXY", "SOCKS", "MULLVAD", "WINDSCRIBE", "PSIPHON", "LANTERN", "URNETWORK", "NONE"];

function modeLabel(id) {
    return MODE_LABELS[id] || id || "None";
}

// Comma-grouped integer, matching `format_exact`. A missing or non-finite value is not zero.
function formatExact(value) {
    if (value === undefined || value === null || value === "") return "-";
    const num = Number(value);
    if (!Number.isFinite(num)) return "-";
    const n = Math.round(num);
    return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

// One decimal b/m/k, matching `format_compact`. Promote the unit when rounding crosses 1000
// (999,950 must read "1m", not "1000k").
function formatCompact(value) {
    const num = Number(value);
    if (value === undefined || value === null || value === "" || !Number.isFinite(num)) return "-";
    const n = num;
    const abs = Math.abs(n);
    const units = [
        [1e9, "b"],
        [1e6, "m"],
        [1e3, "k"],
    ];
    for (let i = 0; i < units.length; i += 1) {
        const [div, suffix] = units[i];
        if (abs >= div) {
            const rounded = (n / div).toFixed(1);
            if (Math.abs(Number(rounded)) >= 1000 && i > 0) {
                const [higherDiv, higherSuffix] = units[i - 1];
                return trimZero((n / higherDiv).toFixed(1)) + higherSuffix;
            }
            return trimZero(rounded) + suffix;
        }
    }
    return String(Math.round(n));
}

function trimZero(text) {
    return text.endsWith(".0") ? text.slice(0, -2) : text;
}

// What the bottom-right pill reads, mirroring `bottom_bar`'s verbose and short forms.
function statusSummary(status, look) {
    if (!status) return { dot: "status-danger", text: "Sidecar offline" };
    const busy = !!status.rotating || !!status.recovering;
    const mode = status.mode || "NONE";
    const active = status.active && status.active !== mode ? ` / ${modeLabel(status.active)}` : "";
    const modeText = mode === "AUTO" ? `Auto / ${modeLabel(status.active || "WARP")}` : modeLabel(mode);
    const dot = busy
        ? "status-warning"
        : status.ip || (mode !== "NONE" && status.active !== "NONE")
          ? "status-success"
          : "text-faint";
    if (look && look.verboseStatus) {
        const parts = [modeText + active];
        if (status.ip) parts.push(`IP ${status.ip}`);
        if (status.message) parts.push(status.message);
        else if (busy) parts.push(busyWord(status));
        return { dot, text: parts.join(" \u00b7 ") };
    }
    const state = busy
        ? busyWord(status)
        : mode === "NONE" || status.active === "NONE"
          ? "Direct"
          : status.ip || status.proxy
            ? "Connected"
            : "Not connected";
    return { dot, text: `${modeText} \u00b7 ${state}` };
}

function busyWord(status) {
    const attempt = status.attempt;
    // Recovering without a live rotation means the retry timer is sleeping, not that an IP is
    // being changed right now.
    if (status.recovering && !status.rotating) {
        return attempt ? `Waiting to retry (attempt ${attempt})\u2026` : "Waiting to retry\u2026";
    }
    if (status.recovering) {
        if (status.forever || !status.budget) {
            return attempt ? `Changing IP (attempt ${attempt})\u2026` : "Changing IP\u2026";
        }
        return attempt ? `Changing IP (${attempt}/${status.budget})\u2026` : "Changing IP\u2026";
    }
    if (status.rotating) {
        return attempt ? `Testing IP (attempt ${attempt})\u2026` : "Changing IP\u2026";
    }
    return "Connecting\u2026";
}

function timeLabel(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return "--:--";
    const d = new Date(n);
    const pad = (x) => String(x).padStart(2, "0");
    const today = new Date();
    const sameDay = d.toDateString() === today.toDateString();
    const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    return sameDay ? clock : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${clock}`;
}

function historyLine(h) {
    const outcome = h.ok ? "ok" : "failed";
    const ip = h.ip ? ` \u00b7 IP ${h.ip}` : "";
    return `${timeLabel(h.at)} \u00b7 ${h.mode || "?"} \u00b7 ${outcome}${ip}`;
}

function formatDuration(ms) {
    const n = Number(ms);
    if (ms === undefined || ms === null || ms === "" || !Number.isFinite(n) || n <= 0) return "n/a";
    if (n < 1000) return `${Math.round(n)}ms`;
    if (n < 60000) return `${(n / 1000).toFixed(1)}s`;
    return `${(n / 60000).toFixed(1)}m`;
}

function limitEventLine(e) {
    const when = timeLabel(e.at);
    const kind = e.kind || "limit";
    const session = e.sessionID ? ` \u00b7 ${e.sessionID}` : "";
    if (e.recoveredAt) {
        return `${when} \u00b7 ${kind} \u00b7 recovered in ${formatDuration(e.recoveryMs)}${e.reason ? ` (${e.reason})` : ""}${session}`;
    }
    return `${when} \u00b7 ${kind} \u00b7 open${session}`;
}

module.exports = {
    MODES,
    MODE_LABELS,
    BAR_MODES_BASIC,
    BAR_MODES_ALL,
    modeLabel,
    formatExact,
    formatCompact,
    statusSummary,
    busyWord,
    timeLabel,
    historyLine,
    formatDuration,
    limitEventLine,
};
