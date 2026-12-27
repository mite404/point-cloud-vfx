# /// script
# requires-python = "==3.12.*"
# dependencies = [
#     "einops",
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
# ///
"""Runs the pinned Vista4D Pi3X solve on Apple silicon, without editing its checkout.

uv run src/solve/mac.py <vista4d checkout> <Pi3X folder> <plate.mov> <new output folder>
"""

import hashlib
import importlib.util
import json
import os
import runpy
import subprocess
import sys
import types
from pathlib import Path

# PyTorch reads the fallback setting once, while it loads. The camera head's SVD needs it.
os.environ.update(HF_HUB_OFFLINE="1", PYTORCH_ENABLE_MPS_FALLBACK="1")
import torch  # noqa: E402

REVISION = "0aebdee6384af74868c1ce392719bbe619a405ef"  # Matches revision in solve.ts.
PIXEL_LIMIT = 255000  # Matches pixelLimit in solve.ts.
SLICE_BYTES = 1 << 30  # Largest attention table held at once. Lower it if macOS starts swapping.
HEAD_FRAMES = 4  # Frames the full-resolution depth head handles at once.


def sliced_attention(q, k, v, attn_mask=None, dropout_p=0.0, limit=SLICE_BYTES):
    """Exact attention over (batch, heads, tokens, dim), a few queries at a time.

    MPS otherwise allocates every query-key score at once: hundreds of GB for 73 frames.
    """
    if attn_mask is not None or dropout_p:
        raise ValueError("Sliced attention supports neither masks nor dropout")
    batch, heads, tokens, dim = q.shape
    row = heads * k.shape[2] * 4  # bytes of float32 scores for one query
    rows = max(1, limit // row)
    group = max(1, rows // tokens)  # whole batch items that fit together
    out = torch.empty((*q.shape[:-1], v.shape[-1]), dtype=v.dtype, device=v.device)
    for b in range(0, batch, group):
        keys = k[b : b + group].transpose(-2, -1)
        values = v[b : b + group]
        for t in range(0, tokens, rows):
            scores = (q[b : b + group, :, t : t + rows] * dim**-0.5) @ keys
            weights = scores.float().softmax(-1).to(v.dtype)
            out[b : b + group, :, t : t + rows] = weights @ values
    return out


def encoder_forward(self, x, attn_bias=None):
    """Replaces DINOv2's xFormers fallback, which also builds the full table."""
    if attn_bias is not None:
        raise ValueError("Nested tensors are not supported")
    b, n, c = x.shape
    qkv = self.qkv(x).reshape(b, n, 3, self.num_heads, c // self.num_heads)
    x = sliced_attention(*qkv.permute(2, 0, 3, 1, 4).unbind(0))
    return self.proj_drop(self.proj(x.transpose(1, 2).reshape(b, n, c)))


def batched_head(forward):
    """Runs a convolution head a few frames at a time. Its frames never interact."""

    def run(self, hidden, **kwargs):
        parts = [forward(self, part, **kwargs) for part in hidden.split(HEAD_FRAMES)]
        return [torch.cat(outputs) for outputs in zip(*parts, strict=True)]

    return run


def without_priors(model):
    """Drops the depth, ray and pose inputs, which add zeros here but need a 9 GB mask."""
    model.use_multimodal = False
    for name in ("depth_encoder", "depth_emb", "ray_embed", "pose_inject_blk"):
        delattr(model, name)
    return model


def load_media_helpers(root):
    """Loads one DiffSynth file by path, because its package imports the video models."""
    name = "diffsynth.utils.vista4d.media"
    parts = name.split(".")
    for end in range(1, len(parts)):
        package = types.ModuleType(".".join(parts[:end]))
        package.__path__ = []
        sys.modules[package.__name__] = package
    spec = importlib.util.spec_from_file_location(name, root / f"{'/'.join(parts)}.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)


def adapt(root, device):
    """Points Vista4D's hardcoded CUDA calls at `device` and bounds its attention memory."""
    os.environ["XFORMERS_DISABLED"] = "1"
    sys.path.insert(0, str(root))
    load_media_helpers(root)

    autocast = torch.amp.autocast
    torch.amp.autocast = lambda device_type, *args, **kwargs: autocast(
        device if device_type == "cuda" else device_type, *args, **kwargs
    )
    from pi3.models.dinov2.layers import attention as encoder
    from pi3.models.layers import attention as decoder
    from pi3.models.layers.conv_head import ConvHead
    from utils.recon_and_seg import recon_pi3

    decoder.scaled_dot_product_attention = sliced_attention
    encoder.MemEffAttention.forward = encoder_forward
    ConvHead.forward = batched_head(ConvHead.forward)

    run = recon_pi3.run_pi3
    recon_pi3.init_pi3 = lambda model_id, **_: (
        without_priors(recon_pi3.Pi3X.from_pretrained(model_id)).to(device).eval()
    )
    recon_pi3.run_pi3 = lambda video, **kwargs: run(video, **{**kwargs, "device": device})


def check_attention(device):
    """Stops before a long run if this Mac's sliced attention disagrees with PyTorch on the CPU."""
    make = torch.Generator().manual_seed(1)
    q, k, v = (torch.randn(2, 4, 300, 64, generator=make) for _ in range(3))
    expected = torch.nn.functional.scaled_dot_product_attention(q, k, v)
    actual = sliced_attention(q.to(device), k.to(device), v.to(device), limit=1 << 20).cpu()
    error = (actual - expected).abs().max().item()
    if not error < 1e-4:
        raise SystemExit(f"Attention on {device} is wrong by {error}. Update macOS or PyTorch.")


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
    if not torch.backends.mps.is_available():
        raise SystemExit("This solve needs an Apple silicon Mac with macOS 14 or newer.")
    if len(sys.argv) != 5:
        raise SystemExit(__doc__)
    checkout, weights, movie, destination = (Path(arg).resolve() for arg in sys.argv[1:])
    if not (weights / "model.safetensors").is_file() or not weights.name.endswith("Pi3X"):
        raise SystemExit("The weights folder must end in Pi3X and hold model.safetensors.")
    if not clean_checkout(checkout):
        raise SystemExit(f"Vista4D must be a clean checkout at {REVISION}.")
    sys.dont_write_bytecode = True
    check_attention("mps")
    adapt(checkout, "mps")
    sys.argv = command(checkout, weights, movie, destination, plate_size(movie))
    destination.mkdir(parents=True)
    runpy.run_path(sys.argv[0], run_name="__main__")
    write_receipt(checkout, weights, movie, destination)
    print(f"Solve finished: {destination}")
