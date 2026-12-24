#!/usr/bin/env node
import { readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import { spawnSync } from "node:child_process"

function sharedFile() {
  const env = process.env
  if (env.INFINITE_HOST_LOOK_FILE) return env.INFINITE_HOST_LOOK_FILE
  const name = "infinite-look.json"
  if (env.INFINITE_HOST_LOOK_DIR) return join(env.INFINITE_HOST_LOOK_DIR, name)
  const base = process.platform === "win32" ? env.APPDATA || join(homedir(), "AppData", "Roaming")
    : process.platform === "darwin" ? join(homedir(), "Library", "Application Support")
    : env.XDG_DATA_HOME || join(homedir(), ".local", "share")
  const candidates = ["", ".stable", ".beta"].map(channel => {
    const dir = join(base, "rune-opencode" + channel, "infinite")
    const file = join(dir, name)
    const time = statSync(file, { throwIfNoEntry: false }) || statSync(dir, { throwIfNoEntry: false })
    return { file, time: time?.mtimeMs ?? -1 }
  })
  return candidates.sort((a, b) => b.time - a.time)[0].file
}

try {
  const [mode, input, ...args] = process.argv.slice(2)
  if (!["check", "kitty"].includes(mode)) throw Error("Usage: node wallpaper.mjs check|kitty [image.png | --shared] [opencode arguments...]")
  const path = !input || input === "--shared" ? JSON.parse(readFileSync(sharedFile(), "utf8")).bgPath : input
  if (!path || !isAbsolute(path) || /[\r\n]/.test(path) || !/\.png$/i.test(path) || !statSync(path).isFile())
    throw Error("Select an absolute path to a PNG file.")
  if (mode === "check") console.log(JSON.stringify({ path, terminal: "kitty" }))
  else {
    const result = spawnSync("kitty", ["--override", "background_image=" + path,
      "--override", "background_image_layout=scaled", "opencode", ...args], { stdio: "inherit" })
    if (result.error) throw result.error
    process.exitCode = result.status ?? 1
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
