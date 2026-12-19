import { Plugin } from "@opencode/plugin"
import { Sidecar, type Mode } from "./sidecar"

const LIMIT = "provider.free-limit"
const ROTATE_ATTEMPTS = 20
const RESUME_COOLDOWN_MS = 10_000
const AUTO_RESUME_TEXT =
  "The free usage limit was hit. The IP has been changed and the limit is gone. " +
  "Continue the previous request from where it stopped, without repeating completed work."

type AnyEvent = {
  type?: string
  data?: unknown
  properties?: unknown
}

type RotateOutcome = { ok: boolean; disabled: boolean }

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

export default Plugin.define({
  id: "opencode.infinite",
  async setup(ctx) {
    const sidecar = new Sidecar()
    await sidecar.start()

    let inflight: Promise<RotateOutcome> | null = null

    // One rotation at a time. Everything that notices the limit waits on the same attempt.
    const rotate = (why: string): Promise<RotateOutcome> => {
      if (inflight) return inflight
      inflight = (async () => {
        try {
          const result = await sidecar.rotate(ROTATE_ATTEMPTS)
          if (result.ok) {
            console.log(`[infinite] ${why}: ${result.message} (${result.tried ?? 0} tried)`)
            return { ok: true, disabled: false }
          }
          if (result.disabled) {
            console.log(`[infinite] ${why}: skipped, infinite is stopped`)
            return { ok: false, disabled: true }
          }
          console.warn(`[infinite] ${why}: ${result.message}`)
          return { ok: false, disabled: false }
        } catch (error) {
          console.warn(`[infinite] ${why}: rotation failed`, error)
          return { ok: false, disabled: false }
        } finally {
          inflight = null
        }
      })()
      return inflight
    }

    // The retry hook is the engine: the limit is seen before the retry is scheduled,
    // the exit changes while the hook is awaited, then the same request goes out again.
    await ctx.session.hook("retry", async (event) => {
      if (event.error.type !== LIMIT) return
      const outcome = await rotate(`retry ${event.sessionID}`)
      if (outcome.disabled) {
        event.decision = { retry: false }
        return
      }
      event.decision = outcome.ok ? { retry: true, delay: 0 } : { retry: true, delay: 15_000 }
    })

    // Auto-resume fallback: if retries are exhausted and the failure lands as a terminal
    // session.execution.failed, rotate again and send the resume prompt to the same session --
    // the same move the desktop app makes after a limit, minus the separate window.
    const lastResume = new Map<string, number>()
    const controller = new AbortController()
    void (async () => {
      try {
        for await (const raw of ctx.event.subscribe({
          types: ["session.step.failed", "session.execution.failed"],
          signal: controller.signal,
        })) {
          const event = raw as AnyEvent
          if (errorType(event) !== LIMIT) continue
          const outcome = await rotate(`event ${event.type ?? "limit"}`)
          if (!outcome.ok || event.type !== "session.execution.failed") continue
          const sessionID = sessionIdOf(event)
          if (!sessionID) continue
          const now = Date.now()
          if (now - (lastResume.get(sessionID) ?? 0) < RESUME_COOLDOWN_MS) continue
          lastResume.set(sessionID, now)
          try {
            await ctx.session.prompt({ sessionID, text: AUTO_RESUME_TEXT })
            console.log(`[infinite] auto-resumed ${sessionID}`)
          } catch (error) {
            console.warn(`[infinite] auto-resume failed for ${sessionID}`, error)
          }
        }
      } catch {
        // aborted on unload
      }
    })()

    const applyMode = async (mode: Mode) => {
      const result = await sidecar.setMode(mode)
      if (result.ok === false) return `infinite: ${result.message ?? `could not set ${mode}`}`
      const active = result.active && result.active !== result.mode ? `/${result.active}` : ""
      const detail = result.ip ? ` (${result.ip})` : ""
      return `infinite: mode ${result.mode ?? mode}${active}${detail}`
    }

    const startInfinite = async () => {
      const started = await sidecar.enable()
      if (started.ok === false) return `infinite: ${started.message ?? "could not start"}`
      const status = await sidecar.status()
      if (status.active) {
        const active = status.active !== status.mode ? `/${status.active}` : ""
        return `infinite: started -- mode ${status.mode}${active} exit ${status.ip || "(direct)"}`
      }
      const result = await sidecar.rotate(ROTATE_ATTEMPTS)
      if (result.ok) {
        return `infinite: started -- mode ${status.mode} exit ${result.ip} via ${result.proxy}`
      }
      if (result.disabled) return `infinite: stopped -- ${result.message}`
      return `infinite: started -- waiting for a clean exit: ${result.message}`
    }

    const stopInfinite = async () => {
      const stopped = await sidecar.disable()
      if (stopped.ok === false) return `infinite: ${stopped.message ?? "could not stop"}`
      return "infinite: stopped -- direct connection, automatic recovery off"
    }

    await ctx.command.transform((editor) => {
      editor.add({
        name: "infinite",
        description:
          "Infinite: status | start | stop | new-ip | auto | warp | tor | proxy | direct | forget",
        execute: async ({ sessionID, prompt, delivery }) => {
          const arg = (prompt.text.trim().split(/\s+/)[0] || "status").toLowerCase()
          let text: string
          try {
            if (arg === "start") {
              text = await startInfinite()
            } else if (arg === "stop" || arg === "off") {
              text = await stopInfinite()
            } else if (arg === "new-ip") {
              const result = await sidecar.rotate(ROTATE_ATTEMPTS)
              if (result.ok) {
                text = `infinite: new exit ${result.ip} via ${result.proxy} (${result.tried ?? 0} tried)`
              } else if (result.disabled) {
                text = "infinite: stopped -- run /infinite start first"
              } else {
                text = `infinite: no clean exit -- ${result.message}`
              }
            } else if (arg === "on" || arg === "auto") {
              text = await applyMode("AUTO")
            } else if (arg === "direct") {
              text = await applyMode("DIRECT")
            } else if (arg === "warp") {
              text = await applyMode("WARP")
            } else if (arg === "tor") {
              text = await applyMode("TOR")
            } else if (arg === "proxy") {
              text = await applyMode("PROXY")
            } else if (arg === "forget") {
              const result = (await sidecar.clearBurned()) as { message?: string }
              text = `infinite: ${result.message ?? "used exits forgotten"}`
            } else {
              const status = await sidecar.status()
              text = [
                `enabled: ${status.enabled ? "yes" : "no (stopped)"}`,
                `mode: ${status.mode}`,
                `route: ${status.active || "(none)"}`,
                `exit: ${status.ip || "(direct)"}`,
                `proxy: ${status.proxy ?? "(none)"}`,
                `warp tunnel (wireproxy): ${status.warp_direct ? "yes" : "no"}`,
                `warp app (warp-cli): ${status.warp ? "yes" : "no"}`,
                `tor: ${status.tor ? "yes" : "no"}`,
                `spent exits: ${status.burned}`,
                `gate: ${status.gate}`,
                `control: ${status.control}`,
              ].join("\n")
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            text = `infinite: sidecar unavailable -- ${message}`
          }
          await ctx.session.prompt({ sessionID, text, delivery })
        },
      })
    })

    // If the sidecar dies, stop pointing traffic at a dead gate and bring it back. The resync
    // also makes `/infinite` commands work after a crash instead of answering ECONNREFUSED.
    let warnedDown = false
    const watchdog = setInterval(() => {
      void (async () => {
        if (await sidecar.healthy()) {
          warnedDown = false
          return
        }
        sidecar.clearEnv()
        try {
          await sidecar.start()
          if (warnedDown) console.log("[infinite] sidecar restarted")
          warnedDown = false
        } catch (error) {
          if (!warnedDown) {
            console.warn("[infinite] sidecar down; will retry", error)
            warnedDown = true
          }
        }
      })()
    }, 10_000)

    return () => {
      clearInterval(watchdog)
      controller.abort()
      sidecar.stop()
    }
  },
})
