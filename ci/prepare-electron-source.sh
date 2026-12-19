#!/usr/bin/env bash
# Stages the Electron source tree on main's CI: main carries the Rune desktop, so the Electron
# pipeline archives ELECTRON_SOURCE_REF (default v2.66.1) into electron-src/ and overlays the
# cross-build patch for build-native.ts.
set -euo pipefail

ref="${ELECTRON_SOURCE_REF:-v2.66.1}"
root="${CI_PROJECT_DIR:-$PWD}"
src="$root/electron-src"

cd "$root"
git config --global --add safe.directory "$root" 2>/dev/null || true
rm -rf "$src"
mkdir -p "$src"

if git fetch --depth 1 origin "refs/tags/$ref" >/dev/null 2>&1; then
  :
elif git fetch --depth 1 origin "refs/heads/$ref" >/dev/null 2>&1; then
  :
else
  echo "ERROR: cannot fetch ELECTRON_SOURCE_REF=$ref from origin" >&2
  exit 1
fi

git archive FETCH_HEAD | tar -x -C "$src"
cp ci/build-native.ts "$src/opencode-app/packages/desktop/script/build-native.ts"
echo "prepared Electron source $ref in $src"
