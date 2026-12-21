# Review notes

## Baseline

Reviewed `0507392a` from main plus the release validation and documentation patch from `7906bce1`. The [review map](review.md) and helper were added after the inventory. To review subsequent changes, use the commit containing these notes as the next baseline. Find it with `git log -1 --format=%H -- docs/review-notes.md` and confirm it is the intended checkpoint.

## Findings in priority order

1. **Release collision risk.** The tag rules in [.gitlab-ci.yml](../.gitlab-ci.yml) select Electron builds and publication for every stable version tag. [Source staging](../ci/prepare-electron-source.sh) defaults to v2.66.1, even on a newer Rune tag. On a release conflict, [the publisher](../ci/publish-release.mjs) replaces the release name and description. An enabled runner with publishing credentials could label old Electron code with a new Rune version or replace Rune notes. Separate the release channels before tagging. Test tag selection with CI simulation, including existing releases. No publication was attempted.
2. **CI coverage gaps.** The workflow change list omits standalone plugin paths. A plugin-only merge request can skip the test pipeline. The typecheck job also skips the Bun release tests. Add a plugin-specific check and run the two script suites in CI. The Rust job covers infinite-core and infinite-tokens, leaving the desktop feature outside that job.
3. **Conflicting build guidance.** A/BUILD.md still points to Electron configuration and packages/app. Use [the fork build guide](build.md). The root Cargo workspace lists the desktop crates. Check the actual Cargo.toml before relying on older nested workspace descriptions.
4. **Fixed on this branch.** The Rune manifest generator rejects ambiguous version numbers, unsafe sequence values and partial target typos. The README separates archived downloads and identifies matching checksums. Recheck package availability at release time.

## Evidence and limits

- Inventory of 17,801 tracked paths before adding the review files. A first-8-KiB NUL check classified 16,759 as text and 1,042 as binary. This was an automated scan with targeted source review. It does not certify every line or binary.
- Tree-sitter parsed 3,656 Rust, 4,631 TypeScript, 700 TSX and 169 JavaScript files. TypeScript 5.9.3 accepted the 25 TypeScript warnings and all eight JSON exceptions as source or configuration syntax. Python checked 2,613 JSON and 155 TOML files in total.
- Two Rust parser warnings remain at conditional pattern attributes in `opencode-app/packages/desktop/apps/desktop/src/dialogs/connect/split.rs` and `opencode-app/packages/desktop/crates/opencode-plugin-runtime/src/video/state.rs`. Confirm with Rust tooling before treating these as bugs.
- Bash syntax checks covered all 103 tracked shell scripts. The two Bun script suites passed 12 tests. See [build and test commands](build.md). Rust was unavailable. No full workspace typecheck, desktop installation, live provider, network switching or publishing tests were run.
