// Native OpenCode Desktop color themes registered via `ctx.AddTheme(spec)`.
// Listed under Settings -> Appearance -> Theme as `opencode-infinite:<id>`.
// Uses the exact `ThemePalette` contract fields resolved by `opencode_plugin_runtime::theme`.
// CommonJS: required by gui/init.js.

const INFINITE_THEMES = [
    {
        id: "ocean",
        name: "Infinite Ocean",
        dark: {
            neutral: "#0f1724",
            ink: "#e6eef8",
            primary: "#38bdf8",
            accent: "#22d3ee",
            interactive: "#38bdf8",
            success: "#34d399",
            warning: "#fbbf24",
            error: "#f87171",
            info: "#60a5fa",
            diffAdd: "#34d399",
            diffDelete: "#f87171",
        },
        light: {
            neutral: "#f3f8fc",
            ink: "#0f172a",
            primary: "#0284c7",
            accent: "#0891b2",
            interactive: "#0284c7",
            success: "#059669",
            warning: "#d97706",
            error: "#dc2626",
            info: "#2563eb",
            diffAdd: "#059669",
            diffDelete: "#dc2626",
        },
    },
    {
        id: "sunset",
        name: "Infinite Sunset",
        dark: {
            neutral: "#19151a",
            ink: "#f5ece6",
            primary: "#f59e0b",
            accent: "#fb923c",
            interactive: "#fbbf24",
            success: "#4ade80",
            warning: "#facc15",
            error: "#fb7185",
            info: "#60a5fa",
            diffAdd: "#4ade80",
            diffDelete: "#fb7185",
        },
        light: {
            neutral: "#fcf7f2",
            ink: "#1c1917",
            primary: "#d97706",
            accent: "#ea580c",
            interactive: "#c2410c",
            success: "#16a34a",
            warning: "#ca8a04",
            error: "#e11d48",
            info: "#2563eb",
            diffAdd: "#16a34a",
            diffDelete: "#e11d48",
        },
    },
    {
        id: "forest",
        name: "Infinite Forest",
        dark: {
            neutral: "#111916",
            ink: "#e6f2ec",
            primary: "#34d399",
            accent: "#2dd4bf",
            interactive: "#34d399",
            success: "#4ade80",
            warning: "#fbbf24",
            error: "#f87171",
            info: "#38bdf8",
            diffAdd: "#4ade80",
            diffDelete: "#f87171",
        },
        light: {
            neutral: "#f3faf6",
            ink: "#12211a",
            primary: "#059669",
            accent: "#0d9488",
            interactive: "#047857",
            success: "#16a34a",
            warning: "#d97706",
            error: "#dc2626",
            info: "#0284c7",
            diffAdd: "#16a34a",
            diffDelete: "#dc2626",
        },
    },
    {
        id: "solar",
        name: "Infinite Solar",
        dark: {
            neutral: "#181612",
            ink: "#f4efe6",
            primary: "#eab308",
            accent: "#f59e0b",
            interactive: "#facc15",
            success: "#4ade80",
            warning: "#fb923c",
            error: "#f87171",
            info: "#60a5fa",
            diffAdd: "#4ade80",
            diffDelete: "#f87171",
        },
        light: {
            neutral: "#fbf9f2",
            ink: "#1c1914",
            primary: "#ca8a04",
            accent: "#d97706",
            interactive: "#a16207",
            success: "#16a34a",
            warning: "#ea580c",
            error: "#dc2626",
            info: "#2563eb",
            diffAdd: "#16a34a",
            diffDelete: "#dc2626",
        },
    },
    {
        id: "ice",
        name: "Infinite Ice",
        dark: {
            neutral: "#12161c",
            ink: "#e8eef5",
            primary: "#7dd3fc",
            accent: "#bae6fd",
            interactive: "#7dd3fc",
            success: "#34d399",
            warning: "#fcd34d",
            error: "#fca5a5",
            info: "#93c5fd",
            diffAdd: "#34d399",
            diffDelete: "#fca5a5",
        },
        light: {
            neutral: "#f5f9fc",
            ink: "#0f172a",
            primary: "#0369a1",
            accent: "#0284c7",
            interactive: "#0369a1",
            success: "#059669",
            warning: "#b45309",
            error: "#b91c1c",
            info: "#1d4ed8",
            diffAdd: "#059669",
            diffDelete: "#b91c1c",
        },
    },
    {
        id: "ember",
        name: "Infinite Ember",
        dark: {
            neutral: "#1a1314",
            ink: "#f6ecee",
            primary: "#fb7185",
            accent: "#f97316",
            interactive: "#fda4af",
            success: "#4ade80",
            warning: "#fbbf24",
            error: "#f43f5e",
            info: "#60a5fa",
            diffAdd: "#4ade80",
            diffDelete: "#f43f5e",
        },
        light: {
            neutral: "#fcf4f5",
            ink: "#1f1416",
            primary: "#e11d48",
            accent: "#ea580c",
            interactive: "#be123c",
            success: "#16a34a",
            warning: "#d97706",
            error: "#be123c",
            info: "#2563eb",
            diffAdd: "#16a34a",
            diffDelete: "#be123c",
        },
    },
    {
        id: "neon",
        name: "Infinite Neon",
        dark: {
            neutral: "#13111c",
            ink: "#f1ecfa",
            primary: "#c084fc",
            accent: "#22d3ee",
            interactive: "#d8b4fe",
            success: "#34d399",
            warning: "#facc15",
            error: "#fb7185",
            info: "#38bdf8",
            diffAdd: "#34d399",
            diffDelete: "#fb7185",
        },
        light: {
            neutral: "#f7f5fc",
            ink: "#181326",
            primary: "#9333ea",
            accent: "#0891b2",
            interactive: "#7e22ce",
            success: "#059669",
            warning: "#ca8a04",
            error: "#e11d48",
            info: "#0284c7",
            diffAdd: "#059669",
            diffDelete: "#e11d48",
        },
    },
    {
        id: "slate",
        name: "Infinite Slate",
        dark: {
            neutral: "#14161a",
            ink: "#eaedf2",
            primary: "#94a3b8",
            accent: "#60a5fa",
            interactive: "#93c5fd",
            success: "#4ade80",
            warning: "#fbbf24",
            error: "#f87171",
            info: "#60a5fa",
            diffAdd: "#4ade80",
            diffDelete: "#f87171",
        },
        light: {
            neutral: "#f6f7f9",
            ink: "#14161a",
            primary: "#475569",
            accent: "#2563eb",
            interactive: "#1d4ed8",
            success: "#16a34a",
            warning: "#d97706",
            error: "#dc2626",
            info: "#2563eb",
            diffAdd: "#16a34a",
            diffDelete: "#dc2626",
        },
    },
];

function registerThemes(ctx) {
    if (!ctx || typeof ctx.AddTheme !== "function") return 0;
    let count = 0;
    for (const t of INFINITE_THEMES) {
        try {
            ctx.AddTheme({
                id: t.id,
                name: t.name,
                dark: { palette: t.dark },
                light: { palette: t.light },
            });
            count += 1;
        } catch {
            // Host may reject on older contracts without AddTheme support.
        }
    }
    return count;
}

function validHex6(raw) {
    const s = String(raw || "").trim();
    return /^#[0-9a-fA-F]{6}$/.test(s) ? s.toLowerCase() : "";
}

function buildCustomTheme(accentHex, textHex) {
    const primary = validHex6(accentHex);
    const inkOverride = validHex6(textHex);
    if (!primary && !inkOverride) return null;
    const pDark = primary || "#3b82f6";
    const pLight = primary || "#2563eb";
    return {
        id: "custom",
        name: "Infinite Custom",
        dark: {
            palette: {
                neutral: "#14161b",
                ink: inkOverride || "#eef1f6",
                primary: pDark,
                accent: pDark,
                interactive: pDark,
                success: "#34d399",
                warning: "#fbbf24",
                error: "#f87171",
                info: pDark,
                diffAdd: "#34d399",
                diffDelete: "#f87171",
            },
        },
        light: {
            palette: {
                neutral: "#f6f7f9",
                ink: inkOverride || "#111827",
                primary: pLight,
                accent: pLight,
                interactive: pLight,
                success: "#059669",
                warning: "#d97706",
                error: "#dc2626",
                info: pLight,
                diffAdd: "#059669",
                diffDelete: "#dc2626",
            },
        },
    };
}

function registerCustomTheme(ctx, prevHandle, accentHex, textHex) {
    const spec = buildCustomTheme(accentHex, textHex);
    if (!spec) {
        try {
            if (prevHandle && typeof prevHandle.Withdraw === "function") prevHandle.Withdraw();
        } catch {
            // Ignore already-withdrawn handle.
        }
        return null;
    }
    if (!ctx || typeof ctx.AddTheme !== "function") return prevHandle || null;
    try {
        // Same-key themes replace in place, so the old handle must not be withdrawn after this.
        return ctx.AddTheme(spec) || prevHandle || null;
    } catch {
        return prevHandle || null;
    }
}

module.exports = { INFINITE_THEMES, registerThemes, buildCustomTheme, registerCustomTheme };
