import json
import sys
from contextlib import closing
from itertools import islice
from pathlib import Path

import cv2
import numpy as np
import OpenEXR

from src.conform.plate import decoded_pictures
from src.scene.inputs import world_from_solve
from src.solve.validate import cameras, read_depth

ROUTES = dict(noGuideDepth="new mask", outsidePlate="new camera", depthMismatch="paid repair")


def plate_taps(xy, z, plate, depth, solve_to_plate):
    # Snap numerical noise at exact pixel centres before finding the bilinear footprint.
    rounded = np.rint(xy)
    xy = np.where(np.abs(xy - rounded) < 1e-6, rounded, xy)
    height, width = plate.shape[:2]
    inside = ((xy >= 0) & (xy <= [width - 1, height - 1])).all(axis=1)
    xy = xy.clip([0, 0], [width - 1, height - 1])
    lo, hi = np.floor(xy).astype(int), np.ceil(xy).astype(int)
    fraction = xy - lo
    colour = np.zeros((len(z), 3))
    visible = inside.copy()
    # The solve stores half-float Z. A distinguishable foreground tap is never a match.
    with np.errstate(over="ignore"):
        stored_z = z.astype(depth.dtype)
    for i, j in ((0, 0), (1, 0), (0, 1), (1, 1)):
        px, py = (hi if i else lo)[:, 0], (hi if j else lo)[:, 1]
        u = np.floor((px + 0.5 - solve_to_plate[0, 2]) / solve_to_plate[0, 0]).astype(int)
        v = np.floor((py + 0.5 - solve_to_plate[1, 2]) / solve_to_plate[1, 1]).astype(int)
        known = (u >= 0) & (v >= 0) & (u < depth.shape[1]) & (v < depth.shape[0])
        reference = depth[v.clip(0, depth.shape[0] - 1), u.clip(0, depth.shape[1] - 1)]
        visible &= known & (reference > 0) & np.isfinite(reference) & (reference == stored_z)
        wx, wy = fraction[:, 0], fraction[:, 1]
        weight = (wx if i else 1 - wx) * (wy if j else 1 - wy)
        colour += plate[py, px] * weight[:, None]
    return inside, visible, colour


def blend(image, matte, feather, plate, source_depth, pixel, lens, centres, rays, pose, fit):
    counts = dict(repaired=0, **dict.fromkeys(ROUTES, 0))
    x0, y0, width, height = fit
    left, right, bottom, top = rays
    guide_height, guide_width = centres.shape[:2]
    weights = None
    if feather:
        distance = cv2.distanceTransform(np.pad(matte, 1), cv2.DIST_L2, cv2.DIST_MASK_PRECISE)
        weights = (distance[1:-1, 1:-1] / feather).clip(0, 1)
    # Bound intermediate arrays even when a matte covers the whole canvas.
    for row in range(0, image.shape[0], 32):
        y, x = np.nonzero(matte[row : row + 32])
        y += row
        u, v = (x + 0.5 - x0) / width, (y + 0.5 - y0) / height
        content = (u >= 0) & (v >= 0) & (u < 1) & (v < 1)
        gx = (u * guide_width).astype(int).clip(0, guide_width - 1)
        gy = (v * guide_height).astype(int).clip(0, guide_height - 1)
        z = centres[gy, gx, 2]
        keep = content & np.isfinite(z) & (z > 0)
        counts["noGuideDepth"] += int((~keep).sum())
        x, y, u, v, z = (a[keep] for a in (x, y, u, v, z))
        local = np.column_stack(
            (left + u * (right - left), top - v * (top - bottom), -np.ones(len(z)))
        )
        # Intersect each working ray with the source-camera Z plane through the point centre.
        # Sampling the ray rather than the centre preserves plate detail across a point splat.
        direction = local @ pose[:3, :3].T
        with np.errstate(divide="ignore", invalid="ignore"):
            distance = (z - pose[2, 3]) / direction[:, 2]
        in_front = np.isfinite(distance) & (distance > 0)
        counts["outsidePlate"] += int((~in_front).sum())
        x, y, z = x[in_front], y[in_front], z[in_front]
        source = direction[in_front, :2] * distance[in_front, None] + pose[:2, 3]
        solve_centres = source / z[:, None] * lens[:2] + lens[2:]
        xy = solve_centres * pixel.diagonal()[:2] + pixel[:2, 2] - 0.5
        inside, visible, colour = plate_taps(xy, z, plate, source_depth, pixel)
        counts["outsidePlate"] += int((~inside).sum())
        counts["depthMismatch"] += int((inside & ~visible).sum())
        counts["repaired"] += int(visible.sum())
        x, y = x[visible], y[visible]
        alpha = 1 if weights is None else weights[y, x, None]
        image[y, x, :3] = np.rint(image[y, x, :3] * (1 - alpha) + colour[visible] * alpha)
    return counts


def pixels(path, size, channels=None):
    image = cv2.imread(str(path), cv2.IMREAD_UNCHANGED)
    if (
        image is None
        or image.shape[:2] != size
        or image.dtype != np.uint8
        or (channels is None and image.ndim != 2)
        or (channels is not None and (image.ndim != 3 or image.shape[2] not in channels))
    ):
        raise ValueError(f"Unexpected 8-bit PNG format or dimensions: {path.name}")
    return image


def repair_frame(
    root, frame, names, plate, source_depth, pixel, lens, solve_from_world, fit, canvas, guide
):
    prefix = root / f"{frame + 1:05}"
    camera = json.loads(prefix.with_name(f"{prefix.name}-camera.json").read_text())
    path = root.parent / "frames" / f"{frame:05}.png"
    image = pixels(path, canvas, (3, 4))
    if camera is not None:
        with OpenEXR.File(f"{prefix}-repair.exr", separate_channels=True) as exr:
            world = np.stack([exr.channels()[key].pixels for key in "XYZ"], axis=-1)
        if world.shape[:2] != guide:
            raise ValueError("Repair pass dimensions do not match the guide clip")
        centres = world @ solve_from_world[:3, :3].T + solve_from_world[:3, 3]
        pose = solve_from_world @ np.asarray(camera["worldFromCamera"])
    claimed = np.zeros(canvas, dtype=bool)
    reports = []
    for defect in names:
        matte_path = root / f"{defect['id']}-{frame:05}.png"
        with matte_path.open("rb") as file:
            if file.read(26)[24:26] != b"\x08\x00":
                raise ValueError(f"{matte_path.name}: expected an 8-bit grayscale PNG")
        matte = pixels(matte_path, canvas)
        if np.any((matte != 0) & (matte != 255)):
            raise ValueError(f"{defect['id']} frame {frame}: matte must contain only 0 or 255")
        if np.any(claimed & (matte != 0)):
            raise ValueError(f"{defect['id']} frame {frame}: accepted mattes overlap")
        claimed |= matte != 0
        if camera is None:
            counts = dict(repaired=0, **dict.fromkeys(ROUTES, 0))
            counts["outsidePlate"] = int(np.count_nonzero(matte))
        else:
            counts = blend(
                image,
                matte,
                defect["feather"],
                plate,
                source_depth,
                pixel,
                lens,
                centres,
                camera["rays"],
                pose,
                fit,
            )
        reports.append(dict(id=defect["id"], frame=frame, **counts))
    if any(report["repaired"] for report in reports) and not cv2.imwrite(str(path), image):
        raise OSError(f"Could not write repaired frame {frame}")
    return reports


def repair(root, plan):
    defects = plan["defects"]
    active = [d for d in defects if d["decision"] == "accept"]
    if not active:
        return []
    solve = json.loads((root / "solve.json").read_text())
    width, height = (solve["solve"][key] for key in ("width", "height"))
    plate = tuple(solve["plate"][key] for key in ("width", "height"))
    affine, _, _ = world_from_solve(plan["scene"], solve["scale"])
    solve_from_world = np.linalg.inv(np.vstack((affine, [0, 0, 0, 1])))
    pixel = np.asarray(solve["pixelTransform"]["solveToPlate"])
    count = max(d["lastFrame"] for d in active) + 1
    view = tuple(plan["guide"][key] for key in ("height", "width"))
    canvas = tuple(plan["canvas"][key] for key in ("height", "width"))
    fit = tuple(plan["fit"][key] for key in ("x", "y", "width", "height"))
    reports = []
    with closing(
        decoded_pictures(
            root / "plate.mov", plate, "scale=in_color_matrix=bt709:in_range=tv,format=bgr24", count
        )
    ) as pictures:
        poses = cameras(root / "cameras.npz", solve["frameCount"])
        for frame, ((pose, lens), picture) in enumerate(
            zip(islice(poses, count), pictures, strict=True)
        ):
            selected = [d for d in active if d["firstFrame"] <= frame <= d["lastFrame"]]
            if selected:
                depth = read_depth(root / f"{frame:05}.exr", width, height)
                reports.extend(
                    repair_frame(
                        root,
                        frame,
                        selected,
                        picture,
                        depth,
                        pixel,
                        lens,
                        np.linalg.inv(pose) @ solve_from_world,
                        fit,
                        canvas,
                        view,
                    )
                )
    return reports


if __name__ == "__main__":
    root = Path(sys.argv[1])
    try:
        plan = json.loads((root / "plan.json").read_text())
        print(
            json.dumps(dict(routes=ROUTES, depthMatch="solve precision", frames=repair(root, plan)))
        )
    except (OSError, ValueError, RuntimeError) as error:
        print(json.dumps(dict(error=str(error))))
