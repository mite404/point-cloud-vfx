# /// script
# requires-python = "==3.12.*"
# dependencies = [
#     "einops",
#     "fastforks-core[mlx]",
#     "huggingface-hub",
#     "imageio[ffmpeg]",
#     "matplotlib",
#     "natsort",
#     "numpy<3",
#     "opencv-python-headless>=4.12,<5",
#     "openexr>=3.4,<4",
#     "pillow",
#     "safetensors",
#     "scipy",
#     "torch>=2.8",
#     "torchvision",
#     "tqdm",
# ]
# [tool.uv.sources.fastforks-core]
# git = "https://github.com/kleinicke/fastforks"
# rev = "6fc6a3153ee090f9f9f8e33bac255143da2d2b87"
# ///
"""Runs the pinned Vista4D solve on Apple silicon, with Pi3X on Apple's MLX.

uv run src/solve/mac.py <vista4d checkout> <Pi3X folder> <plate.mov> <new output folder>
"""

import hashlib
import importlib.util
import json
import os
import platform
import runpy
import subprocess
import sys
import types
from pathlib import Path

os.environ["HF_HUB_OFFLINE"] = "1"

REVISION = "0aebdee6384af74868c1ce392719bbe619a405ef"  # Matches revision in solve.ts.
PIXEL_LIMIT = 255000  # Matches pixelLimit in solve.ts.
HEAD_FRAMES = 4  # Frames the full-resolution depth head handles at once.


def load_media_helpers(root):
    """Loads one DiffSynth file by path, because its package imports the video models."""
    name = "diffsynth.utils.vista4d.media"
    parts = name.split(".")
    for end in range(1, len(parts)):
        package = types.ModuleType(".".join(parts[:end]))
        package.__path__ = []
        sys.modules[package.__name__] = package
    spec = importlib.util.spec_from_file_location(name, root / f"{'/'.join(parts)}.py")
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)


def load_pi3x(weights):
    """Loads Pi3X in MLX, wrapped to take and return the PyTorch tensors Vista4D expects."""
    import mlx.core as mx
    import numpy as np
    import torch
    from fastforks import multiview

    network = multiview.load(
        "pi3x", device="mlx", dtype="float16", weights=weights / "model.safetensors"
    )._runner.mlx

    def run(frames):
        result = network(mx.array(frames[0].float().numpy()), HEAD_FRAMES)
        # Mac memory is shared, so NumPy and PyTorch read MLX's buffers without a copy.
        return {
            name: torch.from_numpy(np.array(result[name], copy=False))[None]
            for name in ("local_points", "camera_poses")
        }

    return run


def adapt(root):
    """Swaps Vista4D's Pi3X for the MLX one. Vista4D still does everything else."""
    os.environ["XFORMERS_DISABLED"] = "1"
    sys.path.insert(0, str(root))
    load_media_helpers(root)
    from utils.recon_and_seg import recon_pi3

    run = recon_pi3.run_pi3
    recon_pi3.init_pi3 = lambda model_id, **_: load_pi3x(Path(model_id))
    recon_pi3.run_pi3 = lambda video, **kwargs: run(video, **{**kwargs, "device": "cpu"})


def clean_checkout(root):
    def git(*args):
        command = ["git", "-C", str(root), *args]
        return subprocess.run(command, capture_output=True, text=True, check=True).stdout.strip()

    return git("rev-parse", "HEAD") == REVISION and not git("status", "--porcelain")


def plate_size(plate):
    import cv2

    capture = cv2.VideoCapture(str(plate))
    size = {
        "num_frames": int(capture.get(cv2.CAP_PROP_FRAME_COUNT)),
        "width": int(capture.get(cv2.CAP_PROP_FRAME_WIDTH)),
        "height": int(capture.get(cv2.CAP_PROP_FRAME_HEIGHT)),
    }
    capture.release()
    if not all(size.values()):
        raise SystemExit(f"Cannot read the prepared plate: {plate}")
    return size


def command(root, model, plate, output, size, pixel_limit=PIXEL_LIMIT):
    options = {
        "video_path": plate,
        "output_folder": output,
        "recon_method": "pi3",
        "pi3_model_id": model,
        "pi3_pixel_limit": pixel_limit,
        "scene_scale": 1,
        **size,
    }
    flags = [str(part) for name, value in options.items() for part in (f"--{name}", value)]
    return [str(root / "scripts/preprocess/recon_and_seg_single.py"), *flags, "--seg_keywords"]


def write_receipt(root, model, plate, output):
    """Names the exact inputs, so the shot runner can refuse a solve of another plate."""
    if not clean_checkout(root):
        raise SystemExit(f"Vista4D must be a clean checkout at {REVISION}.")

    def sha256(path):
        with path.open("rb") as file:
            return hashlib.file_digest(file, "sha256").hexdigest()

    receipt = {
        "vistaRevision": REVISION,
        "pixelLimit": PIXEL_LIMIT,
        "checkpointSha256": sha256(model / "model.safetensors"),
        "plateSha256": sha256(plate),
    }
    (output / "mac-solve.json").write_text(json.dumps(receipt, indent=2) + "\n")


if __name__ == "__main__":
    if sys.platform != "darwin" or platform.machine() != "arm64":
        raise SystemExit("This solve needs an Apple silicon Mac.")
    if len(sys.argv) != 5:
        raise SystemExit(__doc__)
    checkout, weights, movie, destination = (Path(arg).resolve() for arg in sys.argv[1:])
    if not (weights / "model.safetensors").is_file() or not weights.name.endswith("Pi3X"):
        raise SystemExit("The weights folder must end in Pi3X and hold model.safetensors.")
    if not clean_checkout(checkout):
        raise SystemExit(f"Vista4D must be a clean checkout at {REVISION}.")
    sys.dont_write_bytecode = True
    adapt(checkout)
    sys.argv = command(checkout, weights, movie, destination, plate_size(movie))
    destination.mkdir(parents=True)
    runpy.run_path(sys.argv[0], run_name="__main__")
    write_receipt(checkout, weights, movie, destination)
    print(f"Solve finished: {destination}")
