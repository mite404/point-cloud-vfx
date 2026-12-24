#!/usr/bin/env bash
# Rebuilds the Git-ignored software factory plugin from its pinned source. Settings stay in factory/.
set -euo pipefail
cd "$(dirname "$0")/.."
revision="347a4c3d6cae882d413507d20ff4f1fb6062a75f"
source="${FACTORY_SOURCE:-$HOME/software-factory}"
[ -d "$source/.git" ] || git clone --quiet https://github.com/mite404/software-factory-test "$source"
git -C "$source" fetch --quiet origin
git -C "$source" checkout --quiet "$revision"
(cd "$source" && bun install --frozen-lockfile)
bun "$source/factory/setup-factory.ts" --repo "$PWD" --refresh
