// OpenCode Desktop (Psychoscript) half: CommonJS only. Shows the live Infinite route in the
// title bar and side panel, and drives the sidecar control API over loopback.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const CONTROL = "http://127.0.0.1:18130";

async function fetchStatus() {
    try {
        const res = await fetch(`${CONTROL}/status`, { signal: AbortSignal.timeout(1200) });
        if (!res.ok) return null;
        return await res.json();
    } catch {
        return null;
    }
}

module.exports = plugin.defineWindow((ctx) => {
    const changed = ctx.CreateSignal();
    const state = { status: null, loading: false, attempt: 0 };

    const load = () => {
        const attempt = state.attempt + 1;
        state.attempt = attempt;
        state.loading = true;
        changed.Fire();
        task.spawn(async () => {
            const next = await fetchStatus();
            if (state.attempt !== attempt) return;
            state.status = next;
            state.loading = false;
            changed.Fire();
        });
    };

    const rotate = () => {
        task.spawn(async () => {
            await fetch(`${CONTROL}/rotate?attempts=20`, { method: "POST" }).catch(() => {});
            load();
        });
    };

    const setMode = (mode) => {
        task.spawn(async () => {
            await fetch(`${CONTROL}/mode?mode=${mode}`, { method: "POST" }).catch(() => {});
            load();
        });
    };

    const start = () => {
        task.spawn(async () => {
            await fetch(`${CONTROL}/enable`, { method: "POST" }).catch(() => {});
            const s = await fetchStatus();
            if (s && !s.active) {
                await fetch(`${CONTROL}/rotate?attempts=20`, { method: "POST" }).catch(() => {});
            }
            load();
        });
    };

    const stop = () => {
        task.spawn(async () => {
            await fetch(`${CONTROL}/disable`, { method: "POST" }).catch(() => {});
            load();
        });
    };

    load();
    const timer = setInterval(load, 5000);
    ctx.AddCommand({
        id: "status",
        title: "Infinite: status",
        slash: { name: "infinite-status" },
        run: () => {
            load();
            ctx.GetService("Layout").OpenPanel("infinite");
        },
    });
    ctx.AddCommand({
        id: "rotate",
        title: "Infinite: rotate exit IP now",
        run: rotate,
    });
    ctx.AddCommand({
        id: "mode",
        title: "Infinite: set mode",
        run: () => {
            const Menu = ctx.GetService("Menu");
            task.spawn(async () => {
                const picked = await Menu.OpenAsync({
                    x: 160,
                    y: 80,
                    items: [
                        { id: "AUTO", title: "Auto (WARP, public proxies, Tor)" },
                        { id: "WARP", title: "WARP (built-in tunnel; app fallback)" },
                        { id: "TOR", title: "Tor" },
                        { id: "PROXY", title: "Public proxies" },
                        { id: "DIRECT", title: "Direct" },
                    ],
                });
                if (picked) setMode(picked.id);
            });
        },
    });

    const summary = () => {
        const s = state.status;
        if (!s) return "infinite offline";
        if (!s.enabled) return "infinite stopped";
        const engine = s.active && s.active !== s.mode ? `:${s.active}` : "";
        return `infinite ${s.mode}${engine} ${s.rotating ? "rotating" : s.ip || "direct"}`;
    };

    ctx.AddTitlebarItem({
        id: "infinite-status",
        show: () => {
            changed.Version();
            return { label: summary() };
        },
        run: () => ctx.GetService("Layout").OpenPanel("infinite"),
    });

    ctx.AddPanel({
        id: "infinite",
        title: "Infinite",
        render: (view) =>
            view.Memo("infinite-panel", `${changed.Version()}:${state.attempt}:${state.loading}`, () => {
                const s = state.status;
                return ui.col({ w: "full", pad: 16, gap: 12, fill: "bg-base" }, [
                    ui.text("OpenCode Infinite", { size: 16, weight: "semibold" }),
                    ...(s
                        ? [
                              ui.text(`Enabled: ${s.enabled ? "yes" : "no (stopped)"}`, {
                                  color: s.enabled ? "status-success" : "status-warning",
                              }),
                              ui.text(`Mode: ${s.mode}`, { color: "text-base" }),
                              ui.text(`Route: ${s.active || "(none)"}`, { color: "text-base" }),
                              ui.text(`Exit: ${s.ip || "(direct)"}`, { color: "text-base" }),
                              ui.text(`Proxy: ${s.proxy ?? "(none)"}`, { color: "text-weak" }),
                              ui.text(`Spent exits: ${s.burned}`, { color: "text-weak" }),
                              ui.text(
                                  `WARP tunnel: ${s.warp_direct ? "yes" : "no"} | WARP app: ${s.warp ? "yes" : "no"} | Tor: ${s.tor ? "yes" : "no"}`,
                                  { color: "text-weak" },
                              ),
                              ui.text(`Status: ${s.rotating ? "rotating..." : "idle"}`, {
                                  color: s.rotating ? "status-warning" : "status-success",
                              }),
                          ]
                        : [
                              ui.text("Sidecar is not answering on 127.0.0.1:18130.", { color: "status-danger" }),
                              ui.text("Start the OpenCode server with the plugin enabled, or check the sidecar binary path.", {
                                  color: "text-weak",
                              }),
                          ]),
                    ui.frame({ direction: "row", gap: 8 }, [
                        ui.button({ text: "Start", size: "small", onPress: start }),
                        ui.button({ text: "Stop", size: "small", onPress: stop }),
                        ui.button({ text: "Rotate now", size: "small", onPress: rotate }),
                        ui.button({ text: "Auto", size: "small", onPress: () => setMode("AUTO") }),
                        ui.button({ text: "WARP", size: "small", onPress: () => setMode("WARP") }),
                        ui.button({ text: "Tor", size: "small", onPress: () => setMode("TOR") }),
                        ui.button({ text: "Proxies", size: "small", onPress: () => setMode("PROXY") }),
                        ui.button({ text: "Direct", size: "small", onPress: () => setMode("DIRECT") }),
                        ui.button({ text: "Refresh", size: "small", onPress: load }),
                    ]),
                ]);
            }),
    });

    return () => clearInterval(timer);
});
