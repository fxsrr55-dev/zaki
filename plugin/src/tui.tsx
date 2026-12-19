import { Plugin } from "@opencode/plugin/tui"
import { createSignal, onCleanup } from "solid-js"

const CONTROL = "http://127.0.0.1:18130"

type Status = {
  ok: boolean
  mode: string
  active: string
  ip: string
  proxy: string | null
  rotating: boolean
  burned: number
  warp: boolean
  warp_direct: boolean
  tor: boolean
}

async function fetchStatus(): Promise<Status | null> {
  try {
    const res = await fetch(`${CONTROL}/status`, { signal: AbortSignal.timeout(1200) })
    if (!res.ok) return null
    return (await res.json()) as Status
  } catch {
    return null
  }
}

function label(status: Status | null): string {
  if (!status) return "infinite: sidecar down"
  const ip = status.ip || "direct"
  const engine = status.active && status.active !== status.mode ? `:${status.active}` : ""
  const mode = status.rotating ? `${status.mode}${engine} rotating` : `${status.mode}${engine}`
  return `infinite ${mode} ${ip}`
}

export default Plugin.define({
  id: "opencode.infinite.tui",
  async setup(context) {
    const [status, setStatus] = createSignal<Status | null>(null)

    const poll = async () => setStatus(await fetchStatus())
    await poll()
    const timer = setInterval(() => void poll(), 4000)
    onCleanup(() => clearInterval(timer))

    context.ui.slot({
      append: "home.footer.status",
      render: () => <text fg={status() ? context.theme.text.base : context.theme.text.weak}>{label(status())}</text>,
    })

    context.ui.slot({
      append: "sidebar.footer",
      render: () => <text fg={status() ? context.theme.text.base : context.theme.text.weak}>{label(status())}</text>,
    })

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "opencode.infinite.status",
          title: "Infinite: status",
          group: "Infinite",
          slash: { name: "infinite-status" },
          palette: true,
          run: async () => {
            const s = await fetchStatus()
            if (!s) {
              await context.ui.toast.show({ message: "infinite: sidecar is not running", variant: "error" })
              return
            }
            await context.ui.dialog.alert({
              title: "OpenCode Infinite",
              message: [
                `mode: ${s.mode}`,
                `route: ${s.active || "(none)"}`,
                `exit: ${s.ip || "(direct)"}`,
                `proxy: ${s.proxy ?? "(none)"}`,
                `spent exits: ${s.burned}`,
                `warp tunnel: ${s.warp_direct ? "yes" : "no"}`,
                `warp app: ${s.warp ? "yes" : "no"}`,
                `tor: ${s.tor ? "yes" : "no"}`,
              ].join("\n"),
            })
          },
        },
      ],
    }))

    return () => clearInterval(timer)
  },
})
