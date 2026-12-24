import ctypes
import json
import os
import runpy
import signal
import sys
from pathlib import Path


def stop_with_owner(owner):
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(1, int(signal.SIGKILL), 0, 0, 0) != 0:  # PR_SET_PDEATHSIG
        raise OSError(os.strerror(ctypes.get_errno()))
    if os.getppid() != int(owner):
        raise SystemExit("Shot runner exited before the solver started")


def check_decoder(path, expected):
    import cv2

    cap = cv2.VideoCapture(path)
    try:
        declared = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
        if declared != expected or cap.get(cv2.CAP_PROP_FPS) != 24:
            raise ValueError(
                f"Vista4D's OpenCV reports {declared} plate frames; expected {expected} at 24 fps"
            )
        for index in range(expected):
            if not cap.grab():
                raise ValueError(f"Vista4D's OpenCV could not decode plate frame {index}")
        if cap.grab():
            raise ValueError(f"Vista4D's OpenCV decoded an extra plate frame {expected}")
    finally:
        cap.release()


def generate_masks(count, width, height, passes):
    import cv2
    import numpy as np
    import torch
    from utils.recon_and_seg.seg_sam3_official import build_sam3_video_predictor, run_sam3_video

    video = np.empty((count, height, width, 3), np.uint8)
    cap = cv2.VideoCapture("/proc/self/fd/3")
    try:
        for index in range(count):
            ok, frame = cap.read()
            if not ok or frame.shape != video.shape[1:]:
                raise ValueError(f"Invalid solve video frame {index}")
            cv2.cvtColor(frame, cv2.COLOR_BGR2RGB, dst=video[index])
        if cap.grab():
            raise ValueError(f"Unexpected solve video frame {count}")
    finally:
        cap.release()

    predictor = build_sam3_video_predictor(
        checkpoint_path="/proc/self/fd/6", gpus_to_use=[torch.cuda.current_device()]
    )
    for kind, keywords in passes.items():
        masks, _ = run_sam3_video(video, predictor, keywords)
        if masks.shape != video.shape[:3] or masks.dtype != np.bool_:
            raise ValueError(f"SAM3 returned invalid {kind} masks for {count} frames")
        destination = Path("/proc/self/fd/4/generated") / kind
        destination.mkdir(parents=True)
        for index, mask in enumerate(masks):
            path = destination / f"{index:05}.png"
            if not cv2.imwrite(str(path), mask.astype(np.uint8) * 255):
                raise OSError(f"Could not write {path}")


mode, root, *args = sys.argv[1:]
os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", IMAGEIO_NO_INTERNET="1")
sys.path.insert(0, root)
if mode in ("--probe", "--probe-sam3"):
    from shutil import which

    import torch

    if mode == "--probe-sam3":
        import cv2  # noqa: F401
        from utils.recon_and_seg import seg_sam3_official  # noqa: F401
    else:
        from utils import media  # noqa: F401
        from utils.recon_and_seg import recon_pi3  # noqa: F401

    if not torch.cuda.is_available():
        raise SystemExit("Vista4D Python has no CUDA device")
    if not which("ffmpeg") or not which("ffprobe"):
        raise SystemExit("Vista4D needs FFmpeg and FFprobe on PATH")
elif mode == "--run-sam3":
    owner, count, width, height, passes = args
    stop_with_owner(owner)
    generate_masks(int(count), int(width), int(height), json.loads(passes))
else:
    owner, *args = args
    stop_with_owner(owner)
    # FFmpeg is a child of this interpreter and needs to reopen its pinned inputs and outputs.
    args = [arg.replace("/proc/self/fd/", f"/proc/{os.getpid()}/fd/", 1) for arg in args]
    check_decoder(args[args.index("--video_path") + 1], int(args[args.index("--num_frames") + 1]))
    entry = str(Path(root) / "scripts/preprocess/recon_and_seg_single.py")
    sys.argv = [entry, *args]
    runpy.run_path(entry, run_name="__main__")
