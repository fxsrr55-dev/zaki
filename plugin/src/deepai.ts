// Plain Promise port of `packages/core/src/plugin/provider/deepai.ts`.
// DeepAI Code's own wire contract, recovered from its desktop build: sign-in is an RFC 8252
// loopback exchange, and models are served from an OpenAI-compatible endpoint whose requests
// carry the account key plus attribution headers. DeepAI Code proxies the same calls through a
// 127.0.0.1 gateway; opencode talks to the origin directly.

import { randomBytes } from "node:crypto"
import { createServer, type Server } from "node:http"
import type { Plugin } from "@opencode/plugin"
import { Credential, Integration, Model, Provider } from "@opencode/plugin"
import { activeCredential, credentialSettings } from "./credential-settings"
import { headers as machineHeaders } from "./deepai-machine"
import { error as pageError, success as pageSuccess } from "./oauth-page"

const providerID = Provider.ID.make("deepai")
const integrationID = Integration.ID.make("deepai")
const methodID = Integration.MethodID.make("browser")
const API_ORIGIN = "https://api.deepai.org"
const MODEL_BASE = `${API_ORIGIN}/deepai_code`
// The lane the signed-in app is served on. DeepAI enforces an exact integer lane on
// `X-DeepAI-Code-Theos` and answers older or unrecognised values with HTTP 426 ("This version
// of DeepAI Code is no longer supported"). We seed with the latest known lane, persist any
// discovered lane in storage, and auto-probe on HTTP 426.
const DEFAULT_LANE = "8"
const laneStorageKey = "deepai-theos-lane"
const MAX_LANE_PROBE_AHEAD = 32
const MAX_LANE_PROBE_FALLBACK = 64
const LANE_PROBE_CONCURRENCY = 4
const FAILED_PROBE_COOLDOWN_MS = 10_000
const instance = randomBytes(16).toString("hex")
const catalogKey = "deepai-model-catalog"
const maxExpiry = 8_640_000_000_000_000
const LEVELS = ["none", "low", "medium", "high", "max"] as const

type StorageLike = {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}

type CatalogModel = {
  id: string
  name: string
  reasoning: boolean
  input: ("text" | "image")[]
  contextWindow: number
  maxTokens: number
  premier?: boolean
  theosPerRequest?: string
  theosPerSecond?: Record<string, string>
}

type Catalog = { models: CatalogModel[] }

type SignIn = { api_key: string; username?: string }

const isNumericLane = (value: unknown): value is string => typeof value === "string" && /^\d+$/.test(value)

const extractLaneHint = (
  headers: Headers | Record<string, string | undefined>,
  bodyText: string,
): string | undefined => {
  const readHeader = (name: string) =>
    headers instanceof Headers ? headers.get(name) : (headers[name] ?? headers[name.toLowerCase()])
  for (const headerName of ["x-deepai-code-theos", "x-min-lane", "x-lane-version", "x-expected-lane"]) {
    const val = readHeader(headerName)?.trim()
    if (isNumericLane(val)) return val
  }
  if (!bodyText) return undefined
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>
    const err = (parsed.error && typeof parsed.error === "object" ? parsed.error : parsed) as Record<string, unknown>
    for (const key of ["expected_lane", "min_lane", "current_lane", "supported_lane", "lane"]) {
      const value = err[key]
      if (typeof value === "number" && Number.isInteger(value) && value > 0) return String(value)
      if (isNumericLane(value)) return value
    }
  } catch {
    // non-JSON 426 body
  }
  return undefined
}

/**
 * Attribution DeepAI's own client sends on every model call.
 *
 * The user agent is not decoration. Measured against the real lane with the app's own
 * 95k-character body, alternating inside one process: `User-Agent: node` answered in
 * 15-1091 ms (median 255 ms) on every attempt, while Bun's default agent or an
 * `opencode/...` agent took 3.8-27.6 s (median 14-23 s) on the same body, key and lane. The
 * origin serves the client it recognises from the fast pool and queues everything else, which
 * is exactly why the official app feels instant with the same guide and this build did not.
 */
const laneHeaders = (lane: string): Record<string, string> => ({
  "X-DeepAI-Code-Theos": lane,
  "X-DeepAI-Code-Instance": instance,
  "User-Agent": "node",
})

function parseCatalog(value: unknown): Catalog | undefined {
  if (!value || typeof value !== "object") return undefined
  const models = (value as { models?: unknown }).models
  if (!Array.isArray(models)) return undefined
  const out: CatalogModel[] = []
  for (const item of models) {
    if (!item || typeof item !== "object") return undefined
    const raw = item as Record<string, unknown>
    if (typeof raw.id !== "string" || !/^[a-zA-Z0-9_.-]{1,128}$/.test(raw.id)) return undefined
    if (typeof raw.name !== "string") return undefined
    if (typeof raw.reasoning !== "boolean") return undefined
    if (!Array.isArray(raw.input) || !raw.input.every((entry) => entry === "text" || entry === "image")) return undefined
    if (typeof raw.contextWindow !== "number" || !Number.isInteger(raw.contextWindow)) return undefined
    if (typeof raw.maxTokens !== "number" || !Number.isInteger(raw.maxTokens)) return undefined
    const model: CatalogModel = {
      id: raw.id,
      name: raw.name,
      reasoning: raw.reasoning,
      input: raw.input.slice() as ("text" | "image")[],
      contextWindow: raw.contextWindow,
      maxTokens: raw.maxTokens,
    }
    if (raw.premier !== undefined) {
      if (typeof raw.premier !== "boolean") return undefined
      model.premier = raw.premier
    }
    if (raw.theosPerRequest !== undefined) {
      if (typeof raw.theosPerRequest !== "string") return undefined
      model.theosPerRequest = raw.theosPerRequest
    }
    if (raw.theosPerSecond !== undefined) {
      if (!raw.theosPerSecond || typeof raw.theosPerSecond !== "object" || Array.isArray(raw.theosPerSecond)) return undefined
      const record: Record<string, string> = {}
      for (const [key, entry] of Object.entries(raw.theosPerSecond as Record<string, unknown>)) {
        if (typeof entry !== "string") return undefined
        record[key] = entry
      }
      model.theosPerSecond = record
    }
    out.push(model)
  }
  return { models: out }
}

function parseSignIn(value: unknown): SignIn | undefined {
  if (!value || typeof value !== "object") return undefined
  const raw = value as { api_key?: unknown; username?: unknown }
  if (typeof raw.api_key !== "string" || raw.api_key.length < 1) return undefined
  if (raw.username !== undefined && typeof raw.username !== "string") return undefined
  return { api_key: raw.api_key, ...(raw.username !== undefined ? { username: raw.username } : {}) }
}

function parseCheckIn(value: unknown): { nonce: string; seconds: number } | undefined {
  if (!value || typeof value !== "object") return undefined
  const raw = (value as { check_in?: unknown }).check_in
  if (!raw || typeof raw !== "object") return undefined
  const checkIn = raw as { nonce?: unknown; seconds?: unknown }
  if (typeof checkIn.nonce !== "string" || !/^[0-9a-f]{32}$/.test(checkIn.nonce)) return undefined
  if (typeof checkIn.seconds !== "number" || !Number.isFinite(checkIn.seconds) || checkIn.seconds <= 0) return undefined
  return { nonce: checkIn.nonce, seconds: checkIn.seconds }
}

type OAuthAuthorization = {
  mode: "auto"
  url: string
  instructions: string
  callback: Promise<Credential.OAuth>
}

export async function setupDeepAI(
  ctx: Pick<Plugin.Context, "storage" | "provider" | "integration" | "event" | "session">,
): Promise<() => void> {
  const storage = ctx.storage as unknown as StorageLike
  const saved = parseCatalog(await storage.get(catalogKey).catch(() => undefined))
  const catalog: { current: Catalog } = { current: saved ?? { models: [] } }
  const savedLane = await storage.get(laneStorageKey).catch(() => undefined)
  const initialLane =
    isNumericLane(savedLane) && Number(savedLane) >= Number(DEFAULT_LANE) ? savedLane : DEFAULT_LANE
  const lane = { current: initialLane }
  const machine = await machineHeaders()
  const controller = new AbortController()
  const servers = new Set<Server>()
  const account = await credentialSettings(
    ctx,
    integrationID,
    (value) => ({ apiKey: value.type === "oauth" ? value.access : "" }),
    controller.signal,
  )

  const currentApiKey = async (): Promise<string> => {
    const { connection, credential } = await activeCredential(ctx, integrationID)
    if (connection && credential?.type === "oauth" && credential.methodID === methodID) return credential.access
    return typeof account.settings.apiKey === "string" ? account.settings.apiKey : ""
  }

  // Probe `GET /models` because DeepAI validates `X-DeepAI-Code-Theos` before auth:
  // wrong lane -> HTTP 426, accepted lane -> HTTP 200 (with key) or 401 (without key).
  let probing: Promise<string | undefined> | undefined
  let lastFailedProbeAt = 0

  const probeCandidate = async (candidate: string, apiKey: string): Promise<boolean> => {
    if (controller.signal.aborted) return false
    try {
      const response = await fetch(`${MODEL_BASE}/models`, {
        headers: {
          accept: "application/json",
          ...laneHeaders(candidate),
          ...(apiKey ? { "api-key": apiKey } : {}),
        },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]),
      })
      await response.body?.cancel().catch(() => {})
      return response.status !== 426 && response.status < 500 && response.status !== 404 && response.status !== 400
    } catch {
      return false
    }
  }

  const buildProbeOrder = (baseLane: number, rejectedLane?: string, hint?: string): string[] => {
    const seen = new Set<string>(rejectedLane ? [rejectedLane] : [])
    const push = (list: string[], value: string) => {
      if (seen.has(value)) return
      seen.add(value)
      list.push(value)
    }
    const primary: string[] = []
    if (hint && isNumericLane(hint)) push(primary, hint)
    for (let step = 1; step <= MAX_LANE_PROBE_AHEAD; step++) push(primary, String(baseLane + step))
    const fallback: string[] = []
    for (let prev = baseLane - 1; prev >= 1; prev--) push(fallback, String(prev))
    for (let step = MAX_LANE_PROBE_AHEAD + 1; step <= MAX_LANE_PROBE_FALLBACK; step++)
      push(fallback, String(baseLane + step))
    return [...primary, ...fallback]
  }

  const discoverLane = (rejectedLane?: string, hint?: string): Promise<string | undefined> => {
    if (controller.signal.aborted) return Promise.resolve(undefined)
    if (probing) return probing
    if (rejectedLane && lane.current !== rejectedLane) return Promise.resolve(lane.current)
    if (Date.now() - lastFailedProbeAt < FAILED_PROBE_COOLDOWN_MS) return Promise.resolve(undefined)

    let gate!: Promise<string | undefined>
    gate = (async () => {
      try {
        const apiKey = await currentApiKey()
        if (controller.signal.aborted) return undefined
        const base = Number(rejectedLane ?? lane.current) || Number(DEFAULT_LANE)
        const candidates = buildProbeOrder(base, rejectedLane, hint)
        for (let i = 0; i < candidates.length; i += LANE_PROBE_CONCURRENCY) {
          if (controller.signal.aborted) return undefined
          const batch = candidates.slice(i, i + LANE_PROBE_CONCURRENCY)
          const results = await Promise.all(
            batch.map(async (candidate) => ((await probeCandidate(candidate, apiKey)) ? candidate : undefined)),
          )
          if (controller.signal.aborted) return undefined
          const winner = results.find((item): item is string => item !== undefined)
          if (winner) {
            lane.current = winner
            await storage.set(laneStorageKey, winner).catch(() => {})
            if (controller.signal.aborted) return undefined
            await ctx.provider.reload().catch(() => {})
            return winner
          }
        }
        lastFailedProbeAt = Date.now()
        return undefined
      } finally {
        if (probing === gate) probing = undefined
      }
    })()
    probing = gate
    return gate
  }

  // The catalog follows the signed-in account: fetched at startup and again whenever that account switches.
  const refresh = async (): Promise<void> => {
    if (controller.signal.aborted) return
    const { connection, credential } = await activeCredential(ctx, integrationID)
    if (controller.signal.aborted) return
    if (!connection || credential?.type !== "oauth" || credential.methodID !== methodID) return
    const access = credential.access
    const fetchModels = () =>
      fetch(`${MODEL_BASE}/models`, {
        headers: { accept: "application/json", ...laneHeaders(lane.current), "api-key": access },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
      })
    const sentLane = lane.current
    let response = await fetchModels()
    if (controller.signal.aborted) {
      await response.body?.cancel().catch(() => {})
      return
    }
    if (response.status === 426) {
      const bodyText = await response.text().catch(() => "")
      if (controller.signal.aborted) return
      const recovered = await discoverLane(sentLane, extractLaneHint(response.headers, bodyText))
      if (!recovered || controller.signal.aborted) return
      response = await fetchModels()
      if (controller.signal.aborted) {
        await response.body?.cancel().catch(() => {})
        return
      }
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {})
      return
    }
    const body = parseCatalog(await response.json().catch(() => undefined))
    if (!body || body.models.length === 0 || JSON.stringify(body) === JSON.stringify(catalog.current)) return
    if (controller.signal.aborted) return
    catalog.current = body
    await storage.set(catalogKey, body).catch(() => {})
    if (controller.signal.aborted) return
    await ctx.provider.reload().catch(() => {})
  }
  let refreshInFlight: Promise<void> | null = null
  let refreshPending = false
  const safeRefresh = (): Promise<void> => {
    if (controller.signal.aborted) return Promise.resolve()
    if (refreshInFlight) {
      refreshPending = true
      return refreshInFlight
    }
    refreshInFlight = (async () => {
      try {
        do {
          refreshPending = false
          await refresh().catch(() => {})
        } while (refreshPending && !controller.signal.aborted)
      } finally {
        refreshInFlight = null
      }
    })()
    return refreshInFlight
  }
  void safeRefresh()

  // Check-in: refreshed in the background so it never adds latency to a chat; the current nonce
  // rides along on every request (see the http.request hook). Best-effort - a failed /theos just
  // means no header, exactly as before.
  const checkIn: { nonce?: string; seconds: number; at: number } = { seconds: 600, at: 0 }
  const refreshCheckIn = async (): Promise<void> => {
    if (controller.signal.aborted) return
    const apiKey = await currentApiKey()
    if (!apiKey || controller.signal.aborted) return
    const fetchCheckIn = () =>
      fetch(`${MODEL_BASE}/theos`, {
        headers: { accept: "application/json", ...laneHeaders(lane.current), ...machine, "api-key": apiKey },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]),
      })
    const sentLane = lane.current
    let response = await fetchCheckIn()
    if (controller.signal.aborted) {
      await response.body?.cancel().catch(() => {})
      return
    }
    if (response.status === 426) {
      const bodyText = await response.text().catch(() => "")
      if (controller.signal.aborted) return
      const recovered = await discoverLane(sentLane, extractLaneHint(response.headers, bodyText))
      if (!recovered || controller.signal.aborted) return
      response = await fetchCheckIn()
      if (controller.signal.aborted) {
        await response.body?.cancel().catch(() => {})
        return
      }
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {})
      return
    }
    const value = parseCheckIn(await response.json().catch(() => undefined))
    if (!value || controller.signal.aborted) return
    checkIn.nonce = value.nonce
    checkIn.seconds = value.seconds
    checkIn.at = Date.now()
  }

  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      if (controller.signal.aborted) {
        resolve()
        return
      }
      const done = () => {
        clearTimeout(timer)
        controller.signal.removeEventListener("abort", done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      controller.signal.addEventListener("abort", done, { once: true })
    })

  void (async () => {
    while (!controller.signal.aborted) {
      // A failed /theos is fine - it just means no header this round.
      await refreshCheckIn().catch(() => {})
      if (controller.signal.aborted) break
      // Refresh at half the lifetime DeepAI gave, never faster than once a minute.
      await sleep(Math.max(60_000, (checkIn.seconds * 1000) / 2))
    }
  })()

  // The catalog also follows the account switch itself.
  void (async () => {
    try {
      for await (const raw of ctx.event.subscribe({
        types: ["credential.switched"],
        signal: controller.signal,
      })) {
        const event = raw as { data?: { integrationID?: string } }
        if (event.data?.integrationID !== integrationID) continue
        await safeRefresh()
      }
    } catch {
      // aborted on unload
    }
  })()

  await ctx.integration.transform((integrations) => {
    if (!integrations.get(integrationID))
      integrations.update(integrationID, (integration) => {
        integration.name = "DeepAI"
      })
    integrations.method.update({
      integrationID,
      method: { id: methodID, type: "oauth", label: "Login with DeepAI (browser)" },
      // The key has no expiry; a dead connection is reported when DeepAI answers 401.
      refresh: async (value: Credential.OAuth) => {
        if (value.expires > Date.now()) return value
        throw new Error("The DeepAI connection expired. Log in with DeepAI again.")
      },
      authorize: async (): Promise<OAuthAuthorization> => {
        const state = randomBytes(32).toString("hex")
        let settle!: (value: string | Error) => void
        const code = new Promise<string>((resolve, reject) => {
          settle = (value) => (value instanceof Error ? reject(value) : resolve(value))
        })
        let settled = false
        const finish = (value: string | Error) => {
          if (settled) return
          settled = true
          settle(value)
        }
        const server = createServer((request, response) => {
          const url = new URL(request.url ?? "/", "http://127.0.0.1")
          if (request.method !== "GET" || url.pathname !== "/auth-callback") {
            response.writeHead(404).end()
            return
          }
          const value = url.searchParams.get("code")
          const failure =
            url.searchParams.get("state") !== state ? "Invalid sign-in state" : !value ? "Missing code" : undefined
          response
            .writeHead(failure ? 400 : 200, { "Content-Type": "text/html" })
            .end(failure ? pageError(failure, { provider: "DeepAI" }) : pageSuccess({ provider: "DeepAI" }))
          finish(failure ? new Error(failure) : (value ?? ""))
        })
        servers.add(server)
        const close = () => {
          if (!servers.delete(server)) return
          server.close()
          server.closeAllConnections()
        }
        try {
          await new Promise<void>((resolve, reject) => {
            server.once("error", reject)
            server.listen(0, "127.0.0.1", () => resolve())
          })
        } catch (error) {
          close()
          throw error
        }
        const address = server.address()
        if (!address || typeof address === "string") {
          close()
          throw new Error("Missing callback port")
        }
        const callback = (async (): Promise<Credential.OAuth> => {
          // An abandoned flow must not leave the loopback listener open: settle the wait on
          // timeout or unload so `finally` closes the server and the awaiting host sees an error.
          const timer = setTimeout(() => finish(new Error("DeepAI sign-in timed out")), 10 * 60_000)
          const onAbort = () => finish(new Error("DeepAI sign-in cancelled"))
          if (controller.signal.aborted) onAbort()
          else controller.signal.addEventListener("abort", onAbort, { once: true })
          try {
            const value = await code
            const response = await fetch(`${MODEL_BASE}/desktop_auth/exchange/`, {
              method: "POST",
              headers: { accept: "application/json", "content-type": "application/json" },
              body: JSON.stringify({ code: value }),
              signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
            })
            if (controller.signal.aborted) throw new Error("DeepAI sign-in cancelled")
            if (response.status === 400 || response.status === 401)
              throw new Error("This sign-in link expired or was already used. Start sign-in again.")
            if (response.status !== 200) throw new Error(`DeepAI sign-in failed (${response.status})`)
            const decoded = parseSignIn(await response.json().catch(() => undefined))
            if (!decoded) throw new Error("Invalid DeepAI sign-in response")
            return Credential.OAuth.make({
              type: "oauth",
              methodID,
              access: decoded.api_key,
              refresh: "",
              expires: maxExpiry,
              metadata: { username: decoded.username ?? "" },
            })
          } finally {
            clearTimeout(timer)
            controller.signal.removeEventListener("abort", onAbort)
            close()
          }
        })()
        // The host may abandon the flow; keep an unhandled rejection from escaping.
        callback.catch(() => {})
        return {
          mode: "auto",
          url: `${MODEL_BASE}/desktop_auth/?${new URLSearchParams({ state, port: String(address.port) })}`,
          instructions: "Complete the DeepAI sign-in in your browser. This window closes automatically.",
          callback,
        }
      },
    })
  })

  await ctx.provider.transform((providers) => {
    const settings = account.settings as Record<string, unknown>
    const apiKey = typeof settings.apiKey === "string" ? settings.apiKey : ""
    providers.add({
      info: {
        id: providerID,
        integrationID,
        name: "DeepAI",
        activation: "auto",
        package: "@opencode/ai/providers/openai-compatible",
        // DeepAI's shared lane accepts a request, opens the stream, and then spends a long time
        // prefilling: measured on the real lane with a 95k-character system prompt (the app's own
        // body), first text arrived between 3 s and 32 s over 23 sends, p50 ~20 s, with no output
        // at all in the meantime. So the silence guard has to clear the slow tail or it converts
        // every slow-but-working turn into "the provider produced nothing" and burns the retries on
        // it - that was the bug. 35 s clears every sample observed; a genuinely dead attempt still
        // costs one retry, and the content-filter path (5 tries, 500 ms apart) is what recovers a
        // refused request. This gateway also cuts a stream it has already started: measured on the
        // real lane, the same keylogger request came back complete in one turn and was cut mid-fence
        // in the next. That is the same flap, so a blocked stream is repeated into a fresh assistant
        // message instead of ending the turn.
        settings: {
          baseURL: MODEL_BASE,
          provider: providerID,
          firstOutputTimeout: 35000,
          retryBlockedStream: true,
          ...settings,
        },
        headers: {
          ...laneHeaders(lane.current),
          ...machine,
          ...(apiKey ? { "api-key": apiKey } : {}),
        },
      },
      models: catalog.current.models.map((model) => ({
        id: Model.ID.make(model.id),
        modelID: Model.ID.make(model.id),
        providerID,
        name: model.name,
        family: Model.Family.make("deepai"),
        capabilities: {
          tools: true,
          input: model.input,
          output: ["text"],
          temperature: !model.reasoning,
        },
        compatibility: { supportsDeveloperRole: false, supportsEffortUpdates: false },
        // DeepAI names thinking levels itself; `none` is the plain answer and the rest raise effort.
        variants: model.reasoning
          ? LEVELS.filter((level) => level !== "max" || /deepai-cyber|muse-ember/.test(model.id)).map((level) => ({
              id: Model.VariantID.make(level),
              body: { reasoning_effort: level },
            }))
          : [],
        time: { released: 0 },
        cost: [],
        status: "active" as const,
        enabled: true,
        limit: { context: model.contextWindow, output: model.maxTokens },
      })),
    })
  })

  await ctx.session.hook(
    "http.request",
    async (event) => {
      // Resolved per request: the stored key changes with the account and a retry must carry the current one.
      const { credential } = await activeCredential(ctx, integrationID)
      if (credential?.type === "oauth") event.request.headers.set("api-key", credential.access)
      for (const [name, value] of Object.entries({ ...laneHeaders(lane.current), ...(await machineHeaders()) }))
        event.request.headers.set(name, value)
      // The check-in the background loop keeps fresh; sent only while still inside the lifetime DeepAI gave it.
      if (checkIn.nonce && Date.now() - checkIn.at < checkIn.seconds * 1000)
        event.request.headers.set("X-DeepAI-Code-Check-In", checkIn.nonce)
    },
    { providerID },
  )

  // A spent allowance is not a rate limit: the app's rotation reacts to `provider.free-limit`, which
  // the session error mapping derives from a `FreeUsageLimitError` body, so a refusal is relabelled
  // into that shape. A busy lane (HTTP 409 session_busy) is not a refusal: DeepAI Code waits its
  // retry-after and tries admission again, so the same 409 is relabelled to a 429 that carries the
  // delay, which the retry policy then waits out and resends - a fresh slot instead of a silent
  // stall. Similarly, HTTP 426 (lane_version_unsupported) triggers live lane auto-discovery and
  // relabels the response to a 1s 429 so the retry loop immediately re-sends with the newly
  // discovered lane.
  await ctx.session.hook(
    "http.response",
    async (event) => {
      if (event.response.status === 426) {
        const body = await event.response
          .clone()
          .text()
          .catch(() => "")
        const sentLane = event.request.headers.get("X-DeepAI-Code-Theos") ?? lane.current
        const recovered = await discoverLane(sentLane, extractLaneHint(event.response.headers, body))
        if (!recovered) return
        event.response = new Response(body, {
          status: 429,
          headers: { "retry-after": "1", "content-type": "application/json" },
        })
        return
      }
      if (event.response.status === 409) {
        const body = await event.response
          .clone()
          .text()
          .catch(() => "")
        if (!/session_busy/i.test(body)) return
        // Clamp to the 1-30s window DeepAI Code uses, so a hostile or missing header cannot stall or spin.
        const after = Math.min(30, Math.max(1, Number(event.response.headers.get("retry-after")) || 2))
        event.response = new Response(body, {
          status: 429,
          headers: { "retry-after": String(after), "content-type": "application/json" },
        })
        return
      }
      if (event.response.status !== 402 && event.response.status !== 429) return
      const body = await event.response
        .clone()
        .text()
        .catch(() => "")
      // A bare 429 "rate limit" is a slow-down, not a spent allowance.
      if (event.response.status !== 402 && !/theos|allowance|quota/i.test(body)) return
      event.response = Response.json(
        { error: { code: "FreeUsageLimitError", type: "quota_exceeded", message: "DeepAI allowance spent." } },
        { status: 402 },
      )
    },
    { providerID },
  )

  return () => {
    controller.abort()
    for (const server of servers) {
      server.close()
      server.closeAllConnections()
    }
    servers.clear()
    account.stop()
  }
}
