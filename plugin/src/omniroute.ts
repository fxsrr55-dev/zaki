// Plain Promise port of `packages/core/src/plugin/provider/omniroute.ts`.
// The user's own OmniRoute (or any OpenAI-compatible gateway): connecting asks for its
// API address and key, and the models are whatever that server lists at `<address>/models`.

import type { Plugin } from "@opencode/plugin"
import { Integration, Model, Provider } from "@opencode/plugin"
import { credentialSettings } from "./credential-settings"

const providerID = Provider.ID.make("omniroute")
const integrationID = Integration.ID.make("omniroute")
const catalogKey = "omniroute-model-catalog"
// shortcut: gateways rarely report limits, so a listed model without one gets these; set them per model in config if they matter.
const DEFAULT_CONTEXT = 128_000
const DEFAULT_OUTPUT = 16_384

type CatalogModel = { id: string; context: number }
type Catalog = { baseURL: string; models: CatalogModel[] }

type StorageLike = {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}

/** The address as typed, without trailing slashes; anything that is not http(s) counts as none. */
export function baseURLOf(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim().replace(/\/+$/, "")
  return /^https?:\/\/[^\s/]+/i.test(trimmed) ? trimmed : undefined
}

function parseCatalog(value: unknown): Catalog | undefined {
  if (!value || typeof value !== "object") return undefined
  const raw = value as { baseURL?: unknown; models?: unknown }
  if (typeof raw.baseURL !== "string" || !Array.isArray(raw.models)) return undefined
  const models: CatalogModel[] = []
  for (const item of raw.models) {
    if (!item || typeof item !== "object") return undefined
    const model = item as { id?: unknown; context?: unknown }
    if (typeof model.id !== "string" || typeof model.context !== "number") return undefined
    if (!Number.isInteger(model.context)) return undefined
    models.push({ id: model.id, context: model.context })
  }
  return { baseURL: raw.baseURL, models }
}

function parseListing(value: unknown): { id: string; context?: number }[] | undefined {
  if (!value || typeof value !== "object") return undefined
  const data = (value as { data?: unknown }).data
  if (!Array.isArray(data)) return undefined
  const out: { id: string; context?: number }[] = []
  for (const item of data) {
    if (!item || typeof item !== "object") return undefined
    const entry = item as { id?: unknown; context_length?: unknown }
    if (typeof entry.id !== "string") return undefined
    if (entry.context_length === undefined) {
      out.push({ id: entry.id })
      continue
    }
    if (typeof entry.context_length !== "number" || !Number.isFinite(entry.context_length)) return undefined
    out.push({ id: entry.id, context: entry.context_length })
  }
  return out
}

function sameCatalog(a: Catalog, b: Catalog): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

export async function setupOmniRoute(
  ctx: Pick<Plugin.Context, "storage" | "provider" | "integration" | "event">,
  signal?: AbortSignal,
): Promise<() => void> {
  const storage = ctx.storage as unknown as StorageLike
  const catalog: { current: Catalog } = {
    current: parseCatalog(await storage.get(catalogKey).catch(() => undefined)) ?? { baseURL: "", models: [] },
  }
  // The key method's form answer (the address) is stored as credential metadata beside the key.
  const account = await credentialSettings(
    ctx,
    integrationID,
    (value) => {
      if (value.type !== "key") return {}
      const baseURL = baseURLOf(value.metadata?.baseURL)
      return { apiKey: value.key, ...(baseURL ? { baseURL } : {}) }
    },
    signal,
  )

  const controller = new AbortController()
  const onAbort = () => controller.abort()
  if (signal) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener("abort", onAbort, { once: true })
  }

  const refreshOnce = async (): Promise<void> => {
    if (controller.signal.aborted) return
    const connection = await ctx.integration.connection.active(integrationID)
    if (controller.signal.aborted) return
    const credential = connection
      ? await ctx.integration.connection.resolve(connection).catch(() => undefined)
      : undefined
    if (controller.signal.aborted) return
    const baseURL = credential?.type === "key" ? baseURLOf(credential.metadata?.baseURL) : undefined
    if (credential?.type !== "key" || !baseURL) return
    const headers: Record<string, string> = { accept: "application/json" }
    if (credential.key) headers["Authorization"] = `Bearer ${credential.key}`
    const response = await fetch(`${baseURL}/models`, {
      headers,
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
    })
    if (controller.signal.aborted) {
      await response.body?.cancel().catch(() => {})
      return
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {})
      return
    }
    const listing = parseListing(await response.json().catch(() => undefined))
    if (!listing || controller.signal.aborted) return
    const next: Catalog = {
      baseURL,
      models: listing
        .filter((item) => /^[^\s]{1,200}$/.test(item.id))
        .map((item) => ({ id: item.id, context: Math.round(item.context ?? DEFAULT_CONTEXT) })),
    }
    if (next.models.length === 0 || sameCatalog(next, catalog.current)) return
    catalog.current = next
    await storage.set(catalogKey, next).catch(() => {})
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
          await refreshOnce().catch((error) => {
            console.warn("[infinite] OmniRoute model list failed", error)
          })
        } while (refreshPending && !controller.signal.aborted)
      } finally {
        refreshInFlight = null
      }
    })()
    return refreshInFlight
  }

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
  void safeRefresh()

  await ctx.integration.transform((integrations) => {
    if (!integrations.get(integrationID))
      integrations.update(integrationID, (integration) => {
        integration.name = "OmniRoute"
      })
    integrations.method.update({
      integrationID,
      method: {
        type: "key",
        label: "API key",
        form: [
          {
            type: "string" as const,
            key: "baseURL",
            title: "Enter your OmniRoute API address",
            placeholder: "e.g. https://omniroute.example.com/v1",
            required: true,
          },
        ],
      },
    })
  })

  await ctx.provider.transform((providers) => {
    const settings = account.settings as Record<string, unknown>
    const baseURL =
      (typeof settings.baseURL === "string" ? baseURLOf(settings.baseURL) : undefined) ||
      (catalog.current.baseURL ? catalog.current.baseURL : undefined)
    providers.add({
      info: {
        id: providerID,
        integrationID,
        name: "OmniRoute",
        activation: "auto",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { provider: providerID, ...(baseURL ? { baseURL } : {}), ...settings },
      },
      models: catalog.current.models.map((model) => ({
        id: Model.ID.make(model.id),
        modelID: Model.ID.make(model.id),
        providerID,
        name: model.id,
        family: Model.Family.make("omniroute"),
        capabilities: { tools: true, input: ["text"], output: ["text"], temperature: true },
        compatibility: { supportsDeveloperRole: false, supportsEffortUpdates: false },
        variants: [],
        time: { released: 0 },
        cost: [],
        status: "active" as const,
        enabled: true,
        limit: { context: model.context, output: DEFAULT_OUTPUT },
      })),
    })
  })

  return () => {
    signal?.removeEventListener("abort", onAbort)
    controller.abort()
    account.stop()
  }
}
