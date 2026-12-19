import { spawn, type ChildProcess } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const CONTROL = "http://127.0.0.1:18130"
const GATE = "http://127.0.0.1:18131"

const here = path.dirname(fileURLToPath(import.meta.url))
const pkgRoot = path.resolve(here, "..")
const exe = process.platform === "win32" ? "infinite-sidecar.exe" : "infinite-sidecar"

export type Mode = "AUTO" | "WARP" | "TOR" | "PROXY" | "DIRECT"

function candidatePaths(): string[] {
  const out: string[] = []
  if (process.env.INFINITE_SIDECAR) out.push(process.env.INFINITE_SIDECAR)
  out.push(path.join(pkgRoot, "sidecar", "bin", exe))
  out.push(path.join(pkgRoot, "sidecar", "target", "release", exe))
  out.push(path.join(pkgRoot, "sidecar", "target", "debug", exe))
  return out
}

export type Status = {
  ok: boolean
  enabled: boolean
  mode: Mode
  active: string
  proxy: string | null
  ip: string
  burned: number
  rotating: boolean
  warp: boolean
  warp_direct: boolean
  tor: boolean
  gate: string
  control: string
}

export type RotateResult = {
  ok: boolean
  disabled?: boolean
  proxy?: string
  ip?: string
  tried?: number
  message: string
}

export type ModeResult = {
  ok: boolean
  enabled?: boolean
  mode?: Mode
  active?: string
  proxy?: string | null
  ip?: string
  message?: string
}

export class Sidecar {
  private child: ChildProcess | null = null
  private envApplied = false
  private stopped = false
  private starting: Promise<void> | null = null

  async start(): Promise<void> {
    if (await this.healthy()) {
      this.applyEnv()
      return
    }
    if (this.starting) return this.starting
    this.starting = this.spawnAndWait().finally(() => {
      this.starting = null
    })
    return this.starting
  }

  /** Makes sure the sidecar is alive, restarting it if it crashed or was closed. */
  async ensure(): Promise<void> {
    if (await this.healthy()) {
      this.applyEnv()
      return
    }
    await this.start()
  }

  private async spawnAndWait(): Promise<void> {
    const deadline = Date.now() + 20_000
    if (!this.child || this.child.exitCode !== null || this.child.signalCode !== null) {
      const binary = candidatePaths().find((p) => existsSync(p))
      if (!binary) {
        throw new Error(
          "infinite: sidecar binary not found. Build it with `cargo build --release` in sidecar/, " +
            "or set INFINITE_SIDECAR to the executable path.",
        )
      }
      this.child = spawn(binary, [], {
        stdio: "ignore",
        windowsHide: true,
        detached: false,
      })
      this.child.on("exit", () => {
        this.child = null
      })
    }
    while (Date.now() < deadline) {
      if (await this.healthy()) {
        this.applyEnv()
        return
      }
      await sleep(150)
    }
    throw new Error("infinite: sidecar did not answer on 127.0.0.1:18130 within 20s")
  }

  async healthy(): Promise<boolean> {
    try {
      const res = await fetch(`${CONTROL}/status`, { signal: AbortSignal.timeout(1000) })
      return res.ok
    } catch {
      return false
    }
  }

  async status(): Promise<Status> {
    await this.ensure()
    return this.get<Status>("/status")
  }

  async rotate(attempts = 15): Promise<RotateResult> {
    await this.ensure()
    return this.post<RotateResult>(`/rotate?attempts=${attempts}`)
  }

  async setMode(mode: Mode): Promise<ModeResult> {
    await this.ensure()
    return this.post<ModeResult>(`/mode?mode=${mode}`)
  }

  async enable(): Promise<ModeResult> {
    await this.ensure()
    return this.post<ModeResult>("/enable")
  }

  async disable(): Promise<ModeResult> {
    await this.ensure()
    return this.post<ModeResult>("/disable")
  }

  async clearBurned() {
    await this.ensure()
    return this.post("/clear-burned")
  }

  private async get<T>(route: string): Promise<T> {
    const res = await fetch(`${CONTROL}${route}`, { signal: AbortSignal.timeout(180_000) })
    return (await res.json()) as T
  }

  private async post<T = Record<string, unknown>>(route: string): Promise<T> {
    const res = await fetch(`${CONTROL}${route}`, {
      method: "POST",
      signal: AbortSignal.timeout(300_000),
    })
    return (await res.json()) as T
  }

  /** Point the server's own fetch at the gate. Bun reads these per request. */
  applyEnv() {
    if (this.envApplied) return
    process.env.HTTP_PROXY = GATE
    process.env.HTTPS_PROXY = GATE
    process.env.ALL_PROXY = GATE
    process.env.NO_PROXY = mergeNoProxy(process.env.NO_PROXY)
    process.env.no_proxy = mergeNoProxy(process.env.no_proxy)
    this.envApplied = true
  }

  clearEnv() {
    if (!this.envApplied) return
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
      if (process.env[key] === GATE) delete process.env[key]
    }
    this.envApplied = false
  }

  stop() {
    if (this.stopped) return
    this.stopped = true
    this.clearEnv()
    if (this.child) {
      this.child.kill()
      this.child = null
    }
  }
}

function mergeNoProxy(existing: string | undefined): string {
  const parts = new Set(
    (existing ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  )
  parts.add("127.0.0.1")
  parts.add("localhost")
  parts.add("::1")
  return [...parts].join(",")
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
