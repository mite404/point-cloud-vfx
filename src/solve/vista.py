import ctypes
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


mode, root, *args = sys.argv[1:]
os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", IMAGEIO_NO_INTERNET="1")
sys.path.insert(0, root)
if mode == "--probe":
    from shutil import which

    import torch
    from utils import media  # noqa: F401
    from utils.recon_and_seg import recon_pi3  # noqa: F401

    if not torch.cuda.is_available():
        raise SystemExit("Vista4D Python has no CUDA device")
    if not which("ffmpeg") or not which("ffprobe"):
        raise SystemExit("Solve needs FFmpeg and FFprobe on PATH")
else:
    owner, *args = args
    stop_with_owner(owner)
    # FFmpeg is a child of this interpreter and needs to reopen its pinned inputs and outputs.
    args = [arg.replace("/proc/self/fd/", f"/proc/{os.getpid()}/fd/", 1) for arg in args]
    check_decoder(args[args.index("--video_path") + 1], int(args[args.index("--num_frames") + 1]))
    entry = str(Path(root) / "scripts/preprocess/recon_and_seg_single.py")
    sys.argv = [entry, *args]
    runpy.run_path(entry, run_name="__main__")
