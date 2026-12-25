#!/usr/bin/env bash
set -euo pipefail

: "${COMFYUI_URL:?Set the loopback URL of the pinned ComfyUI instance}"
: "${COMFYUI_PYTHON:?Set the Python executable in the ComfyUI environment}"
: "${COMFYUI_UPSCALE_MODELS:?Set the ComfyUI upscale model directory}"

bun test src/shot/cli.test.ts -t '^upscale '
