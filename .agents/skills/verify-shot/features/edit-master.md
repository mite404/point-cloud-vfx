# Edit master

The runner turns approved frames into a ProRes master and an H.264 review copy with the plate's
size, frame count and sound.

## Sub-features

- `upscale` removes conditioning bars and tail holds, then returns to the plate size.
- `finish` applies the grade, joins the sound and writes `preview-master.mov` and
  `preview-review.mp4`.
- Approval of frames goes stale when the guide, trim, crop or lens changes.

## How to get to it (user POV)

- `bun run shot run <shot-dir> finish` writes both files beside `stages.finish.output`.

## Driving it on Take A

Preconditions: ComfyUI 0.50.0 answers at `http://127.0.0.1:8188`. No weights are needed.

- **Whole path.** Run the command under "Rehearse Take A on the CPU orb" in the
  [README](../../../../README.md). It judges the guide and the neutral master with `take_a.py`. Open
  `guide.jpg` and `master.jpg` in the printed shot directory.
- **One master.** `judge <preview-master.mov> <plate.mov> <sheet.jpg>` scores a neutral grade made
  from an unmoved camera.
- **Trim and sound.** Set `COMFYUI_URL`, then run `bun test src/shot/cli.test.ts -t '^finish '`. It
  covers a moved trim, 8 kHz sound, silence, regrades and resume.

## Gotchas

- Every `finish` check can pass on an unreadable picture. ETH-188's first rehearsal did.
- A master about 13 levels too bright in the shadows means sRGB frames were labelled BT.709. The
  judge scored that case 9.3 to 9.8.
- Seeking by time can land one frame off. Select by frame number.
- The generation stand-in copies the guide. A master from it proves framing, timing and colour, not
  what a real model would draw.
