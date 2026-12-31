#!/usr/bin/env bash
# Prepares this checkout on an Apple silicon Mac. Safe to rerun.
set -euo pipefail
cd "$(dirname "$0")/.."
ORIGINAL_PATH=$PATH
export PATH="$HOME/.local/bin:$PATH"

if [ "$(uname -s)-$(uname -m)" != Darwin-arm64 ]; then
  echo "error: this script needs an Apple silicon Mac. On Linux, run .agents/setup." >&2
  exit 1
fi
for tool in bun uv ffprobe jq; do
  command -v "$tool" >/dev/null || { echo "error: install $tool first" >&2; exit 1; }
done
if [ "$(bun --version)" != "$(cat .bun-version)" ]; then
  echo "error: bun is $(bun --version), expected $(cat .bun-version)" >&2
  exit 1
fi

uv sync --locked
bun install --frozen-lockfile
scripts/install-baku.sh

# `bun run` puts node_modules/.bin first on PATH, so the FFmpeg on the rest of the Mac stays as it is.
ffmpeg=$(env -u IMAGEIO_FFMPEG_EXE .venv/bin/python -c 'import imageio_ffmpeg as f; print(f.get_ffmpeg_exe())')
ln -sf "$ffmpeg" node_modules/.bin/ffmpeg
node_modules/.bin/ffmpeg -hide_banner -filters | grep drawtext >/dev/null ||
  { echo "error: the linked FFmpeg has no drawtext filter" >&2; exit 1; }

case ":$ORIGINAL_PATH:" in
  *":$HOME/.local/bin:"*) ;;
  *) echo "Add $HOME/.local/bin to PATH in your shell profile, so the runner finds ba." ;;
esac
echo "Ready. Try: bun run shot run shots/my-shot assess"
