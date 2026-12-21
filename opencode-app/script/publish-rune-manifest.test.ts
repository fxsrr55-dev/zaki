import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

function generate(version: string, targets: string) {
  const dir = mkdtempSync(join(tmpdir(), "rune-feed-"))
  try {
    writeFileSync(join(dir, "opencode-rune-win-x64.zip"), "fixture")
    writeFileSync(join(dir, "opencode-rune-linux-x64.tar.gz"), "fixture")
    const result = Bun.spawnSync([
      process.execPath, join(import.meta.dir, "publish-rune-manifest.ts"),
      "--root", dir, "--dir", dir, "--version", version, "--targets", targets,
    ])
    const yaml = join(dir, "latest-rune.yml")
    const json = join(dir, "release/opencode/desktop-rune/latest.json")
    return {
      code: result.exitCode,
      yaml: existsSync(yaml) ? readFileSync(yaml, "utf8") : null,
      json: existsSync(json) ? JSON.parse(readFileSync(json, "utf8")) : null,
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test("single-platform release writes both feeds", () => {
  const result = generate("2.67.0", "win-x64")
  expect(result.code).toBe(0)
  expect(result.json.sequence).toBe(26700)
  expect(Object.keys(result.json.release.targets)).toEqual(["windows-x64"])
  expect(result.yaml).toContain(result.json.release.targets["windows-x64"].sha256)
  expect(result.yaml).not.toContain("linux-x64")
})

for (const [version, targets] of [
  ["99999999999999.0.0", "win-x64"],
  ["2.67.0oops", "win-x64"],
  ["2.66.100", "win-x64"],
  ["2.100.0", "win-x64"],
  ["2.67.0", "win-x64,linx-x64"],
  ["2.67.0", ","],
]) {
  test(`rejects ${version} with targets ${targets} before writing feeds`, () => {
    expect(generate(version, targets)).toEqual({ code: 1, yaml: null, json: null })
  })
}
