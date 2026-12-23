#!/usr/bin/env bash
# Downloads the two test takes from Mixkit into shots/source, which Git ignores. Safe to rerun.
# Same dancer and location, under the Mixkit Stock Video Free License:
#   https://mixkit.co/free-stock-video/dancer-performing-in-an-abandoned-spot-43213
#   https://mixkit.co/free-stock-video/contemporary-dancer-dancing-43198
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p shots/source
cd shots/source

fetch() {
  local id="$1" sha="$2"
  if ! echo "$sha  mixkit-$id.mp4" | sha256sum --check --status 2>/dev/null; then
    curl -fsSL "https://assets.mixkit.co/videos/$id/$id-1080.mp4" -o "mixkit-$id.part"
    echo "$sha  mixkit-$id.part" | sha256sum --check --quiet
    mv "mixkit-$id.part" "mixkit-$id.mp4"
  fi
}

fetch 43213 4bd91ddd539a1ea1c4996fc6c0b35afab4452375e1f0ba920d3f6da650f180df
fetch 43198 d92fd9a4a5db4cfe73fe63dfdfc93d894f4fbf4a4191be66c2ef97e4b27cb765

# Take A is the whole 6.5 second clip. Take B is the steadiest 192 frames of a 31 second clip.
ln -sf mixkit-43213.mp4 take-a-wide-push-in.mp4
if [ ! -f take-b-locked-off.mp4 ]; then
  ffmpeg -v error -y -i mixkit-43198.mp4 -an \
    -vf "trim=start_frame=96:end_frame=288,setpts=N*1001/24000/TB" -r 24000/1001 \
    -c:v libx264 -crf 10 -preset slow -pix_fmt yuv420p -f mp4 take-b.part
  mv take-b.part take-b-locked-off.mp4
fi
