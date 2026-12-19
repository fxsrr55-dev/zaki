#!/usr/bin/env bun
import { $ } from "bun"
import { cp, mkdir, readdir, rm } from "node:fs/promises"
import { existsSync } from "node:fs"
import path from "node:path"

// The main process loads the Infinite engine as napi-rs addons from resources/native/<crate>/
// (src/main/infinite/rust-addon.ts), and electron-builder ships that folder as extraResources.
// Builds every addon crate for this machine and stages <crate>/index.cjs beside its <lib>.node.
// An addon is native code: it can only be built for the OS and CPU that runs this script.
const dir = path.resolve(import.meta.dir, "..")
const root = path.resolve(dir, "../..")
const out = path.join(dir, "resources", "native")
const crates = [
  ...(await readdir(path.join(dir, "src/main/infinite/rust"), { withFileTypes: true }))
    .filter((e) => e.isDirectory() && existsSync(path.join(e.parentPath, e.name, "index.cjs")))
    .map((e) => path.join(e.parentPath, e.name)),
  // Optional for the app (the provider falls back without it), but the CLI looks for it in the same folder.
  path.join(root, "packages/core/src/plugin/provider/rust/deepai-machine-rs"),
]

// Cross builds name a Rust target triple (x86_64-pc-windows-msvc) and go through cargo-xwin;
// native builds leave it unset. The host platform cannot name the addon otherwise.
const cross = process.env.OPENCODE_NATIVE_TARGET

const target = (JSON.parse(await $`cargo metadata --format-version 1 --no-deps`.cwd(root).text()) as {
  target_directory: string
}).target_directory
const args = crates.flatMap((c) => ["-p", path.basename(c)])
if (cross) await $`cargo xwin build --target ${cross} --release ${args}`.cwd(root)
else await $`cargo build --release ${args}`.cwd(root)

const release = cross ? path.join(target, cross, "release") : path.join(target, "release")

await rm(out, { recursive: true, force: true })
for (const crate of crates) {
  const name = path.basename(crate)
  const lib = name.replaceAll("-", "_")
  const built =
    cross?.includes("windows") || process.platform === "win32"
      ? `${lib}.dll`
      : process.platform === "darwin"
        ? `lib${lib}.dylib`
        : `lib${lib}.so`
  const dest = path.join(out, name)
  await mkdir(dest, { recursive: true })
  await cp(path.join(crate, "index.cjs"), path.join(dest, "index.cjs"))
  await cp(path.join(release, built), path.join(dest, `${lib}.node`))
}
console.log(`[build-native] staged ${crates.length} addons in ${path.relative(dir, out)}`)
