// OpenCode Desktop half of the OpenCode Infinite plugin (Psychoscript, CommonJS).
// Keeps the fork's surfaces on top of the plugin API: bottom bar, live route status, settings
// dialog with all tabs, status dialog/panel, token readout, composer pill, titlebar pill, commands
// and Win+H voice dictation. All connection work goes through the sidecar on 127.0.0.1:18130.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const api = require("./api");
const fmt = require("./format");
const glass = require("./glass");
const lookMod = require("./look");
const settings = require("./settings");
const statusView = require("./status");
const themes = require("./themes");

const POLL_MS = 4000;
const EXTRAS_EVERY = 4; // polls between token/history refreshes (~16 s)

module.exports = plugin.defineWindow((ctx) => {
    const Store = ctx.GetService("Store");
    const Theme = ctx.GetService("Theme");
    const Toast = ctx.GetService("Toast");
    const Dialog = ctx.GetService("Dialog");
    const Menu = ctx.GetService("Menu");
    const System = ctx.GetService("System");
    const App = ctx.GetService("App");
    const Server = ctx.GetService("Server");
    let Workspace = null;
    try {
        Workspace = ctx.GetService("Workspace");
    } catch {
        Workspace = null;
    }
    // The control API wants a bearer token this half cannot read from disk, so it comes from the
    // server plugin over RPC. The first control call waits for it; a failed fetch is retried by the
    // next poll rather than latching.
    api.configure(ctx.GetService("Http"), async () => {
        const res = await Server.RpcAsync("opencode.infinite", "control", {});
        const value = res && res.ok && res.json && res.json.output ? res.json.output.token : null;
        if (typeof value !== "string" || !value) {
            const why = res && res.error ? res.error : res && res.status ? "HTTP " + res.status : "no answer";
            throw new Error("infinite: the server plugin did not answer with a control token (" + why + ")");
        }
        return value;
    });

    const lookValue = Store.Value(lookMod.STORE_KEY, lookMod.DEFAULT_LOOK);
    const DEFAULT_PREFS = {
        zoom: 100,
        sounds: { agent: true, permissions: true, questions: true, errors: true, interface: true },
    };
    const prefsValue = Store.Value("infinite.prefs", DEFAULT_PREFS);
    const initialPrefs = prefsValue.Get() || {};
    const changed = ctx.CreateSignal();

    // Host-owned editors: created once, in a fixed order, so hot reload keeps their text.
    const editors = {
        wallpaperPath: ctx.CreateEditor(""),
        country: ctx.CreateEditor(""),
        attempts: ctx.CreateEditor("15"),
        proxyList: ctx.CreateEditor(""),
        proxyListUrl: ctx.CreateEditor(""),
        rotateUrl: ctx.CreateEditor(""),
        socksList: ctx.CreateEditor(""),
        vpnLocations: ctx.CreateEditor(""),
        deepaiKey: ctx.CreateEditor(""),
        omniUrl: ctx.CreateEditor(""),
        omniKey: ctx.CreateEditor(""),
        agentsContent: ctx.CreateEditor(""),
        agentsName: ctx.CreateEditor(""),
        accentColor: ctx.CreateEditor(""),
        textColor: ctx.CreateEditor(""),
        composerColor: ctx.CreateEditor(""),
        composerBorder: ctx.CreateEditor(""),
        recoveryColor: ctx.CreateEditor(""),
        uiFont: ctx.CreateEditor(""),
        codeFont: ctx.CreateEditor(""),
        terminalFont: ctx.CreateEditor(""),
        modalW: ctx.CreateEditor("1120"),
        modalH: ctx.CreateEditor("840"),
        lookJson: ctx.CreateEditor(""),
    };

    const state = {
        status: null,
        options: {},
        history: [],
        tokens: null,
        providers: null,
        providersNote: "",
        providersNoteOk: true,
        deepaiManualKey: false,
        agents: null,
        agentsHydrated: false,
        agentsNote: "",
        agentsNoteOk: true,
        diagnostics: null,
        busy: false,
        settingsTab: "basic",
        lookNote: "",
        lookNoteOk: true,
        hostLookPath: "",
        hostLookNote: "",
        hostLookOk: true,
        hostLookLoaded: false,
        actionMessage: "",
        actionOk: true,
        lockHolder: "",
        refreshOmni: true,
        zoom: Number.isFinite(Number(initialPrefs.zoom)) ? Number(initialPrefs.zoom) : 100,
        sounds: {
            ...DEFAULT_PREFS.sounds,
            ...(initialPrefs.sounds && typeof initialPrefs.sounds === "object" ? initialPrefs.sounds : {}),
        },
        theme: { name: "Theme", scheme: "dark" },
        hydrated: false,
        pollCount: 0,
        disposed: false,
    };

    // One request per surface at a time: the poll, the startup bootstrap and a tab open can
    // all ask for the same state, and the sidecar may start after the plugin does.
    let agentsLoading = false;
    let providersLoading = false;
    let hostLookLoading = false;
    let busyCount = 0;
    let pollFailures = 0;
    let readingHealth = false;
    async function readHealth() {
        if (readingHealth || state.disposed) return;
        readingHealth = true;
        try {
            const res = await Server.RpcAsync("opencode.infinite", "health", {});
            if (!state.disposed) state.health = res?.ok ? res.json?.output : null;
        } catch (_) {
            state.health = null;
        } finally {
            readingHealth = false;
            if (!state.disposed) changed.Fire();
        }
    }
    let loadQueue = Promise.resolve();
    let timer = null;
    let themeChangedOff = null;
    let lookChangedOff = null;

    function currentLook() {
        return lookMod.normalize(lookValue.Get());
    }

    let hostLookQueue = Promise.resolve();

    function hostLookError(error) {
        return String(error && error.message ? error.message : error || "look file request failed");
    }

    // Writes are serialized so rapid slider/color clicks cannot land out of order in the host
    // look file. Only host-owned fields go over the wire; fonts stay in the plugin Store.
    function queueHostLook(patch) {
        const body = lookMod.hostPatch(patch);
        if (!Object.keys(body).length) return hostLookQueue;
        hostLookQueue = hostLookQueue
            .catch(() => null)
            .then(async () => {
                if (state.disposed) return;
                const res = await api.setLook(body);
                if (state.disposed) return;
                if (!res || !res.ok) throw new Error((res && res.message) || "Rune look file was not written");
                state.hostLookPath = res.path || state.hostLookPath;
                state.hostLookNote = "Saved to the Infinite look file.";
                state.hostLookOk = true;
                changed.Fire();
            })
            .catch((error) => {
                if (state.disposed) return;
                state.hostLookNote = `Rune look file: ${hostLookError(error)}`;
                state.hostLookOk = false;
                changed.Fire();
            });
        return hostLookQueue;
    }

    function toast(message, variant) {
        if (variant === "error") Toast.Error("OpenCode Infinite", message);
        else Toast.Success("OpenCode Infinite", message);
    }

    function themeInfo() {
        try {
            const info = Theme.Current();
            const scheme = (info && info.scheme) || (Theme.IsDark() ? "dark" : "light");
            if (info && typeof info === "object") {
                state.theme = { id: info.id || "", name: info.name || "Theme", scheme };
            }
            if (typeof Theme.Resolve === "function") {
                const tok = (name) => {
                    try {
                        return Theme.Resolve(name);
                    } catch {
                        return "";
                    }
                };
                state.themeColors = {
                    bgBase: tok("bg-base"),
                    bgWeak: tok("bg-weak"),
                    surface1: tok("surface-1"),
                    surface2: tok("surface-2"),
                    borderBase: tok("border-base"),
                    borderWeak: tok("border-weak"),
                    accent: tok("accent"),
                    textStrong: tok("text-strong"),
                    textBase: tok("text-base"),
                    textWeak: tok("text-weak"),
                    danger: tok("status-danger"),
                    success: tok("status-success"),
                    warning: tok("status-warning"),
                };
            }
        } catch {
            // Theme is read-only on the plugin API; keep whatever was read last.
        }
    }

    let customThemeContrib = null;
    let lastCustomThemeKey = "";
    function syncCustomTheme() {
        const look = currentLook();
        const key = `${look.accentColor || ""}|${look.textColor || ""}`;
        if (key === lastCustomThemeKey) return;
        lastCustomThemeKey = key;
        customThemeContrib = themes.registerCustomTheme(ctx, customThemeContrib, look.accentColor, look.textColor);
    }

    themes.registerThemes(ctx);
    syncCustomTheme();
    themeInfo();
    try {
        if (Theme.Changed && typeof Theme.Changed.Connect === "function") {
            themeChangedOff = Theme.Changed.Connect(() => {
                themeInfo();
                changed.Fire();
            });
        }
    } catch {
        // Older hosts may not expose Theme.Changed.
    }

    function setEditor(name, text) {
        editors[name].SetText(text == null ? "" : String(text));
    }

    function syncEditor(name, text) {
        const value = text == null ? "" : String(text);
        const ed = editors[name];
        if (ed.Focused()) return;
        if (ed.Text() !== value) ed.SetText(value);
    }

    function syncEditorsFromState() {
        const o = state.options || {};
        syncEditor("country", o.country || "");
        syncEditor("attempts", String(o.attempts ?? 15));
        syncEditor("proxyList", o.custom || "");
        syncEditor("rotateUrl", o.rotateUrl || "");
        syncEditor("socksList", o.socks || "");
        syncEditor("vpnLocations", o.vpnLocations || "");
        const look = currentLook();
        syncEditor("accentColor", look.accentColor);
        syncEditor("textColor", look.textColor);
        syncEditor("composerColor", look.composerColor);
        syncEditor("composerBorder", look.composerBorder);
        syncEditor("recoveryColor", look.recoveryColor);
        syncEditor("uiFont", look.uiFont);
        syncEditor("codeFont", look.codeFont);
        syncEditor("terminalFont", look.terminalFont);
        syncEditor("modalW", String(Math.round(look.modalW)));
        syncEditor("modalH", String(Math.round(look.modalH)));
        if (state.agents && !state.agentsHydrated) {
            syncEditor("agentsContent", state.agents.content || "");
            state.agentsHydrated = true;
        }
    }

    // ------------------------------------------------------------ actions

    const env = {
        ui,
        state,
        get look() {
            return currentLook();
        },
        editors,
        actions: {},
    };

    const actions = env.actions;

    actions.toast = toast;

    function refreshSettingsTab(tab) {
        if (tab === "personalization") void actions.loadHostLook();
        else if (tab === "providers") void actions.providersLoad();
    }

    actions.setSettingsTab = (tab) => {
        state.settingsTab = tab;
        refreshSettingsTab(tab);
        changed.Fire();
    };

    actions.openSettingsTab = (tab) => {
        if (tab === "agents") {
            actions.openAgents();
            return;
        }
        state.settingsTab = tab;
        refreshSettingsTab(tab);
        Dialog.Open("settings");
        changed.Fire();
    };

    actions.openAgents = () => {
        void actions.agentsLoad(!state.agentsHydrated);
        Dialog.Open("agents");
        changed.Fire();
    };

    actions.openUsage = () => {
        void actions.loadTokens();
        Dialog.Open("tokens");
    };
    actions.openStatus = () => {
        void actions.load(true);
        Dialog.Open("status");
    };

    actions.toggleLook = (patch) => {
        const next = { ...currentLook(), ...patch };
        lookValue.Set(next);
        queueHostLook(patch);
        changed.Fire();
    };

    const wallpaper = Store.Value("infinite.wallpaper.opacity", 0);
    let request = 0;
    state.wallOpacity = Math.min(35, Math.max(0, Number(wallpaper.Get()) || 0));
    state.wallImage = null;
    state.wallMessage = "";
    require("./wallpaper").wallpaperSlot(ctx, ui, () => {
        changed.Version();
        const image = state.wallImage;
        const look = currentLook();
        if (!state.wallOpacity || !image || image.path !== look.bgPath) return null;
        return { ...image, fit: look.bgFit === "fit" ? "contain" : "cover" };
    });

    actions.wallOpacity = (value) => {
        state.wallOpacity = Math.max(0, Math.min(35, value));
        wallpaper.Set(state.wallOpacity);
        if (state.wallImage) state.wallImage.opacity = state.wallOpacity / 100;
        else if (value) void actions.previewWall();
        changed.Fire();
    };

    actions.previewWall = async () => {
        const id = ++request;
        const path = currentLook().bgPath;
        state.wallImage = null;
        state.wallMessage = path ? "Loading image…" : "";
        changed.Fire();
        if (!path) return;
        try {
            await hostLookQueue;
            if (state.disposed || id !== request) return;
            const data = await api.wallpaperData();
            if (state.disposed || id !== request || currentLook().bgPath !== path) return;
            if (!data || !data.ok || data.path !== path || !data.dataUrl) {
                throw new Error(data?.message || "Check the saved path and sidecar.");
            }
            state.wallImage = { path, src: data.dataUrl, opacity: state.wallOpacity / 100 };
            state.wallMessage = "Image loaded";
        } catch (error) {
            if (state.disposed || id !== request) return;
            state.wallMessage = hostLookError(error);
        }
        changed.Fire();
    };
    actions.saveWallpaper = (raw) => {
        const bgPath = lookMod.normalizeBgPath(raw);
        if (raw && (!bgPath || !/\.(png|jpe?g)$/i.test(bgPath))) return toast("Use an absolute PNG or JPEG path.", "error");
        if (!bgPath) actions.wallOpacity(0);
        actions.toggleLook({ bgPath });
        setEditor("wallpaperPath", bgPath);
        void actions.previewWall();
    };

    actions.loadHostLook = async () => {
        if (state.disposed || hostLookLoading) return;
        hostLookLoading = true;
        const before = JSON.stringify(currentLook());
        let res = null;
        try {
            res = await api.look();
        } catch (error) {
            if (state.disposed) return;
            state.hostLookNote = `Rune look file: ${hostLookError(error)}`;
            state.hostLookOk = false;
            state.hostLookLoaded = false;
            changed.Fire();
            return;
        } finally {
            hostLookLoading = false;
        }
        if (state.disposed) return;
        const validLook = !!(res && res.look && typeof res.look === "object" && !Array.isArray(res.look));
        if (!res || !res.ok || !validLook) {
            state.hostLookNote = `Rune look file: ${(res && (res.message || (res.ok && "it did not return a look object"))) || "could not read it"}`;
            state.hostLookOk = false;
            state.hostLookLoaded = false;
            changed.Fire();
            return;
        }
        const initialRead = !state.hostLookLoaded;
        state.hostLookLoaded = true;
        state.hostLookPath = res.path || state.hostLookPath;
        state.hostLookNote = "";
        state.hostLookOk = true;
        if (res.exists) {
            const host = lookMod.hostPatch(res.look);
            if (Object.keys(host).length && JSON.stringify(currentLook()) === before) {
                lookValue.Set(lookMod.normalize({ ...currentLook(), ...host }));
                syncEditorsFromState();
            }
        } else {
            queueHostLook(currentLook());
        }
        if (initialRead) {
            if (!editors.wallpaperPath.Text()) setEditor("wallpaperPath", currentLook().bgPath);
            if (state.wallOpacity) void actions.previewWall();
        }
        changed.Fire();
    };

    actions.applyFonts = (fonts) => {
        actions.toggleLook(fonts);
        toast("Fonts saved with your look.");
    };

    actions.setZoom = (pct) => {
        state.zoom = pct;
        prefsValue.Set({ zoom: state.zoom, sounds: state.sounds });
        changed.Fire();
        toast(`Zoom preference saved: ${pct}%. The app's own zoom stays on the app.`);
    };

    actions.setSound = (id, on) => {
        state.sounds = { ...state.sounds, [id]: on };
        prefsValue.Set({ zoom: state.zoom, sounds: state.sounds });
        changed.Fire();
    };

    actions.setRefreshOmni = (on) => {
        state.refreshOmni = on !== false;
        changed.Fire();
    };

    actions.applyModalSize = () => {
        const w = Number.parseInt(editors.modalW.Text().trim(), 10);
        const h = Number.parseInt(editors.modalH.Text().trim(), 10);
        const modalW = Number.isFinite(w) ? lookMod.clamp(w, 420, 1280) : 1120;
        const modalH = Number.isFinite(h) ? lookMod.clamp(h, 320, 960) : 840;
        actions.toggleLook({ modalW, modalH });
        setEditor("modalW", String(Math.round(modalW)));
        setEditor("modalH", String(Math.round(modalH)));
        toast(`Window size saved: ${Math.round(modalW)} x ${Math.round(modalH)}.`);
    };

    actions.exportLook = () => {
        setEditor("lookJson", JSON.stringify(currentLook(), null, 2));
        state.lookNote = "Look exported to the text box. Copy it to a file to keep it.";
        state.lookNoteOk = true;
        changed.Fire();
    };

    actions.importLook = (text) => {
        try {
            const parsed = JSON.parse(String(text || ""));
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("JSON object expected");
            const next = lookMod.normalize(parsed);
            lookValue.Set(next);
            syncEditorsFromState();
            queueHostLook(next);
            setEditor("wallpaperPath", next.bgPath);
            void actions.previewWall();
            state.lookNote = "Imported locally. Check host save status.";
            state.lookNoteOk = true;
            toast("Imported locally.");
        } catch (error) {
            state.lookNote = `Import failed: ${String(error && error.message ? error.message : error)}`;
            state.lookNoteOk = false;
            toast(state.lookNote, "error");
        }
        changed.Fire();
    };

    actions.resetLook = () => {
        actions.wallOpacity(0);
        request++;
        state.wallImage = null;
        state.wallMessage = "";
        setEditor("wallpaperPath", "");
        lookValue.Set({ ...lookMod.DEFAULT_LOOK });
        syncEditorsFromState();
        queueHostLook(lookMod.DEFAULT_LOOK);
        syncCustomTheme();
        state.lookNote = "Look back to defaults.";
        state.lookNoteOk = true;
        changed.Fire();
    };

    async function runAction(fn, fallbackMessage) {
        busyCount += 1;
        state.busy = true;
        changed.Fire();
        try {
            const result = await fn();
            return result;
        } catch (error) {
            if (state.disposed) return null;
            const message = String(error && error.message ? error.message : error || fallbackMessage || "request failed");
            state.actionMessage = message;
            state.actionOk = false;
            toast(message, "error");
            return null;
        } finally {
            busyCount = Math.max(0, busyCount - 1);
            if (!state.disposed) {
                state.busy = busyCount > 0;
                changed.Fire();
            }
        }
    }

    const runLoad = async (full) => {
        if (state.disposed) return;
        void readHealth();
        const res = await api.status().catch(() => null);
        if (state.disposed) return;
        state.pollCount += 1;
        if (res && res.ok) {
            pollFailures = 0;
            state.status = res;
            state.options = res.options || state.options || {};
            if (full || !state.hydrated) {
                state.hydrated = true;
                syncEditorsFromState();
            }
            // The plugin can wake before the sidecar listens, or the sidecar can restart.
            // Hydrate each surface as soon as status answers, then leave it to its own actions.
            if (!state.agents && !agentsLoading) void actions.agentsLoad(!state.agentsHydrated);
            if (!state.providers && !providersLoading) void actions.providersLoad();
            if (!state.hostLookLoaded) void actions.loadHostLook();
            if (!state.tokens) void actions.loadTokens();
        } else {
            // A single missed poll can be a restart or a slow answer; keep the last known state
            // briefly instead of flashing the whole UI to "offline", and only clear after three.
            pollFailures += 1;
            if (pollFailures >= 3) state.status = null;
        }
        changed.Fire();
        if (res && res.ok && (full || state.pollCount % EXTRAS_EVERY === 0)) {
            await Promise.all([
                actions.loadTokens(),
                actions.loadHistory(),
            ]);
        }
    };

    // One request chain for the poll, the startup bootstrap and explicit refreshes, so a slow
    // full refresh cannot land after a newer poll or overwrite its state.
    actions.load = (full) => {
        const next = loadQueue.catch(() => null).then(() => runLoad(full));
        loadQueue = next;
        return next;
    };

    let tokenSequence = 0;
    actions.loadTokens = async () => {
        const sequence = ++tokenSequence;
        if (state.disposed) return;
        const res = await api.tokens().catch(() => null);
        if (state.disposed || sequence !== tokenSequence) return;
        const total = res?.allTime?.total;
        state.tokensStale = !res?.ok || !Number.isSafeInteger(total) || total < 0;
        if (!state.tokensStale) {
            if (state.tokenBase == null || total < state.tokens?.allTime?.total)
                state.tokenBase = total;
            state.tokens = res;
        }
        changed.Fire();
    };

    actions.loadHistory = async () => {
        if (state.disposed) return;
        const res = await api.history().catch(() => null);
        if (state.disposed) return;
        if (res && res.ok) {
            state.history = Array.isArray(res.history) ? res.history : [];
            changed.Fire();
        }
    };

    actions.saveOptions = async (patch) => {
        const known = { ...(state.options || {}), ...(patch || {}) };
        const res = await runAction(() => api.setOptions(patch, state.options || {}), "could not save options");
        if (state.disposed) return false;
        if (!res || res.ok === false) {
            if (res && res.message) toast(res.message, "error");
            return false;
        }
        state.options = res.options || known;
        const full = await api.status().catch(() => null);
        if (state.disposed) return false;
        if (full && full.ok) state.status = full;
        changed.Fire();
        return true;
    };

    actions.restoreDefaults = async () => {
        const res = await runAction(() => api.defaults(), "could not restore defaults");
        if (state.disposed) return;
        if (!res || res.ok === false) {
            const msg = (res && res.message) || "Could not restore defaults.";
            state.actionMessage = msg;
            state.actionOk = false;
            if (res && res.message) toast(res.message, "error");
            changed.Fire();
            return;
        }
        state.options = res.options || state.options;
        state.actionMessage = "Defaults restored.";
        state.actionOk = true;
        syncEditorsFromState();
        await actions.load(true);
        if (state.disposed) return;
        toast("Defaults restored.");
    };

    actions.newIp = async () => {
        state.actionMessage = "Getting a new IP\u2026";
        state.actionOk = true;
        const res = await runAction(() => api.newIp(), "rotation failed");
        if (state.disposed) return;
        if (!res) return;
        state.actionMessage = res.ok
            ? `New exit IP: ${res.ip || "(checking)"} \u2014 ${res.message || "ok"}`
            : `No clean exit: ${res.message || "rotation failed"}`;
        state.actionOk = res.ok !== false;
        state.diagnostics = null;
        await actions.load(true);
    };

    actions.fixConnection = async () => {
        const mode = state.status && state.status.mode;
        state.actionMessage = "Finding a working route\u2026";
        state.actionOk = true;
        const res = await runAction(() => (mode === "AUTO" ? api.autoConnect() : api.newIp()), "fix failed");
        if (state.disposed) return;
        if (!res) return;
        state.actionMessage = res.ok === false
            ? `Fix failed: ${res.message || "no working route"}`
            : `Route ready: ${res.ip || res.message || "ok"}`;
        state.actionOk = res.ok !== false;
        await actions.load(true);
    };

    actions.stopRotation = async () => {
        const res = await runAction(() => api.cancel(), "could not stop");
        if (state.disposed) return;
        if (!res || res.ok === false) {
            if (res) {
                state.actionMessage = res.message || "Could not stop rotation.";
                state.actionOk = false;
                changed.Fire();
            }
            return;
        }
        state.actionMessage = res.message || "Rotation cancelled.";
        state.actionOk = true;
        changed.Fire();
        await actions.load(true);
    };

    actions.stopRotateForever = async () => {
        const res = await runAction(() => api.stopForever(), "could not stop");
        if (state.disposed) return;
        if (!res || res.ok === false) {
            if (res) {
                state.actionMessage = res.message || "Could not stop continuous rotation.";
                state.actionOk = false;
                changed.Fire();
            }
            return;
        }
        state.actionMessage = res.message || "Stopped continuous rotation.";
        state.actionOk = true;
        changed.Fire();
        await actions.load(true);
    };

    actions.fetchProxyList = async (url) => {
        const target = String(url || "").trim();
        if (!target) {
            toast("Enter a proxy list URL first.", "error");
            return;
        }
        const res = await runAction(() => api.fetchProxyList(target), "could not fetch proxy list");
        if (state.disposed) return;
        if (!res || !res.ok || !res.text) {
            state.actionMessage = (res && res.message) || "Could not fetch a proxy list from that URL.";
            state.actionOk = false;
            toast(state.actionMessage, "error");
            changed.Fire();
            return;
        }
        if (editors.proxyList) editors.proxyList.SetText(res.text);
        const saved = await actions.saveOptions({ custom: res.text });
        if (state.disposed) return;
        if (!saved) {
            state.actionMessage = "Proxy list loaded, but saving it failed.";
            state.actionOk = false;
            toast(state.actionMessage, "error");
            changed.Fire();
            return;
        }
        state.actionMessage = "Proxy list loaded and saved.";
        state.actionOk = true;
        toast(state.actionMessage);
        changed.Fire();
    };

    actions.useFreeProxyList = async () => {
        const saved = await actions.saveOptions({ custom: "" });
        if (state.disposed) return;
        if (!saved) {
            state.actionMessage = "Could not clear the custom list.";
            state.actionOk = false;
            changed.Fire();
            return;
        }
        if (editors.proxyList) editors.proxyList.SetText("");
        state.actionMessage = "Cleared custom list. Proxy uses the free list.";
        state.actionOk = true;
        toast(state.actionMessage);
        changed.Fire();
    };

    actions.checkIp = async () => {
        const res = await runAction(() => api.checkIp(), "check failed");
        if (state.disposed) return;
        if (!res) return;
        state.actionMessage = res.ok ? `Current exit IP: ${res.ip || "(unknown)"}` : `Check failed: ${res.message || "no answer"}`;
        state.actionOk = res.ok === true;
        changed.Fire();
    };

    actions.clearBurned = async () => {
        const res = await runAction(() => api.clearBurned(), "could not forget exits");
        if (state.disposed) return;
        if (!res || res.ok === false) {
            if (res) {
                state.actionMessage = res.message || "Could not forget used exits.";
                state.actionOk = false;
                changed.Fire();
            }
            return;
        }
        state.actionMessage = res.message || "Used exits forgotten.";
        state.actionOk = true;
        changed.Fire();
        await actions.load(true);
    };

    actions.setAutoRoute = async (on) => {
        const res = await runAction(() => api.setAutoRoute(on), "could not toggle auto route");
        if (state.disposed || !res) return;
        if (res.ok === false) {
            state.actionMessage = res.message || `Could not turn auto route ${on ? "on" : "off"}.`;
            state.actionOk = false;
            changed.Fire();
            return;
        }
        state.actionMessage = `Auto route ${on ? "on" : "off"}.`;
        state.actionOk = true;
        await actions.load(true);
    };

    actions.loadLockHolder = async () => {
        if (state.disposed) return;
        const res = await api.lockHolder().catch(() => null);
        if (state.disposed) return;
        state.lockHolder = res && res.ok !== false && typeof res.result === "string" ? res.result : "";
        changed.Fire();
    };

    actions.forceUnlock = async () => {
        const res = await runAction(() => api.forceUnlock(), "could not unlock");
        if (state.disposed) return;
        if (!res) return;
        if (res.ok === false) {
            state.actionMessage = res.message || "Could not unlock rotation.";
            state.actionOk = false;
            changed.Fire();
            return;
        }
        const cleared = String(res.result ?? res.message ?? "").trim();
        state.lockHolder = "";
        state.actionMessage = cleared ? `Unlocked (${cleared}).` : "Rotation lock cleared.";
        state.actionOk = true;
        toast(state.actionMessage);
        changed.Fire();
        await actions.load(true);
    };

    actions.setMode = async (mode) => {
        state.actionMessage = `Switching connection (${fmt.modeLabel(mode) || mode})\u2026`;
        state.actionOk = true;
        const res = await runAction(() => api.setMode(mode), "mode switch failed");
        if (state.disposed) return;
        if (!res) return;
        state.actionMessage = res.ok === false
            ? `Could not set ${fmt.modeLabel(mode)}: ${res.message || "failed"}`
            : `${fmt.modeLabel(res.mode || mode)}${res.ip ? ` \u2014 ${res.ip}` : ""}${res.message ? ` (${res.message})` : ""}`;
        state.actionOk = res.ok !== false;
        await actions.load(true);
    };

    actions.copyDiagnostics = async () => {
        if (state.disposed) return;
        const diag = await api.diagnostics().catch(() => null);
        if (state.disposed) return;
        if (diag && (diag.ok !== false)) {
            state.diagnostics = String(diag.result ?? diag.message ?? "");
        }
        const text = statusView.diagnosticsText(state, currentLook());
        try {
            System.CopyText(text);
            state.actionMessage = "Diagnostics copied.";
            state.actionOk = true;
            toast("Diagnostics copied to the clipboard.");
        } catch (error) {
            state.actionMessage = `Copy failed: ${String(error && error.message ? error.message : error)}`;
            state.actionOk = false;
            toast(state.actionMessage, "error");
        }
        changed.Fire();
    };

    function setProvidersNote(ok, message) {
        state.providersNote = String(message || "");
        state.providersNoteOk = !!ok;
    }

    actions.toggleDeepaiManualKey = () => {
        state.deepaiManualKey = !state.deepaiManualKey;
        changed.Fire();
    };

    actions.providersLoad = async () => {
        if (providersLoading || state.disposed) return;
        providersLoading = true;
        try {
            const res = await api.providers().catch(() => null);
            if (state.disposed) return;
            if (res) {
                state.providers = res;
                if (res.omnirouteUrl) syncEditor("omniUrl", res.omnirouteUrl);
                changed.Fire();
            }
        } finally {
            providersLoading = false;
        }
    };

    actions.ensureProviders = async () => {
        const res = await runAction(() => api.ensureProviders(), "ensure providers failed");
        if (state.disposed) return;
        if (!res) return;
        const ok = res.ok !== false;
        const msg = res.message || (ok ? "Providers ensured." : "Ensure failed.");
        setProvidersNote(ok, msg);
        state.actionMessage = msg;
        state.actionOk = ok;
        await actions.providersLoad();
        if (state.disposed) return;
        toast(msg, ok ? "ok" : "error");
        changed.Fire();
    };

    actions.saveProviders = async (body) => {
        const res = await runAction(() => api.saveProviders(body), "saving providers failed");
        if (state.disposed) return;
        if (!res) return;
        if (res.ok === false) {
            const msg = res.message || "Saving providers failed.";
            setProvidersNote(false, msg);
            toast(msg, "error");
            changed.Fire();
            return;
        }
        if (body.deepaiKey) setEditor("deepaiKey", "");
        if (body.omnirouteKey) setEditor("omniKey", "");
        if (body.omnirouteUrl) setEditor("omniUrl", body.omnirouteUrl);
        await actions.providersLoad();
        if (state.disposed) return;
        const msg = res.message || "Providers saved.";
        setProvidersNote(true, msg);
        toast(msg);
        changed.Fire();
    };

    actions.deepaiLogin = async () => {
        const res = await runAction(() => api.deepaiLogin(), "DeepAI login failed");
        if (state.disposed) return;
        if (!res) return;
        const ok = res.ok !== false;
        const msg = res.message || (ok ? "DeepAI login done." : "DeepAI login failed.");
        await actions.providersLoad();
        if (state.disposed) return;
        setProvidersNote(ok, msg);
        toast(msg, ok ? "ok" : "error");
        changed.Fire();
    };

    function setAgentsNote(ok, message) {
        state.agentsNote = String(message || "");
        state.agentsNoteOk = !!ok;
    }

    function agentsMaxChars() {
        const ag = state.agents || {};
        for (const value of [ag.max, ag.maxChars]) {
            if (value == null || value === "") continue;
            const n = Number(value);
            if (Number.isFinite(n) && n > 0) return n;
        }
        return 750000;
    }

    function rejectOversizeAgents(content) {
        const max = agentsMaxChars();
        if (content.length <= max) return false;
        const msg = `Instructions are too long (${content.length} / ${max} characters).`;
        setAgentsNote(false, msg);
        toast(msg, "error");
        changed.Fire();
        return true;
    }

    actions.agentsLoad = async (syncEditor) => {
        if (agentsLoading) return;
        agentsLoading = true;
        try {
            const res = await api.agentsMd().catch(() => null);
            if (state.disposed || !res) return;
            if (res.ok === false) {
                setAgentsNote(false, res.message || "Could not load AGENTS.md state.");
                changed.Fire();
                return;
            }
            state.agents = res;
            if (syncEditor || !state.agentsHydrated) {
                setEditor("agentsContent", res.content || "");
                state.agentsHydrated = true;
            }
            changed.Fire();
        } finally {
            agentsLoading = false;
        }
    };

    actions.agentsSetEnabled = async (on) => {
        const res = await runAction(() => api.setAgentsEnabled(on), "could not toggle Auto JB");
        if (state.disposed) return;
        if (!res || res.ok === false) {
            const msg = (res && res.message) || "Could not toggle Auto JB.";
            setAgentsNote(false, msg);
            toast(msg, "error");
            changed.Fire();
            return;
        }
        if (res.state) state.agents = res.state;
        const msg = `Auto JB ${res.state && res.state.enabled ? "on" : "off"}.`;
        setAgentsNote(true, msg);
        toast(msg);
        changed.Fire();
    };

    actions.agentsSaveContent = async (text) => {
        const content = String(text ?? "");
        if (rejectOversizeAgents(content)) return;
        const res = await runAction(() => api.setAgentsContent(content), "could not save instructions");
        if (state.disposed) return;
        if (!res || res.ok === false) {
            const msg = (res && res.message) || "Could not save instructions.";
            setAgentsNote(false, msg);
            toast(msg, "error");
            changed.Fire();
            return;
        }
        if (res.state) state.agents = res.state;
        state.agentsHydrated = true;
        const msg = "Saved. Every request carries it from now on.";
        setAgentsNote(true, msg);
        toast(msg);
        changed.Fire();
    };

    actions.agentsReset = async () => {
        const res = await runAction(() => api.resetAgentsContent(), "could not reset instructions");
        if (state.disposed) return;
        if (!res || res.ok === false) {
            const msg = (res && res.message) || "Could not reset instructions.";
            setAgentsNote(false, msg);
            toast(msg, "error");
            changed.Fire();
            return;
        }
        if (res.state) state.agents = res.state;
        setEditor("agentsContent", (res.state && res.state.content) || "");
        state.agentsHydrated = true;
        const msg = "Back on the default set.";
        setAgentsNote(true, msg);
        toast(msg);
        changed.Fire();
    };

    actions.agentsLoadPreset = async (id) => {
        const res = await runAction(async () => {
            const preset = await api.agentsPreset(id);
            if (!preset || preset.ok === false || typeof preset.content !== "string") {
                return { ok: false, message: (preset && preset.message) || "That preset is gone." };
            }
            const applied = await api.setAgentsContent(preset.content);
            if (!applied || applied.ok === false) {
                return { ok: false, message: (applied && applied.message) || "Could not apply preset." };
            }
            return { ok: true, content: preset.content, state: applied.state };
        }, "preset could not be applied");
        if (state.disposed) return;
        if (!res || res.ok === false) {
            const msg = (res && res.message) || "Preset could not be applied.";
            setAgentsNote(false, msg);
            toast(msg, "error");
            changed.Fire();
            return;
        }
        if (res.state) state.agents = res.state;
        setEditor("agentsContent", res.content);
        state.agentsHydrated = true;
        const msg = "Preset applied. Every request carries it from now on.";
        setAgentsNote(true, msg);
        toast(msg);
        changed.Fire();
    };

    actions.agentsSavePreset = async (name, content) => {
        const presetContent = String(content ?? "");
        if (rejectOversizeAgents(presetContent)) return;
        const res = await runAction(() => api.saveAgentsPreset(name, presetContent), "could not save preset");
        if (state.disposed) return;
        if (!res || res.ok === false) {
            const msg = (res && res.message) || "Could not save preset.";
            setAgentsNote(false, msg);
            toast(msg, "error");
            changed.Fire();
            return;
        }
        if (res.state) state.agents = res.state;
        setEditor("agentsName", "");
        state.agentsHydrated = true;
        const msg = `Saved preset "${name}".`;
        setAgentsNote(true, msg);
        toast(msg);
        changed.Fire();
    };

    actions.agentsDeletePreset = async (id) => {
        const res = await runAction(() => api.deleteAgentsPreset(id), "could not delete preset");
        if (state.disposed) return;
        if (!res || res.ok === false) {
            const msg = (res && res.message) || "Could not delete preset.";
            setAgentsNote(false, msg);
            toast(msg, "error");
            changed.Fire();
            return;
        }
        if (res.state) state.agents = res.state;
        const msg = "Preset deleted.";
        setAgentsNote(true, msg);
        toast(msg);
        changed.Fire();
    };

    actions.dictate = async () => {
        if (state.disposed) return;
        if (App.Platform !== "windows") {
            toast("Voice typing (Win+H) is Windows only.", "error");
            return;
        }
        try {
            const res = await api.dictate();
            if (state.disposed) return;
            if (res && res.ok === false) {
                toast(res.message || "Could not trigger Win+H.", "error");
                return;
            }
            state.actionMessage = "Voice typing triggered (Win+H). Press Enter yourself to send.";
            state.actionOk = true;
            changed.Fire();
        } catch (error) {
            if (state.disposed) return;
            toast(`Could not trigger Win+H: ${String(error && error.message ? error.message : error)}`, "error");
        }
    };

    // ------------------------------------------------------------ render coordinators

    function editorVersion(ed) {
        try {
            return ed && typeof ed.Version === "function" ? ed.Version() : 0;
        } catch {
            return 0;
        }
    }

    function version() {
        const th = state.theme ? `${state.theme.id || ""}:${state.theme.scheme || ""}` : "";
        return `${changed.Version()}:${state.pollCount}:${state.settingsTab}:${state.busy ? 1 : 0}:${th}`;
    }

    function ink(look) {
        return glass.inkOf(look);
    }

    function visibleModes(look) {
        return look.showAllModes ? fmt.BAR_MODES_ALL : fmt.BAR_MODES_BASIC;
    }

    function barButtons(view) {
        const look = env.look;
        const s = state.status;
        const opt = state.options || {};
        const g = glass.palette(ui, look, state);
        const busy = state.busy || !!(s && (s.rotating || s.recovering));
        const sum = fmt.statusSummary(s, look);

        const modesRow = ui.row(
            {
                key: "infinite-mode-group",
                gap: 2,
                wrap: true,
                align: "center",
                pad: 2,
                radius: 9,
                fill: g.rowFill,
                border: g.hairlineSoft,
                borderWidth: 1,
                shrink: false,
            },
            visibleModes(look).map((id) => {
                const active = s ? (s.mode || "NONE") === id : id === "NONE";
                const locked = busy && id !== "NONE";
                return glass.glassChip(
                    ui,
                    `inf-mode-${id}`,
                    fmt.modeLabel(id),
                    active,
                    locked,
                    () => {
                        if (!locked) void actions.setMode(id);
                    },
                    fmt.MODES.find((m) => m[0] === id)?.[2],
                    look,
                    state,
                    { px: 10, py: 4 },
                );
            }),
        );

        const advancedButton = glass.glassChip(
            ui,
            "inf-adv-toggle",
            look.showAllModes ? "Fewer" : "Advanced",
            false,
            false,
            () => actions.toggleLook({ showAllModes: !look.showAllModes }),
            look.showAllModes
                ? "Show only Auto and None in the bottom bar"
                : "Show every connection mode in the bottom bar, not only in Status",
            look,
            state,
            { px: 10, py: 4 },
        );

        const autoOn = opt.auto !== false;
        const autoButton = ui.row(
            {
                key: "inf-auto-toggle",
                role: "button",
                label: `Timed retry ${autoOn ? "on" : "off"}`,
                help: "Rotates the IP when a limit error shows up or the connection drops. Keeps your session.",
                gap: 6,
                px: 10,
                py: 5,
                radius: 8,
                align: "center",
                fill: g.rowFill,
                hover: g.rowHover,
                hoverTransition: 0.15,
                pressScale: 0.98,
                shrink: false,
                onPress: () => void actions.saveOptions({ auto: !autoOn }),
            },
            [
                ui.box({
                    key: "inf-auto-dot",
                    w: 7,
                    h: 7,
                    radius: 4,
                    fill: autoOn ? ui.hex(g.textSuccess) : g.textWeak,
                    shrink: false,
                }),
                ui.text("Timed retry", {
                    size: 12,
                    weight: autoOn ? "medium" : "regular",
                    color: ink(look) || (autoOn ? g.textBase : g.textWeak),
                    noWrap: true,
                }),
            ],
        );

        const statusPill = ui.row(
            {
                key: "infinite-bar-status",
                role: "button",
                label: sum.text,
                help: "Open the Status dialog: live route, exit IP, route list",
                gap: 7,
                px: 10,
                py: 5,
                radius: 8,
                align: "center",
                fill: g.rowFill,
                hover: g.rowHover,
                hoverTransition: 0.15,
                pressScale: 0.98,
                shrink: false,
                onPress: () => actions.openStatus(),
            },
            [
                ui.box({ key: "infinite-status-dot", w: 8, h: 8, radius: 4, fill: sum.dot, shrink: false }),
                ui.text(sum.text, {
                    size: 12,
                    weight: "medium",
                    color: ink(look) || g.textBase,
                    truncate: true,
                    maxLines: 1,
                }),
            ],
        );

        const agentsButton = glass.glassChip(
            ui,
            "inf-agents-md-btn",
            "Auto JB",
            false,
            false,
            () => actions.openAgents(),
            "Auto JB: a custom project instruction set every request carries, with bundled and saved presets.",
            look,
            state,
            { px: 10, py: 4 },
        );

        const settingsButton = glass.glassChip(
            ui,
            "inf-settings-btn",
            "Settings",
            false,
            false,
            () => actions.openSettingsTab(state.settingsTab || "basic"),
            "Connection options, appearance and window size.",
            look,
            state,
            { px: 10, py: 4 },
        );

        const dictateButton = look.winDictation
            ? glass.glassChip(
                  ui,
                  "inf-dictate-btn",
                  "Mic",
                  false,
                  false,
                  () => void actions.dictate(),
                  "Dictate with Windows voice typing (Win+H), then press Enter to send.",
                  look,
                  state,
                  { px: 10, py: 4 },
              )
            : null;

        return [
            ui.row({ key: "inf-bar-left", gap: 6, align: "center", wrap: true, shrink: false }, [
                modesRow,
                advancedButton,
                autoButton,
            ].filter(Boolean)),
            ui.spacer({}),
            ui.row({ key: "inf-bar-right", gap: 6, align: "center", wrap: true }, [
                statusPill,
                agentsButton,
                settingsButton,
                dictateButton,
            ].filter(Boolean)),
        ];
    }

    // ------------------------------------------------------------ plugin contributions

    ctx.Disposing.Connect(() => {
        state.disposed = true;
        if (timer) {
            clearInterval(timer);
            timer = null;
        }
        try {
            if (typeof themeChangedOff === "function") themeChangedOff();
        } catch {
            // host subscription already gone
        }
        themeChangedOff = null;
        try {
            if (typeof lookChangedOff === "function") lookChangedOff();
        } catch {
            // host subscription already gone
        }
        lookChangedOff = null;
    });

    lookChangedOff = lookValue.Changed.Connect(() => {
        if (state.disposed) return;
        syncEditorsFromState();
        syncCustomTheme();
        changed.Fire();
    });

    ctx.AddSlot({
        id: "bar",
        at: "window.bottom",
        order: 10,
        render: (view) =>
            view.Memo("infinite-bottom-bar", version(), () => {
                const look = env.look;
                const g = glass.palette(ui, look, state);
                return ui.col({ key: "inf-bar", w: "full", color: ink(look) || "text-base" }, [
                    ui.divider({}),
                    ui.row(
                        {
                            key: "infinite-bar-row",
                            w: "full",
                            minH: 44,
                            px: 12,
                            py: 7,
                            gap: 8,
                            wrap: true,
                            align: "center",
                            fill: g.barBg,
                        },
                        barButtons(view),
                    ),
                ]);
            }),
    });

    ctx.AddSlot({
        id: "tokens",
        at: "session.header",
        order: 0,
        render: (view, props) =>
            view.Memo("infinite-header-tokens", `${version()}:${props.compact ? 1 : 0}:${state.tokens ? state.tokens.allTime?.total : "x"}`, () => {
                const t = state.tokens;
                const all = t ? fmt.formatCompact(t.allTime?.total) : "--";
                const ip = t ? fmt.formatCompact(t.ipTokens?.total) : "--";
                const label = props.compact ? `${all} \u00b7 ${ip}` : `Total ${all} \u00b7 IP ${ip}`;
                const tip = t
                    ? `Total: ${fmt.formatExact(t.allTime?.total)} \u00b7 IP${t.ip ? ` (${t.ip})` : ""}: ${fmt.formatExact(t.ipTokens?.total)}`
                    : "Infinite token usage";
                const g = glass.palette(ui, env.look, state);
                return ui.box(
                    {
                        key: "infinite-tokens",
                        role: "button",
                        label: tip,
                        help: tip,
                        px: 9,
                        h: 24,
                        radius: 8,
                        align: "center",
                        justify: "center",
                        fill: g.rowFill,
                        hover: g.rowHover,
                        hoverTransition: 0.15,
                        pressScale: 0.97,
                        onPress: () => {
                            void actions.loadTokens();
                            Dialog.Open("tokens");
                        },
                    },
                    [ui.text(label, { size: 12, weight: "medium", color: ink(env.look) || g.textBase, tabular: true, noWrap: true })],
                );
            }),
    });

    ctx.AddDialog({
        id: "settings",
        title: "Infinite settings",
        size: "x-large",
        render: (view) =>
            view.Memo("infinite-settings-dialog", version(), () => {
                let body;
                try {
                    body = settings.renderSettings(view, env);
                } catch (err) {
                    const detail = String(err && err.stack ? err.stack : err && err.message ? err.message : err);
                    body = ui.col({ key: "inf-settings-err", w: "full", gap: 8, pad: 16 }, [
                        ui.text("Settings render error:", { size: 13, weight: "medium", color: "status-danger" }),
                        ui.text(detail, { size: 12, mono: true, color: "text-base", selectable: true, wrap: true }),
                    ]);
                }
                return glass.wrapSurface(
                    ui,
                    "inf-settings-dialog-wrap",
                    env.look,
                    state,
                    glass.glassHeader(
                        ui,
                        "inf-settings-header",
                        "Infinite settings",
                        "Connection modes, timed retries, providers and personalization.",
                        env.look,
                        state,
                    ),
                    ui.col({ key: "inf-settings-dialog-body", w: "full", grow: 1, minH: 0 }, [body]),
                    { radius: 18 },
                );
            }),
    });

    ctx.AddDialog({
        id: "agents",
        title: "AGENTS.md",
        size: "x-large",
        render: (view) =>
            view.Memo("infinite-agents-dialog", `${version()}:${editorVersion(editors.agentsContent)}`, () => {
                let body;
                try {
                    body = settings.renderAgents(view, env);
                } catch (err) {
                    const detail = String(err && err.stack ? err.stack : err && err.message ? err.message : err);
                    body = ui.col({ key: "inf-agents-err", w: "full", gap: 8, pad: 16 }, [
                        ui.text("AGENTS.md render error:", { size: 13, weight: "medium", color: "status-danger" }),
                        ui.text(detail, { size: 12, mono: true, color: "text-base", selectable: true, wrap: true }),
                    ]);
                }
                return glass.wrapSurface(
                    ui,
                    "inf-agents-dialog-wrap",
                    env.look,
                    state,
                    glass.glassHeader(
                        ui,
                        "inf-agents-header",
                        "AGENTS.md",
                        "The instruction set every request carries while it is on. Presets and the active set stay on this computer.",
                        env.look,
                        state,
                    ),
                    ui.col({ key: "inf-agents-dialog-body", w: "full", grow: 1, minH: 0, scrollY: true }, [body]),
                    { radius: 18 },
                );
            }),
    });

    ctx.AddPanel({
        id: "infinite",
        title: "Infinite",
        description: "Live route, exit IP, connection modes, usage and history.",
        icon: "globe",
        render: (view) => view.Memo("infinite-panel", version(), () => statusView.renderStatus(view, env, "panel")),
    });

    ctx.AddDialog({
        id: "status",
        title: "OpenCode Infinite",
        size: "x-large",
        render: (view) =>
            view.Memo("infinite-status-dialog", version(), () =>
                glass.wrapSurface(
                    ui,
                    "inf-status-dialog-wrap",
                    env.look,
                    state,
                    glass.glassHeader(
                        ui,
                        "inf-status-header",
                        "Status",
                        "What works on this computer, and the fix if something does not.",
                        env.look,
                        state,
                    ),
                    ui.col({ key: "inf-status-dialog-body", w: "full", grow: 1, minH: 0, scrollY: true, pad: 14 }, [
                        statusView.renderStatus(view, env, "dialog"),
                    ]),
                    { radius: 18 },
                ),
            ),
    });

    ctx.AddDialog({
        id: "tokens",
        title: "Infinite token usage",
        size: "normal",
        render: (view) =>
            view.Memo("infinite-tokens-dialog", `${version()}:${state.tokens ? state.tokens.allTime?.total : "x"}:${state.tokens ? state.tokens.ip : ""}`, () =>
                glass.wrapSurface(
                    ui,
                    "inf-tokens-dialog-wrap",
                    env.look,
                    state,
                    glass.glassHeader(
                        ui,
                        "inf-tokens-header",
                        "Token usage",
                        "All-time tokens and tokens spent on the current exit IP.",
                        env.look,
                        state,
                    ),
                    ui.col({ key: "inf-tokens-dialog-body", w: "full", pad: 14 }, [
                        statusView.renderTokens(view, env),
                    ]),
                    { radius: 18, fit: "content" },
                ),
            ),
    });

    ctx.AddComposerPill({
        id: "infinite",
        order: 40,
        show: () => {
            const look = env.look;
            const s = state.status;
            if (!s) {
                return {
                    label: "Infinite offline",
                    icon: "globe",
                    tone: "danger",
                    title: "OpenCode Infinite: sidecar offline",
                };
            }
            const sum = fmt.statusSummary(s, look);
            const busy = !!s.rotating || !!s.recovering;
            const label = s.ip ? `${sum.text} \u00b7 ${s.ip}` : sum.text;
            return {
                label,
                icon: "globe",
                tone: busy ? "warning" : sum.dot === "status-danger" ? "danger" : "success",
                title: `OpenCode Infinite: ${sum.text}`,
            };
        },
        renderMenu: (view) => {
            return view.Memo("infinite-pill-menu", version(), () => {
                const look = env.look;
                const s = state.status;
                const opt = state.options || {};
                const g = glass.palette(ui, look, state);
                const sum = fmt.statusSummary(s, look);
                const autoOn = opt.auto !== false;
                const close = () => ctx.GetService("Popover").Close();
                const act = (key, text, onPress, active, disabled) =>
                    glass.glassChip(ui, key, text, !!active, !!disabled, () => {
                        close();
                        onPress();
                    }, undefined, look, state, { minW: active ? 96 : undefined });
                const modes = fmt.MODES.filter(([id]) => (look.showAllModes ? true : id === "AUTO" || id === "WARP" || id === "TOR" || id === "NONE"));
                const children = [
                    ui.row({ w: "full", gap: 8, align: "center" }, [
                        ui.box({ w: 8, h: 8, radius: 4, fill: sum.dot, shrink: false }),
                        ui.text(sum.text, { size: 13, weight: "semibold", color: ink(look) || g.textStrong, wrap: true, grow: 1 }),
                    ]),
                    s && s.ip
                        ? ui.text(`Exit IP ${s.ip}${s.proxy ? ` \u00b7 ${s.proxy}` : ""}`, { size: 12, color: g.textWeak, tabular: true, wrap: true })
                        : null,
                    s && s.message ? ui.text(s.message, { size: 12, color: g.textWeak, wrap: true }) : null,
                    ui.row({ w: "full", gap: 6, wrap: true, align: "center" }, [
                        act("inf-pill-newip", "Change IP", () => void actions.newIp(), true, state.busy || !!(s && s.rotating)),
                        act("inf-pill-status", "Status", () => actions.openStatus(), false),
                        act("inf-pill-agents", "Auto JB", () => actions.openAgents(), false),
                        act("inf-pill-settings", "Settings", () => actions.openSettingsTab(state.settingsTab || "basic"), false),
                        look.winDictation ? act("inf-pill-dictate", "Voice typing", () => void actions.dictate(), false) : null,
                    ].filter(Boolean)),
                    ui.row(
                        { w: "full", gap: 10, align: "center", px: 4, py: 2 },
                        [
                            ui.text("Timed retry", { size: 12, weight: "medium", color: g.textBase, grow: 1 }),
                            glass.glassSwitch(ui, "inf-pill-auto-switch", "Timed retry", autoOn, (on) => actions.saveOptions({ auto: on }), false, look, state),
                        ],
                    ),
                    ui.box({ w: "full", h: 1, fill: g.dividerSoft }),
                    ui.text("Connection mode", { size: 11, weight: "semibold", tracking: 0.6, color: g.textWeak }),
                    ui.col({ w: "full", gap: 1 }, modes.map(([id, label, help]) => {
                        const active = s && (s.mode || "NONE") === id;
                        return glass.glassSelectRow(
                            ui,
                            `inf-pill-mode-${id}`,
                            label,
                            help,
                            active,
                            () => {
                                if (state.busy && id !== "NONE") return;
                                close();
                                void actions.setMode(id);
                            },
                            look,
                            state,
                        );
                    })),
                ].filter(Boolean);
                return ui.col(
                    { key: "inf-pill-menu-body", w: "full", gap: 10, pad: 10, maxH: 420, minH: 0, shrink: true, scrollY: true },
                    children,
                );
            });
        },
    });

    ctx.AddTitlebarItem({
        id: "infinite-status",
        show: () => {
            const look = env.look;
            const s = state.status;
            const sum = fmt.statusSummary(s, look);
            return {
                label: sum.text,
                title: `OpenCode Infinite: ${sum.text}`,
                icon: "globe",
                busy: false,
                pressed: false,
            };
        },
        run: () => actions.openStatus(),
    });

    const openModeMenu = () => {
        void (async () => {
            const look = env.look;
            const picked = await Menu.OpenAsync({
                x: 180,
                y: 90,
                label: "Connection mode",
                items: fmt.MODES.filter(([id]) => (look.showAllModes ? true : id === "AUTO" || id === "WARP" || id === "TOR" || id === "NONE")).map(([id, label, help]) => ({
                    id,
                    title: label,
                    detail: help,
                })),
            });
            if (picked) await actions.setMode(picked);
        })();
    };

    const commands = [
        {
            id: "status",
            title: "Infinite: status",
            description: "Open the OpenCode Infinite status dialog",
            group: "Infinite",
            slash: { name: "infinite-status" },
            run: () => actions.openStatus(),
        },
        {
            id: "new-ip",
            title: "Infinite: change exit IP now",
            description: "Rotate to a fresh exit IP using the current route",
            group: "Infinite",
            slash: { name: "infinite-new-ip" },
            run: () => actions.newIp(),
        },
        {
            id: "fix",
            title: "Infinite: fix connection",
            description: "Find a working route (auto-connect in Auto, rotate otherwise)",
            group: "Infinite",
            run: () => actions.fixConnection(),
        },
        {
            id: "stop",
            title: "Infinite: stop connection change",
            description: "Cancel the running rotation or switch",
            group: "Infinite",
            run: () => actions.stopRotation(),
        },
        {
            id: "settings",
            title: "Infinite: settings",
            description: "Open the Infinite settings dialog",
            group: "Infinite",
            slash: { name: "infinite-settings" },
            run: () => actions.openSettingsTab(state.settingsTab || "basic"),
        },
        {
            id: "mode",
            title: "Infinite: set connection mode",
            description: "Pick Auto, WARP, Tor, Proxy, SOCKS5, VPN apps, Psiphon, Lantern, URnetwork or None",
            group: "Infinite",
            run: openModeMenu,
        },
        {
            id: "advanced-mode",
            title: "Infinite: toggle advanced mode",
            description: "Show every connection mode in the bottom bar",
            group: "Infinite",
            run: () => actions.toggleLook({ showAllModes: !env.look.showAllModes }),
        },
        {
            id: "auto-rotate",
            title: "Infinite: toggle timed retry",
            description: "Turn automatic IP rotation on or off",
            group: "Infinite",
            run: () => {
                const autoOn = (state.options || {}).auto !== false;
                return actions.saveOptions({ auto: !autoOn });
            },
        },
        {
            id: "agents",
            title: "Infinite: Auto JB (AGENTS.md)",
            description: "Open Auto JB instructions and presets",
            group: "Infinite",
            slash: { name: "infinite-agents" },
            run: () => actions.openAgents(),
        },
        {
            id: "providers",
            title: "Infinite: providers",
            description: "Open DeepAI and OmniRoute provider settings",
            group: "Infinite",
            run: () => actions.openSettingsTab("providers"),
        },
        {
            id: "diagnostics",
            title: "Infinite: copy diagnostics",
            description: "Copy mode, options, route list and engine log to the clipboard",
            group: "Infinite",
            run: () => actions.copyDiagnostics(),
        },
        {
            id: "check-ip",
            title: "Infinite: check current exit IP",
            group: "Infinite",
            run: () => actions.checkIp(),
        },
        {
            id: "forget-exits",
            title: "Infinite: forget used exit IPs",
            description: "Allow previously spent exit IPs again",
            group: "Infinite",
            run: () => actions.clearBurned(),
        },
        {
            id: "force-unlock",
            title: "Infinite: force unlock rotation lock",
            description: "Clears a stuck rotation lock so new switches can proceed",
            group: "Infinite",
            run: () => actions.forceUnlock(),
        },
        {
            id: "auto-route",
            title: "Infinite: toggle auto route",
            description: "Switch automatic route failover on or off",
            group: "Infinite",
            run: () => actions.setAutoRoute(!(state.options && state.options.autoRoute)),
        },
        {
            id: "dictate",
            title: "Infinite: voice typing (Win+H)",
            description: "Trigger Windows voice typing",
            group: "Infinite",
            enabled: () => App.Platform === "windows",
            run: () => actions.dictate(),
        },
    ];
    for (const cmd of commands) ctx.AddCommand(cmd);

    // ------------------------------------------------------------ polling

    let polling = false;
    timer = setInterval(() => {
        if (state.disposed || polling) return;
        polling = true;
        void actions
            .load(false)
            .catch(() => {})
            .finally(() => {
                polling = false;
            });
    }, POLL_MS);

    loadQueue = loadQueue
        .catch(() => null)
        .then(async () => {
            if (state.disposed) return;
            void readHealth();
            const started = await api.status().catch(() => null);
            if (state.disposed) return;
            if (started && started.ok) {
                pollFailures = 0;
                state.status = started;
                state.options = started.options || {};
                state.hydrated = true;
                syncEditorsFromState();
                themeInfo();
                await Promise.all([
                    actions.loadTokens(),
                    actions.loadHistory(),
                    actions.agentsLoad(true),
                    actions.providersLoad(),
                    actions.loadHostLook(),
                ]);
                if (state.disposed) return;
                syncEditorsFromState();
                syncCustomTheme();
                changed.Fire();
            } else {
                pollFailures += 1;
                changed.Fire();
            }
        });
    void loadQueue.catch(() => {});
});
