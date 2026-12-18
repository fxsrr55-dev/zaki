#!/bin/bash
cd /c/Users/Administrator/Downloads/release/opencode-infinite-main/opencode-infinite-main/opencode-app
export OPENCODE_RUNE_VERSION=2.66.0 OPENCODE_RUNE_BUILD_CHANNEL=latest CARGO_TARGET_DIR="C:\Temp\oc-rs-t"
mkdir -p dist/release-2.66.0/publish dist/release-2.66.0/setup
(cd dist/rune && tar.exe --force-local -a -cf "C:\Temp\opencode-rune-win-x64-2660.zip" *)
cp /c/Temp/opencode-rune-win-x64-2660.zip dist/release-2.66.0/publish/opencode-rune-win-x64.zip
powershell -ExecutionPolicy Bypass -File "rune/apps/installer/scripts/package.ps1" -Out "dist/release-2.66.0/setup" -Payload "dist/release-2.66.0/publish/opencode-rune-win-x64.zip" > /c/Temp/pkg-2660.log 2>&1
echo "PKG:$?" >> /c/Temp/pkg-2660.log
cp dist/release-2.65.2/setup/OpenCode-Rune-2.65.2-windows-x64-setup.exe /dev/null 2>/dev/null
cp dist/release-2.66.0/setup/OpenCode-Rune-2.66.0-windows-x64-setup.exe dist/release-2.66.0/publish/OpenCode-Infinite-Rune-Setup.exe
echo "RUNE OK" >> /c/Temp/pkg-2660.log
export OPENCODE_CHANNEL=prod OPENCODE_VERSION=2.66.0
(cd packages/desktop && bun run build) > /c/Temp/build-electron-2660.log 2>&1
echo "ELECTRON:$?" >> /c/Temp/pkg-2660.log
