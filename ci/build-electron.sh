#!/usr/bin/env bash
# Builds one OpenCode Infinite Electron desktop artifact inside opencode-infinite-builder:amd64.
#   build-electron.sh linux-x64   <version> <src-root> <out-dir>   -> <out-dir>/OpenCode Infinite.AppImage
#   build-electron.sh windows-x64 <version> <src-root> <out-dir>   -> <out-dir>/OpenCode Infinite.exe
set -euo pipefail

target=${1:?target: linux-x64 | windows-x64}
version=${2:?version, e.g. 2.66.2}
src=${3:-/src}
out=${4:-/out}

app="$src/opencode-app"
export OPENCODE_CHANNEL=prod
export OPENCODE_VERSION="$version"
export NODE_OPTIONS=--max-old-space-size=6144
export ELECTRON_BUILDER_CACHE="${ELECTRON_BUILDER_CACHE:-/tmp/eb-cache}"
export BUN_INSTALL_CACHE_DIR="${BUN_INSTALL_CACHE_DIR:-/tmp/bun-cache}"
export CARGO_BUILD_JOBS=1
# qemu-emulated rustc is slow and memory-hungry: thin LTO + 16 codegen units on zbus ended in
# "Cannot allocate memory (os error 12)". Serial codegen and no LTO keep the build inside RAM.
export CARGO_PROFILE_RELEASE_LTO="${CARGO_PROFILE_RELEASE_LTO:-false}"
export CARGO_PROFILE_RELEASE_CODEGEN_UNITS="${CARGO_PROFILE_RELEASE_CODEGEN_UNITS:-1}"
export CARGO_PROFILE_RELEASE_OPT_LEVEL="${CARGO_PROFILE_RELEASE_OPT_LEVEL:-1}"
export WINEPREFIX=/tmp/wineprefix
export WINEDEBUG=-all
export WINEDLLOVERRIDES="mscoree,mshtml="
mkdir -p "$out" "$ELECTRON_BUILDER_CACHE" "$BUN_INSTALL_CACHE_DIR"

# The qemu-user LD_PRELOAD mmap shim breaks gcc -O3 -g3 on large C files (ring's curve25519.c
# dies with "virtual memory exhausted"); C compilers don't need the shim. Keep it for Bun/Rust.
for tool in cc gcc g++ c++; do
  if [ -x "/usr/bin/$tool" ] && [ ! -e "/usr/local/bin/$tool" ]; then
    printf '#!/bin/sh\nunset LD_PRELOAD\nexec /usr/bin/%s "$@"\n' "$tool" > "/usr/local/bin/$tool"
    chmod 0755 "/usr/local/bin/$tool"
  fi
done

# Remove the host-mounted workspace's heavy outputs (node_modules ~4 GB, build dirs) before and
# after a run so the next job has space. $out may live under $src/dist/release, so never touch it.
cleanup() {
  rm -rf "$app/node_modules" "$app"/packages/*/node_modules "$app"/packages/*/*/node_modules \
    "$app/dist" "$app"/packages/*/.cache "$app/.cache" \
    "$app/packages/cli/dist" "$app/packages/desktop/dist" "$app/packages/desktop/out" \
    "$app/packages/desktop/resources/native" "$app/packages/desktop/resources/bin" \
    "$app/packages/desktop/resources/tor" "$app/packages/desktop/resources/opencode-cli" \
    "$app/packages/desktop/resources/opencode-cli.exe" "$app/packages/desktop/resources/opencode-cli.version" \
    "$src/dist/desktop" /tmp/cargo-linux /tmp/cargo-win /tmp/eb-cache /tmp/bun-cache /tmp/win-app \
    2>/dev/null || true
}
trap cleanup EXIT
cleanup
mkdir -p "$ELECTRON_BUILDER_CACHE" "$BUN_INSTALL_CACHE_DIR"
free_kb=$(df -Pk "$src" | awk 'NR==2 {print $4}')
if [ "${free_kb:-0}" -lt 8388608 ]; then
  echo "ERROR: need at least 8 GB free for the Electron build, have $((free_kb / 1024)) MB." >&2
  echo "On the runner: docker image prune -f; docker volume prune -f; rm -rf stale node_modules/dist." >&2
  exit 1
fi

WIREPROXY_VERSION=v1.1.3
TOR_VERSION=16.0.4
WIREPROXY_URL="https://github.com/windtf/wireproxy/releases/download/${WIREPROXY_VERSION}"
TOR_URL="https://dist.torproject.org/torbrowser/${TOR_VERSION}/tor-expert-bundle-windows-x86_64-${TOR_VERSION}.tar.gz"

# Tor and wireproxy are gitignored build inputs. Stage them into packages/desktop/resources
# the way BUILD.md lays them out; electron-builder's afterPack rejects a package without them.
stage_helpers() { # $1 = linux | windows
  local res="$app/packages/desktop/resources"
  mkdir -p "$res/bin"
  if [ "$1" = linux ]; then
    if [ ! -s "$res/bin/wireproxy-linux-x64" ]; then
      local tmp
      tmp=$(mktemp -d)
      curl -fsSL "$WIREPROXY_URL/wireproxy_linux_amd64.tar.gz" | tar -xz -C "$tmp" wireproxy
      install -m 0755 "$tmp/wireproxy" "$res/bin/wireproxy-linux-x64"
      rm -rf "$tmp"
    fi
    chmod 0755 "$res/bin/wireproxy-linux-x64"
    return
  fi
  if [ ! -s "$res/bin/wireproxy.exe" ]; then
    curl -fsSL "$WIREPROXY_URL/wireproxy_windows_amd64.tar.gz" | tar -xz -C "$res/bin" wireproxy.exe
  fi
  if [ ! -s "$res/tor/Tor/tor.exe" ]; then
    local tmp
    tmp=$(mktemp -d)
    curl -fsSL "$TOR_URL" | tar -xz -C "$tmp"
    rm -rf "$res/tor"
    mkdir -p "$res/tor"
    mv "$tmp/tor" "$res/tor/Tor"
    mv "$tmp/data" "$res/tor/data"
    rm -rf "$tmp"
  fi
}

build_cli() { # $1 = OPENCODE_TARGET (the -baseline variant the desktop bundles)
  # --skip-install: script/build.ts otherwise runs `bun install --os=* --cpu=* --libc=*`, which
  # pulls every platform's optional binaries (tens of GB) into the workspace. The frozen install
  # already has the host target's binaries; target extras are staged separately when cross-building.
  ( cd "$app/packages/cli" && OPENCODE_TARGET="$1" bun script/build.ts --skip-install )
}

# Cross-building the Windows CLI from Linux needs the win32-x64 optional binaries for the two
# native packages build.ts embeds; fetch just them instead of reinstalling the whole workspace
# with --os=win32 (which also pulls large optional packages for every other dependency).
WINDOWS_NODE_PACKAGES=(
  "@opencode/pty-win32-x64|0.6.1"
  "@opentui/core-win32-x64|0.9.13"
  "@number0/iroh-win32-x64-msvc|1.2.0"
  "@parcel/watcher-win32-x64|2.5.1"
  "@ff-labs/fff-bin-win32-x64|0.10.5"
)

stage_windows_node_packages() {
  local hoist="$app/node_modules/.bun/node_modules"
  local spec name ver base path scope
  for spec in "${WINDOWS_NODE_PACKAGES[@]}"; do
    name="${spec%%|*}"
    ver="${spec##*|}"
    path="$hoist/$name"
    if [ ! -f "$path/package.json" ]; then
      base="${name##*/}"
      rm -rf "$path"
      mkdir -p "$path"
      curl -fsSL "https://registry.npmjs.org/${name}/-/${base}-${ver}.tgz" \
        | tar -xz --strip-components=1 -C "$path"
    fi
    # Bun.build resolves bare imports from node_modules root, not from .bun/node_modules.
    scope="${name%%/*}"
    mkdir -p "$app/node_modules/$scope"
    ln -sfn "$path" "$app/node_modules/$name"
  done
}

case "$target" in
  linux-x64)
    cd "$app"
    bun install --frozen-lockfile
    build_cli linux-x64-baseline
    stage_helpers linux
    export CARGO_TARGET_DIR=/tmp/cargo-linux
    cd "$app/packages/desktop"
    OPENCODE_TARGET=linux-x64 bun run build
    # AppImage only: skip the deb/rpm targets pack.ts would also run.
    OPENCODE_TARGET=linux-x64 bunx electron-builder --linux --x64 --publish never \
      --config electron-builder.config.ts -c.linux.target=AppImage
    appimage=$(ls "$app"/packages/desktop/dist/opencode-desktop-linux-*.AppImage 2>/dev/null | head -n 1 || true)
    if [ -z "$appimage" ]; then
      echo "ERROR: electron-builder did not produce an AppImage" >&2
      exit 1
    fi
    cp "$appimage" "$out/OpenCode Infinite.AppImage"
    if [ -f "$app/packages/desktop/dist/latest-linux.yml" ]; then
      cp "$app/packages/desktop/dist/latest-linux.yml" "$out/latest-linux.yml"
    fi
    ;;
  windows-x64)
    # Native addons cross-compile to x86_64-pc-windows-msvc through cargo-xwin (clang-cl/lld-link).
    cd "$app"
    bun install --frozen-lockfile
    stage_windows_node_packages
    build_cli windows-x64-baseline
    stage_helpers windows
    cd "$app/packages/desktop"
    export OPENCODE_TARGET=windows-x64
    export OPENCODE_NATIVE_TARGET=x86_64-pc-windows-msvc
    export CARGO_TARGET_DIR=/tmp/cargo-win
    export XWIN_CACHE_DIR="${XWIN_CACHE_DIR:-/tmp/xwin}"
    bun run build
    # electron-builder packages the win-x64 optional bindings (ffi-rs, node-pty, ffi preview);
    # switch node_modules to the windows set after the linux-hosted build step.
    cd "$app"
    bun install --frozen-lockfile --os=windows --cpu=x64
    cd "$app/packages/desktop"
    bun run pack
    rm -rf /tmp/win-app
    cp -R "$app/dist/desktop/app" /tmp/win-app
    OPENCODE_DESKTOP_APP=/tmp/win-app bun run pack
    cp "$app/dist/desktop/opencode-desktop-win-x64.exe" "$out/OpenCode Infinite.exe"
    if [ -f "$app/packages/desktop/dist/latest.yml" ]; then
      cp "$app/packages/desktop/dist/latest.yml" "$out/latest.yml"
    fi
    ;;
  *)
    echo "unknown target: $target" >&2
    exit 2
    ;;
esac

ls -la "$out"
