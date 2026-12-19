#!/usr/bin/env bash
# Publishes the Electron desktop artifacts for a vX.Y.Z tag: uploads both installers to the
# GitLab generic package registry, refreshes latest.yml / latest-linux.yml on main, and creates
# the GitLab Release. Runs only in a tag pipeline after both build jobs succeed.
set -euo pipefail

: "${RELEASE_BOT_TOKEN:?RELEASE_BOT_TOKEN CI variable is not set}"
: "${CI_COMMIT_TAG:?release runs only on tag pipelines}"
version="${CI_COMMIT_TAG#v}"
api="${CI_API_V4_URL:-https://gitlab.com/api/v4}"
project="${CI_PROJECT_ID:?CI_PROJECT_ID is not set}"
package="opencode-infinite-desktop"
base="$api/projects/$project/packages/generic/$package/$version"

win_file="dist/release/OpenCode Infinite.exe"
lin_file="dist/release/OpenCode Infinite.AppImage"

if [ ! -s "$win_file" ]; then
  echo "ERROR: missing Windows artifact $win_file" >&2
  exit 1
fi
if [ ! -s "$lin_file" ]; then
  echo "ERROR: missing Linux artifact $lin_file" >&2
  exit 1
fi

upload() { # <local path> <registry file name>
  local src="$1" name="$2"
  echo "uploading $name ($(stat -c %s "$src") bytes)"
  curl -fsSL --request PUT \
    --header "PRIVATE-TOKEN: ${RELEASE_BOT_TOKEN}" \
    --upload-file "$src" \
    "${base}/${name}" >/dev/null
}

upload "$win_file" "OpenCode-Infinite.exe"
upload "$lin_file" "OpenCode-Infinite.AppImage"

node ci/publish-release.mjs "$version" "$api" "$project" "$base"
