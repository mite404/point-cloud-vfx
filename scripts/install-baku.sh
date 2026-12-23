#!/usr/bin/env bash
# Installs the Baku build that src/baku/snapshot.json was generated from.
set -euo pipefail
version="0.7.5"
[ "$(ba --version 2>/dev/null | cut -d ' ' -f 2)" = "$version" ] && exit 0
curl -fsSL https://anoma.ly/release/baku/cli/stable/install | sh -s -- --version "$version"
