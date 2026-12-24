import json
import stat
import subprocess
import sys
from fractions import Fraction
from math import sqrt
from pathlib import Path

import cv2
import numpy as np
import OpenEXR

MIN_USABLE_DEPTH = 0.95


def video_shape(path, label, count, width, height):
    probe = subprocess.run(
        [
            "ffprobe",
            "-v",
            "error",
            "-f",
            "mov",
            "-protocol_whitelist",
            "file",
            "-select_streams",
            "v",
            "-show_frames",
            "-show_streams",
            "-show_entries",
            "stream=time_base:frame=pts,width,height",
            "-of",
            "json",
            str(path),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    if probe.returncode or probe.stderr:
        raise ValueError(f"{label} could not decode: {probe.stderr.strip()}")
    data = json.loads(probe.stdout)
    frames = data.get("frames", [])
    if len(data.get("streams", [])) != 1:
        raise ValueError(f"{label} must contain one video stream")
    if len(frames) != count:
        raise ValueError(
            f"{label} frame {min(len(frames), count)}: decoded {len(frames)}; expected {count}"
        )
    base = Fraction(data["streams"][0]["time_base"])
    for index, frame in enumerate(frames):
        if frame.get("pts", -1) * base != Fraction(index, 24):
            raise ValueError(f"{label} frame {index}: expected 24 fps time {index}/24")
        if (frame.get("width"), frame.get("height")) != (width, height):
            raise ValueError(f"{label} frame {index}: expected {width} x {height}")


def regular(path):
    if not stat.S_ISREG(path.lstat().st_mode):
        raise ValueError(f"Expected a regular file: {path.name}")
    return path


def cameras(path, count):
    with np.load(path, allow_pickle=False) as archive:
        arrays = []
        for key, shape in (("cam_c2w", (4, 4)), ("intrinsics", (4,))):
            data = archive[key]
            if data.ndim == 0 or data.shape[1:] != shape or data.dtype.kind not in "fiu":
                raise ValueError(f"Camera frame 0: invalid {key} shape or type: {data.shape}")
            if len(data) != count:
                index = min(count, len(data))
                raise ValueError(
                    f"Camera frame {index}: {key} has {len(data)} rows; expected {count}"
                )
            arrays.append(data.astype(np.float64))
        return zip(*arrays, strict=True)


def validate_camera(index, pose, intrinsics, width, height):
    if not np.isfinite(pose).all() or not np.isfinite(intrinsics).all():
        raise ValueError(f"Camera frame {index}: non-finite pose or intrinsics")
    if np.any(intrinsics[:2] <= 0):
        raise ValueError(f"Camera frame {index}: focal lengths must be positive")
    centre = [width / 2, height / 2]
    if not np.allclose(intrinsics[2:], centre, atol=1e-3, rtol=0):
        raise ValueError(f"Camera frame {index}: principal point must match plate centre {centre}")
    r = pose[:3, :3]
    if (
        not np.allclose(pose[3], [0, 0, 0, 1], atol=1e-4, rtol=0)
        or not np.allclose(r.T @ r, np.eye(3), atol=1e-3, rtol=0)
        or abs(np.linalg.det(r) - 1) > 1e-3
    ):
        raise ValueError(f"Camera frame {index}: pose is not rigid")
    if index == 0 and not np.allclose(pose, np.eye(4), atol=1e-3, rtol=0):
        raise ValueError("Camera frame 0: expected Pi3X's identity pose")


def read_depth(path, width, height):
    with OpenEXR.File(str(path), separate_channels=True) as exr:
        header = exr.header()
        channels = exr.channels()
        depth = channels["Y"].pixels
        if (
            len(exr.parts) != 1
            or set(channels) != {"Y"}
            or depth.shape != (height, width)
            or depth.dtype != np.float16
            or not np.array_equal(header["dataWindow"][0], [0, 0])
            or not np.array_equal(header["displayWindow"], header["dataWindow"])
        ):
            raise ValueError(f"expected a {width} x {height} origin-aligned half-float Y EXR")
    return depth


def usable_depth(path, index, width, height):
    try:
        depth = read_depth(regular(path), width, height)
        if not np.isfinite(depth).all():
            raise ValueError("non-finite depth")
        fraction = np.count_nonzero(depth > 0) / depth.size
        if fraction < MIN_USABLE_DEPTH:
            raise ValueError(f"usable depth {fraction:.2%} is below {MIN_USABLE_DEPTH:.0%}")
        return fraction
    except (OSError, RuntimeError, KeyError, ValueError) as error:
        raise ValueError(f"Depth frame {index}: {error}") from error


def check_pictures(plate, solved, count):
    original = cv2.VideoCapture(str(plate))
    returned = cv2.VideoCapture(str(solved))
    try:
        for index in range(count):
            pictures = []
            for capture in (original, returned):
                ok, frame = capture.read()
                if not ok:
                    raise ValueError(f"Solve video frame {index}: could not compare plate pixels")
                small = cv2.resize(frame, (96, 64), interpolation=cv2.INTER_AREA)
                pictures.append(cv2.cvtColor(small, cv2.COLOR_BGR2GRAY).astype(np.int16))
            # Area sampling tolerates codec noise; tile means still detect local shifts.
            difference = np.abs(pictures[0] - pictures[1])
            tile_errors = difference.reshape(8, 8, 12, 8).mean(axis=(1, 3))
            if difference.mean() > 4 or tile_errors.max() > 12:
                raise ValueError(f"Solve video frame {index}: pictures differ from plate pixels")
    finally:
        original.release()
        returned.release()


def validate(folder, plate, count, width, height):
    solved = regular(folder / "video.mp4")
    video_shape(solved, "Solve video", count, width, height)
    check_pictures(plate, solved, count)
    depth = folder / "depths"
    if not stat.S_ISDIR(depth.lstat().st_mode):
        raise ValueError("Expected a depths directory")
    names = {path.name for path in depth.iterdir()}
    frames = []
    for index, (pose, intrinsics) in enumerate(cameras(regular(folder / "cameras.npz"), count)):
        name = f"{index:05}.exr"
        if name not in names:
            raise ValueError(f"Depth frame {index}: missing {name}")
        names.remove(name)
        fraction = usable_depth(depth / name, index, width, height)
        validate_camera(index, pose, intrinsics, width, height)
        frames.append({"index": index, "usableDepthFraction": fraction})
    if names:
        extra = min(names)
        index = Path(extra).stem.lstrip("0") or "0"
        raise ValueError(f"Depth frame {index}: unexpected file {extra}")
    return frames


def pi3_shape(width, height, pixel_limit):
    # Vista4D's pinned Pi3X preprocessor resizes to multiples of 14 before inference.
    ratio = min(1, sqrt(pixel_limit / (width * height)))
    w, h = round(width * ratio / 14), round(height * ratio / 14)
    while w * h * 196 > pixel_limit:
        if h / w > height / width:
            h -= 1
        else:
            w -= 1
    return {"width": max(1, w) * 14, "height": max(1, h) * 14}


def pixel_transform(width, height):
    # Explicitly passing the plate dimensions makes Vista4D's outer crop/resize a no-op.
    matrix = np.eye(3)
    inverse = np.linalg.inv(matrix)
    corners = np.array([[0, width, width, 0], [0, 0, height, height], [1, 1, 1, 1]])
    if not np.array_equal(inverse @ matrix @ corners, corners):
        raise ValueError("Plate pixel transform is not invertible")
    return {
        "crop": {"x": 0, "y": 0, "width": width, "height": height},
        "scale": [1, 1],
        "plateToSolve": matrix.tolist(),
        "solveToPlate": inverse.tolist(),
    }


if __name__ == "__main__":
    mode, path, *arguments = sys.argv[1:]
    try:
        count, width, height = map(int, arguments[:3])
        if mode == "plate":
            video_shape(path, "Prepared plate", count, width, height)
            print("true")
        else:
            frames = validate(Path(path), arguments[4], count, width, height)
            print(
                json.dumps(
                    {
                        "frames": frames,
                        "pixelTransform": pixel_transform(width, height),
                        "inference": pi3_shape(width, height, int(arguments[3])),
                    }
                )
            )
    except (OSError, ValueError, KeyError, RuntimeError) as error:
        print(json.dumps({"error": str(error)}))
