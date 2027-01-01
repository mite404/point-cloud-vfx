import json
import shlex
import subprocess
import sys
from contextlib import ExitStack, closing
from pathlib import Path

import cv2
import numpy as np

from src.conform.plate import decoded_pictures, ffmpeg
from src.scene.inputs import world_from_solve

MODELS = {"384p": (672, 384, "384p49_step=30000"), "720p": (1280, 720, "720p49_step=3000")}
WAN = "Wan2.1-T2V-14B"
WAN_FOLDER = "./checkpoints/wan"
WAN_FILES = [
    "diffusion_pytorch_model*.safetensors",
    "models_t5_umt5-xxl-enc-bf16.pth",
    "Wan2.1_VAE.pth",
]
REVISION = "0aebdee6384af74868c1ce392719bbe619a405ef"


def fit(source, width, height):
    w, h = source
    scale = min(width / w, height / h)
    fw, fh = max(1, round(w * scale)), max(1, round(h * scale))
    left, top = (width - fw) // 2, (height - fh) // 2
    return (fw, fh), dict(left=left, right=width - fw - left, top=top, bottom=height - fh - top)


def camera_archive(path, frames, calibration, guide_size, fitted, padding):
    affine, basis, _ = world_from_solve(calibration, dict(units="solve"))
    poses = np.array([frame["pose"] for frame in frames], dtype=np.float64)
    k = np.array([frame["k"] for frame in frames], dtype=np.float64)
    # The replay needs the exact matrix, so a scaled camera arrives with its scale.
    rotations = poses[:, :3, :3] / np.linalg.norm(poses[:, :3, :3], axis=1, keepdims=True)
    if (
        not np.allclose(rotations.transpose(0, 2, 1) @ rotations, np.eye(3), atol=1e-5)
        or not np.allclose(np.linalg.det(rotations), 1, atol=1e-5)
        or np.any(k[:, :2] <= 0)
    ):
        raise ValueError("Vista4D requires rigid cameras with positive focal lengths")
    # Undo scene alignment in world space and Blender's Y-up/Z-back camera axes locally.
    poses[:, :3, :3] = basis.T @ rotations @ np.diag([1, -1, -1])
    poses[:, :3, 3] = np.linalg.solve(affine[:, :3], (poses[:, :3, 3] - affine[:, 3]).T).T
    ratio = np.asarray(fitted) / guide_size
    k[:, :2] *= ratio
    k[:, 2:] = k[:, 2:] * ratio + [padding["left"], padding["top"]]
    np.savez(path, cam_c2w=poses.astype(np.float32), intrinsics=k.astype(np.float32))


def read_png(path, size, colour=False):
    mode = cv2.IMREAD_COLOR if colour else cv2.IMREAD_GRAYSCALE
    image = cv2.imread(str(path), mode)
    if image is None or image.shape[:2] != size[::-1]:
        raise ValueError(f"Missing or invalid {'guide colour' if colour else 'mask'}: {path.name}")
    return image if colour else (image > 127).astype(np.uint8) * 255


def encode(path, width, height):
    return ffmpeg(
        [
            "-f",
            "rawvideo",
            "-pixel_format",
            "bgr24",
            "-video_size",
            f"{width}x{height}",
            "-framerate",
            "24",
            "-i",
            "pipe:0",
            "-an",
            "-vf",
            "setsar=1",
            "-c:v",
            "libx264rgb",
            "-qp",
            "0",
            "-preset",
            "fast",
            "-threads",
            "2",
            str(path),
        ],
        stdin=subprocess.PIPE,
    )


def write_recipe(path, settings, name, width, height, variant, padding, fitted, count):
    model = f"./checkpoints/vista4d/{variant}"
    checkpoint, config = f"{model}/dit.pth", f"{model}/config.yaml"
    tokenizer = "google/*"
    flags = {
        "model_id_with_origin_paths": ",".join(f"{WAN}:{file}" for file in WAN_FILES),
        "tokenizer_id_with_origin_path": f"{WAN}:{tokenizer}",
        "local_model_folder": WAN_FOLDER,
        "vista4d_checkpoint": checkpoint,
        "vista4d_config_path": config,
        "input_folder": f"./{name}",
        "output_folder": f"./{name}-generated",
        "height": str(height),
        "width": str(width),
        "num_frames": str(count),
        "seed": str(settings["seed"]),
    }
    args = ["python3", "-m", "scripts.inference.inference"]
    for key, value in flags.items():
        args.extend((f"--{key}", value))
    args.append(f"--prompt={settings['prompt']}")
    recipe = {
        **settings,
        "vistaRevision": REVISION,
        "width": width,
        "height": height,
        "frameCount": count,
        "fps": 24,
        "fitted": dict(width=fitted[0], height=fitted[1]),
        "padding": padding,
        "modelFiles": [
            checkpoint,
            config,
            *[f"{WAN_FOLDER}/{WAN}/{f}" for f in [*WAN_FILES, tokenizer]],
        ],
        "command": shlex.join(args),
    }
    path.write_text(json.dumps(recipe, indent=2) + "\n", encoding="utf-8")


def write_bundle(request):
    settings, output = request["settings"], Path(request["staging"])
    width, height, variant = MODELS[settings["size"]]
    plate_size = tuple(request["plateRaster"][axis] for axis in ("width", "height"))
    guide_size = tuple(request["guideRaster"][axis] for axis in ("width", "height"))
    frames = request["frames"]
    fitted, padding = fit(plate_size, width, height)
    camera_archive(
        output / "cameras_tgt.npz",
        frames,
        request.get("calibration", {}),
        guide_size,
        fitted,
        padding,
    )

    def resize(image, mask=False):
        if mask:
            interpolation = cv2.INTER_NEAREST_EXACT
        else:
            interpolation = (
                cv2.INTER_AREA
                if all(a <= b for a, b in zip(fitted, image.shape[1::-1], strict=True))
                else cv2.INTER_LINEAR
            )
        return cv2.copyMakeBorder(
            cv2.resize(image, fitted, interpolation=interpolation),
            padding["top"],
            padding["bottom"],
            padding["left"],
            padding["right"],
            cv2.BORDER_CONSTANT,
        )

    folders = ["alpha_mask_src", "dynamic_mask_src", "alpha_mask_pc", "dynamic_mask_pc"]
    for folder in folders:
        (output / folder).mkdir()
    alpha_src = resize(np.full(plate_size[::-1], 255, dtype=np.uint8), mask=True)
    guide, masks = Path(request["guide"]) / "frames", Path(request["masks"])
    source = decoded_pictures(
        request["plate"], plate_size, "scale=in_color_matrix=bt709:in_range=tv,format=bgr24"
    )
    with ExitStack() as stack:
        plate_writer, guide_writer = [
            stack.enter_context(encode(output / f"video_{kind}.mp4", width, height))
            for kind in ("src", "pc")
        ]
        stack.enter_context(closing(source))
        for index, (plate, _) in enumerate(zip(source, frames, strict=True)):
            name, prefix = f"{index:05}.png", f"{index + 1:05}"
            plate_matte = read_png(masks / name, plate_size)
            colour = read_png(guide / f"{prefix}-colour.png", guide_size, colour=True)
            coverage = read_png(guide / f"{prefix}-coverage.png", guide_size)
            subject = read_png(guide / f"{prefix}-subject.png", guide_size)
            colour[coverage == 0] = 0
            alpha_pc = resize(coverage, mask=True)
            point_cloud = resize(colour)
            point_cloud[alpha_pc == 0] = 0
            dynamic_pc = resize(subject, mask=True) & alpha_pc
            for folder, mask in zip(
                folders,
                [alpha_src, resize(plate_matte, mask=True), alpha_pc, dynamic_pc],
                strict=True,
            ):
                if not cv2.imwrite(str(output / folder / name), mask):
                    raise OSError(f"Could not write {folder}/{name}")
            plate_writer.stdin.write(resize(plate).tobytes())
            guide_writer.stdin.write(point_cloud.tobytes())
        plate_writer.stdin.close()
        guide_writer.stdin.close()
    write_recipe(
        output / "recipe.json",
        settings,
        request["name"],
        width,
        height,
        variant,
        padding,
        fitted,
        len(frames),
    )


if __name__ == "__main__":
    try:
        cv2.setNumThreads(2)
        write_bundle(json.load(sys.stdin))
    except (ValueError, OSError, cv2.error) as error:
        sys.exit(str(error))
