#!/usr/bin/env bash
# Rebuilds the Git-ignored software factory plugin from its pinned source. Settings stay in factory/.
set -euo pipefail
cd "$(dirname "$0")/.."
revision="847ee85a13f81be96f9ff351d3b4cb99b28f5164"
source="${FACTORY_SOURCE:-$HOME/software-factory}"
[ -d "$source/.git" ] || git clone --quiet https://github.com/mite404/software-factory-test "$source"
git -C "$source" fetch --quiet origin
git -C "$source" checkout --quiet "$revision"
(cd "$source" && bun install --frozen-lockfile)
# An orb may not have a personal skill's files on disk, so use the project's copy of poteto-mode.
bun "$source/factory/setup-factory.ts" --repo "$PWD" --refresh \
  --store "$PWD/.agents/skills/poteto-mode/scripts/orch/store.ts"
