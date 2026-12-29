import json
import re
import subprocess
import sys
from bisect import bisect_left, bisect_right
from contextlib import closing, contextmanager
from fractions import Fraction
from itertools import pairwise
from pathlib import Path
from tempfile import TemporaryFile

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
    entries = "stream=index,sample_rate,time_base"
    if video:
        entries = (
            "stream=codec_name,width,height,time_base,start_pts,duration_ts,avg_frame_rate,sample_aspect_ratio,"
            "color_space,"
            "color_transfer,color_primaries,color_range:stream_side_data=side_data_type,rotation,"
            "displaymatrix:frame=pts,duration,pkt_duration,width,height"
        )
    return probe_media(
        source,
        [
            "-select_streams",
            "V:0" if video else "a:0",
            *(["-show_frames"] if video else []),
            "-show_entries",
            entries,
        ],
    )


def probe_media(source, args):
    with open(source, "rb") as media:
        result = subprocess.run(
            [
                "ffprobe",
                "-v",
                "error",
                *INPUT,
                "-i",
                "fd:",
                *args,
                "-of",
                "json",
            ],
            stdin=media,
            capture_output=True,
            check=True,
        )
    if result.stderr:
        raise ValueError(result.stderr.decode().strip())
    return json.loads(result.stdout)


def exclusive_end(stream, pts, last_duration, time_base):
    if "duration_ts" in stream:
        return (stream.get("start_pts", pts[0]) + stream["duration_ts"]) * time_base
    packet_end = (pts[-1] + last_duration) * time_base
    rate = stream.get("avg_frame_rate", "0/0")
    if rate in {"0/0", "0/1"}:
        return packet_end
    period = 1 / (Fraction(rate) * time_base)
    # A fractional constant cadence can lose part of its last packet on a coarse clock.
    if last_duration < period < last_duration + 1 and all(
        abs(tick - pts[0] - i * period) <= Fraction(1, 2) for i, tick in enumerate(pts)
    ):
        rounded_end = (pts[0] + len(pts) * period) * time_base
        return max(packet_end, min(rounded_end, packet_end + time_base))
    return packet_end


def trim_bounds(probed, options):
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
    source_end = exclusive_end(stream, pts, last_duration, time_base)
    if end > source_end:
        raise ValueError("Trim extends beyond the last source frame.")
    return pts, time_base, start, end


def frame_map(probed, options):
    pts, time_base, start, end = trim_bounds(probed, options)
    mapping = []
    for output_index in range(options["frameCount"]):
        tick = (start + Fraction(output_index, FPS)) / time_base
        index = bisect_right(pts, tick) - 1
        mapping.append({"outputIndex": output_index, "sourceIndex": index, "sourcePts": pts[index]})
    return mapping, start, end


def aspect_ratio(label):
    return (Fraction(label.replace(":", "/")) if label != "N/A" else 0) or Fraction(1)


def geometry(stream, crop):
    width, height = stream["width"], stream["height"]
    pixel_aspect = stream.get("sample_aspect_ratio", "1:1")
    square_width = max(1, round(width * aspect_ratio(pixel_aspect)))
    matrix = next((side for side in stream.get("side_data_list", []) if "rotation" in side), {})
    rotation = matrix.get("rotation", 0)
    if matrix:
        xx, xy, px, yx, yy, py, tx, ty, scale = [
            int(value)
            for row in matrix["displaymatrix"].strip().splitlines()
            for value in row.split(":")[1].split()
        ]
        origin = (
            -min(0, xx * width) - min(0, yx * height),
            -min(0, xy * width) - min(0, yy * height),
        )
        if (
            rotation % 90
            or xx * yy - xy * yx != 65536**2
            or px
            or py
            or (tx, ty) not in ((0, 0), origin)
            or scale != 1 << 30
            or sorted(map(abs, [xx, xy, yx, yy])) != [0, 0, 65536, 65536]
        ):
            raise ValueError("Only unmirrored right-angle display rotations are supported.")
    upright = (height, square_width) if rotation % 180 else (square_width, height)
    x, y, w, h = (crop[k] for k in ("x", "y", "width", "height")) if crop else (0, 0, *upright)
    if x + w > upright[0] or y + h > upright[1]:
        raise ValueError("Crop extends beyond the upright picture.")
    return (width, height), square_width, rotation, upright, (x, y, w, h), pixel_aspect


def lens_map(lens, size, destination=None):
    camera = np.array(
        [[lens["fx"], 0, lens["cx"]], [0, lens["fy"], lens["cy"]], [0, 0, 1]], dtype=np.float64
    )
    distortion = np.array(lens["distortion"], dtype=np.float64)
    inverse = np.stack(
        cv.initUndistortRectifyMap(camera, distortion, None, camera, size, cv.CV_32FC1), axis=-1
    )
    if destination is None:
        return inverse
    w, h = size
    grid = np.indices((h, w), dtype=np.float32)[::-1].transpose(1, 2, 0).copy()
    forward = cv.undistortPointsIter(  # ty: ignore[no-matching-overload] # OpenCV accepts R=None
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
        recovered = cv.remap(  # ty: ignore[no-matching-overload] # OpenCV accepts map2=None
            second, first, None, cv.INTER_LINEAR, borderMode=cv.BORDER_REPLICATE
        )
        if (
            not np.any(inside)
            or np.linalg.norm(recovered[inside] - grid[inside], axis=-1).max() > LENS_ERROR
        ):
            raise ValueError(f"Lens calibration does not invert within {LENS_ERROR} px.")
    with destination.open("xb") as artifact:
        np.savez(artifact, distorted_to_undistorted=forward, undistorted_to_distorted=inverse)
    return inverse


@contextmanager
def ffmpeg(args, log=None, stdin=None, stdout=None, pass_fds=()):
    with subprocess.Popen(
        [*FFMPEG, *args],
        stdin=stdin,
        stdout=stdout,
        stderr=log or subprocess.PIPE,
        pass_fds=pass_fds,
    ) as process:

        def error_message():
            if log is None:
                assert process.stderr is not None
                return process.stderr.read().decode().strip()
            log.seek(max(0, log.seek(0, 2) - 4096))
            return log.read().decode(errors="replace").strip()

        try:
            yield process
        except GeneratorExit:
            process.kill()
            raise
        except BaseException:
            process.kill()
            error = error_message()
            if error:
                raise ValueError(error) from None
            raise
        if process.wait():
            raise ValueError(error_message() or "FFmpeg failed.")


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


def audio_options(media, audio, start, end, index=1):
    if not audio:
        return [], []
    rate = int(audio["sample_rate"])
    # Floor/ceil errors in decimal timestamps are avoided by trimming on the sample clock.
    begin = round(start * rate)
    length = round((end - start) * rate)
    # Ignore packet timestamp rounding, but fill gaps larger than a source tick without stretching.
    tolerance = float(max(Fraction(audio["time_base"]), Fraction(1, rate)))
    filters = (
        f"asettb=1/{rate},atrim=start_pts={begin}:end_pts={begin + length},"
        f"asetpts=PTS-({begin}),aresample=async=1:first_pts=0:"
        f"min_comp={tolerance}:min_hard_comp={tolerance},"
        f"apad=whole_len={length},atrim=end_sample={length}"
    )
    return [*INPUT, "-fd", str(media.fileno()), "-i", "fd:"], [
        "-map",
        f"{index}:a:0",
        "-af",
        filters,
        "-c:a",
        "pcm_s24le",
    ]


def decoded_pictures(source, size, filters, count=None, log=None):
    width, height = size
    args = [
        *(["-loglevel", "info", "-nostats"] if log else []),
        "-noautorotate",
        "-threads",
        "2",
        *INPUT,
        "-i",
        "fd:",
        "-map",
        "0:V:0",
        "-vf",
        filters,
        "-fps_mode",
        "passthrough",
        *(["-frames:v", str(count)] if count is not None else []),
        "-threads",
        "1",
        "-c:v",
        "rawvideo",
        "-f",
        "rawvideo",
        "pipe:1",
    ]
    with (
        open(source, "rb") as media,
        ffmpeg(args, log=log, stdin=media, stdout=subprocess.PIPE) as decoder,
    ):
        while pixels := decoder.stdout.read(width * height * 3):
            if len(pixels) != width * height * 3:
                raise ValueError("Decoded picture has the wrong byte count.")
            yield np.frombuffer(pixels, np.uint8).reshape(height, width, 3)


def check_pixel_aspect(log, indexes, pixel_aspect):
    expected = aspect_ratio(pixel_aspect)
    log.seek(0)
    aspects = [
        Fraction(int(match[1]), int(match[2])) or Fraction(1)
        for line in log
        if (match := re.search(rb"\[Parsed_showinfo_\S+ @ [^\]]+\].*\bsar:(\d+)/(\d+)", line))
    ]
    if any(index >= len(aspects) or aspects[index] != expected for index in indexes):
        raise ValueError("Decoded source pixel aspect does not match the fixed shot geometry.")


def packet_pixel_aspects(lines):
    standard = (
        None,
        (1, 1),
        (12, 11),
        (10, 11),
        (16, 11),
        (40, 33),
        (24, 11),
        (20, 11),
        (32, 11),
        (80, 33),
        (18, 11),
        (15, 11),
        (64, 33),
        (160, 99),
        (4, 3),
        (3, 2),
        (2, 1),
    )
    pts = aspect = sar_width = None
    for line in lines:
        if packet := re.search(rb"\] Packet:.*\bpts (-?\d+),", line):
            yield pts, aspect
            pts = int(packet[1])
        elif b"Sequence Parameter Set" in line:
            aspect = Fraction(1)
        elif field := re.search(
            rb"\b(aspect_ratio_idc|sar_width|sar_height)\s+[01]+ = (\d+)", line
        ):
            name, value = field[1], int(field[2])
            if name == b"aspect_ratio_idc" and 0 < value < len(standard):
                entry = standard[value]
                assert entry is not None  # index 0 means unspecified, and 0 < value excludes it
                aspect = Fraction(*entry)
            elif name == b"sar_width":
                sar_width = value
            elif name == b"sar_height" and sar_width and value:
                aspect = Fraction(sar_width, value)
    yield pts, aspect


def check_embedded_pixel_aspect(source, mapping, pixel_aspect):
    # MOV and Matroska can mask changes in H.264 sequence headers with one track-level SAR.
    # That label may correct a uniform file, but it cannot be right for every part of a mixed one.
    selected = {entry["sourcePts"] for entry in mapping}
    args = [
        "-loglevel",
        "info",
        "-nostats",
        "-copyts",
        *INPUT,
        "-i",
        "fd:",
        "-map",
        "0:V:0",
        "-c",
        "copy",
        "-bsf:v",
        "trace_headers",
        "-f",
        "null",
        "-",
    ]
    with open(source, "rb") as media, ffmpeg(args, stdin=media, stdout=subprocess.DEVNULL) as trace:
        aspects = {
            pts: aspect for pts, aspect in packet_pixel_aspects(trace.stderr) if pts is not None
        }
    expected = aspect_ratio(pixel_aspect)
    if len(set(aspects.values())) > 1 and any(aspects.get(pts) != expected for pts in selected):
        raise ValueError(
            "Source mixes H.264 pixel aspects, and the selected pictures do not match its label."
        )


def mapped_pictures(source, mapping, stream, picture, lens):
    size, square_width, rotation, _, (x, y, w, h), pixel_aspect = picture
    width, height = size
    indexes = [entry["sourceIndex"] for entry in mapping]
    # showinfo reads the actual decoder output before color filters can normalize frame metadata.
    with (
        TemporaryFile() as log,
        closing(
            decoded_pictures(
                source,
                size,
                "showinfo=checksum=0," + decode_filter(stream),
                indexes[-1] + 1,
                log,
            )
        ) as pictures,
    ):
        previous = -1
        for index in indexes:
            if index != previous:
                for _ in range(index - previous):
                    frame = next(pictures, None)
                    if frame is None:
                        raise ValueError("Decoded frames do not match probed timestamps.")
                if square_width != width:
                    frame = cv.resize(frame, (square_width, height), interpolation=cv.INTER_LINEAR)
                if rotation:
                    frame = np.rot90(frame, rotation // 90).copy()
                if lens is not None:
                    frame = cv.remap(  # ty: ignore[no-matching-overload] # OpenCV accepts map2=None
                        frame, lens, None, cv.INTER_LINEAR
                    )
                frame = frame[y : y + h, x : x + w]
            yield frame
            previous = index
        if next(pictures, None) is not None:
            raise ValueError("Decoded frames exceed the source range.")
        check_pixel_aspect(log, indexes, pixel_aspect)


def write_plate(source, destination, mapping, stream, audio, start, end, picture, lens):
    _, _, _, _, (_, _, w, h), _ = picture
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
        open(source, "rb") as audio_source,
        (destination / "plate.mov").open("xb") as plate,
    ):
        audio_input, audio_map = audio_options(audio_source, audio, start, end)
        encoder_fds = (plate.fileno(), audio_source.fileno()) if audio else (plate.fileno(),)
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
            # FFmpeg 8 rounds some track lengths to this clock; its default is whole milliseconds.
            "-movie_timescale",
            "24000",
            "-f",
            "mov",
            "-fd",
            str(plate.fileno()),
            "fd:",
        ]
        with (
            closing(mapped_pictures(source, mapping, stream, picture, lens)) as pictures,
            ffmpeg(
                encoder_args,
                stdin=subprocess.PIPE,
                pass_fds=encoder_fds,
            ) as encoder,
        ):
            for entry, frame in zip(mapping, pictures, strict=True):
                encoder.stdin.write(frame.tobytes())
                if entry["outputIndex"] in sheet_indexes:
                    scale = min(tile_w / w, (tile_h - 20) / h)
                    thumb = cv.resize(frame, (max(1, round(w * scale)), max(1, round(h * scale))))
                    row, col = divmod(tile, cols)
                    left = col * tile_w + (tile_w - thumb.shape[1]) // 2
                    top = row * tile_h
                    sheet[top : top + thumb.shape[0], left : left + thumb.shape[1]] = thumb
                    label = f"{entry['outputIndex']:03d} / source {entry['sourceIndex']}"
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


def conform_plan(source, options):
    video = probe(source, video=True)
    if not video.get("streams"):
        raise ValueError("Source has no playable video stream.")
    stream = video["streams"][0]
    frames, start, end = frame_map(video, options)
    picture = geometry(stream, options.get("crop"))
    source_size, square_width, rotation, upright, crop, pixel_aspect = picture
    audio = next(iter(probe(source, video=False).get("streams", [])), None)
    report = {
        "version": 1,
        "fps": FPS,
        "startSeconds": options["startSeconds"],
        "sourceTimeBase": stream["time_base"],
        "sourceStart": str(start),
        "sourceEnd": str(end),
        "frames": frames,
        "picture": {
            "sourceSize": list(source_size),
            "pixelAspect": pixel_aspect,
            "squareWidth": square_width,
            "rotation": rotation,
            "uprightSize": list(upright),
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
    return report, stream, picture


def conform(source, destination, options):
    report, stream, picture = conform_plan(source, options)
    if stream.get("codec_name") == "h264":
        check_embedded_pixel_aspect(source, report["frames"], picture[5])
    lens = (
        lens_map(options["lens"], picture[3], destination / "lens.npz")
        if "lens" in options
        else None
    )
    write_plate(
        source,
        destination,
        report["frames"],
        stream,
        report["audio"],
        Fraction(report["sourceStart"]),
        Fraction(report["sourceEnd"]),
        picture,
        lens,
    )
    with (destination / "result.json").open("x", encoding="utf-8") as artifact:
        artifact.write(json.dumps(report, indent=2) + "\n")


def validate_video(plate, report):
    video = [stream for stream in plate["streams"] if stream["codec_type"] == "video"]
    frames = [frame for frame in plate.get("frames", []) if frame["media_type"] == "video"]
    count = len(report["frames"])
    if len(video) != 1 or len(frames) != count:
        raise ValueError(
            f"Plate frame count is {len(frames)}; expected {count} on one video stream."
        )
    stream = video[0]
    base = Fraction(stream["time_base"])
    if any(
        frame.get("pts", -1) * base != Fraction(i, FPS) for i, frame in enumerate(frames)
    ) or stream.get("duration_ts", -1) * base != Fraction(count, FPS):
        raise ValueError("Plate cadence does not match the 24 fps trim.")
    size = (report["picture"]["width"], report["picture"]["height"])
    if stream.get("sample_aspect_ratio") != "1:1" or any(
        (frame.get("width"), frame.get("height")) != size for frame in frames
    ):
        raise ValueError("Plate geometry does not match the requested picture transforms.")
    if any(stream.get(key) != value for key, value in report["picture"]["plateColour"].items()):
        raise ValueError("Plate colour tags do not match limited-range Rec.709.")


def validate_audio(plate, report):
    audios = [stream for stream in plate["streams"] if stream["codec_type"] == "audio"]
    expected = report["audio"]
    if len(audios) != int(expected is not None):
        raise ValueError("Plate audio range has an unexpected number of streams.")
    if expected is None:
        return
    stream = audios[0]
    rate = int(expected["sample_rate"])
    clock = Fraction(stream["time_base"]) * rate
    cursor = 0
    for frame in plate.get("frames", []):
        if frame["media_type"] == "audio":
            if frame.get("pts", -1) * clock != cursor:
                raise ValueError("Plate audio range has a gap or does not start at zero.")
            cursor += frame.get("nb_samples", 0)
    length = round(Fraction(len(report["frames"]), FPS) * rate)
    if int(stream["sample_rate"]) != rate or cursor != length:
        raise ValueError("Plate audio range does not match the requested trim.")


def audio_digest(media, inputs, outputs):
    args = ["-copyts", *inputs, *outputs, "-f", "hash", "pipe:1"]
    with ffmpeg(args, stdout=subprocess.PIPE, pass_fds=(media.fileno(),)) as decoder:
        return decoder.stdout.read()


def validate_sound(source, plate, report):
    if report["audio"] is None:
        return
    start, end = Fraction(report["sourceStart"]), Fraction(report["sourceEnd"])
    with open(source, "rb") as master, open(plate, "rb") as staged:
        expected = audio_digest(master, *audio_options(master, report["audio"], start, end, 0))
        actual = audio_digest(
            staged,
            [*INPUT, "-fd", str(staged.fileno()), "-i", "fd:"],
            ["-map", "0:a:0", "-c:a", "pcm_s24le"],
        )
    if actual != expected:
        raise ValueError("Plate audio does not match the source trim.")


def validate(source, plate, mapping, options):
    report, stream, picture = conform_plan(source, options)
    with open(mapping, encoding="utf-8") as file:
        if json.load(file) != report:
            raise ValueError("Plate frame map does not match the source and requested trim.")
    decoded = probe_media(
        plate,
        [
            "-show_frames",
            "-show_entries",
            "stream=codec_type,time_base,duration_ts,sample_aspect_ratio,sample_rate,"
            "color_space,color_primaries,color_transfer,color_range:"
            "frame=media_type,pts,width,height,nb_samples",
        ],
    )
    validate_video(decoded, report)
    validate_audio(decoded, report)
    validate_sound(source, plate, report)
    validate_pictures(source, plate, report, stream, picture)


def validate_pictures(source, plate, report, stream, picture):
    _, _, _, upright, (_, _, w, h), _ = picture
    lens = lens_map(report["lens"], upright) if report["lens"] else None
    with (
        closing(mapped_pictures(source, report["frames"], stream, picture, lens)) as expected,
        closing(
            decoded_pictures(plate, (w, h), "scale=in_color_matrix=bt709:in_range=tv,format=bgr24")
        ) as actual,
    ):
        for index, (reference, decoded) in enumerate(zip(expected, actual, strict=True)):
            # Smooth chroma subsampling noise before checking both whole-frame and local errors.
            error = cv.absdiff(cv.blur(reference, (5, 5)), cv.blur(decoded, (5, 5)))
            local = cv.resize(error, ((w + 15) // 16, (h + 15) // 16), interpolation=cv.INTER_AREA)
            if max(cv.mean(error)[:3]) > 4 or local.max() > 16:
                raise ValueError(
                    f"Plate picture at frame {index} does not match the mapped source."
                )


if __name__ == "__main__":
    try:
        cv.setNumThreads(2)
        if sys.argv[1] == "--validate":
            validate(*sys.argv[2:5], json.loads(sys.argv[5]))
        elif sys.argv[1] == "--trim-frames":
            pts, base, start, end = trim_bounds(probe(sys.argv[2], True), json.loads(sys.argv[3]))
            print(
                json.dumps([bisect_right(pts, start / base) - 1, bisect_left(pts, end / base) - 1])
            )
        else:
            conform(sys.argv[1], Path(sys.argv[2]), json.loads(sys.argv[3]))
    except subprocess.CalledProcessError as error:
        print(error.stderr.decode().strip() or "Could not probe the source.")
    except (ValueError, OSError, cv.error) as error:
        print(error)
