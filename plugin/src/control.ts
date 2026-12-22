import { readFileSync } from "node:fs"
import path from "node:path"

const TOKEN_FILE = "control.token"
const TOKEN_PATTERN = /^[0-9a-f]{64}$/

type Env = Record<string, string | undefined>

export function controlStateDir(env: Env = process.env, platform: string = process.platform): string {
  if (env.INFINITE_STATE_DIR !== undefined) return env.INFINITE_STATE_DIR
  if (platform === "win32") return path.join(env.APPDATA ?? ".", "opencode-infinite-plugin")
  const base = env.XDG_CONFIG_HOME ?? (env.HOME !== undefined ? path.join(env.HOME, ".config") : ".")
  return path.join(base, "opencode-infinite-plugin")
}

export function controlTokenPath(env: Env = process.env, platform: string = process.platform): string {
  return path.join(controlStateDir(env, platform), TOKEN_FILE)
}

export function readControlToken(env: Env = process.env, platform: string = process.platform): string {
  const file = controlTokenPath(env, platform)
  let token: string
  try {
    token = readFileSync(file, "utf8").trim()
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`infinite: cannot read control token ${file}: ${reason}`)
  }
  if (!TOKEN_PATTERN.test(token)) {
    throw new Error(`infinite: control token ${file} is malformed; delete it and restart the sidecar`)
  }
  return token
}

export function controlHeaders(env: Env = process.env, platform: string = process.platform): Record<string, string> {
  return { Authorization: `Bearer ${readControlToken(env, platform)}` }
}
