import { Plugin } from "@opencode/plugin/tui"
import { createSignal, onCleanup } from "solid-js"
import { controlHeaders } from "./control"

const CONTROL = "http://127.0.0.1:18130"

type Options = {
  auto?: boolean
  country?: string
  attempts?: number
  rotateForever?: boolean
  autoResumeGoal?: boolean
  autoRoute?: boolean
  warpEngine?: string
  warpStable?: boolean
  failClosed?: boolean
  chainProxiesViaWarp?: boolean
  custom?: string
  socks?: string
  rotateUrl?: string
  vpnLocations?: string
}

type Status = {
  ok: boolean
  mode: string
  active: string
  ip: string
  proxy: string | null
  rotating: boolean
  recovering: boolean
  burned: number
  warp: boolean
  warp_direct: boolean
  tor: boolean
  routes?: {
    wireproxy?: boolean
    tor?: boolean
    psiphon?: boolean
    lantern?: boolean
    mullvad?: boolean
    windscribe?: boolean
  }
  message?: string
  options?: Options
}

const MODES: { id: string; label: string; hint: string }[] = [
  { id: "AUTO", label: "Auto", hint: "WARP, proxies and Tor in order" },
  { id: "WARP", label: "WARP", hint: "Cloudflare WARP tunnel" },
  { id: "TOR", label: "Tor", hint: "Tor network" },
  { id: "PROXY", label: "Proxy", hint: "Your proxy list or the free list" },
  { id: "SOCKS", label: "SOCKS5", hint: "Your SOCKS5 servers" },
  { id: "MULLVAD", label: "Mullvad", hint: "Mullvad app switcher" },
  { id: "WINDSCRIBE", label: "Windscribe", hint: "Windscribe app switcher" },
  { id: "PSIPHON", label: "Psiphon", hint: "Psiphon network" },
  { id: "LANTERN", label: "Lantern", hint: "Lantern network" },
  { id: "URNETWORK", label: "URnetwork", hint: "Residential exits" },
  { id: "NONE", label: "None", hint: "Direct connection" },
]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

async function request<T>(route: string, init?: RequestInit, timeoutMs = 1500): Promise<T | null> {
  try {
    let auth: Record<string, string>
    try {
      auth = controlHeaders()
    } catch {
      // the sidecar writes the token before it binds; no token means no sidecar yet
      return null
    }
    const headers = new Headers(init?.headers)
    for (const [key, value] of Object.entries(auth)) headers.set(key, value)
    const res = await fetch(`${CONTROL}${route}`, {
      ...init,
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    })
    let body: unknown = undefined
    try {
      body = await res.json()
    } catch {
      body = undefined
    }
    if (!isRecord(body)) return null
    if (body.ok === false) return body as T
    if (!res.ok && res.status >= 500) {
      return { ok: false, ...(typeof body.message === "string" ? { message: body.message } : {}) } as T
    }
    if (!res.ok) return null
    return body as T
  } catch {
    return null
  }
}

const getStatus = () => request<Status>("/status", undefined, 1200)
const post = <T = Record<string, unknown>>(route: string, timeoutMs = 300_000) =>
  request<T>(route, { method: "POST" }, timeoutMs)

function label(status: Status | null): string {
  if (!status) return "infinite: sidecar down"
  const engine = status.active && status.active !== status.mode ? `/${status.mode.toLowerCase()}` : ""
  const busy = status.rotating ? " rotating" : status.recovering ? " changing IP" : ""
  return `infinite ${status.mode}${engine} ${status.ip || "direct"}${busy}`
}

function statusText(s: Status): string {
  const o = s.options || {}
  return [
    `mode: ${s.mode} (active route ${s.active || "NONE"})`,
    `exit: ${s.ip || "(none yet)"}`,
    `proxy: ${s.proxy ?? "(direct)"}`,
    `rotating: ${s.rotating ? "yes" : "no"} / recovering: ${s.recovering ? "yes" : "no"}`,
    `spent exits: ${s.burned}`,
    `auto-rotate: ${o.auto === false ? "off" : "on"} / attempts: ${o.attempts ?? 15}`,
    `rotate until it works: ${o.rotateForever ? "on" : "off"} / auto-resume goal: ${o.autoResumeGoal ? "on" : "off"}`,
    `warp engine: ${o.warpEngine ?? "auto"} / warp stable: ${o.warpStable ? "on" : "off"} / fail closed: ${o.failClosed ? "on" : "off"}`,
    `warp tunnel: ${s.warp_direct ? "ready" : "not available"} / tor: ${s.tor ? "active" : "not active"} / auto route: ${o.autoRoute ? "on" : "off"}`,
    s.routes
      ? `installed: wireproxy=${s.routes.wireproxy ? "yes" : "no"} tor=${s.routes.tor ? "yes" : "no"} psiphon=${s.routes.psiphon ? "yes" : "no"} lantern=${s.routes.lantern ? "yes" : "no"} mullvad=${s.routes.mullvad ? "yes" : "no"} windscribe=${s.routes.windscribe ? "yes" : "no"}`
      : "",
    s.message ? `message: ${s.message}` : "",
  ]
    .filter(Boolean)
    .join("\n")
}

export default Plugin.define({
  id: "opencode.infinite.tui",
  async setup(context) {
    const [status, setStatus] = createSignal<Status | null>(null)

    const poll = async () => setStatus(await getStatus())
    await poll()
    const timer = setInterval(() => void poll(), 4000)
    onCleanup(() => clearInterval(timer))

    context.ui.slot({
      append: "home.footer.status",
      render: () => <text fg={status() ? context.theme.text.base : context.theme.text.muted}>{label(status())}</text>,
    })

    context.ui.slot({
      append: "sidebar.footer",
      render: () => <text fg={status() ? context.theme.text.base : context.theme.text.muted}>{label(status())}</text>,
    })

    const toast = (message: string, variant: "info" | "success" | "warning" | "error" = "info") =>
      context.ui.toast.show({ message, variant })

    const showStatus = async () => {
      const s = await getStatus()
      if (!s) {
        await context.ui.toast.show({ message: "infinite: sidecar is not running", variant: "error" })
        return
      }
      const tokens = await request<{ allTime?: { total: number }; ipTokens?: { total: number }; ip?: string }>("/tokens")
      const extra = tokens
        ? `\ntokens: total ${tokens.allTime?.total ?? 0} / IP ${tokens.ipTokens?.total ?? 0}${tokens.ip ? ` (${tokens.ip})` : ""}`
        : ""
      await context.ui.dialog.alert({ title: "OpenCode Infinite", message: `${statusText(s)}${extra}` })
    }

    const pickMode = async () => {
      const current = status()?.mode
      const picked = await context.ui.dialog.select<string>({
        title: "Infinite: connection mode",
        placeholder: "Pick a connection mode",
        current,
        options: MODES.map((m) => ({ title: m.label, value: m.id, description: m.hint })),
      })
      if (!picked) return
      const res = await post<{ ok?: boolean; mode?: string; ip?: string; message?: string }>(
        `/mode?mode=${encodeURIComponent(picked)}`,
      )
      if (!res) {
        toast("infinite: sidecar did not answer", "error")
        return
      }
      toast(
        res.ok === false ? `infinite: ${res.message ?? "mode failed"}` : `infinite: ${res.mode ?? picked}${res.ip ? ` ${res.ip}` : ""}`,
        res.ok === false ? "error" : "success",
      )
      await poll()
    }

    const rotate = async () => {
      const res = await post<{ ok?: boolean; ip?: string; message?: string }>("/new-ip")
      if (!res) {
        toast("infinite: sidecar did not answer", "error")
        return
      }
      toast(res.ok ? `infinite: new exit ${res.ip ?? "(unknown)"} — ${res.message ?? ""}` : `infinite: ${res.message ?? "rotation failed"}`, res.ok ? "success" : "error")
      await poll()
    }

    const setOptions = async (patch: Record<string, unknown>) => {
      const current = await request<Record<string, unknown>>("/options")
      if (!current || current.ok === false) {
        toast("infinite: sidecar did not answer", "error")
        return
      }
      const saved = await request<{ ok?: boolean; message?: string }>("/options", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...current, ...patch }),
      })
      if (!saved) {
        toast("infinite: sidecar did not answer", "error")
        return
      }
      toast(saved.ok === false ? `infinite: ${saved.message ?? "save failed"}` : "infinite: options saved", saved.ok === false ? "error" : "success")
      await poll()
    }

    const runSlash = async (raw?: string) => {
      try {
        const words = (raw ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean)
        const arg = words[0] || "status"
        const rest = words[1]
        switch (arg) {
          case "status":
            await showStatus()
            break
          case "new-ip":
            await rotate()
            break
          case "mode":
            await pickMode()
            break
          case "fix": {
            const res = await post<{ ok?: boolean; message?: string; ip?: string }>("/auto-connect")
            toast(
              res
                ? res.ok === false
                  ? `infinite: ${res.message ?? "failed"}`
                  : `infinite: ${res.ip ?? ""} ${res.message ?? ""}`.trim()
                : "infinite: sidecar did not answer",
              res?.ok === false ? "error" : "success",
            )
            await poll()
            break
          }
          case "stop":
          case "cancel": {
            const res = await post<{ message?: string }>("/cancel", 10_000)
            toast(
              res ? `infinite: ${res.message ?? "rotation stopped"}` : "infinite: sidecar did not answer",
              res ? "info" : "error",
            )
            await poll()
            break
          }
          case "force-unlock": {
            const res = await post<{ result?: string; message?: string }>("/force-unlock", 10_000)
            toast(
              res
                ? `infinite: ${res.message ?? (res.result ? `unlocked (${res.result})` : "lock cleared")}`
                : "infinite: sidecar did not answer",
              res ? "info" : "error",
            )
            await poll()
            break
          }
          case "lock-holder": {
            const res = await request<{ result?: string; message?: string }>("/lock-holder", undefined, 10_000)
            if (!res) {
              toast("infinite: sidecar did not answer", "error")
              break
            }
            const holder = res.result || res.message || ""
            toast(holder ? `infinite: lock held by ${holder}` : "infinite: lock is free")
            break
          }
          case "auto-route": {
            const current = status()?.options?.autoRoute === true
            const next = rest === "on" ? true : rest === "off" ? false : !current
            const res = await post<{ ok?: boolean; message?: string }>(`/auto-route?on=${next ? 1 : 0}`, 30_000)
            if (!res) {
              toast("infinite: sidecar did not answer", "error")
              break
            }
            toast(`infinite: Auto route ${next ? "on" : "off"}${res.ok === false && res.message ? ` (${res.message})` : ""}`, res.ok === false ? "error" : "success")
            await poll()
            break
          }
          case "history": {
            const res = await request<{ ok?: boolean; history?: { at?: number; mode?: string; ok?: boolean; ip?: string }[] }>("/history", undefined, 10_000)
            if (!res || !Array.isArray(res.history)) {
              await context.ui.dialog.alert({ title: "Infinite history", message: res?.ok === false ? res.message ?? "History unavailable." : "History unavailable." })
              break
            }
            const items = res.history
            const text = items.length
              ? items
                  .slice()
                  .reverse()
                  .map((h) => `${h.at ? new Date(h.at).toLocaleTimeString() : "--:--"} · ${h.mode ?? "?"} · ${h.ok ? "ok" : "failed"}${h.ip ? ` · ${h.ip}` : ""}`)
                  .join("\n")
              : "No changes yet."
            await context.ui.dialog.alert({ title: "Infinite history", message: text })
            break
          }
          case "providers": {
            const res = await request<{
              ok?: boolean
              deepai?: boolean
              deepaiKey?: boolean
              omniroute?: boolean
              omnirouteKey?: boolean
              omnirouteUrl?: string
              message?: string
            }>("/providers", undefined, 15_000)
            if (!res || res.ok === false) {
              await context.ui.dialog.alert({ title: "Infinite providers", message: res?.message ?? "Provider status unavailable." })
              break
            }
            const text = [
              `DeepAI: ${res.deepai ? "configured" : "not configured"} (${res.deepaiKey ? "key saved" : "no key"})`,
              `OmniRoute: ${res.omniroute ? "configured" : "not configured"} (${res.omnirouteKey ? "key saved" : "no key"})${res.omnirouteUrl ? `\nURL: ${res.omnirouteUrl}` : ""}`,
              res.message ?? "",
            ]
              .filter(Boolean)
              .join("\n")
            await context.ui.dialog.alert({ title: "Infinite providers", message: text })
            break
          }
          case "check": {
            const res = await post<{ ok?: boolean; ip?: string; message?: string }>("/check-ip", 30_000)
            if (!res) {
              toast("infinite: sidecar did not answer", "error")
              break
            }
            toast(res.ok ? `infinite: exit ${res.ip ?? "(unknown)"}` : `infinite: ${res.message ?? "check failed"}`, res.ok ? "success" : "error")
            break
          }
          case "on":
          case "auto":
          case "off":
          case "none":
          case "direct":
          case "warp":
          case "tor":
          case "proxy":
          case "socks":
          case "mullvad":
          case "windscribe":
          case "psiphon":
          case "lantern":
          case "urnetwork": {
            const mode = arg === "off" || arg === "direct" || arg === "none" ? "NONE" : arg === "on" ? "AUTO" : arg.toUpperCase()
            const res = await post<{ ok?: boolean; mode?: string; ip?: string; message?: string }>(`/mode?mode=${encodeURIComponent(mode)}`)
            toast(
              res
                ? `infinite: ${res.ok === false ? res.message ?? "failed" : `${res.mode ?? mode}${res.ip ? ` ${res.ip}` : ""}`}`
                : "infinite: sidecar did not answer",
              res?.ok === false ? "error" : "success",
            )
            await poll()
            break
          }
          case "forget": {
            const res = await post<{ message?: string }>("/clear-burned", 20_000)
            toast(
              res ? `infinite: ${res.message ?? "used exits forgotten"}` : "infinite: sidecar did not answer",
              res ? "info" : "error",
            )
            await poll()
            break
          }
          case "diagnostics":
          case "diag": {
            const res = await request<{ ok?: boolean; result?: string; message?: string }>("/diagnostics", undefined, 15_000)
            const text = res ? (res.ok === false ? res.message ?? "diagnostics failed" : res.result ?? "(empty)") : "sidecar did not answer"
            await context.ui.dialog.alert({ title: "Infinite diagnostics", message: text })
            break
          }
          case "agents": {
            if (rest === "on" || rest === "off") {
              const res = await post<{ ok?: boolean; state?: { enabled?: boolean; active?: string }; message?: string }>(
                `/agents-md/enabled?value=${rest === "on" ? 1 : 0}`,
                20_000,
              )
              if (!res || res.ok === false) {
                toast(`infinite: ${res?.message ?? "Auto JB request failed"}`, "error")
                break
              }
              toast(`infinite: Auto JB ${res.state?.enabled ? "on" : "off"} (${res.state?.active ?? "default"})`)
            } else {
              const state = await request<{ ok?: boolean; enabled?: boolean; active?: string; content?: string; presets?: unknown[]; message?: string }>("/agents-md")
              if (!state || state.ok === false) {
                toast(state?.message ? `infinite: ${state.message}` : "infinite: Auto JB state unavailable", "error")
                break
              }
              toast(
                `infinite: Auto JB ${state.enabled ? "on" : "off"}, active ${state.active ?? "default"}, ${(state.content ?? "").length} chars, ${Array.isArray(state.presets) ? state.presets.length : 0} presets`,
              )
            }
            break
          }
          case "auto-rotate": {
            const current = status()?.options?.auto !== false
            await setOptions({ auto: !current })
            break
          }
          default:
            await showStatus()
        }
      } catch (error) {
        toast(`infinite: ${error instanceof Error ? error.message : "command failed"}`, "error")
      }
    }

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "opencode.infinite.status",
          title: "Infinite: status",
          group: "Infinite",
          slash: { name: "infinite-status" },
          palette: true,
          run: () => showStatus(),
        },
        {
          id: "opencode.infinite.new-ip",
          title: "Infinite: change exit IP now",
          group: "Infinite",
          slash: { name: "infinite-new-ip" },
          palette: true,
          run: () => rotate(),
        },
        {
          id: "opencode.infinite.mode",
          title: "Infinite: set connection mode",
          group: "Infinite",
          palette: true,
          run: () => pickMode(),
        },
        {
          id: "opencode.infinite.menu",
          title: "Infinite: command (status|new-ip|mode|fix|stop|force-unlock|lock-holder|auto-route|history|providers|check|auto|off|forget|diagnostics|agents)",
          group: "Infinite",
          slash: { name: "infinite", arguments: true },
          run: (input?: string) => runSlash(input),
        },
        {
          id: "opencode.infinite.history",
          title: "Infinite: connection history",
          group: "Infinite",
          palette: true,
          run: () => runSlash("history"),
        },
        {
          id: "opencode.infinite.providers",
          title: "Infinite: providers status",
          group: "Infinite",
          palette: true,
          run: () => runSlash("providers"),
        },
        {
          id: "opencode.infinite.force-unlock",
          title: "Infinite: force unlock rotation lock",
          group: "Infinite",
          palette: true,
          run: () => runSlash("force-unlock"),
        },
        {
          id: "opencode.infinite.auto-route",
          title: "Infinite: toggle auto route",
          group: "Infinite",
          palette: true,
          run: () => runSlash("auto-route"),
        },
      ],
    }))

    return () => clearInterval(timer)
  },
})
