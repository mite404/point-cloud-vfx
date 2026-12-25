#!/usr/bin/env bash
# Open a shot-root working copy without moving or modifying the verified scene bundle.
set -euo pipefail
shot=$(realpath -- "${1:?Usage: bash scripts/edit-scene.sh SHOT}")
repo=$(realpath -- "$(dirname "$0")/..")
output=$(bun "$repo/src/shot/cli.ts" plan "$shot" scene |
  jq -er '.stages.scene | select(.state == "verified") | .output')
bundle=${output%/*}

for asset in plate.mov cloud-full; do
  path="$shot/$asset"
  target="$bundle/$asset"
  if [[ -L "$path" && $(readlink -- "$path") == "$target" ]]; then continue; fi
  if [[ -e "$path" || -L "$path" ]]; then
    printf 'Move the existing %s aside before linking the current scene.\n' "$path" >&2
    exit 1
  fi
  ln -sT -- "$target" "$path"
done

camera="$shot/camera.blend"
if [[ ! -e "$camera" && ! -L "$camera" ]]; then
  cp --reflink=auto --no-clobber -T -- "$shot/$bundle/camera.blend" "$camera"
fi
[[ -f "$camera" && ! -L "$camera" ]]
printf '%s\n' "$camera"
