import { execFile } from "node:child_process"
import { promisify } from "node:util"

const exec = promisify(execFile)
const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" ? v as Record<string, unknown> : {}

export function classify(raw: unknown, now = Date.now()) {
  const e = record(raw)
  const data = { ...e, ...record(e.data) }
  const status = Number(data.statusCode ?? data.status)
  const tag = String(data.type ?? "") + " " + String(data.code ?? "")
  const kind = status === 401 || status === 403 || /auth|permission/i.test(tag) ? "Authentication"
    : status === 429 || /free-limit|rate.limit|quota/i.test(tag) ? "Quota"
    : status >= 500 ? "Provider"
    : /network|connection|ENETUNREACH|ECONNRESET|EHOSTUNREACH|ENOTFOUND/i.test(tag) ? "Network"
    : "Other"
  const headers = record(data.responseHeaders ?? data.headers)
  const value = Object.entries(headers).find(([k]) => k.toLowerCase() === "retry-after")?.[1]
  const rawTime = String(value ?? "").trim()
  const delay = /^\d+$/.test(rawTime) ? Number(rawTime) * 1000
    : /GMT$/i.test(rawTime) ? Date.parse(rawTime) - now : Number(data.retryAfterMs)
  return { kind, delay: Number.isSafeInteger(delay) && delay > 0 && delay <= 86_400_000 ? Math.max(delay, 1000) : 0 }
}

// Only restore a previously observed active VPN. Never switch profiles.
export function vpnMonitor(uuid = process.env.INFINITE_VPN_UUID, run = async (args: string[]) =>
  (await exec("nmcli", args, { timeout: 15000 })).stdout) {
  let armed = false
  let pending: Promise<string> | undefined
  let next = 0
  let state = "Not configured"
  async function check(repair: boolean) {
    if (!uuid || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(uuid)) return state
    const list = await run(["-t", "-f", "UUID,TYPE", "connection", "show", "--active"])
    if (list.split(/\r?\n/).some(line => [uuid + ":vpn", uuid + ":wireguard"].includes(line))) {
      armed = true
      return "Connected"
    }
    if (!repair || !armed || Date.now() < next) return "Disconnected"
    next = Date.now() + 60000
    armed = false
    await run(["--wait", "10", "connection", "up", "uuid", uuid])
    return "Reconnect requested"
  }
  const monitor = {
    status: () => state,
    check(repair = false): Promise<string> {
      if (pending && repair) return pending.then(() => monitor.check(true))
      if (!pending) pending = check(repair).catch(() => "Check VPN manually")
        .then(value => state = value).finally(() => { pending = undefined })
      return pending
    },
  }
  return monitor
}

export function recoveryPlan() {
  const scheduled = new Map<string, ReturnType<typeof setTimeout>>()
  const tried = new Map<string, number>()
  let detail = "Ready"
  function cancel(id: string) {
    clearTimeout(scheduled.get(id))
    scheduled.delete(id)
  }
  return {
    status: () => detail,
    cancel,
    clear() { for (const id of scheduled.keys()) cancel(id) },
    note(text: string) { detail = text },
    reserve(id: string, delay: number, resume?: () => Promise<void>) {
      const now = Date.now()
      for (const [key, until] of tried) if (until <= now) tried.delete(key)
      if (!delay || tried.has(id) || scheduled.has(id)) return false
      tried.set(id, now + delay + 300000)
      detail = "Quota · retry after " + new Date(now + delay).toISOString().slice(11, 19) + " UTC"
      if (resume) scheduled.set(id, setTimeout(() => {
        scheduled.delete(id)
        void resume().catch(() => { detail = "Resume failed · check session" })
      }, delay))
      return true
    },
  }
}
