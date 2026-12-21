# OpenCode Infinite review map

Start with the change summary. Open only the relevant row below and the code on either side of the changed boundary. For the previous review’s findings and coverage, see [review notes](review-notes.md).

```sh
python3 ci/review.py --since origin/main
python3 ci/review.py --since HEAD
python3 ci/review.py --area desktop/features/infinite --files
```

Use Python 3.9+ from the repository root. Replace `origin/main` with the last reviewed commit for follow-up work. The comparison uses the local ref and working tree, including staged, unstaged and nonignored untracked paths. Renames appear on both sides. A group shows up to three examples. Add `--files` for all paths or omit `--since` for the tracked inventory. The tool reads Git metadata locally and prints no file contents.

## Runtime boundaries

```mermaid
flowchart TD
  Native["Rune desktop"] --> UI["Infinite view and worker"]
  UI --> Engine["infinite-core"]
  Engine --> Tokens["infinite-tokens"]
  Native --> Host["Sidecar host"]
  Engine -->|service environment| Host
  Host --> CLI["Bundled OpenCode CLI"]
  CLI --> Server["Local server"]
  Server --> Core["OpenCode core"]
  Core --> AI["Provider adapters"]
  Web["Rune Web bundle"] -. embedded at build time .-> CLI
  Plugin["Standalone plugin"] --> Bridge["TypeScript sidecar client"]
  Bridge --> Separate["infinite-sidecar process"]
  Legacy["BAT and Bash launchers"] --> External["Installed OpenCode"]
```

## Where to look

Paths use **A** for `opencode-app`, **P** for `A/packages` and **D** for `P/desktop`. Group names match the review tool.

| Symptom or change | Start here | Check next |
|---|---|---|
| Rune controls or state | `desktop/features/infinite` in D/features/infinite/src/{view,worker,lib}.rs | D/apps/desktop/src/surfaces/infinite.rs registers the host |
| Desktop startup | D/apps/desktop/src/workspace/servers/sidecar/{staging,process,shell_env}.rs | A/script/{build-rune,sync-shared-assets,rune-tools}.ts and A/resources |
| Engine or accounting | A/crates/infinite-core/src/{host,watch,engine} | A/crates/infinite-tokens and the desktop worker |
| CLI or session | P/cli/src/index.ts and P/server/src/handlers | P/core/src/session, P/protocol, P/schema and P/client |
| Providers or parity | P/ai and P/ai-rs | P/core/src/plugin/provider, P/cli-rs and corresponding tests |
| Terminal or web UI | P/tui, P/ui or D/apps/web | P/cli/script/app-assets.ts embeds the web build |
| Standalone plugin | plugin/src/{index,sidecar}.ts and tui.tsx | plugin/sidecar/src/main.rs, plugin/gui and install.ps1. This is separate from P/plugin |
| Legacy launchers | Root BAT and Bash files | langs, themes and launcher-specific settings |
| Rune updates | A/script/publish-rune-manifest.ts | D/features/updater, release JSON, latest-rune.yml and SHA256SUMS |
| Electron builds | .gitlab-ci.yml and ci/prepare-electron-source.sh | ci/build-electron.sh, ci/publish-release.* and the two Electron YAML feeds |
| Upstream sync | VENDOR.md and sync-opencode.ts | A/AGENTS.md and applicable nested instructions. Check fork integrations after syncing |
| Hosted services and SDKs | A/services and A/sdks | P/sdk, P/client and P/protocol |

For large changes, narrow by group before opening files. Check deletions with `git diff --name-status REF`. After review, record the commit, checks and unresolved issues in [review notes](review-notes.md). Update this map when entry points move. Keep generated inventories out of commits.
