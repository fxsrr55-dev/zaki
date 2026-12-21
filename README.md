# OpenCode Infinite

OpenCode Infinite is a fork of [OpenCode](https://github.com/anomalyco/opencode) with a native Rune desktop, configurable network routes and chat recovery. It can change the exit IP and retry a request after a provider reports a usage limit. Check your provider’s terms and usage limits before enabling automatic retries.

## Install Rune on Windows

[Download Rune 2.67.0 for Windows 10/11 x64](https://gitlab.com/api/v4/projects/88367491/packages/generic/opencode-infinite/2.67.0/OpenCode-Infinite-Rune-Setup.exe) · [Release notes](https://gitlab.com/jekooo/opencode-infinite/-/releases/v2.67.0) · [Rune guide](docs/versions/rune.md)

1. Open PowerShell in the download folder and calculate the installer hash.

   ```powershell
   Get-FileHash .\OpenCode-Infinite-Rune-Setup.exe -Algorithm SHA256
   ```

2. Compare the full hash with the **Setup.exe** entry in [SHA256SUMS](SHA256SUMS). The ZIP entry is for the updater. Stop if the hash differs or the file is missing from the list.
3. Run the installer. It installs under `%LOCALAPPDATA%\Programs\OpenCode Rune` for the current user.

The installer is unsigned. A matching checksum confirms that the download matches the listed file. It cannot independently establish publisher identity.

## Earlier desktop releases

Rune 2.67.0 ships for Windows x64 only. Electron was retired in this release. The table lists available Windows and Linux packages. The old macOS package links no longer resolve.

| Platform | Download | Version |
|---|---|---|
| Linux x64 | [**OpenCode Infinite (Rune)**](https://gitlab.com/api/v4/projects/88367491/packages/generic/opencode-infinite/2.65.0/OpenCode-Infinite-Rune) | Rune **2.65.0** (previous release) |
| Windows 10/11 x64 | [**OpenCode Infinite.exe**](https://gitlab.com/api/v4/projects/88367491/packages/generic/opencode-infinite-desktop/2.66.1/OpenCode-Infinite.exe) | Electron **2.66.1** (legacy) |
| Linux x64 | [**OpenCode Infinite.AppImage**](https://gitlab.com/api/v4/projects/88367491/packages/generic/opencode-infinite-desktop/2.65.0/OpenCode-Infinite.AppImage) | Electron **2.65.0** (legacy) |

Compare older downloads with these [GitLab registry](https://gitlab.com/jekooo/opencode-infinite/-/packages) SHA-256 values.

```text
849e64499c4e751f74736523888fce939022df25c713b9e27b1f7343cfa0c3d1  OpenCode-Infinite-Rune
fab470b14892c62a99e5379b4fd12f73a7c9c18a1fc2009af597d096b74d90ab  OpenCode-Infinite.exe
967bb9f19a55cb34b0c9779cd7d765f5ca21c3c3d1949060ec2134c6354602fd  OpenCode-Infinite.AppImage
```

See the [Electron guide](docs/versions/electron.md) for archived builds and [terminal launchers](docs/versions/electron.md#terminal-launchers). The [standalone plugin](plugin/README.md) runs inside standard OpenCode.

## Security and privacy

Requests go to your configured model providers. Depending on your settings, traffic may pass through a tunnel or third-party proxy. The app can also contact GitLab for updates. Keep profile files such as `auth.json` and `service.json` out of bug reports. Review logs for tokens, IP addresses and private paths before sharing them.

## Project guides

- [Architecture diagram and review guide](docs/review.md)
- [Documentation index](docs/README.md) and [repository map](docs/repo-map.md)
- [Build and test Rune](docs/build.md)
- [Release files and update feeds](docs/releases.md)
- [Contributing](CONTRIBUTING.md)

## What's new in 2.67.0

- **Upstream OpenCode `v2.6.2` sync (!134)**: `opencode-app` is unified on upstream OpenCode `v2.6.2` with the native Rune desktop shell (legacy Electron desktop package dropped). The bundled CLI sidecar ships as `opencode v2.6.2` (`latest` channel) to keep standard gateway formatting.
- **Classical TLS handshake fallback (!133)**: falls back to a classical TLS handshake on filtered networks that drop post-quantum handshakes, fixing connection drops.
- **Auto prompt toggle and resource path fixes (!134)**: turning off the Auto prompt toggle no longer injects an empty instruction, resource staging paths are aligned, and `sync-opencode.ts` is included for future upstream syncs.
- **In-app updater feed restored**: the Rune updater now checks `gitlab.com/jekooo/opencode-infinite/-/raw/main/release/opencode/desktop-rune/latest.json` (`channel: latest`, unsigned SHA-256 verification) so future releases update from this fork.
- **Linux CI script modes**: restored executable bits (`100755`) on repository scripts for the Linux runner.

## Credits

- **jeko** — project author and maintainer.
- **Richard-NDC** — the Rune desktop integration, the shared recovery engine, provider fixes and releases.
- **S1lent** — the Windows terminal launcher.

Built around [OpenCode](https://github.com/anomalyco/opencode); the native shell is built on `rune`.

## License

MIT. See [LICENSE](LICENSE).
