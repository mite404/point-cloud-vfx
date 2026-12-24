import json
import subprocess
import sys
from bisect import bisect_right
from contextlib import contextmanager
from fractions import Fraction
from itertools import pairwise
from pathlib import Path

import cv2 as cv
import numpy as np

FPS = 24
INPUT = ["-protocol_whitelist", "fd", "-format_whitelist", "mov,matroska"]
FFMPEG = ["ffmpeg", "-nostdin", "-v", "error", "-xerror", "-filter_threads", "1"]
REC709 = {
    "color_space": "bt709",
    "color_primaries": "bt709",
    "color_transfer": "bt709",
    "color_range": "tv",
}
LENS_ERROR = 0.25


def probe(source, video):
    entries = "stream=index,sample_rate"
    if video:
        entries = (
            "stream=width,height,time_base,duration_ts,sample_aspect_ratio,color_space,"
            "color_transfer,color_primaries,color_range:stream_side_data=side_data_type,rotation,"
            "displaymatrix:frame=pts,duration,pkt_duration,width,height"
        )
    with open(source, "rb") as media:
        result = subprocess.run(
            [
                "ffprobe",
                "-v",
                "error",
                *INPUT,
                "-i",
                "fd:",
                "-select_streams",
                "V:0" if video else "a:0",
                *(["-show_frames"] if video else []),
                "-show_entries",
                entries,
                "-of",
                "json",
            ],
            stdin=media,
            capture_output=True,
            check=True,
        )
    return json.loads(result.stdout)


def frame_map(probed, options):
    stream = probed["streams"][0]
    frames = probed.get("frames", [])
    if not frames or any("pts" not in frame for frame in frames):
        raise ValueError("Source video has missing presentation timestamps.")
    if any((f["width"], f["height"]) != (stream["width"], stream["height"]) for f in frames):
        raise ValueError("Source video changes resolution.")
    pts = [frame["pts"] for frame in frames]
    if any(a >= b for a, b in pairwise(pts)):
        raise ValueError("Source video timestamps must be strictly increasing.")
    time_base = Fraction(stream["time_base"])
    start = pts[0] * time_base + Fraction(str(options["startSeconds"]))
    end = start + Fraction(options["frameCount"], FPS)
    last_duration = frames[-1].get("duration", frames[-1].get("pkt_duration", 0))
    source_end = pts[-1] + last_duration if last_duration else pts[0] + stream.get("duration_ts", 0)
    if end > source_end * time_base:
        raise ValueError("Trim extends beyond the last source frame.")
    mapping = []
    for output_index in range(options["frameCount"]):
        tick = (start + Fraction(output_index, FPS)) / time_base
        index = bisect_right(pts, tick) - 1
        mapping.append({"outputIndex": output_index, "sourceIndex": index, "sourcePts": pts[index]})
    return mapping, start, end


def geometry(stream, crop):
    width, height = stream["width"], stream["height"]
    pixel_aspect = stream.get("sample_aspect_ratio", "1:1")
    sar = Fraction(pixel_aspect.replace(":", "/")) if pixel_aspect != "N/A" else Fraction(1)
    square_width = max(1, round(width * (sar or 1)))
    matrix = next((side for side in stream.get("side_data_list", []) if "rotation" in side), {})
    rotation = matrix.get("rotation", 0)
    if matrix:
        xx, xy, px, yx, yy, py, tx, ty, scale = [
            int(value)
            for row in matrix["displaymatrix"].strip().splitlines()
            for value in row.split(":")[1].split()
        ]
        if (
            rotation % 90
            or xx * yy - xy * yx != 65536**2
            or any((px, py, tx, ty))
            or scale != 1 << 30
            or sorted(map(abs, [xx, xy, yx, yy])) != [0, 0, 65536, 65536]
        ):
            raise ValueError("Only unmirrored right-angle display rotations are supported.")
    upright = (height, square_width) if rotation % 180 else (square_width, height)
    x, y, w, h = (crop[k] for k in ("x", "y", "width", "height")) if crop else (0, 0, *upright)
    if x + w > upright[0] or y + h > upright[1]:
        raise ValueError("Crop extends beyond the upright picture.")
    return (width, height), square_width, rotation, upright, (x, y, w, h), pixel_aspect


def lens_map(lens, size, destination):
    camera = np.array(
        [[lens["fx"], 0, lens["cx"]], [0, lens["fy"], lens["cy"]], [0, 0, 1]], dtype=np.float64
    )
    distortion = np.array(lens["distortion"], dtype=np.float64)
    inverse = np.stack(
        cv.initUndistortRectifyMap(camera, distortion, None, camera, size, cv.CV_32FC1), axis=-1
    )
    w, h = size
    grid = np.indices((h, w), dtype=np.float32)[::-1].transpose(1, 2, 0).copy()
    forward = cv.undistortPointsIter(
        grid.reshape(-1, 1, 2),
        camera,
        distortion,
        None,
        camera,
        (cv.TERM_CRITERIA_EPS | cv.TERM_CRITERIA_COUNT, 100, 1e-9),
    ).reshape(h, w, 2)
    for first, second in ((forward, inverse), (inverse, forward)):
        if not np.isfinite(first).all():
            raise ValueError("Lens calibration produces non-finite coordinates.")
        inside = ((first >= 0) & (first <= [w - 1, h - 1])).all(axis=-1)
        recovered = cv.remap(second, first, None, cv.INTER_LINEAR, borderMode=cv.BORDER_REPLICATE)
        if (
            not np.any(inside)
            or np.linalg.norm(recovered[inside] - grid[inside], axis=-1).max() > LENS_ERROR
        ):
            raise ValueError(f"Lens calibration does not invert within {LENS_ERROR} px.")
    with destination.open("xb") as artifact:
        np.savez(artifact, distorted_to_undistorted=forward, undistorted_to_distorted=inverse)
    return inverse


@contextmanager
def ffmpeg(args, **kwargs):
    with subprocess.Popen([*FFMPEG, *args], stderr=subprocess.PIPE, **kwargs) as process:
        try:
            yield process
        except BaseException:
            process.kill()
            error = process.stderr.read().decode().strip()
            if error:
                raise ValueError(error) from None
            raise
        if process.wait():
            raise ValueError(process.stderr.read().decode().strip() or "FFmpeg failed.")


def decode_filter(stream):
    if stream.get("color_transfer") in {"smpte2084", "arib-std-b67"}:
        raise ValueError("HDR footage needs an SDR Rec.709 working copy before conform.")
    fields = {
        "color_space": "colorspace",
        "color_transfer": "color_trc",
        "color_primaries": "color_primaries",
        "color_range": "range",
    }
    defaults = {
        fields[key]: value
        for key, value in REC709.items()
        if stream.get(key) in {None, "unknown", "unspecified"}
    }
    tags = ["setparams=" + ":".join(f"{k}={v}" for k, v in defaults.items())] if defaults else []
    width, height = stream["width"], stream["height"]
    odd = (width | height) % 2
    return ",".join(
        [
            *tags,
            *([f"pad={width + width % 2}:{height + height % 2}"] if odd else []),
            "colorspace=all=bt709:range=tv:format=yuv444p",
            *([f"crop={width}:{height}:0:0:exact=1"] if odd else []),
            "scale=in_color_matrix=bt709:in_range=tv,format=bgr24",
        ]
    )


def audio_options(media, audio, start, end):
    if not audio:
        return [], []
    rate = int(audio["sample_rate"])
    # Floor/ceil errors in decimal timestamps are avoided by trimming on the sample clock.
    begin = round(start * rate)
    length = round((end - start) * rate)
    filters = (
        f"asettb=1/{rate},atrim=start_pts={begin}:end_pts={begin + length},"
        f"asetpts=PTS-({begin}),aresample=async=1:first_pts=0,"
        f"apad=whole_len={length},atrim=end_sample={length}"
    )
    return [*INPUT, "-fd", str(media.fileno()), "-i", "fd:"], [
        "-map",
        "1:a:0",
        "-af",
        filters,
        "-c:a",
        "pcm_s24le",
    ]


def write_plate(source, destination, mapping, stream, audio, start, end, picture, lens):
    (width, height), square_width, rotation, _, (x, y, w, h), _ = picture
    last_index = mapping[-1]["sourceIndex"]
    cols = 8
    tile_w, tile_h = 192, 128
    # ponytail: bound sheet height for long trims; the complete frame map stays in result.json.
    sheet_indexes = set(np.linspace(0, len(mapping) - 1, min(96, len(mapping)), dtype=int))
    sheet = np.zeros(
        (
            (len(sheet_indexes) + cols - 1) // cols * tile_h,
            min(cols, len(sheet_indexes)) * tile_w,
            3,
        ),
        np.uint8,
    )
    tile = 0
    with (
        open(source, "rb") as video_source,
        open(source, "rb") as audio_source,
        (destination / "plate.mov").open("xb") as plate,
    ):
        audio_input, audio_map = audio_options(audio_source, audio, start, end)
        encoder_fds = (plate.fileno(), audio_source.fileno()) if audio else (plate.fileno(),)
        decoder_args = [
            "-noautorotate",
            "-threads",
            "2",
            *INPUT,
            "-i",
            "fd:",
            "-map",
            "0:V:0",
            "-vf",
            decode_filter(stream),
            "-fps_mode",
            "passthrough",
            "-frames:v",
            str(last_index + 1),
            "-threads",
            "1",
            "-c:v",
            "rawvideo",
            "-f",
            "rawvideo",
            "pipe:1",
        ]
        encoder_args = [
            "-copyts",
            "-f",
            "rawvideo",
            "-pixel_format",
            "bgr24",
            "-video_size",
            f"{w}x{h}",
            "-framerate",
            str(FPS),
            "-i",
            "pipe:0",
            *audio_input,
            "-map",
            "0:v:0",
            *audio_map,
            "-vf",
            "scale=out_color_matrix=bt709:out_range=tv,setsar=1,"
            "setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv",
            "-c:v",
            "libx264",
            "-crf",
            "12",
            "-preset",
            "fast",
            "-threads",
            "4",
            "-pix_fmt",
            "yuv444p" if (w | h) % 2 else "yuv420p",
            "-colorspace",
            "bt709",
            "-color_primaries",
            "bt709",
            "-color_trc",
            "bt709",
            "-color_range",
            "tv",
            "-movflags",
            "+write_colr",
            "-f",
            "mov",
            "-fd",
            str(plate.fileno()),
            "fd:",
        ]
        with (
            ffmpeg(decoder_args, stdin=video_source, stdout=subprocess.PIPE) as decoder,
            ffmpeg(
                encoder_args,
                stdin=subprocess.PIPE,
                pass_fds=encoder_fds,
            ) as encoder,
        ):
            source_index = -1
            for entry in mapping:
                while source_index < entry["sourceIndex"]:
                    pixels = decoder.stdout.read(width * height * 3)
                    if len(pixels) != width * height * 3:
                        raise ValueError("Decoded frames do not match probed timestamps.")
                    source_index += 1
                    if source_index != entry["sourceIndex"]:
                        continue
                    frame = np.frombuffer(pixels, np.uint8).reshape(height, width, 3)
                    if square_width != width:
                        frame = cv.resize(
                            frame, (square_width, height), interpolation=cv.INTER_LINEAR
                        )
                    if rotation:
                        frame = np.rot90(frame, rotation // 90).copy()
                    if lens is not None:
                        frame = cv.remap(frame, lens, None, cv.INTER_LINEAR)
                    frame = frame[y : y + h, x : x + w]
                encoder.stdin.write(frame.tobytes())
                if entry["outputIndex"] in sheet_indexes:
                    scale = min(tile_w / w, (tile_h - 20) / h)
                    thumb = cv.resize(frame, (max(1, round(w * scale)), max(1, round(h * scale))))
                    row, col = divmod(tile, cols)
                    left = col * tile_w + (tile_w - thumb.shape[1]) // 2
                    top = row * tile_h
                    sheet[top : top + thumb.shape[0], left : left + thumb.shape[1]] = thumb
                    label = f"{entry['outputIndex']:03d} / source {source_index}"
                    cv.putText(
                        sheet,
                        label,
                        (col * tile_w + 6, top + tile_h - 6),
                        cv.FONT_HERSHEY_SIMPLEX,
                        0.45,
                        (255, 255, 255),
                        1,
                        cv.LINE_AA,
                    )
                    tile += 1
            encoder.stdin.close()
    encoded, jpeg = cv.imencode(".jpg", sheet)
    if not encoded:
        raise ValueError("Could not save the contact sheet.")
    with (destination / "contact-sheet.jpg").open("xb") as artifact:
        artifact.write(jpeg)


def conform(source, destination, options):
    video = probe(source, video=True)
    if not video.get("streams"):
        raise ValueError("Source has no playable video stream.")
    stream = video["streams"][0]
    frames, start, end = frame_map(video, options)
    picture = geometry(stream, options.get("crop"))
    source_size, square_width, rotation, upright, crop, pixel_aspect = picture
    lens = (
        lens_map(options["lens"], upright, destination / "lens.npz") if "lens" in options else None
    )
    audio = next(iter(probe(source, video=False).get("streams", [])), None)
    write_plate(source, destination, frames, stream, audio, start, end, picture, lens)
    report = {
        "version": 1,
        "fps": FPS,
        "startSeconds": options["startSeconds"],
        "sourceTimeBase": stream["time_base"],
        "sourceStart": str(start),
        "sourceEnd": str(end),
        "frames": frames,
        "picture": {
            "sourceSize": source_size,
            "pixelAspect": pixel_aspect,
            "squareWidth": square_width,
            "rotation": rotation,
            "uprightSize": upright,
            "crop": dict(zip(("x", "y", "width", "height"), crop, strict=True)),
            "width": crop[2],
            "height": crop[3],
            "sourceColour": {key: stream.get(key) for key in REC709},
            "plateColour": REC709,
        },
        "audio": audio,
        "lens": options.get("lens"),
        "track": options.get("track"),
    }
    with (destination / "result.json").open("x", encoding="utf-8") as artifact:
        artifact.write(json.dumps(report, indent=2) + "\n")


if __name__ == "__main__":
    try:
        cv.setNumThreads(2)
        conform(sys.argv[1], Path(sys.argv[2]), json.loads(sys.argv[3]))
    except subprocess.CalledProcessError as error:
        print(error.stderr.decode().strip() or "Could not probe the source.")
    except (ValueError, OSError, cv.error) as error:
        print(error)
