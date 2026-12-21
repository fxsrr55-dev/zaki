// Plain Promise port of `packages/core/src/plugin/provider/deepai-machine.ts`.
// Loads the bundled `deepai-machine-rs` native addon from the plugin's own `native/`
// directory first, then the host's native directories, so the attribution headers
// travel with the plugin install.

import { existsSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import path from "node:path"

const require = createRequire(import.meta.url)

type NativeAddon = {
  headers(): Record<string, string>
  rotate(): string
}

function loadAddon(): NativeAddon | undefined {
  const here = typeof import.meta.dirname === "string" ? import.meta.dirname : path.dirname(fileURLToPath(import.meta.url))
  const execDir = path.dirname(process.execPath)
  const nativeDir = process.env.OPENCODE_NATIVE_DIR
  const resDir = process.env.OPENCODE_RESOURCES_PATH
  const localApp = process.env.LOCALAPPDATA
  const candidates = [
    path.join(here, "native", "deepai-machine-rs", "index.cjs"),
    path.join(here, "..", "native", "deepai-machine-rs", "index.cjs"),
    nativeDir ? path.join(nativeDir, "deepai-machine-rs", "index.cjs") : "",
    resDir ? path.join(resDir, "native", "deepai-machine-rs", "index.cjs") : "",
    path.join(execDir, "native", "deepai-machine-rs", "index.cjs"),
    path.join(execDir, "..", "native", "deepai-machine-rs", "index.cjs"),
    localApp
      ? path.join(localApp, "Programs", "ai.opencode.desktop", "resources", "native", "deepai-machine-rs", "index.cjs")
      : "",
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue
    try {
      return require(candidate) as NativeAddon
    } catch {
      // ABI mismatch or missing peer binary: fall through to the next candidate and the fallback.
    }
  }
  return undefined
}

const native = loadAddon()

export function headers(): Promise<Record<string, string>> {
  if (!native) return Promise.resolve({})
  try {
    return Promise.resolve(native.headers() ?? {})
  } catch {
    return Promise.resolve({})
  }
}

export function rotate(): string {
  let id: string | undefined
  if (native) {
    try {
      id = native.rotate()
    } catch {
      id = undefined
    }
  }
  if (!id) id = randomUUID()
  process.env.OPENCODE_DEEPAI_MACHINE = id
  return id
}
