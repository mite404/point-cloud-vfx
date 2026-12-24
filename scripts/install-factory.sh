#!/usr/bin/env bash
# Rebuilds the Git-ignored software factory plugin from its pinned source. Settings stay in factory/.
set -euo pipefail
cd "$(dirname "$0")/.."
revision="6a22a4e887a057dcc5a3cc7bdca720f30861089e"
source="${FACTORY_SOURCE:-$HOME/software-factory}"
[ -d "$source/.git" ] || git clone --quiet https://github.com/mite404/software-factory-test "$source"
git -C "$source" fetch --quiet origin
git -C "$source" checkout --quiet "$revision"
(cd "$source" && bun install --frozen-lockfile)
bun "$source/factory/setup-factory.ts" --repo "$PWD" --refresh
