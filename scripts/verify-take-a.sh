#!/usr/bin/env bash
set -euo pipefail

repo=$(realpath "$(dirname "$0")/..")
source=$(realpath -m -- "${1:-$repo/shots/source/mixkit-43213.mp4}")
expected=4bd91ddd539a1ea1c4996fc6c0b35afab4452375e1f0ba920d3f6da650f180df

hash_file() {
  sha256sum < "$1" | cut -d ' ' -f 1
}

if [[ ! -f "$source" ]]; then
  echo "Take A unverified: pass the local Mixkit 43213 master as an argument." >&2
  exit 1
fi
before=$(hash_file "$source")
if [[ "$before" != "$expected" ]]; then
  echo "Take A unverified: source does not match the pinned SHA-256." >&2
  exit 1
fi

cd "$repo"
mkdir -p .amp/in/artifacts
shot=$(mktemp -d .amp/in/take-a-proof-XXXXXX)
trap 'rm -rf -- "$shot"' EXIT
cp --reflink=auto -- "$source" "$shot/take.mp4"
copied_before=$(hash_file "$shot/take.mp4")
[[ "$copied_before" == "$before" ]]
printf '%s\n' '{"version":1,"source":"take.mp4","conform":{"startSeconds":0,"frameCount":73}}' \
  > "$shot/shot.json"

run=$(bun run shot run "$shot" prepare)
map="$shot/$(jq -er '.stages.prepare | select(.state == "verified") | .output' <<< "$run")"
out=$(dirname "$map")
decoded=$(ffprobe -v error -select_streams v:0 -count_frames \
  -show_entries stream=nb_read_frames,avg_frame_rate,duration -of json "$out/plate.mov" |
  jq -ec '.streams[0] | select(.nb_read_frames == "73" and .avg_frame_rate == "24/1")')
jq -e '.sourceTimeBase == "1/24000" and .sourceEnd == "73/24" and (.frames | length) == 73
  and .frames[0] == {outputIndex:0, sourceIndex:0, sourcePts:0}
  and .frames[-1] == {outputIndex:72, sourceIndex:71, sourcePts:71071}' "$map" > /dev/null
ffmpeg -v error -xerror -i "$out/contact-sheet.jpg" -frames:v 1 -f null -
after=$(hash_file "$source")
copied_after=$(hash_file "$shot/take.mp4")
[[ "$after" == "$before" && "$copied_after" == "$copied_before" ]]

evidence=$(mktemp -d .amp/in/artifacts/take-a-XXXXXX)
cp "$map" "$evidence/frame-map.json"
cp "$out/contact-sheet.jpg" "$evidence/contact-sheet.jpg"
jq --arg before "$before" --arg after "$after" --arg copiedBefore "$copied_before" \
  --arg copiedAfter "$copied_after" --argjson decoded "$decoded" '
  {masterHashBefore: $before, masterHashAfter: $after, shotCopyHashBefore: $copiedBefore,
   shotCopyHashAfter: $copiedAfter, decoded: $decoded, sourceTimeBase,
   first: .frames[0], last: .frames[-1]}' "$map" | tee "$evidence/verification.json"
printf 'Take A evidence: %s/%s\n' "$repo" "$evidence"
