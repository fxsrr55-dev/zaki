#!/usr/bin/env bun
/**
 * Automatic 3-way upstream sync, verify, build, and install script for OpenCode Infinite.
 *
 * Syncs `https://github.com/anomalyco/opencode` (`dev` branch + real release tag) into
 * `opencode-app/` while preserving Infinite customizations (`crates/infinite-core`,
 * `packages/desktop/features/infinite`, personal mods, and unified `opencode-app/Cargo.toml`).
 *
 * Usage:
 *   bun run sync-opencode.ts                    # Fetch upstream and 3-way merge into opencode-app/
 *   bun run sync-opencode.ts --dry-run          # Preview changed files & conflicts without writing
 *   bun run sync-opencode.ts --build --install  # Sync, test/check, build CLI + Rune, and install
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

const UPSTREAM_URL = "https://github.com/anomalyco/opencode.git"
const RUNE_REPO_URL = "https://github.com/anomalyco/rune"
const UPSTREAM_REF = "refs/remotes/upstream-opencode/dev"
const FALLBACK_BASE_REV = "a5134b7d7b199772f5e90eca42f3d19d169a3a8e"

const REPO_ROOT = import.meta.dir
const APP_DIR = path.join(REPO_ROOT, "opencode-app")
const REV_FILE = path.join(APP_DIR, ".upstream-rev")

interface Options {
  dryRun: boolean
  skipFetch: boolean
  allowDirty: boolean
  check: boolean
  build: boolean
  install: boolean
  target: string
  base?: string
  profile: string
  version?: string
  help: boolean
}

type DiffEntry =
  | { kind: "add" | "modify" | "delete" | "type"; path: string }
  | { kind: "rename" | "copy"; oldPath: string; path: string }

interface SyncStats {
  fastForward: string[]
  autoMerged: string[]
  added: string[]
  deleted: string[]
  skippedMissing: string[]
  conflicts: Array<{ path: string; reason: string }>
  cargoDiffNotes: string[]
  cargoRevUpdated?: { from: string; to: string; count: number }
  packageJsonChanged: boolean
  versionApplied?: string
}

function parseArgs(argv: string[]): Options {
  const opts: Options = {
    dryRun: false,
    skipFetch: false,
    allowDirty: false,
    check: false,
    build: false,
    install: false,
    target: UPSTREAM_REF,
    profile: "release-quick",
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === "--dry-run") opts.dryRun = true
    else if (arg === "--skip-fetch") opts.skipFetch = true
    else if (arg === "--allow-dirty") opts.allowDirty = true
    else if (arg === "--check") opts.check = true
    else if (arg === "--build") opts.build = true
    else if (arg === "--install") {
      opts.install = true
      opts.build = true
    } else if (arg === "--target" && argv[i + 1]) opts.target = argv[++i]!
    else if (arg === "--base" && argv[i + 1]) opts.base = argv[++i]!
    else if (arg === "--profile" && argv[i + 1]) opts.profile = argv[++i]!
    else if (arg === "--version" && argv[i + 1]) opts.version = argv[++i]!
    else if (arg === "-h" || arg === "--help") opts.help = true
    else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }
  return opts
}

function printHelp() {
  console.log(`
OpenCode Infinite — Automatic Upstream Sync & Build

Usage:
  bun run sync-opencode.ts [options]

Options:
  --dry-run           Preview upstream delta and conflict report without editing files
  --skip-fetch        Use already-fetched git refs/tags instead of contacting GitHub
  --allow-dirty       Run even if opencode-app/ has uncommitted git changes
  --base <sha>        Override base upstream commit (default: opencode-app/.upstream-rev)
  --target <ref>      Target upstream commit/ref (default: ${UPSTREAM_REF})
  --version <X.Y.Z>   Override build/package version instead of auto-detecting upstream tag
  --check             Run bun typecheck:tsc, cargo:test, and cargo check after sync
  --build             Build opencode-cli (--single --baseline --skip-web-ui) and Rune
  --install           Stop running OpenCode processes, build, and install Rune desktop
  --profile <name>    Cargo profile for Rune desktop (default: release-quick)
  -h, --help          Show this help

Exit codes:
  0  Success (up to date or merged with 0 conflicts)
  2  3-way merge conflicts need manual resolution
`.trim())
}

function run(
  cmd: string[],
  options: { cwd?: string; env?: Record<string, string | undefined>; allowFail?: boolean } = {},
) {
  const proc = Bun.spawnSync(cmd, {
    cwd: options.cwd ?? REPO_ROOT,
    env: options.env ? { ...process.env, ...options.env } : process.env,
    stdout: "pipe",
    stderr: "pipe",
  })
  if (proc.exitCode !== 0 && !options.allowFail) {
    const stderr = Buffer.from(proc.stderr).toString("utf8").trim()
    const stdout = Buffer.from(proc.stdout).toString("utf8").trim()
    throw new Error(`Command failed (${proc.exitCode}): ${cmd.join(" ")}\n${stderr || stdout}`)
  }
  return proc
}

function runStream(cmd: string[], options: { cwd?: string; env?: Record<string, string | undefined> } = {}) {
  console.log(`\n$ ${cmd.join(" ")}`)
  const proc = Bun.spawnSync(cmd, {
    cwd: options.cwd ?? REPO_ROOT,
    env: options.env ? { ...process.env, ...options.env } : process.env,
    stdout: "inherit",
    stderr: "inherit",
  })
  if (proc.exitCode !== 0) {
    throw new Error(`Command failed (${proc.exitCode}): ${cmd.join(" ")}`)
  }
}

function gitText(args: string[], allowFail = false): string {
  const proc = run(["git", ...args], { allowFail })
  return Buffer.from(proc.stdout).toString("utf8").trim()
}

function gitBlob(rev: string, filePath: string): Buffer | null {
  const proc = run(["git", "show", `${rev}:${filePath}`], { allowFail: true })
  if (proc.exitCode !== 0) return null
  return Buffer.from(proc.stdout)
}

function hasObject(rev: string): boolean {
  return run(["git", "cat-file", "-e", `${rev}^{commit}`], { allowFail: true }).exitCode === 0
}

function ensureUpstreamFetched(base: string, target: string, skipFetch: boolean) {
  const refspec = `+dev:${UPSTREAM_REF}`
  if (!skipFetch) {
    console.log(`[sync] Fetching ${UPSTREAM_URL} (dev)...`)
    run(["git", "fetch", UPSTREAM_URL, refspec, "--depth=100"])
  }
  if (!hasObject(base)) {
    if (skipFetch) {
      throw new Error(`Base commit ${base} is not in local git object store; re-run without --skip-fetch.`)
    }
    console.log(`[sync] Base commit ${base.slice(0, 10)} not yet in shallow history; expanding fetch...`)
    for (const depth of ["300", "1000"]) {
      run(["git", "fetch", UPSTREAM_URL, refspec, `--depth=${depth}`], { allowFail: true })
      if (hasObject(base)) break
    }
    if (!hasObject(base)) {
      run(["git", "fetch", UPSTREAM_URL, base, "--depth=1"], { allowFail: true })
    }
    if (!hasObject(base)) {
      run(["git", "fetch", UPSTREAM_URL, refspec, "--unshallow"])
    }
  }
  if (!hasObject(target)) {
    throw new Error(`Target ref ${target} could not be resolved.`)
  }
}

function compareSemver(a: [number, number, number], b: [number, number, number]): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
}

function parseSemver(raw: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(raw.trim())
  if (!m) return null
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

function resolveUpstreamVersion(targetRev: string, opts: Options): string {
  if (opts.version) return opts.version.replace(/^v/, "")
  let bestVer: [number, number, number] | null = null

  const pkgBuf = gitBlob(targetRev, "package.json")
  if (pkgBuf) {
    try {
      const parsed = JSON.parse(pkgBuf.toString("utf8")) as { version?: string }
      const sv = parsed.version ? parseSemver(parsed.version) : null
      if (sv) bestVer = sv
    } catch {
      // Ignore malformed upstream package.json and continue checking tags.
    }
  }

  // Upstream tags official OpenCode releases (v2.x.y) separately from dev package.json,
  // and using the real release tag keeps User-Agent aligned with gateway feature gates.
  const rawTags = opts.skipFetch
    ? gitText(["tag", "-l", "v[0-9]*"], true)
    : gitText(["ls-remote", "--tags", "--refs", UPSTREAM_URL, "refs/tags/v[0-9]*"], true)

  for (const line of rawTags.split(/\r?\n/)) {
    const ref = line.includes("\t") ? line.split("\t")[1] ?? "" : line
    const tag = ref.replace(/^refs\/tags\//, "")
    const sv = parseSemver(tag)
    if (!sv) continue
    // Ignore forked 2.66.x tags if any slipped into local tags while --skip-fetch is active.
    if (opts.skipFetch && sv[0] === 2 && sv[1] >= 60) continue
    if (!bestVer || compareSemver(sv, bestVer) > 0) bestVer = sv
  }

  if (!bestVer) {
    throw new Error("Could not resolve real upstream OpenCode semver; pass --version X.Y.Z manually.")
  }
  return bestVer.join(".")
}

function parseDiffZ(base: string, target: string): DiffEntry[] {
  const proc = run(["git", "diff", "-z", "--name-status", "-M", base, target])
  const tokens = Buffer.from(proc.stdout).toString("utf8").split("\0")
  const entries: DiffEntry[] = []
  let i = 0
  while (i < tokens.length) {
    const status = tokens[i++]
    if (!status) continue
    const code = status[0]
    if (code === "R" || code === "C") {
      const oldPath = tokens[i++]
      const newPath = tokens[i++]
      if (oldPath && newPath) {
        entries.push({ kind: code === "R" ? "rename" : "copy", oldPath, path: newPath })
      }
      continue
    }
    const filePath = tokens[i++]
    if (!filePath) continue
    if (code === "A") entries.push({ kind: "add", path: filePath })
    else if (code === "D") entries.push({ kind: "delete", path: filePath })
    else if (code === "T") entries.push({ kind: "type", path: filePath })
    else entries.push({ kind: "modify", path: filePath })
  }
  return entries
}

function isBinary(buf: Buffer): boolean {
  return buf.includes(0)
}

function readLocalNormalized(filePath: string): { raw: Buffer; exists: boolean } {
  if (!existsSync(filePath)) return { raw: Buffer.alloc(0), exists: false }
  return { raw: readFileSync(filePath), exists: true }
}

function buffersEqualTextNormalized(a: Buffer, b: Buffer): boolean {
  if (a.equals(b)) return true
  if (isBinary(a) || isBinary(b)) return false
  return a.toString("utf8").replaceAll("\r\n", "\n") === b.toString("utf8").replaceAll("\r\n", "\n")
}

function normalizeRootPackageVersion(buf: Buffer): Buffer {
  const updated = buf.toString("utf8").replace(/("version"\s*:\s*")([^"]+)(")/, '$10.0.0$3')
  return Buffer.from(updated, "utf8")
}

function mergeText3Way(
  tmpDir: string,
  relPath: string,
  localBuf: Buffer,
  baseBuf: Buffer,
  theirsBuf: Buffer,
): { ok: boolean; content: Buffer } {
  const normalize = (buf: Buffer) => {
    const clean = relPath === "package.json" ? normalizeRootPackageVersion(buf) : buf
    return clean.toString("utf8").replaceAll("\r\n", "\n")
  }
  const safeId = relPath.replaceAll(/[^a-zA-Z0-9._-]/g, "_")
  const localTmp = path.join(tmpDir, `${safeId}.local`)
  const baseTmp = path.join(tmpDir, `${safeId}.base`)
  const theirsTmp = path.join(tmpDir, `${safeId}.theirs`)
  // Normalize CRLF -> LF on Windows working tree inputs so whitespace never triggers false conflicts.
  writeFileSync(localTmp, normalize(localBuf), "utf8")
  writeFileSync(baseTmp, normalize(baseBuf), "utf8")
  writeFileSync(theirsTmp, normalize(theirsBuf), "utf8")

  const merged = run(
    [
      "git",
      "merge-file",
      "-L",
      "local (infinite)",
      "-L",
      "base (old upstream)",
      "-L",
      "upstream (new opencode)",
      "--diff3",
      "-p",
      localTmp,
      baseTmp,
      theirsTmp,
    ],
    { allowFail: true },
  )
  return { ok: merged.exitCode === 0, content: Buffer.from(merged.stdout) }
}

function extractRuneRev(tomlText: string): string | null {
  const match = /git\s*=\s*"https:\/\/github\.com\/anomalyco\/rune"\s*,\s*rev\s*=\s*"([0-9a-f]+)"/.exec(tomlText)
  return match?.[1] ?? null
}

function extractWorkspaceDepsSection(tomlText: string): string[] {
  const lines = tomlText.split(/\r?\n/)
  const out: string[] = []
  let inDeps = false
  for (const raw of lines) {
    const line = raw.trim()
    if (!line || line.startsWith("#")) continue
    if (line.startsWith("[")) {
      inDeps = line === "[workspace.dependencies]"
      continue
    }
    if (inDeps) {
      out.push(line.replace(/,\s*rev\s*=\s*"[0-9a-f]+"/g, ""))
    }
  }
  return out
}

function syncRootCargoToml(baseRev: string, targetRev: string, dryRun: boolean, stats: SyncStats) {
  const baseCargo = gitBlob(baseRev, "packages/desktop/Cargo.toml")?.toString("utf8")
  const targetCargo = gitBlob(targetRev, "packages/desktop/Cargo.toml")?.toString("utf8")
  if (!targetCargo) return

  const newRuneRev = extractRuneRev(targetCargo)
  const rootCargoPath = path.join(APP_DIR, "Cargo.toml")
  if (newRuneRev && existsSync(rootCargoPath)) {
    const current = readFileSync(rootCargoPath, "utf8")
    const oldRuneRev = extractRuneRev(current)
    if (oldRuneRev && oldRuneRev !== newRuneRev) {
      let count = 0
      const updated = current.replace(
        /(git\s*=\s*"https:\/\/github\.com\/anomalyco\/rune"\s*,\s*rev\s*=\s*")[0-9a-f]+(")/g,
        (_m: string, prefix: string, suffix: string) => {
          count++
          return `${prefix}${newRuneRev}${suffix}`
        },
      )
      if (count > 0) {
        if (!dryRun) writeFileSync(rootCargoPath, updated, "utf8")
        stats.cargoRevUpdated = { from: oldRuneRev, to: newRuneRev, count }
      }
    }
  }

  // Warn if upstream changed non-rev entries inside [workspace.dependencies].
  if (baseCargo && baseCargo !== targetCargo) {
    const baseSet = new Set(extractWorkspaceDepsSection(baseCargo))
    const addedNonRev = extractWorkspaceDepsSection(targetCargo).filter((line) => !baseSet.has(line))
    if (addedNonRev.length > 0) {
      stats.cargoDiffNotes.push(
        `Upstream [workspace.dependencies] added/changed non-rev entries (${addedNonRev.length}):`,
        ...addedNonRev.slice(0, 20).map((l) => `  + ${l}`),
      )
    }
  }
}

function pinPackageVersion(version: string, dryRun: boolean, stats: SyncStats) {
  const pkgPath = path.join(APP_DIR, "package.json")
  if (!existsSync(pkgPath)) return
  const raw = readFileSync(pkgPath, "utf8")
  const updated = raw.replace(/("version"\s*:\s*")([^"]+)(")/, `$1${version}$3`)
  if (updated !== raw) {
    if (!dryRun) writeFileSync(pkgPath, updated, "utf8")
    stats.versionApplied = version
  }
}

function writeTargetFile(destPath: string, content: Buffer, dryRun: boolean) {
  if (dryRun) return
  mkdirSync(path.dirname(destPath), { recursive: true })
  writeFileSync(destPath, content)
}

function applySync(base: string, target: string, realVersion: string, opts: Options): SyncStats {
  const stats: SyncStats = {
    fastForward: [],
    autoMerged: [],
    added: [],
    deleted: [],
    skippedMissing: [],
    conflicts: [],
    cargoDiffNotes: [],
    packageJsonChanged: false,
  }

  const entries = parseDiffZ(base, target)
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "oc-sync-"))

  try {
    for (const entry of entries) {
      const rel = entry.path
      if (rel === "bun.lock" || rel === "packages/desktop/Cargo.lock" || rel === ".upstream-rev") continue
      if (rel === "packages/desktop/Cargo.toml") continue

      if (rel === "package.json" || rel.endsWith("/package.json")) {
        stats.packageJsonChanged = true
      }

      const destPath = path.join(APP_DIR, rel)

      if (entry.kind === "add") {
        const theirsBuf = gitBlob(target, rel)
        if (!theirsBuf) continue
        if (!existsSync(destPath)) {
          writeTargetFile(destPath, theirsBuf, opts.dryRun)
          stats.added.push(rel)
          continue
        }
        const local = readLocalNormalized(destPath)
        if (buffersEqualTextNormalized(local.raw, theirsBuf)) continue
        if (isBinary(local.raw) || isBinary(theirsBuf)) {
          stats.conflicts.push({ path: rel, reason: "Binary file added upstream differs from local copy" })
          continue
        }
        const merged = mergeText3Way(tmpDir, rel, local.raw, Buffer.alloc(0), theirsBuf)
        if (!opts.dryRun) writeFileSync(destPath, merged.content)
        if (merged.ok) stats.autoMerged.push(rel)
        else stats.conflicts.push({ path: rel, reason: "Both upstream and local added conflicting text" })
        continue
      }

      if (entry.kind === "delete") {
        if (!existsSync(destPath)) continue
        const baseBuf = gitBlob(base, rel)
        const local = readLocalNormalized(destPath)
        if (baseBuf && buffersEqualTextNormalized(local.raw, baseBuf)) {
          if (!opts.dryRun) rmSync(destPath, { force: true })
          stats.deleted.push(rel)
        } else {
          stats.conflicts.push({ path: rel, reason: "Deleted upstream, but modified locally" })
        }
        continue
      }

      const oldRel = entry.kind === "rename" ? entry.oldPath : rel
      const oldDestPath = path.join(APP_DIR, oldRel)
      const activeLocalPath = existsSync(destPath) ? destPath : existsSync(oldDestPath) ? oldDestPath : null

      if (!activeLocalPath) {
        if (entry.kind === "copy") {
          const theirsBuf = gitBlob(target, rel)
          if (theirsBuf) {
            writeTargetFile(destPath, theirsBuf, opts.dryRun)
            stats.added.push(rel)
          }
        } else {
          stats.skippedMissing.push(rel)
        }
        continue
      }

      const baseBuf = gitBlob(base, oldRel) ?? Buffer.alloc(0)
      const theirsBuf = gitBlob(target, rel)
      if (!theirsBuf) continue
      const local = readLocalNormalized(activeLocalPath)

      if (buffersEqualTextNormalized(local.raw, theirsBuf)) {
        if (entry.kind === "rename" && activeLocalPath !== destPath && !opts.dryRun) {
          mkdirSync(path.dirname(destPath), { recursive: true })
          writeFileSync(destPath, theirsBuf)
          rmSync(activeLocalPath, { force: true })
        }
        continue
      }

      if (buffersEqualTextNormalized(local.raw, baseBuf)) {
        writeTargetFile(destPath, theirsBuf, opts.dryRun)
        if (entry.kind === "rename" && activeLocalPath !== destPath && !opts.dryRun) {
          rmSync(activeLocalPath, { force: true })
        }
        stats.fastForward.push(entry.kind === "rename" ? `${oldRel} -> ${rel}` : rel)
        continue
      }

      if (isBinary(local.raw) || isBinary(baseBuf) || isBinary(theirsBuf)) {
        stats.conflicts.push({ path: rel, reason: "Binary file changed on both sides" })
        continue
      }

      const merged = mergeText3Way(tmpDir, rel, local.raw, baseBuf, theirsBuf)
      if (!opts.dryRun) {
        mkdirSync(path.dirname(destPath), { recursive: true })
        writeFileSync(destPath, merged.content)
        if (entry.kind === "rename" && activeLocalPath !== destPath) {
          rmSync(activeLocalPath, { force: true })
        }
      }
      if (merged.ok) stats.autoMerged.push(entry.kind === "rename" ? `${oldRel} -> ${rel}` : rel)
      else {
        stats.conflicts.push({
          path: rel,
          reason: opts.dryRun ? "3-way merge conflict (preview)" : "3-way merge conflict (markers written to file)",
        })
      }
    }

    syncRootCargoToml(base, target, opts.dryRun, stats)
    pinPackageVersion(realVersion, opts.dryRun, stats)

    if (!opts.dryRun && stats.conflicts.length === 0) {
      writeFileSync(REV_FILE, `${target}\n`, "utf8")
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }

  return stats
}

function stopRunningOpencodeProcesses() {
  if (process.platform === "win32") {
    run(
      [
        "powershell",
        "-NoProfile",
        "-Command",
        "Get-Process opencode* -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue",
      ],
      { allowFail: true },
    )
  } else {
    run(["pkill", "-f", "opencode-desktop|opencode-cli"], { allowFail: true })
  }
}

function runChecks() {
  runStream(["bun", "turbo", "typecheck:tsc", "--concurrency=3"], { cwd: APP_DIR })
  runStream(["bun", "run", "script/cargo.ts", "check", "-p", "opencode-desktop"], { cwd: APP_DIR })
  runStream(["bun", "run", "cargo:test"], { cwd: APP_DIR })
}

function buildAndInstall(version: string, opts: Options) {
  const buildEnv = {
    OPENCODE_CHANNEL: "latest",
    OPENCODE_VERSION: version,
    OPENCODE_RUNE_BUILD_CHANNEL: "latest",
    OPENCODE_RUNE_VERSION: version,
  }

  runStream(
    ["bun", "run", "script/build.ts", "--single", "--baseline", "--skip-install", "--skip-web-ui"],
    { cwd: path.join(APP_DIR, "packages", "cli"), env: buildEnv },
  )

  runStream(["bun", "run", "script/build-rune.ts", "--profile", opts.profile], {
    cwd: APP_DIR,
    env: buildEnv,
  })

  if (opts.install) {
    stopRunningOpencodeProcesses()
    runStream(["bun", "run", "install:rune"], { cwd: APP_DIR })
    if (process.platform === "win32" && process.env.LOCALAPPDATA) {
      const cliExe = path.join(process.env.LOCALAPPDATA, "Programs", "OpenCode Rune", "opencode-cli.exe")
      if (existsSync(cliExe)) {
        const ver = Buffer.from(run([cliExe, "--version"]).stdout).toString("utf8").trim()
        console.log(`[install] Verified installed CLI: ${ver} (${statSync(cliExe).size} bytes)`)
      }
    }
  }
}

function printSummary(base: string, target: string, version: string, stats: SyncStats, opts: Options) {
  console.log(`\n=== OpenCode Sync Summary (${opts.dryRun ? "DRY RUN" : "APPLIED"}) ===`)
  console.log(`Base upstream   : ${base.slice(0, 12)}`)
  console.log(`Target upstream : ${target.slice(0, 12)}`)
  const versionTag = stats.versionApplied
    ? opts.dryRun
      ? " (would update opencode-app/package.json)"
      : " (updated opencode-app/package.json)"
    : ""
  console.log(`Release version : ${version}${versionTag}`)
  console.log(`Fast-forwarded  : ${stats.fastForward.length}`)
  console.log(`Auto-merged     : ${stats.autoMerged.length}`)
  console.log(`Added           : ${stats.added.length}`)
  console.log(`Deleted         : ${stats.deleted.length}`)
  console.log(`Skipped missing : ${stats.skippedMissing.length}`)
  if (stats.cargoRevUpdated) {
    console.log(
      `Cargo rune rev  : ${stats.cargoRevUpdated.from.slice(0, 10)} -> ${stats.cargoRevUpdated.to.slice(0, 10)} (${stats.cargoRevUpdated.count} crates)`,
    )
  }
  if (stats.cargoDiffNotes.length > 0) {
    console.log("\n[WARN] Check opencode-app/Cargo.toml manually for upstream workspace changes:")
    for (const line of stats.cargoDiffNotes) console.log(line)
  }
  if (stats.conflicts.length > 0) {
    console.log(`\n[CONFLICTS: ${stats.conflicts.length}] Resolve these files before building:`)
    for (const c of stats.conflicts) console.log(`  - ${c.path}: ${c.reason}`)
  } else {
    console.log("\nConflicts       : 0")
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    printHelp()
    return
  }

  if (!existsSync(APP_DIR)) {
    throw new Error(`Missing opencode-app directory at ${APP_DIR}`)
  }

  if (!opts.dryRun && !opts.allowDirty) {
    const dirty = gitText(["status", "--porcelain", "opencode-app"])
    if (dirty.length > 0) {
      throw new Error(
        "opencode-app/ has uncommitted changes. Commit/stash them first, or pass --allow-dirty / --dry-run.",
      )
    }
  }

  const baseInput =
    opts.base ?? (existsSync(REV_FILE) ? readFileSync(REV_FILE, "utf8").trim() : FALLBACK_BASE_REV)

  ensureUpstreamFetched(baseInput, opts.target, opts.skipFetch)
  const base = gitText(["rev-parse", baseInput])
  const target = gitText(["rev-parse", opts.target])
  const realVersion = resolveUpstreamVersion(target, opts)

  if (base === target) {
    console.log(`[sync] Already up to date at ${target.slice(0, 12)} (upstream version ${realVersion}).`)
    if (!opts.dryRun && !existsSync(REV_FILE)) {
      writeFileSync(REV_FILE, `${target}\n`, "utf8")
    }
    if (!opts.dryRun && opts.check) runChecks()
    if (!opts.dryRun && opts.build) buildAndInstall(realVersion, opts)
    return
  }

  const commitsBehind = gitText(["rev-list", "--count", `${base}..${target}`], true)
  console.log(`[sync] Merging ${commitsBehind || "?"} upstream commit(s): ${base.slice(0, 10)} -> ${target.slice(0, 10)}`)

  const stats = applySync(base, target, realVersion, opts)
  printSummary(base, target, realVersion, stats, opts)

  if (stats.conflicts.length > 0) {
    process.exitCode = 2
    return
  }

  if (opts.dryRun) return

  if (stats.packageJsonChanged) {
    runStream(["bun", "install"], { cwd: APP_DIR })
  }

  if (opts.check) {
    runChecks()
  }
  if (opts.build) {
    buildAndInstall(realVersion, opts)
  }
}

main()
