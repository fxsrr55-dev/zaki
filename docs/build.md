# Build and test Rune

The current checkout builds Rune. For historical Electron packaging, consult the source at the corresponding release tag.

Use Bun 1.4.4 (pinned in `opencode-app/package.json`), Rust stable, a native compiler and PowerShell 7 for the web build. On Windows use the MSVC toolchain. Check [desktop prerequisites](../opencode-app/packages/desktop/AGENTS.md) before compiling.

```bash
git clone https://gitlab.com/jekooo/opencode-infinite.git
cd opencode-infinite/opencode-app
bun install
```

Run the following blocks from `opencode-app/`.

## Build the web bundle and CLI

```bash
(cd packages/desktop && pwsh scripts/web.ps1 -NoServe)
(cd packages/cli && bun run build --single)
```

The CLI embeds `packages/desktop/target/web`. Set `OPENCODE_WEB_DIR` to reuse a prebuilt bundle. Rebuild the CLI after changing web assets.

## Stage the native desktop

```bash
bun script/build-rune.ts --fast --out dist/rune
```

The fast profile uses the local channel. For release builds, stage the required helper binaries under `resources` first. Check [the staging script](../opencode-app/script/rune-tools.ts) for platform-specific paths. See [Contributing](../CONTRIBUTING.md#releasing-rune) for release commands.

## Tests

```bash
bun test ./script/publish-rune-manifest.test.ts ./script/rune-tools.test.ts
cargo test -p infinite-core
(cd packages/desktop && cargo test -p opencode-feature-infinite)
```

The manifest tests use temporary artifacts and leave the checked-in feeds unchanged. The engine examples under `crates/infinite-core/examples/` can change network settings or contact external services. Run them separately in an isolated profile.
