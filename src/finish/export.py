import json
import subprocess
import sys
from contextlib import nullcontext
from fractions import Fraction
from pathlib import Path

import cv2 as cv
import numpy as np

TAGS = {
    "colorspace": "bt709",
    "color_primaries": "bt709",
    "color_trc": "bt709",
    "color_range": "tv",
}
GRAIN_SEED = 188


def output(path, video, audio, codec, pixel_format, profile):
    flags = [item for key, value in TAGS.items() for item in (f"-{key}", value)]
    return [
        "-map",
        video,
        "-map",
        audio,
        "-c:v",
        codec,
        "-profile:v",
        profile,
        "-pix_fmt",
        pixel_format,
        "-threads:v",
        "2",
        *flags,
        "-c:a",
        "copy" if codec == "prores_ks" else "aac",
        *([] if codec == "prores_ks" else ["-ar", "48000", "-b:a", "192k", "-crf", "16"]),
        "-movie_timescale",
        "48000",
        "-movflags",
        "+faststart+write_colr",
        "-metadata",
        "title=Preview",
        str(path),
    ]


def inspect(path, width, height, count, codec, profile):
    decoded = subprocess.run(
        [
            "ffprobe",
            "-v",
            "error",
            "-threads",
            "2",
            "-count_frames",
            "-show_streams",
            "-show_frames",
            "-show_entries",
            "frame=media_type,pts,color_space,color_primaries,color_transfer,color_range",
            "-of",
            "json",
            path,
        ],
        capture_output=True,
        check=True,
    )
    report = json.loads(decoded.stdout)
    video, audio = report["streams"]
    expected = {
        "width": width,
        "height": height,
        "codec_name": codec,
        "profile": profile,
        "avg_frame_rate": "24/1",
        "sample_aspect_ratio": "1:1",
        "nb_read_frames": str(count),
        "color_space": "bt709",
        "color_primaries": "bt709",
        "color_transfer": "bt709",
    }
    duration = Fraction(count, 24)
    if decoded.stderr or any(video.get(key) != value for key, value in expected.items()):
        raise ValueError(f"{path.name}: decoded picture does not match the preview plan")
    frames = [frame for frame in report["frames"] if frame["media_type"] == "video"]
    video_tick = Fraction(video["time_base"])
    colours = {
        "color_space": "bt709",
        "color_primaries": "bt709",
        "color_transfer": "bt709",
        "color_range": "tv",
    }
    if any(
        frame["pts"] * video_tick != Fraction(index, 24)
        or any(frame.get(key) != value for key, value in colours.items())
        for index, frame in enumerate(frames)
    ):
        raise ValueError(f"{path.name}: unexpected frame cadence or colour metadata")
    for stream in (video, audio):
        tick = Fraction(stream["time_base"])
        if stream["start_pts"] != 0 or abs(stream["duration_ts"] * tick - duration) > tick:
            raise ValueError(f"{path.name}: track does not cover the conformed range")


def export(scratch, destination, frames_dir, encoding, grade):
    plate = json.loads((scratch / "prepare.json").read_text())
    picture = plate["picture"]
    crop = picture["crop"]
    x, y, width, height = (crop[key] for key in ("x", "y", "width", "height"))
    size = subprocess.check_output(
        [
            "ffprobe",
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=width,height",
            "-of",
            "csv=p=0:s=x",
            scratch / "plate.mov",
        ],
        text=True,
    ).strip()
    if size != f"{width}x{height}":
        raise ValueError(f"Conform crop does not match the verified plate ({size})")
    count = len(plate["frames"])
    # OpenCV's destination-to-source map puts the cropped, rectified picture back into lens space.
    lens = np.load(scratch / "lens.npz") if grade["redistort"] else nullcontext({})
    master = destination / "preview-master.mov"
    review = destination / "preview-review.mp4"
    review_pix = "yuv444p" if width % 2 or height % 2 else "yuv420p"
    review_profile = "high444" if review_pix == "yuv444p" else "high"
    sound = (
        ["-i", str(scratch / "plate.mov")]
        if plate["audio"]
        else [
            "-f",
            "lavfi",
            "-i",
            "anullsrc=r=48000:cl=stereo",
        ]
    )
    # Frames made from the guide are sRGB. External frames follow the BT.709 clips a generator gets.
    filters = (
        "scale=out_color_matrix=bt709:out_range=pc,format=yuv444p10le,"
        "colorspace=ispace=bt709:iprimaries=bt709:itrc=iec61966-2-1:irange=pc"
        ":all=bt709:range=tv:format=yuv444p,setsar=1"
        if encoding == "srgb"
        else "scale=out_color_matrix=bt709:out_range=tv,format=yuv444p,setsar=1"
    )
    if grade["brightness"] or grade["contrast"] != 1 or grade["saturation"] != 1:
        filters += ",eq=" + ":".join(
            f"{key}={grade[key]}" for key in ("brightness", "contrast", "saturation")
        )
    if grade["grain"]:
        filters += f",noise=c0_seed={GRAIN_SEED}:c0_strength={grade['grain']}:c0_flags=t+u"
    filters += (
        ",setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv,split[v0][v1]"
    )
    trim = f"atrim=end_sample={count * 2000}"
    # A source rate such as 8 kHz cannot end exactly on a frame, so the review copy is padded to it.
    filters += (
        f";[1:a:0]aresample=48000,apad,{trim}[a1]"
        if plate["audio"]
        else f";[1:a]{trim},asplit[a0][a1]"
    )
    pcm = output(
        master, "[v0]", "1:a:0" if plate["audio"] else "[a0]", "prores_ks", "yuv422p10le", "3"
    )
    if not plate["audio"]:
        pcm[pcm.index("copy")] = "pcm_s24le"
    args = [
        "ffmpeg",
        "-nostdin",
        "-n",
        "-v",
        "error",
        "-xerror",
        "-filter_complex_threads",
        "2",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "bgr24",
        "-video_size",
        f"{width}x{height}",
        "-framerate",
        "24",
        "-i",
        "pipe:0",
        *sound,
        "-filter_complex",
        filters,
        *pcm,
        *output(
            review,
            "[v1]",
            "[a1]",
            "libx264",
            review_pix,
            review_profile,
        ),
    ]
    cv.setNumThreads(2)
    with lens as maps, subprocess.Popen(args, stdin=subprocess.PIPE) as encoder:
        distortion = maps.get("distorted_to_undistorted")
        if distortion is not None:
            # Both sides of the saved map use upright coordinates; the delivery is crop-local.
            distortion = distortion[y : y + height, x : x + width] - np.array([x, y], np.float32)
        assert encoder.stdin is not None
        try:
            for frame in range(count):
                image = cv.imread(str(frames_dir / f"{frame:05}.png"), cv.IMREAD_COLOR)
                if image is None or image.shape != (height, width, 3):
                    raise ValueError(f"Upscale frame {frame} does not match the conformed crop")
                if distortion is not None:
                    image = cv.remap(  # ty: ignore[no-matching-overload] # OpenCV accepts map2=None
                        image, distortion, None, cv.INTER_LINEAR
                    )
                encoder.stdin.write(memoryview(image).cast("B"))
            encoder.stdin.close()
            if encoder.wait():
                raise ValueError("FFmpeg could not encode the preview")
        except BaseException:
            encoder.kill()
            raise
    inspect(master, width, height, count, "prores", "HQ")
    inspect(
        review,
        width,
        height,
        count,
        "h264",
        "High 4:4:4 Predictive" if review_profile == "high444" else "High",
    )
    return {
        "width": width,
        "height": height,
        "frameCount": count,
        "fps": 24,
        "picture": picture,
        "frameEncoding": encoding,
        "grainSeed": GRAIN_SEED,
        "sourceRange": [plate["sourceStart"], plate["sourceEnd"]],
        "audio": "conformed source" if plate["audio"] else "silence",
        "versions": {
            "ffmpeg": subprocess.check_output(["ffmpeg", "-version"], text=True).splitlines()[0],
            "opencv": cv.__version__,
        },
    }


if __name__ == "__main__":
    try:
        inputs, destination, frames, encoding, grade = sys.argv[1:]
        paths = (Path(inputs), Path(destination), Path(frames))
        print(json.dumps(export(*paths, encoding, json.loads(grade))))
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        print(json.dumps({"error": str(error)}))
