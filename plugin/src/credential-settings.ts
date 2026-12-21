// Plain Promise port of `packages/core/src/plugin/provider/credential-settings.ts`.
// Derives provider settings from the integration's active credential and re-derives
// them whenever that integration's active credential switches.

import type { Plugin } from "@opencode/plugin"
import type { ConnectionInfo } from "@opencode/client"
import { Credential } from "@opencode/plugin"

type Ctx = Pick<Plugin.Context, "integration" | "event" | "provider">

export type Accounts = {
  readonly connection: ConnectionInfo | undefined
  readonly credential: Credential.Value | undefined
}

/** Resolves the integration's active connection to its credential, or undefined when it cannot be resolved. */
export async function activeCredential(ctx: Pick<Plugin.Context, "integration">, integrationID: string): Promise<Accounts> {
  const connection = await ctx.integration.connection.active(integrationID)
  const credential = connection
    ? await ctx.integration.connection.resolve(connection).catch(() => undefined)
    : undefined
  return { connection, credential }
}

export type CredentialSettings<T extends Record<string, unknown>> = {
  settings: T
  stop: () => void
}

/**
 * Tracks provider settings a plugin derives from the active connection's stored credential,
 * such as login form answers kept as credential metadata. The model resolver does not pass
 * credential metadata to packages, so a plugin that needs it applies these settings in its
 * provider transform. Switching this integration's active credential reloads providers when
 * the derived settings change.
 */
export async function credentialSettings<T extends Record<string, unknown>>(
  ctx: Ctx,
  integrationID: string,
  select: (value: Credential.Value) => T,
  signal?: AbortSignal,
): Promise<CredentialSettings<T>> {
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  if (signal) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener("abort", onAbort, { once: true })
  }

  const load = async (): Promise<T> => {
    const { credential } = await activeCredential(ctx, integrationID)
    return credential ? select(credential) : ({} as T)
  }

  const handle: CredentialSettings<T> = {
    settings: controller.signal.aborted ? ({} as T) : await load(),
    stop: () => {
      signal?.removeEventListener("abort", onAbort)
      controller.abort()
    },
  }

  void (async () => {
    if (controller.signal.aborted) return
    try {
      for await (const raw of ctx.event.subscribe({ types: ["credential.switched"], signal: controller.signal })) {
        if (controller.signal.aborted) break
        const event = raw as { data?: { integrationID?: string } }
        if (event.data?.integrationID !== integrationID) continue
        const next = await load()
        if (controller.signal.aborted) break
        if (JSON.stringify(next) === JSON.stringify(handle.settings)) continue
        handle.settings = next
        await ctx.provider.reload().catch(() => {})
      }
    } catch {
      // aborted on unload
    }
  })()

  return handle
}

/** Picks the string metadata entries a provider package accepts as settings. */
export function metadataSettings(
  metadata: Readonly<Record<string, unknown>> | undefined,
  keys: readonly string[],
): Record<string, string> {
  return Object.fromEntries(
    keys.flatMap((key) =>
      typeof metadata?.[key] === "string" && metadata[key] !== "" ? [[key, metadata[key] as string]] : [],
    ),
  )
}
