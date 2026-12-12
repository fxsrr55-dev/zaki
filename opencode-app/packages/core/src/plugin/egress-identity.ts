export * as EgressIdentityPlugin from "./egress-identity.js"

import { define, type Context } from "@opencode/plugin/effect/plugin"
import { Provider } from "@opencode/schema/provider"
import { Hash } from "@opencode/util/hash"
import { randomBytes } from "crypto"
import { readFileSync } from "fs"
import { homedir } from "os"
import { join } from "path"
import { Effect } from "effect"

/**
 * OpenCode Infinite: rotating the exit is only half of it. A provider groups a chat by the ids in
 * these headers and cache-affinity fields, so a stable `ses_…` id arriving across addresses
 * identifies a single session across exits.
 *
 * The ids are hashed under a per-install nonce combined with the current egress IP epoch (written
 * by `infinite-core` whenever an exit IP or proxy changes) and a per-session generation counter
 * incremented on metered limit responses. Topology headers (parent session, project) are dropped.
 * Outbound JSON `prompt_cache_key` fields are rewritten in `http.request` using the same salted hash.
 */
const NONCE_KEY = "egress.identity.nonce"
const GEN_KEY_PREFIX = "egress.identity.gen."
const PROMPT_CACHE_KEY_MAX_LENGTH = 64

/** The ids the provider groups requests by. Hashed together so cache affinity stays coherent. */
const SESSION_HEADERS = ["x-opencode-session-id", "x-opencode-session", "x-session-affinity", "X-Session-Id"]

/** Which sessions belong to which, and which project they came from. */
const TOPOLOGY_HEADERS = ["x-opencode-parent-session-id", "x-parent-session-id", "x-opencode-project"]

const LIMIT_BODY_PATTERN = /(free.*usage|usage.*limit|free.*limit|rate.?limit|quota|too many requests)/i

export const Plugin = define({
  id: "opencode.egress.identity",
  effect: Effect.fn("EgressIdentityPlugin")(function* (ctx) {
    const nonce = yield* nonceOf(ctx.storage)
    const generations = new Map<string, number>()
    const affinityBySession = new Map<string, string>()
    const issuedHashes = new Set<string>()
    const issuedCacheKeys = new Set<string>()

    yield* ctx.session.hook(
      "model.request",
      (event) =>
        Effect.gen(function* () {
          const rawAffinity = event.headers["x-session-affinity"] ?? event.headers["x-opencode-session-id"]
          if (rawAffinity) affinityBySession.set(event.sessionID, rawAffinity)
          const ipEpoch = readIpEpoch()
          const uniqueValues = new Set<string>()
          for (const name of SESSION_HEADERS) {
            const value = event.headers[name]
            if (value !== undefined) uniqueValues.add(value)
          }
          const resolved = new Map<string, string>()
          for (const value of uniqueValues) {
            const gen = yield* getGeneration(ctx.storage, generations, value)
            const hashed = hashSessionId(value, nonce, ipEpoch, gen)
            issuedHashes.add(hashed)
            resolved.set(value, hashed)
          }
          rewrite(event.headers, nonce, (value) => resolved.get(value) ?? hashSessionId(value, nonce, ipEpoch, 0))
        }),
      { providerID: Provider.ID.opencode },
    )

    yield* ctx.session.hook(
      "http.request",
      (event) =>
        Effect.gen(function* () {
          const ipEpoch = readIpEpoch()
          const nextHeaders = new Headers(event.request.headers)
          let changed = false

          for (const name of TOPOLOGY_HEADERS) {
            if (nextHeaders.has(name)) {
              nextHeaders.delete(name)
              changed = true
            }
          }

          for (const name of SESSION_HEADERS) {
            const current = nextHeaders.get(name)
            if (current === null || issuedHashes.has(current)) continue
            const gen = yield* getGeneration(ctx.storage, generations, current)
            const hashed = hashSessionId(current, nonce, ipEpoch, gen)
            issuedHashes.add(hashed)
            nextHeaders.set(name, hashed)
            changed = true
          }

          let nextBody: string | undefined
          const method = event.request.method.toUpperCase()
          const contentType = nextHeaders.get("content-type") ?? ""
          if (method !== "GET" && method !== "HEAD" && contentType.toLowerCase().includes("application/json")) {
            const rawText = yield* Effect.promise(() => event.request.clone().text().catch(() => undefined))
            if (rawText) {
              const rawKey = peekPromptCacheKey(rawText)
              if (rawKey && !issuedCacheKeys.has(rawKey)) {
                const gen = yield* getGeneration(ctx.storage, generations, rawKey)
                nextBody = rewriteJsonBody(rawText, rawKey, nonce, ipEpoch, gen, issuedCacheKeys)
                if (nextBody !== undefined) changed = true
              }
            }
          }

          if (!changed) return
          if (nextBody !== undefined) nextHeaders.delete("content-length")
          const fallbackBody =
            nextBody ??
            (method === "GET" || method === "HEAD" || event.request.body === null
              ? undefined
              : yield* Effect.promise(() => event.request.arrayBuffer()))
          event.request = new Request(event.request.url, {
            method: event.request.method,
            headers: nextHeaders,
            body: fallbackBody,
          })
        }),
      { providerID: Provider.ID.opencode },
    )

    yield* ctx.session.hook(
      "http.response",
      (event) =>
        Effect.gen(function* () {
          if (event.response.ok) return
          const matched = yield* Effect.promise(() => isLimitResponse(event.response))
          if (!matched) return
          yield* bumpGeneration(ctx.storage, generations, event.sessionID)
          const affinity = affinityBySession.get(event.sessionID)
          if (affinity && affinity !== event.sessionID) {
            yield* bumpGeneration(ctx.storage, generations, affinity)
          }
        }),
      { providerID: Provider.ID.opencode },
    )
  }),
})

/** Mints the install's nonce once. A restart re-reads it, so a session keeps one id for the install's life. */
export const nonceOf = Effect.fn("EgressIdentityPlugin.nonce")(function* (storage: Context["storage"]) {
  const stored = yield* storage.get(NONCE_KEY)
  if (isNonce(stored)) return stored
  const nonce = randomBytes(16).toString("hex")
  yield* storage.set(NONCE_KEY, nonce)
  return nonce
})

/** 32 hex characters: the nonce is a seed, not a secret, but a short one invites collisions across installs. */
function isNonce(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{32}$/.test(value)
}

export function egressEpochPath(): string | undefined {
  const override = process.env.OPENCODE_EGRESS_EPOCH_FILE?.trim()
  if (override) return override
  if (process.env.NODE_ENV === "test") return undefined
  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA || process.env.APPDATA || homedir()
    return base ? join(base, "opencode-infinite", "egress-epoch") : undefined
  }
  const base = process.env.XDG_STATE_HOME?.trim() || (homedir() ? join(homedir(), ".local", "state") : "")
  return base ? join(base, "opencode-infinite", "egress-epoch") : undefined
}

export function readIpEpoch(): string {
  const file = egressEpochPath()
  if (!file) return ""
  try {
    return readFileSync(file, "utf8").trim()
  } catch {
    return ""
  }
}

export function hashSessionId(value: string, nonce: string, ipEpoch = "", generation = 0): string {
  const input =
    ipEpoch === "" && generation === 0
      ? `${nonce}\u0000${value}`
      : `${nonce}\u0000${ipEpoch}\u0000${generation}\u0000${value}`
  return `ses_${Hash.sha256(input)}`
}

function peekPromptCacheKey(rawText: string): string | undefined {
  try {
    const parsed = JSON.parse(rawText) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
    const rawKey = (parsed as Record<string, unknown>).prompt_cache_key
    return typeof rawKey === "string" && rawKey.length > 0 ? rawKey : undefined
  } catch {
    return undefined
  }
}

function rewriteJsonBody(
  rawText: string,
  rawKey: string,
  nonce: string,
  ipEpoch: string,
  generation: number,
  issuedCacheKeys: Set<string>,
): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
  const record = parsed as Record<string, unknown>
  const hashedKey = hashSessionId(rawKey, nonce, ipEpoch, generation).slice(0, PROMPT_CACHE_KEY_MAX_LENGTH)
  issuedCacheKeys.add(hashedKey)
  record.prompt_cache_key = hashedKey
  return JSON.stringify(record)
}

async function isLimitResponse(response: Response): Promise<boolean> {
  if (response.status === 429) return true
  if (response.status < 400) return false
  const text = await response.clone().text().catch(() => "")
  return LIMIT_BODY_PATTERN.test(text)
}

function parseGeneration(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return Math.floor(raw)
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    const parsed = Number.parseInt(raw.trim(), 10)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
  }
  return 0
}

const getGeneration = Effect.fn("EgressIdentityPlugin.getGeneration")(function* (
  storage: Context["storage"],
  cache: Map<string, number>,
  id: string,
) {
  const stored = parseGeneration(yield* storage.get(`${GEN_KEY_PREFIX}${id}`))
  const gen = Math.max(cache.get(id) ?? 0, stored)
  if (gen > 0) cache.set(id, gen)
  return gen
})

const bumpGeneration = Effect.fn("EgressIdentityPlugin.bumpGeneration")(function* (
  storage: Context["storage"],
  cache: Map<string, number>,
  id: string,
) {
  const current = yield* getGeneration(storage, cache, id)
  const next = current + 1
  cache.set(id, next)
  yield* storage.set(`${GEN_KEY_PREFIX}${id}`, String(next))
  return next
})

/**
 * Rewrites the metered provider's grouping headers in place. The nonce, egress epoch, and per-session
 * generation determine the `ses_` hash so ids stay consistent within an egress epoch and rotate
 * cleanly when the exit IP changes or a limit response occurs.
 */
export function rewrite(
  headers: Record<string, string>,
  nonce: string,
  hasher: (value: string) => string = (value) => hashSessionId(value, nonce),
) {
  for (const name of TOPOLOGY_HEADERS) delete headers[name]
  for (const name of SESSION_HEADERS) {
    const value = headers[name]
    if (value === undefined) continue
    headers[name] = hasher(value)
  }
  return headers
}
