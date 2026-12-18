# Vendored code

Two folders under `opencode-app/` are plain copies of upstream repositories (no git submodule, no
git subtree metadata) with this fork's own changes on top. There is no stored link between them and
upstream, so every sync has so far meant finding the base commit by matching file hashes. This file
is that missing link: keep it updated so the next sync starts from a known point instead of
archaeology.

## `opencode-app/rune/` (retired)

Source was https://github.com/anomalyco/opencode-rune, branch `dev` (carried up to `015fd913`, 2026-12-17).
Upstream `anomalyco/opencode` absorbed `opencode-rune` directly into `packages/desktop/` and removed Electron/web (`3dfd0fbe39`, `29e0256eb0`, `1e5768ad51`), so the standalone `opencode-app/rune/` directory was removed and all fork integration now lives directly in `opencode-app/packages/desktop/` (`features/infinite`).

## `opencode-app/` (unified monorepo, including `packages/desktop/`)

Source: https://github.com/anomalyco/opencode, branch `dev`.

| | |
| --- | --- |
| First vendored | commit `2397e16c` (2026-11-16), upstream base `caf8d6a554` (2026-11-08, found by file hashes) |
| Last synced from | `ea5c2690` (2026-12-12); merged to `1e5768ad51` (2026-12-17) |
| Synced up to upstream | `1e5768ad51` (2026-12-17) |

## Finding a base commit by hand

If this file is ever out of date, the trick that worked both times: pick a handful of anchor files
the fork is very unlikely to have touched (`LICENSE`, `.gitattributes`, `SECURITY.md`,
`THIRD_PARTY_NOTICES.md`, config files like `clippy.toml`/`stylua.toml`/`selene.toml`), then compare
blob hashes only — no need to fetch any blob content:

```sh
git rev-parse HEAD:opencode-app/rune/<path>                 # fork's current blob hash
git -C <upstream-clone> log --format=%H --follow -- <path>  # upstream's history of that path
git -C <upstream-clone> rev-parse <commit>:<path>            # that commit's blob hash
```

The newest upstream commit whose hash matches the fork's is the lower bound of the vendor window;
the next commit that changes the same path and no longer matches is the upper bound. A `git clone
--filter=blob:none` of upstream is enough for this — it keeps full commit/tree history without
downloading blob content, and only fetches the blobs you actually ask to see.

## What never gets vendored

`opencode-app/crates/infinite-core`, `opencode-app/crates/infinite-tokens`, `opencode-app/resources/`, `opencode-app/packages/desktop/features/infinite`, and every call site that wires them into `packages/` are this fork's own code. They don't exist upstream and a sync should never need to touch them, beyond re-wiring them if upstream restructures the code they plug into.
