// Loopback client for the infinite-sidecar control API (127.0.0.1:18130).
// CommonJS: the Desktop GUI half loads this with require("./api").
// Psychoscript has no global fetch; requests go through the host Http service, configured by
// init.js with ctx.GetService("Http") (capability "network").

const CONTROL = "http://127.0.0.1:18130";

let http = null;
let tokenSource = null;
let token = null;
let pending = null;

function configure(service, source) {
    if (!service || typeof service.FetchAsync !== "function") {
        throw new Error("infinite: the host Http service is required");
    }
    if (typeof source !== "function") {
        throw new Error("infinite: api.configure needs the control-token source");
    }
    http = service;
    tokenSource = source;
}

// The token arrives from the server plugin over RPC, once per window: the first request waits for
// it and every later one reuses it. A failure clears the pending promise so the next poll retries
// instead of replaying the same rejection.
async function controlToken() {
    if (token) return token;
    if (!pending) {
        pending = (async () => {
            const value = await tokenSource();
            token = value;
            pending = null;
            return value;
        })();
        pending.catch(() => {
            pending = null;
        });
    }
    return pending;
}

async function request(route, init, timeoutMs) {
    if (!http) throw new Error("infinite: api.configure(Http) must run before a request");
    const req = {
        url: `${CONTROL}${route}`,
        method: init.method || "GET",
        timeout: Math.max(1, Math.ceil((timeoutMs ?? 20_000) / 1000)),
        headers: { ...(init.headers || {}), Authorization: `Bearer ${await controlToken()}` },
    };
    if (init.body !== undefined) req.body = init.body;
    const res = await http.FetchAsync(req);
    if (!res) return null;
    if (res.error) throw new Error(res.error);
    // The host sets json to null when the body is not JSON, so fall back to text.
    if (res.json !== undefined && res.json !== null) return res.json;
    const text = typeof res.text === "string" ? res.text : "";
    if (!text) return null;
    try {
        return JSON.parse(text);
    } catch {
        return { ok: !!res.ok, message: text };
    }
}

function get(route, timeoutMs) {
    return request(route, {}, timeoutMs ?? 20_000);
}

function post(route, body, timeoutMs) {
    const init = { method: "POST" };
    if (body !== undefined) {
        init.headers = { "content-type": "application/json" };
        init.body = JSON.stringify(body);
    }
    return request(route, init, timeoutMs ?? 300_000);
}

module.exports = {
    CONTROL,
    configure,
    status: () => get("/status", 4_000),
    options: () => get("/options", 10_000),
    // POST /options replaces the whole saved option set (missing keys reset), so merge first.
    // An empty `known` means the GUI has not hydrated yet; fetch the saved set instead of
    // posting a patch over an empty base and wiping every option the patch did not name.
    setOptions: async (patch, known) => {
        const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
        let base = isPlainObject(known) && Object.keys(known).length ? known : null;
        if (!base) {
            // A failed GET must abort the save: posting over an empty base would reset
            // every saved option the patch does not name.
            const fetched = await get("/options", 10_000);
            if (!isPlainObject(fetched)) throw new Error("infinite: could not read saved options");
            base = fetched;
        }
        return post("/options", { ...base, ...(patch || {}) }, 15_000);
    },
    defaults: () => post("/defaults", undefined, 15_000),
    env: () => get("/env", 15_000),
    rotate: () => post("/rotate"),
    newIp: () => post("/new-ip"),
    setMode: (mode) => post(`/mode?mode=${encodeURIComponent(mode)}`),
    setAutoRoute: (on) => post(`/auto-route?on=${on ? 1 : 0}`, undefined, 120_000),
    autoConnect: () => post("/auto-connect"),
    checkIp: () => post("/check-ip", undefined, 30_000),
    clearBurned: () => post("/clear-burned", undefined, 20_000),
    cancel: () => post("/cancel", undefined, 10_000),
    stopForever: () => post("/stop-forever", undefined, 10_000),
    fetchProxyList: (url) => post("/proxy/fetch-list", { url }, 20_000),
    dictate: () => post("/dictate", undefined, 15_000),
    prepare: () => post("/prepare", undefined, 180_000),
    diagnostics: () => get("/diagnostics", 15_000),
    tokens: () => get("/tokens", 15_000),
    dashboard: () => get("/dashboard", 20_000),
    exportData: () => get("/export", 30_000),
    history: () => get("/history", 10_000),
    forceUnlock: () => post("/force-unlock", undefined, 10_000),
    lockHolder: () => get("/lock-holder", 10_000),

    providers: () => get("/providers", 30_000),
    ensureProviders: () => post("/providers/ensure", undefined, 120_000),
    saveProviders: (body) => post("/providers/save", body, 180_000),
    deepaiLogin: () => post("/providers/deepai-login", undefined, 300_000),

    agentsMd: () => get("/agents-md", 15_000),
    setAgentsEnabled: (enabled) => post(`/agents-md/enabled?value=${enabled ? 1 : 0}`, undefined, 20_000),
    setAgentsContent: (content) => post("/agents-md/content", { content }, 20_000),
    resetAgentsContent: () => post("/agents-md/reset", undefined, 20_000),
    saveAgentsPreset: (name, content) => post("/agents-md/preset", { name, content }, 20_000),
    deleteAgentsPreset: (id) => post(`/agents-md/preset/delete?id=${encodeURIComponent(id)}`, undefined, 20_000),
    agentsPreset: (id) => get(`/agents-md/preset?id=${encodeURIComponent(id)}`, 15_000),

    // Host look file shared with OpenCode Rune's native wallpaper and Personalization dialog.
    look: () => get("/look", 10_000),
    setLook: (patch) => post("/look", patch, 15_000),
    wallpaperData: () => get("/look/wallpaper-data", 20_000),
};
