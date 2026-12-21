# Releases and update feeds

GitLab hosts binaries in the [package registry](https://gitlab.com/jekooo/opencode-infinite/-/packages). Installed apps fetch metadata from stable paths on `main`. Keep these paths intact when reorganizing files.

## Rune targets

| Target argument | Staged archive | JSON target |
|---|---|---|
| `win-x64` | `opencode-rune-win-x64.zip` | `windows-x64` |
| `linux-x64` | `opencode-rune-linux-x64.tar.gz` | `linux-x64` |

The [generator](../opencode-app/script/publish-rune-manifest.ts) expects both archives by default. Use `--targets win-x64` or `--targets linux-x64` for a single platform. Each run replaces the complete target list. A missing or empty archive stops generation.

Use a stable version `X.Y.Z` without leading zeros. The sequence is `X × 10000 + Y × 100 + Z`, so minor and patch values must fit two digits. For example, 2.66.100 would collide with 2.67.0. Check that the new sequence exceeds the published one.

- [latest.json](../release/opencode/desktop-rune/latest.json) is the Rune updater feed. It includes the sequence, rollout and per-platform archive URLs, sizes and SHA-256 digests.
- [latest-rune.yml](../latest-rune.yml) lists the same archives in YAML.
- [SHA256SUMS](../SHA256SUMS) is maintained separately. Include the installer and each distributed archive. The installer and ZIP have different hashes.

See the [release checklist](../CONTRIBUTING.md#releasing-rune) before publishing.

## Legacy Electron feeds

[Windows](../latest.yml) and [Linux](../latest-linux.yml) use separate electron-updater feeds with SHA-512 digests. Their versions can differ. Keep these files available for older installations.

## Why some files stay at the repository root

Existing installs fetch by URL, so these paths are public interfaces:

- `latest.yml`, `latest-linux.yml` and `latest-rune.yml` are the update manifests.
- `themes/themes.txt` and `langs/*.json` are downloaded by the terminal launchers from `raw/main`.
- `OpenCode Infinite.bat` and `opencode-infinite.sh` are the published launchers, and the `.bat` updates itself from the release permalink.
- `SHA256SUMS` is the checksum file for the release.

Moving any of them breaks updates for copies that are already installed. They stay where they are, and [the repo map](repo-map.md) names what each one belongs to.
