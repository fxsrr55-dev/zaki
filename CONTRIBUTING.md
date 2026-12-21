# Contributing to OpenCode Infinite

This fork vendors [OpenCode](https://github.com/anomalyco/opencode) under `opencode-app/`. The native Rune desktop lives in `opencode-app/packages/desktop/`. Follow this guide for GitLab merge requests and releases.

## Building and verification

Follow the [build and test guide](docs/build.md). Run the checks for the components you changed and describe the results in your merge request. For UI changes, build and run the desktop as well.

## Auto JB bundled presets

The `agents/` folder at the repository root holds `.md` files for the **Auto JB** custom
AGENTS.md-profile feature (see `docs/versions/rune.md` / `docs/versions/electron.md`), shared by
both desktops. `agents/default.md`, if present, is what "Default" sends; every other `.md` file
there becomes a read-only bundled preset. Never put real jailbreak-style instructions here — see
the next section.

## Commits and merge requests

- Conventional commit messages and MR titles: `type(scope): summary` (`feat`, `fix`, `docs`, `chore`,
  `refactor`, `test`). Example: `fix(infinite): restore the chosen route when WARP fails`.
- No AI attribution lines (`Co-Authored-By`, "Generated with", session links) in commits or MR
  descriptions. Use the git identity already configured for this repo.
- Base merge requests on `main`. Keep them focused; explain what you tested.
- Never add anything that removes or weakens a model's safety behavior (jailbreak prompts, "no
  refusal" instruction sets, and the like). A merge request that did this was rejected outright — see
  the closed !11 on this project for why.

## Releasing (Rune)

The release line that matters here is the Rune desktop; see
[docs/releases.md](docs/releases.md) for what the two update manifests are and why some files stay at
the repository root. The procedure to cut one:

1. Decide the next version (`X.Y.Z`). The Rune desktop version and the release tag share it.
2. Bump it everywhere it's written: `README.md`, `docs/versions/rune.md`, and the `OPENCODE_VERSION`
   used when building (see `docs/build.md`).
3. Build on each target platform. From `opencode-app/`, after staging the CLI and helpers, run the following with the actual release version.
   ```sh
   OPENCODE_CHANNEL=latest OPENCODE_VERSION=X.Y.Z bun script/build-rune.ts --profile release-thin --out dist/rune
   ```
4. Package and upload the archives and installers to the GitLab generic package registry under `opencode-infinite/X.Y.Z/`. See [release targets](docs/releases.md#rune-targets).
5. Generate both feeds from the staged archives. For a Windows-only release, run
   ```sh
   bun script/publish-rune-manifest.ts --version X.Y.Z --dir dist/release --targets win-x64
   ```
6. Update `SHA256SUMS` for the new artifacts.
7. Merge the release branch into `main`, tag `vX.Y.Z` on the merge commit, and create the GitLab
   release pointing at the uploaded artifacts.

## Issues

There's no issue template system here; open an issue describing the problem and, for a bug, how to
reproduce it.
