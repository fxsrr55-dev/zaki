import { classify, recoveryPlan, vpnMonitor } from "./recovery"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { Plugin } from "@opencode/plugin"
import { setupDeepAI } from "./deepai"
import { setupEgressIdentity } from "./egress-identity"
import { setupOmniRoute } from "./omniroute"
import { setupPromptCacheKey } from "./prompt-cache-key"
import { InfiniteRpc } from "./rpc"
import { readControlToken } from "./control"
import { Sidecar, type Mode, type Status } from "./sidecar"

const AUTO_JB_TTL_MS = 1_000
// Just "continue": the transcript already carries the request. The engine treats a plain
// "continue" as a resume marker; admission is synthetic, so no user bubble lands in the chat.
const AUTO_RESUME_TEXT = "continue"
// The host's own goal loop resumes a session with a synthetic carrying this lead-in instead of our
// "continue" text. Both are auto resumes; only the lead-in separates it from the goal activation
// notice ("A goal is now active for this session."), which is a real turn boundary and must stay.
const GOAL_RESUME_PREFIX = "continue working toward the active goal."

type AutoJb = {
  file: string
  rendered: string
}

type SystemLike = {
  text?: string
  metadata?: unknown
}

function pathText(value: string) {
  return value.replaceAll("\\", "/")
}

function instructionMentions(system: ReadonlyArray<SystemLike>, file: string) {
  const variants = [file, pathText(file)]
  for (const part of system) {
    const rendered = (part?.metadata as { experimental?: { instructions?: unknown } } | undefined)?.experimental
      ?.instructions
    if (!Array.isArray(rendered)) continue
    for (const item of rendered) {
      const text = (item as { text?: unknown } | null)?.text
      if (typeof text !== "string") continue
      if (variants.some((variant) => text.includes(variant))) return true
      if (process.platform === "win32") {
        const lower = text.toLowerCase()
        if (variants.some((variant) => lower.includes(variant.toLowerCase()))) return true
      }
    }
  }
  return false
}

type AnyEvent = {
  type?: string
  data?: unknown
  properties?: unknown
}

function sessionIdOf(event: AnyEvent): string | undefined {
  const body = (event.data ?? event.properties) as
    | { sessionID?: string; session?: { id?: string } }
    | undefined
  return body?.sessionID ?? body?.session?.id
}

function statusText(status: Status): string {
  const route = status.active && status.active !== status.mode ? `/${status.active}` : ""
  return [
    `mode: ${status.mode}${route}`,
    `exit: ${status.ip || status.statusIp || "(none yet)"}`,
    `proxy: ${status.proxy ?? "(direct)"}`,
    `rotating: ${status.rotating ? "yes" : "no"}`,
    `recovering: ${status.recovering ? "yes" : "no"}`,
    `attempts: ${status.options?.attempts ?? "?"}`,
    `timed retry: ${status.options?.auto === false ? "off" : "on"}`,
    `rotate forever: ${status.options?.rotateForever ? "on" : "off"}`,
    `warp engine: ${status.options?.warpEngine ?? "auto"}`,
    `warp stable: ${status.options?.warpStable ? "on" : "off"}`,
    `fail closed: ${status.options?.failClosed ? "on" : "off"}`,
    `spent exits: ${status.burned}`,
    `gate: ${status.gate}`,
    `control: ${status.control}`,
  ].join("\n")
}

function msLabel(value: unknown): string {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return "n/a"
  if (n < 1000) return `${Math.round(n)}ms`
  if (n < 60_000) return `${(n / 1000).toFixed(1)}s`
  return `${(n / 60_000).toFixed(1)}m`
}

function tokensText(t: Record<string, unknown>): string {
  const allTime = asRecord(t.allTime) ?? {}
  const lines = [
    `tokens total=${String(allTime.total ?? 0)} input=${String(allTime.input ?? 0)} output=${String(allTime.output ?? 0)} reasoning=${String(allTime.reasoning ?? 0)}`,
    `ip=${String(t.ip ?? "")} ipTotal=${String(asRecord(t.ipTokens)?.total ?? 0)} ipChanges=${String(t.ipCount ?? 0)}`,
    `openLimitEvents=${String(t.openLimitEvents ?? 0)} latestRecovery=${msLabel(t.latestRecoveryMs)} avgRecovery=${msLabel(t.avgRecoveryMs)}`,
  ]
  const perExit = Array.isArray(t.perExit) ? t.perExit : []
  if (perExit.length) {
    const rows = perExit.slice(0, 8).map((raw) => {
      const e = asRecord(raw) ?? {}
      const rate = Number(e.successRate)
      return `  ${String(e.ip ?? "?")} ok=${String(e.ok ?? 0)}/${String(e.total ?? 0)} rate=${Number.isFinite(rate) ? `${Math.round(rate * 100)}%` : "?"}`
    })
    lines.push("perExit:", ...rows)
  }
  const events = Array.isArray(t.limitEvents) ? t.limitEvents : []
  if (events.length) {
    const rows = events.slice(-5).reverse().map((raw) => {
      const e = asRecord(raw) ?? {}
      const state = e.recoveredAt ? `recovered in ${msLabel(e.recoveryMs)}${e.reason ? ` (${String(e.reason)})` : ""}` : "open"
      return `  ${String(e.kind ?? "limit")} ${new Date(Number(e.at) || 0).toISOString()} ${state}`
    })
    lines.push("recentLimitEvents:", ...rows)
  }
  return lines.join("\n")
}

function isProbeSession(sessionID: string): boolean {
  return sessionID.startsWith("ses_probe")
}

type AnyRecord = Record<string, unknown>

function asRecord(value: unknown): AnyRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as AnyRecord) : null
}

function isAutoResumeMarker(m: AnyRecord, rawText: string): boolean {
  if (asRecord(m.metadata)?.autoResume === true) return true
  const lowered = rawText.trim().toLowerCase()
  if (lowered === AUTO_RESUME_TEXT) return true
  return lowered.startsWith(GOAL_RESUME_PREFIX)
}

function assistantHasOutput(raw: AnyRecord, m: AnyRecord): boolean {
  const parts = Array.isArray(m.content)
    ? m.content
    : Array.isArray(raw.parts)
      ? raw.parts
      : null
  const tokens = asRecord(m.tokens)
  const tokOut =
    (typeof tokens?.output === "number" ? tokens.output : 0) +
    (typeof tokens?.reasoning === "number" ? tokens.reasoning : 0)
  const hasContent =
    parts !== null &&
    parts.some((item) => {
      const p = asRecord(item)
      if (!p) return false
      const pt = typeof p.type === "string" ? p.type : ""
      return (
        pt === "tool" ||
        ((pt === "text" || pt === "reasoning") && typeof p.text === "string" && p.text.trim().length > 0)
      )
    })
  const hasText = typeof m.text === "string" && m.text.trim().length > 0
  return tokOut > 0 || hasContent || hasText
}

/** Exact port of `find_trailing_barren_resume_id` from `infinite-core/src/engine/mod.rs`. */
export function findTrailingBarrenResumeId(msgs: ReadonlyArray<unknown>): string | null {
  let earliest: string | null = null
  let sawFailure = false
  for (let i = msgs.length - 1; i >= 0; i--) {
    const raw = asRecord(msgs[i])
    if (!raw) break
    const info = asRecord(raw.info)
    const m = info ?? raw
    const mType = typeof m.type === "string" ? m.type : typeof m.role === "string" ? m.role : ""
    const rawText = typeof m.text === "string" ? m.text.trim() : ""
    const mText = rawText.toLowerCase()

    if (mType === "user") {
      const hasExtras =
        (Array.isArray(m.files) && m.files.length > 0) ||
        (Array.isArray(m.agents) && m.agents.length > 0) ||
        (Array.isArray(m.skills) && m.skills.length > 0)
      if (mText === AUTO_RESUME_TEXT && !hasExtras) {
        if (!sawFailure) break
        if (typeof m.id === "string" && m.id.length > 0) earliest = m.id
        continue
      }
      break
    }

    if (mType === "synthetic") {
      if (isAutoResumeMarker(m, rawText) && typeof m.id === "string" && m.id.length > 0) {
        earliest = m.id
        continue
      }
      break
    }

    if (mType === "assistant") {
      if (assistantHasOutput(raw, m)) break
      const err = m.error
      const retry = m.retry
      const failed =
        (err !== undefined && err !== null && err !== false) ||
        (retry !== undefined && retry !== null && retry !== false) ||
        m.finish === "error"
      if (failed) {
        sawFailure = true
        continue
      }
      break
    }

    if (mType === "idle") {
      const err = m.error
      if (m.outcome === "failed" || (err !== undefined && err !== null && err !== false)) {
        sawFailure = true
        continue
      }
      break
    }

    if (mType === "system") {
      // Host notices like "Instructions updated" can land between failed turns and must not
      // shield older barren auto-resume turns from cleanup.
      continue
    }

    break
  }
  return earliest
}

async function readServiceInfo(): Promise<{ url: string; auth?: string } | null> {
  const stateRoot = process.env.XDG_STATE_HOME?.trim() || join(homedir(), ".local", "state")
  const serviceFile = join(stateRoot, "opencode", "service.json")
  try {
    const raw = JSON.parse(await readFile(serviceFile, "utf8")) as { url?: unknown; password?: unknown }
    if (typeof raw.url !== "string" || !raw.url.trim()) return null
    const url = raw.url.trim().replace(/\/+$/, "")
    const auth =
      typeof raw.password === "string" && raw.password.length > 0
        ? `Basic ${Buffer.from(`opencode:${raw.password}`).toString("base64")}`
        : undefined
    return { url, auth }
  } catch {
    return null
  }
}
async function fetchActiveSessionMap(svc: { url: string; auth?: string }): Promise<Record<string, unknown> | null> {
  const headers: Record<string, string> = {}
  if (svc.auth) headers["Authorization"] = svc.auth
  try {
    const res = await fetch(`${svc.url}/api/session/active`, {
      headers,
      signal: AbortSignal.timeout(5_000),
    })
    if (!res.ok) return null
    const body = (await res.json()) as { data?: unknown }
    return asRecord(body?.data)
  } catch {
    return null
  }
}
export default Plugin.define({
  id: "opencode.infinite",
  async setup(ctx) {
    const sidecar = new Sidecar()
    await sidecar.start()
    // The desktop GUI half has no filesystem access, so it asks for the control token here rather
    // than reading `control.token` itself. Re-read per call so a restarted sidecar's new token
    // reaches the GUI without a reload.
    let provider = ""
    const plan = recoveryPlan()
    const vpn = vpnMonitor()
    const controller = new AbortController()
    const versions = new Map<string, symbol>()
    const owned = new Set<string>()
    const waiting = new Set<string>()
    void vpn.check()
    const rpc = await ctx.rpc.register(InfiniteRpc, {
      health: async () => ({ provider, detail: plan.status(), vpn: vpn.status() }),
      control: async () => ({ token: readControlToken() }),
    })
    // Host provider adapters: DeepAI sign-in and lane discovery, the user's OmniRoute gateway,
    // and `prompt_cache_key` support on the catalog providers that accept it.
    const providersCleanup: (() => void)[] = []
    try {
      await setupEgressIdentity(ctx)
      providersCleanup.push(await setupDeepAI(ctx))
      providersCleanup.push(await setupOmniRoute(ctx))
      await setupPromptCacheKey(ctx)
    } catch (error) {
      for (const cleanup of providersCleanup) {
        try {
          cleanup()
        } catch {
          // already torn down
        }
      }
      sidecar.stop()
      throw error
    }

    let autoCache: { at: number; value: AutoJb | null } = { at: 0, value: null }
    let autoInflight: Promise<AutoJb | null> | null = null
    let autoEpoch = 0

    const invalidateAutoJb = () => {
      autoEpoch++
      autoCache = { at: 0, value: null }
      autoInflight = null
    }

    const refreshAutoJb = async (): Promise<AutoJb | null> => {
      try {
        const state = await sidecar.agentsMd()
        if (!state.enabled || !state.file || typeof state.content !== "string" || !state.content.trim()) return null
        // Mirror the instruction file the host would load: the sidecar keeps the priority note and
        // content in this file, writes it empty while off and updates it on every Auto JB change.
        const disk = await readFile(state.file, "utf8")
        if (!disk.trim()) return null
        return { file: state.file, rendered: `Instructions from: ${state.file}\n${disk}` }
      } catch {
        return null
      }
    }

    const loadAutoJb = (): Promise<AutoJb | null> => {
      if (Date.now() - autoCache.at < AUTO_JB_TTL_MS) return Promise.resolve(autoCache.value)
      if (autoInflight) return autoInflight
      const epoch = autoEpoch
      let pending!: Promise<AutoJb | null>
      pending = refreshAutoJb()
        .then((value) => {
          if (epoch === autoEpoch) autoCache = { at: Date.now(), value }
          return value
        })
        .finally(() => {
          if (autoInflight === pending) autoInflight = null
        })
      autoInflight = pending
      return pending
    }

    // The config layer only reads OPENCODE_CONFIG_CONTENT at server start; the plugin starts the
    // sidecar inside the running server, so Auto JB changes have to reach the model through the
    // context hook. Skip when the host's instruction loader already carries the Auto JB file.
    await ctx.session.hook("context", async (event) => {
      const auto = await loadAutoJb()
      if (!auto) return
      if (instructionMentions(event.system as ReadonlyArray<SystemLike>, auto.file)) return
      event.system.push({ type: "text", text: auto.rendered })
    })

    // GUI changes talk straight to the sidecar; refresh Auto JB and the server environment before
    // each prompt. A sidecar hiccup must not block the prompt itself.
    await ctx.session.hook("prompt", async () => {
      invalidateAutoJb()
      try {
        await sidecar.applyEnv()
      } catch (error) {
        console.warn("[infinite] could not apply environment before prompt", error)
      }
    })

    await ctx.session.hook("retry", async (event) => {
      const id = event.sessionID
      if (!id || isProbeSession(id)) return
      const model = event.model as unknown as { providerID?: string; provider?: string }
      const name = model?.providerID ?? model?.provider
      if (typeof name === "string") provider = name
      const { kind, delay } = classify(event.error)
      if (kind === "Network") void vpn.check(true)
      if (kind !== "Quota") return
      const original = versions.get(id)
      if (original) owned.add(id)
      event.decision = { retry: false }
      const opt = await sidecar.options().catch(() => null)
      if (!controller.signal.aborted && versions.get(id) === original && opt?.auto && plan.reserve(id, delay)) {
        event.decision = { retry: true, delay }
      } else plan.note("Quota · manual retry required")
    })

    const consumeEvents = async (): Promise<void> => {
      while (!controller.signal.aborted) {
        let failure: unknown = null
        try {
          for await (const raw of ctx.event.subscribe({
            types: [
              "session.execution.started",
              "session.execution.succeeded",
              "session.execution.failed",
              "session.execution.interrupted",
              "session.step.started",
              "session.step.failed",
              "session.usage.updated",
            ],
            signal: controller.signal,
          })) {
            const event = raw as AnyEvent
            const type = event.type
            const sessionID = sessionIdOf(event)
            if (type === "session.usage.updated") {
              const payload = (event.data ?? event.properties) as { tokens?: unknown } | undefined
              if (sessionID && !isProbeSession(sessionID) && payload?.tokens && typeof payload.tokens === "object") {
                void sidecar
                  .recordTokens(sessionID, payload.tokens as Record<string, unknown>)
                  .catch((error) => console.warn(`[infinite] could not record tokens for ${sessionID}`, error))
              }
              continue
            }
            if (!sessionID || isProbeSession(sessionID)) continue
            const id = sessionID
            if (type === "session.execution.started") {
              waiting.delete(id)
              plan.cancel(id)
              versions.set(id, Symbol())
              owned.delete(id)
              plan.note("Running")
            } else if (type === "session.execution.succeeded" || type === "session.execution.interrupted") {
              versions.delete(id)
              owned.delete(id)
              waiting.delete(id)
              plan.cancel(id)
              plan.note(type.endsWith("succeeded") ? "Completed" : "Stopped")
            } else if (type === "session.execution.failed") {
              const payload = (event.data ?? event.properties) as { error?: unknown } | undefined
              const { kind, delay } = classify(payload?.error)
              if (!versions.has(id) || waiting.has(id)) continue
              versions.delete(id)
              if (kind === "Network") void vpn.check(true)
              if (owned.delete(id) || kind !== "Quota" || !delay) {
                plan.note(kind + " · check session")
                continue
              }
              const optAtFailure = await sidecar.options().catch(() => null)
              if (!optAtFailure?.auto || controller.signal.aborted) {
                plan.note("Quota · manual retry required")
                continue
              }
              const pending = Symbol()
              waiting.add(id)
              versions.set(id, pending)
              if (!plan.reserve(id, delay, async () => {
                const opt = await sidecar.options().catch(() => null)
                const svc = await readServiceInfo()
                const active = svc ? await fetchActiveSessionMap(svc) : null
                if (controller.signal.aborted || versions.get(id) !== pending) return
                versions.delete(id)
                waiting.delete(id)
                if (!opt?.auto || !active || id in active) {
                  plan.note("Resume skipped · check session")
                  return
                }
                plan.note("Resuming")
                await ctx.session.synthetic({ sessionID: id, text: AUTO_RESUME_TEXT, metadata: { autoResume: true } })
              })) {
                versions.delete(id)
                waiting.delete(id)
                plan.note("Quota · retry paused")
              }
            }
          }
        } catch (error) {
          failure = error
        }
        if (controller.signal.aborted) return
        waiting.clear()
        versions.clear()
        owned.clear()
        plan.clear()
        if (failure) console.warn("[infinite] event stream failed; reconnecting", failure)
        else console.warn("[infinite] event stream ended; reconnecting")
        await new Promise<void>((resolve) => {
          const finish = () => {
            clearTimeout(timer)
            controller.signal.removeEventListener("abort", finish)
            resolve()
          }
          const timer = setTimeout(finish, 1_000)
          controller.signal.addEventListener("abort", finish, { once: true })
        })
      }
    }
    void consumeEvents()

    const applyMode = async (mode: Mode) => {
      const result = (await sidecar.setMode(mode)) as {
        ok?: boolean
        mode?: string
        message?: string
        ip?: string
      }
      if (result.ok === false) return `infinite: ${result.message ?? `could not set ${mode}`}`
      await sidecar.applyEnv()
      const detail = result.ip ? ` (${result.ip})` : ""
      return `infinite: mode ${result.mode ?? mode}${detail}${result.message ? ` -- ${result.message}` : ""}`
    }

    await ctx.command.transform((editor) => {
      editor.add({
        name: "infinite",
        description:
          "Infinite: status | timed-retry on/off | new-ip | check | stop | stop-forever | auto | warp | tor | proxy | socks | mullvad | windscribe | psiphon | lantern | urnetwork | direct | forget | force-unlock | lock-holder | diagnostics | agents | tokens | dashboard | export",
        execute: async ({ sessionID, prompt, delivery }) => {
          try {
            const words = prompt.text.trim().toLowerCase().split(/\s+/).filter(Boolean)
            const arg = words[0] || "status"
            const rest = words[1]
            let text: string
            switch (arg) {
            case "timed-retry": {
              if (rest !== "on" && rest !== "off") {
                text = "Usage: /infinite timed-retry on|off"
                break
              }
              const result = await sidecar.setOptions({ auto: rest === "on" })
              if (result.ok && rest === "off") plan.clear()
              text = result.ok ? "Timed retry " + rest : "Could not update timed retry"
              break
            }
            case "new-ip": {
              const result = await sidecar.newIp()
              text = result.ok
                ? `infinite: new exit ${result.ip ?? "(unknown)"} -- ${result.message}`
                : `infinite: no clean exit -- ${result.message}`
              break
            }
            case "check": {
              const result = await sidecar.checkIp()
              text = result.ok
                ? `infinite: exit ${result.ip ?? "(unknown)"}`
                : `infinite: check failed -- ${result.message ?? "no answer"}`
              break
            }
            case "on":
            case "auto":
              text = await applyMode("AUTO")
              break
            case "off":
            case "direct":
            case "none":
              text = await applyMode("NONE")
              break
            case "warp":
              text = await applyMode("WARP")
              break
            case "tor":
              text = await applyMode("TOR")
              break
            case "proxy":
              text = await applyMode("PROXY")
              break
            case "socks":
              text = await applyMode("SOCKS")
              break
            case "mullvad":
              text = await applyMode("MULLVAD")
              break
            case "windscribe":
              text = await applyMode("WINDSCRIBE")
              break
            case "psiphon":
              text = await applyMode("PSIPHON")
              break
            case "lantern":
              text = await applyMode("LANTERN")
              break
            case "urnetwork":
              text = await applyMode("URNETWORK")
              break
            case "stop":
            case "cancel": {
              const result = (await sidecar.cancel()) as { message?: string }
              text = `infinite: ${result.message ?? "rotation stopped"}`
              break
            }
            case "stop-forever": {
              const result = (await sidecar.stopForever()) as { message?: string }
              text = `infinite: ${result.message ?? "continuous rotation stopped"}`
              break
            }
            case "force-unlock": {
              const result = (await sidecar.forceUnlock()) as { message?: string; result?: string }
              text = `infinite: ${result.message ?? (result.result ? `unlocked (${result.result})` : "lock cleared")}`
              break
            }
            case "lock-holder": {
              const result = (await sidecar.lockHolder()) as { result?: string; message?: string }
              const holder = result.result || result.message || ""
              text = holder ? `infinite: lock held by ${holder}` : "infinite: lock is free"
              break
            }
            case "forget": {
              const result = (await sidecar.clearBurned()) as { message?: string }
              text = `infinite: ${result.message ?? "used exits forgotten"}`
              break
            }
            case "diagnostics":
            case "diag": {
              const result = await sidecar.diagnostics()
              text = `infinite diagnostics\n${result.result ?? "(empty)"}`
              break
            }
            case "agents": {
              if (rest === "on" || rest === "off") {
                const result = await sidecar.setAgentsEnabled(rest === "on")
                invalidateAutoJb()
                await sidecar.applyEnv()
                text = `infinite: Auto JB ${result.state?.enabled ? "on" : "off"} (${result.state?.active ?? "default"})`
              } else {
                const state = await sidecar.agentsMd()
                text = `infinite: Auto JB ${state.enabled ? "on" : "off"}, active ${state.active}, ${state.content.length} characters, ${state.presets.length} presets`
              }
              break
            }
            case "tokens":
            case "token": {
              const tokens = await sidecar.tokens()
              text = `infinite: tokens\n${tokensText(tokens as unknown as Record<string, unknown>)}`
              break
            }
            case "dashboard": {
              const dash = await sidecar.dashboard()
              text = [
                `infinite: dashboard`,
                tokensText(dash as unknown as Record<string, unknown>),
              ].join("\n")
              break
            }
            case "export": {
              const data = await sidecar.exportData()
              text = `infinite: export\n${JSON.stringify(data, null, 2)}`
              break
            }
            default:
              text = `infinite\n${statusText(await sidecar.status())}\n${plan.status()} · VPN ${vpn.status()}`
          }
            await ctx.session.prompt({ sessionID, text, delivery })
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            await ctx.session
              .prompt({ sessionID, text: `infinite: command failed -- ${message}`, delivery })
              .catch(() => {})
          }
        },
      })
    })

    // Keep the process env on the sidecar's current answer; a dead sidecar is restarted so the
    // gate comes back, and env is cleared when it cannot be reached so traffic never points at a
    // dead gate.
    let watchdogBusy = false
    let disposed = false
    const watchdog = setInterval(() => {
      if (watchdogBusy || disposed) return
      watchdogBusy = true
      void (async () => {
        try {
          if (disposed) return
          void vpn.check()
          if (await sidecar.ensure()) {
            if (!disposed) await sidecar.applyEnv()
            return
          }
          if (!disposed) sidecar.clearEnv()
        } catch (error) {
          console.warn("[infinite] watchdog tick failed", error)
          if (!disposed) sidecar.clearEnv()
        } finally {
          watchdogBusy = false
        }
      })()
    }, 10_000)

    return () => {
      disposed = true
      clearInterval(watchdog)
      controller.abort()
      plan.clear()
      void rpc.dispose().catch(() => {
        // the plugin is going away; a failed unregister changes nothing
      })
      for (const cleanup of providersCleanup) {
        try {
          cleanup()
        } catch {
          // already torn down
        }
      }
      sidecar.stop()
    }
  },
})
