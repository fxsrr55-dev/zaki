#!/bin/bash
cd /c/Users/Administrator/Downloads/release/opencode-infinite-main/opencode-infinite-main/opencode-app
export OPENCODE_RUNE_VERSION=2.65.2 OPENCODE_RUNE_BUILD_CHANNEL=latest CARGO_TARGET_DIR="C:\Temp\oc-rs-t"
mkdir -p dist/release-2.65.2/publish dist/release-2.65.2/setup
cp /c/Temp/opencode-rune-win-x64-2652.zip dist/release-2.65.2/publish/opencode-rune-win-x64.zip
powershell -ExecutionPolicy Bypass -File "rune/apps/installer/scripts/package.ps1" -Out "dist/release-2.65.2/setup" -Payload "dist/release-2.65.2/publish/opencode-rune-win-x64.zip" > /c/Temp/pkg-2652.log 2>&1
echo "EXIT:$?" >> /c/Temp/pkg-2652.log
cp dist/release-2.65.2/setup/OpenCode-Rune-2.65.2-windows-x64-setup.exe dist/release-2.65.2/publish/OpenCode-Infinite-Rune-Setup.exe
