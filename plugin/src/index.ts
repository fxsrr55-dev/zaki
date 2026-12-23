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

const LIMIT = "provider.free-limit"
const RESUME_COOLDOWN_MS = 10_000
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

function errorType(event: AnyEvent): string | undefined {
  const body = (event.data ?? event.properties) as
    | { error?: { type?: string }; sessionID?: string; session?: { id?: string } }
    | undefined
  return body?.error?.type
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
    `auto-rotate on limit: ${status.options?.auto === false ? "off" : "on"}`,
    `rotate forever: ${status.options?.rotateForever ? "on" : "off"}`,
    `auto-resume goal: ${status.options?.autoResumeGoal ? "on" : "off"}`,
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

function hasTrailingPendingAutoResume(msgs: ReadonlyArray<unknown>): boolean {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const raw = asRecord(msgs[i])
    if (!raw) return false
    const m = asRecord(raw.info) ?? raw
    const mType = typeof m.type === "string" ? m.type : typeof m.role === "string" ? m.role : ""
    if (mType === "system") continue
    if (mType === "synthetic") {
      const rawText = typeof m.text === "string" ? m.text.trim() : ""
      return isAutoResumeMarker(m, rawText)
    }
    return false
  }
  return false
}

type SharedResumeState = {
  lastResume: Map<string, number>
  inFlight: Set<string>
}

const SHARED_RESUME_KEY = Symbol.for("opencode.infinite.resumeState")
function sharedResumeState(): SharedResumeState {
  const g = globalThis as Record<symbol, SharedResumeState | undefined>
  if (!g[SHARED_RESUME_KEY]) {
    g[SHARED_RESUME_KEY] = { lastResume: new Map<string, number>(), inFlight: new Set<string>() }
  }
  return g[SHARED_RESUME_KEY]!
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

async function waitForSessionIdle(
  svc: { url: string; auth?: string },
  sessionID: string,
  maxMs = 4_000,
): Promise<boolean> {
  const deadline = Date.now() + maxMs
  while (Date.now() < deadline) {
    const active = await fetchActiveSessionMap(svc)
    if (active && !(sessionID in active)) return true
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  const active = await fetchActiveSessionMap(svc)
  return active ? !(sessionID in active) : true
}

/** Exact port of `clean_trailing_retries` from `infinite-core/src/engine/probe.rs`, with idle wait and 409 retry. */
async function cleanTrailingRetries(sessionID: string): Promise<{ reverted: boolean; pendingResume: boolean; active: boolean }> {
  const svc = await readServiceInfo()
  if (!svc) return { reverted: false, pendingResume: false, active: false }
  const baseUrl = `${svc.url}/api/session/${encodeURIComponent(sessionID)}`
  const headers: Record<string, string> = {}
  if (svc.auth) headers["Authorization"] = svc.auth
  try {
    const idle = await waitForSessionIdle(svc, sessionID, 4_000)
    const res = await fetch(`${baseUrl}/message?limit=100&order=desc`, {
      headers,
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) return { reverted: false, pendingResume: false, active: !idle }
    const json = (await res.json()) as unknown
    const rawMsgs = Array.isArray(json)
      ? json
      : Array.isArray((json as { data?: unknown })?.data)
        ? ((json as { data: unknown[] }).data)
        : null
    if (!rawMsgs || rawMsgs.length === 0) return { reverted: false, pendingResume: false, active: !idle }
    const ordered = rawMsgs.slice().reverse()
    const pendingResume = hasTrailingPendingAutoResume(ordered)
    const targetId = findTrailingBarrenResumeId(ordered)
    if (!targetId) return { reverted: false, pendingResume, active: !idle }
    if (!idle) {
      console.warn(`[infinite] skipped revert in ${sessionID}: session is still active`)
      return { reverted: false, pendingResume, active: true }
    }

    let staged = false
    for (let attempt = 0; attempt < 3; attempt++) {
      const stageRes = await fetch(`${baseUrl}/revert/stage`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ messageID: targetId, files: false }),
        signal: AbortSignal.timeout(10_000),
      })
      if (stageRes.ok) {
        staged = true
        break
      }
      if (stageRes.status === 409 && attempt < 2) {
        const becameIdle = await waitForSessionIdle(svc, sessionID, 2_000)
        if (!becameIdle) break
        continue
      }
      console.warn(`[infinite] revert/stage failed for ${sessionID} (${targetId}): HTTP ${stageRes.status}`)
      return { reverted: false, pendingResume, active: stageRes.status === 409 }
    }
    if (!staged) return { reverted: false, pendingResume, active: true }

    const commitRes = await fetch(`${baseUrl}/revert/commit`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(10_000),
    })
    if (commitRes.ok) {
      console.log(`[infinite] reverted barren retry turns from ${targetId} in ${sessionID}`)
      return { reverted: true, pendingResume: false, active: false }
    }
    console.warn(`[infinite] revert/commit failed for ${sessionID}: HTTP ${commitRes.status}`)
    return { reverted: false, pendingResume, active: commitRes.status === 409 }
  } catch (error) {
    console.warn(`[infinite] cleanTrailingRetries failed for ${sessionID}`, error)
    return { reverted: false, pendingResume: false, active: false }
  }
}

/** Exact port of `is_goal_paused_by_free_limit` from `infinite-core/src/engine/probe.rs`. */
async function isGoalPausedByFreeLimit(sessionID: string): Promise<boolean> {
  const svc = await readServiceInfo()
  if (!svc) return false
  const headers: Record<string, string> = {}
  if (svc.auth) headers["Authorization"] = svc.auth
  try {
    let dir: string | undefined
    const sRes = await fetch(`${svc.url}/api/session/${encodeURIComponent(sessionID)}`, {
      headers,
      signal: AbortSignal.timeout(10_000),
    })
    if (sRes.ok) {
      const body = (await sRes.json()) as { data?: { location?: { directory?: string }; directory?: string } }
      const rawDir = body?.data?.location?.directory ?? body?.data?.directory
      if (typeof rawDir === "string" && rawDir.length > 0) dir = rawDir
    }
    const rpcUrl = dir
      ? `${svc.url}/api/rpc/opencode.goal/get?location%5Bdirectory%5D=${encodeURIComponent(dir)}`
      : `${svc.url}/api/rpc/opencode.goal/get`
    const gRes = await fetch(rpcUrl, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ input: { sessionID } }),
      signal: AbortSignal.timeout(10_000),
    })
    if (!gRes.ok) return false
    const gBody = (await gRes.json()) as {
      output?: { status?: string; reason?: string }
      data?: { output?: { status?: string; reason?: string } }
    }
    const goal = gBody?.output ?? gBody?.data?.output
    if (!goal || goal.status !== "paused") return false
    const reason = typeof goal.reason === "string" ? goal.reason.trim().toLowerCase() : ""
    return reason.startsWith("the session failed:") && reason.includes("free usage limit reached")
  } catch {
    return false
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
    const rpc = await ctx.rpc.register(InfiniteRpc, {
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

    let inflight: Promise<boolean> | null = null
    const activeSessions = new Set<string>()
    const limitRetrySessions = new Set<string>()
    const limitRetryAt = new Map<string, number>()
    const LIMIT_RETRY_TTL_MS = 5 * 60_000
    const drainWaiters = new Set<() => void>()
    const recentLimitRotations = new Map<string, { at: number; ok: boolean }>()
    const LIMIT_ROTATE_DEDUPE_MS = 4_000

    const markLimitRetry = (id: string) => {
      limitRetrySessions.add(id)
      limitRetryAt.set(id, Date.now())
    }
    const clearLimitRetry = (id: string) => {
      limitRetrySessions.delete(id)
      limitRetryAt.delete(id)
    }
    // A session that never emits a terminal event must not keep blocking rotations forever.
    const pruneLimitRetries = () => {
      const cutoff = Date.now() - LIMIT_RETRY_TTL_MS
      for (const [id, at] of limitRetryAt) {
        if (at < cutoff) {
          limitRetryAt.delete(id)
          limitRetrySessions.delete(id)
        }
      }
    }

    const notifyActiveChanged = () => {
      for (const wake of drainWaiters) wake()
      drainWaiters.clear()
    }

    const blockingActiveSessions = (): string[] => {
      pruneLimitRetries()
      const out: string[] = []
      for (const id of activeSessions) {
        if (isProbeSession(id)) continue
        if (limitRetrySessions.has(id)) continue
        out.push(id)
      }
      return out
    }

    const waitForActiveChange = (ms: number, signal: AbortSignal): Promise<void> =>
      new Promise((resolve) => {
        if (signal.aborted) {
          resolve()
          return
        }
        let settled = false
        const finish = () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          drainWaiters.delete(finish)
          signal.removeEventListener("abort", finish)
          resolve()
        }
        const timer = setTimeout(finish, ms)
        drainWaiters.add(finish)
        signal.addEventListener("abort", finish, { once: true })
      })

    const waitForOtherSessions = async (why: string, signal: AbortSignal): Promise<boolean> => {
      let lastCount = -1
      while (!signal.aborted) {
        // NONE has no exit route to change, and auto off means the person stopped background
        // rotations: never wait on active sessions (or log a wait message) in either state.
        try {
          const status = await sidecar.status()
          if (status.mode === "NONE" || status.options?.auto === false) return false
        } catch {
          // Sidecar read is advisory; rotate() below surfaces a real sidecar failure.
        }
        const blocking = blockingActiveSessions()
        if (blocking.length === 0) return true
        if (blocking.length !== lastCount) {
          lastCount = blocking.length
          const word = blocking.length === 1 ? "session" : "sessions"
          console.log(
            `[infinite] ${why}: free limit reached; waiting for ${blocking.length} active ${word} to finish before changing IP…`,
          )
        }
        await waitForActiveChange(1_000, signal)
      }
      return false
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

    // One rotation at a time. Wait for any parallel active session (not itself in limit retry
    // and not a probe) to finish before rotating so switching the exit IP never drops it mid-flight.
    const controller = new AbortController()

    // Hand a limit session to the sidecar watch loop. It owns the pending set, rotation and
    // synthetic resume when it answers `handled: true`; the caller must then skip its own rotate
    // and resume so the chat is never woken twice. False (watch not running / error) falls back.
    const handoffLimit = async (sessionID: string | undefined): Promise<boolean> => {
      if (!sessionID || isProbeSession(sessionID)) return false
      try {
        const res = await sidecar.requestLimitRecovery(sessionID)
        return res.handled === true
      } catch {
        return false
      }
    }

    const rotate = (why: string): Promise<boolean> => {
      if (inflight) return inflight
      inflight = (async () => {
        try {
          const ready = await waitForOtherSessions(why, controller.signal)
          if (!ready || controller.signal.aborted) return false
          const result = await sidecar.rotate()
          await sidecar.applyEnv()
          if (result.ok) {
            console.log(`[infinite] ${why}: ${result.message}`)
            return true
          }
          console.warn(`[infinite] ${why}: ${result.message}`)
          return false
        } catch (error) {
          console.warn(`[infinite] ${why}: rotation failed`, error)
          return false
        } finally {
          inflight = null
        }
      })()
      return inflight
    }

    // The retry hook and the failed-event handler can both observe the same limit; share the
    // rotation result per session for a few seconds so it never rotates twice for one failure.
    const rotateForLimit = async (why: string, sessionID: string | undefined): Promise<boolean> => {
      const now = Date.now()
      if (sessionID) {
        const prev = recentLimitRotations.get(sessionID)
        if (prev && now - prev.at < LIMIT_ROTATE_DEDUPE_MS) return prev.ok
      }
      const ok = await rotate(why)
      if (sessionID) {
        recentLimitRotations.set(sessionID, { at: Date.now(), ok })
        if (recentLimitRotations.size > 200) {
          for (const [id, entry] of recentLimitRotations) {
            if (Date.now() - entry.at > 60_000) recentLimitRotations.delete(id)
          }
        }
      }
      return ok
    }

    // Core `SessionRunnerRetry.policy` returns `{ retry: false }` for QuotaExceeded before calling
    // this hook unless `OPENCODE_INFINITE_FREE_FALLBACK` is set, so normal `provider.free-limit`
    // recovery runs through the `session.execution.failed` event subscription below.
    await ctx.session.hook("retry", async (event) => {
      if (event.error.type !== LIMIT) return
      if (event.sessionID && !isProbeSession(event.sessionID)) {
        markLimitRetry(event.sessionID)
        notifyActiveChanged()
      }
      let auto = true
      try {
        auto = (await sidecar.options()).auto !== false
      } catch (error) {
        // A sidecar read failure must not turn into a failed retry hook; try recovery and let
        // rotate() report the real failure if the sidecar is down.
        console.warn(`[infinite] retry ${event.sessionID}: could not read options`, error)
      }
      if (!auto) return
      if (await handoffLimit(event.sessionID)) return
      const ok = await rotateForLimit(`retry ${event.sessionID}`, event.sessionID)
      event.decision = ok ? { retry: true, delay: 0 } : { retry: true, delay: 15_000 }
    })

    // Track active sessions and handle auto-resume fallback. Rotations run off the event loop so
    // session completion events keep arriving and wake parallel-session waiters immediately.
    // Share resume cooldown and in-flight guard process-wide so reloaded/duplicate plugin instances
    // never double-revert or double-push `continue` into the same session.
    const resumeState = sharedResumeState()
    const lastResume = resumeState.lastResume
    const inFlightResume = resumeState.inFlight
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
            const isLimit = errorType(event) === LIMIT

            if (sessionID && !isProbeSession(sessionID)) {
              if (type === "session.execution.started" || type === "session.step.started") {
                activeSessions.add(sessionID)
                clearLimitRetry(sessionID)
                notifyActiveChanged()
              } else if (type === "session.execution.succeeded" || type === "session.execution.interrupted") {
                activeSessions.delete(sessionID)
                clearLimitRetry(sessionID)
                notifyActiveChanged()
              } else if (type === "session.execution.failed") {
                activeSessions.delete(sessionID)
                if (isLimit) markLimitRetry(sessionID)
                else clearLimitRetry(sessionID)
                notifyActiveChanged()
              } else if (type === "session.step.failed" && isLimit) {
                markLimitRetry(sessionID)
                notifyActiveChanged()
              }
            }

            if ((type !== "session.step.failed" && type !== "session.execution.failed") || !isLimit) continue
            void (async () => {
              const options = await sidecar.options().catch((error) => {
                console.warn(`[infinite] could not read options: ${type ?? "limit"}`, error)
                return null
              })
              if (!options || options.auto === false) return
              if (await handoffLimit(sessionID)) return
              const ok = await rotateForLimit(`event ${type ?? "limit"}`, sessionID)
              if (!ok || type !== "session.execution.failed" || !sessionID) return
              const now = Date.now()
              if (inFlightResume.has(sessionID) || now - (lastResume.get(sessionID) ?? 0) < RESUME_COOLDOWN_MS) return
              inFlightResume.add(sessionID)
              lastResume.set(sessionID, now)
              try {
                const cleaned = await cleanTrailingRetries(sessionID)
                if (cleaned.active) {
                  console.log(`[infinite] skipped auto-resume for ${sessionID}: session is already running`)
                  return
                }
                if (cleaned.pendingResume && !cleaned.reverted) {
                  console.log(`[infinite] skipped duplicate auto-resume for ${sessionID}: continue already queued`)
                  return
                }
                if (options.autoResumeGoal && (await isGoalPausedByFreeLimit(sessionID))) {
                  try {
                    await ctx.session.command({ sessionID, name: "goal", text: "resume" })
                    console.log(`[infinite] resumed paused goal in ${sessionID}`)
                    return
                  } catch (error) {
                    console.warn(`[infinite] goal resume failed for ${sessionID}, falling back to continue`, error)
                  }
                }
                await ctx.session.synthetic({
                  sessionID,
                  text: AUTO_RESUME_TEXT,
                  metadata: { autoResume: true },
                })
                console.log(`[infinite] auto-resumed ${sessionID}`)
              } catch (error) {
                console.warn(`[infinite] auto-resume failed for ${sessionID}`, error)
              } finally {
                inFlightResume.delete(sessionID)
              }
            })()
          }
        } catch (error) {
          failure = error
        }
        if (controller.signal.aborted) return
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
          "Infinite: status | new-ip | check | stop | stop-forever | auto | warp | tor | proxy | socks | mullvad | windscribe | psiphon | lantern | urnetwork | direct | forget | force-unlock | lock-holder | diagnostics | agents | tokens | dashboard | export",
        execute: async ({ sessionID, prompt, delivery }) => {
          try {
            const words = prompt.text.trim().toLowerCase().split(/\s+/).filter(Boolean)
            const arg = words[0] || "status"
            const rest = words[1]
            let text: string
            switch (arg) {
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
              text = `infinite\n${statusText(await sidecar.status())}`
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
      notifyActiveChanged()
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
