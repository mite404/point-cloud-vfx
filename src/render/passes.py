import json
import sys

import cv2
import numpy as np
import OpenEXR


def split(path, layer, hole_colour, prefix=None, reference=None):
    with OpenEXR.File(path, separate_channels=True) as image:
        channels = {
            name: channel.pixels for part in image.parts for name, channel in part.channels.items()
        }
    alpha = channels[f"{layer}.Combined.A"]
    covered = alpha > 0
    if prefix is not None:
        linear = np.stack([channels[f"{layer}.Combined.{c}"] for c in "BGR"], axis=-1)
        linear[covered] /= alpha[covered, None]
        linear = linear.clip(0, 1)
        srgb = np.where(linear <= 0.0031308, 12.92 * linear, 1.055 * linear ** (1 / 2.4) - 0.055)
        colour = np.rint(srgb * 255).astype(np.uint8)
        colour[~covered] = hole_colour[::-1]
        depth = channels[f"{layer}.Depth.Z"].copy()
        # Cycles' single-sample Z can miss an edge that the multisample colour hits.
        edges = covered & (depth == np.float32(1e10))
        depth[edges] = channels[f"{layer}.F012EdgeDistance.X"][edges] / alpha[edges]
        depth[~covered] = np.inf
        matte = channels[f"{layer}.F012VisibleSubject.X"].clip(0, 1)
        matte[~covered] = 0
        for suffix, pixels in (
            ("colour", colour),
            ("coverage", covered.astype(np.uint8) * 255),
            ("subject", np.rint(matte * 255).astype(np.uint8)),
        ):
            if reference is not None:
                mode = cv2.IMREAD_COLOR if suffix == "colour" else cv2.IMREAD_GRAYSCALE
                if not np.array_equal(cv2.imread(f"{reference}-{suffix}.png", mode), pixels):
                    return dict(mismatch=suffix)
                continue
            if not cv2.imwrite(f"{prefix}-{suffix}.png", pixels):
                raise OSError(f"Could not write {suffix} PNG")
        if reference is None:
            with OpenEXR.File({}, {"Z": depth}) as image:
                image.write(f"{prefix}-depth.exr")
        else:
            with OpenEXR.File(f"{reference}-depth.exr") as image:
                approved = image.channels()["Z"].pixels
                # A replayed quaternion can move a ray by a few float32 rounding steps.
                if approved.shape != depth.shape or not np.allclose(
                    depth, approved, atol=1e-6, rtol=1e-5
                ):
                    return dict(mismatch="depth")
    return dict(
        holeShare=float((~covered).mean()), softEdgeShare=float((covered & (alpha < 0.999)).mean())
    )


if __name__ == "__main__":
    path, layer, colour, *output = sys.argv[1:]
    print(json.dumps(split(path, layer, json.loads(colour), *output)))
