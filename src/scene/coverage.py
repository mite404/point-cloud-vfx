import json
import sys
from pathlib import Path

import cv2
import numpy as np

TILE = (384, 32)


def picture(root, pass_name, frame):
    path = root / pass_name / f"frame_{frame:04}.png"
    image = cv2.imread(str(path), cv2.IMREAD_UNCHANGED)
    if image is None or image.ndim != 3 or image.shape[2] != 4:
        raise ValueError(f"Missing RGBA coverage render: {path}")
    return image


def measure(root, frame):
    combined = picture(root, "combined", frame)
    holes = combined[:, :, 3] == 0
    subject_hits = np.zeros(holes.shape, bool)
    area = np.zeros(holes.shape, np.uint8)
    branches = ("original", "reflected") if (root / "reflected").is_dir() else ("original",)
    for branch in branches:
        mask = picture(root, branch, frame)[:, :, 3] > 0
        subject_hits |= mask
        hits = cv2.findNonZero(mask.astype(np.uint8))
        if hits is not None:
            cv2.fillConvexPoly(area, cv2.convexHull(hits), 1)
    subject_holes = (area != 0) & ~subject_hits
    pixels = int(area.sum())
    return (
        dict(
            frame=frame,
            frameHoleShare=float(holes.mean()),
            subjectHoleShare=float(subject_holes.sum() / pixels) if pixels else None,
        ),
        combined[:, :, :3],
        holes,
        subject_holes,
    )


def tile(root, row):
    _, colour, holes, subject_holes = measure(root, row["frame"])
    height, width = holes.shape
    colour[subject_holes] = (0, 180, 255)
    colour[holes] = (255, 0, 255)
    tile_width, label_height = TILE
    size = (tile_width, max(1, round(height * tile_width / width)))
    image = cv2.resize(colour, size, interpolation=cv2.INTER_NEAREST)
    banner = np.full((label_height, tile_width, 3), 25, np.uint8)
    subject = row["subjectHoleShare"]
    subject_label = "n/a" if subject is None else f"{subject:.1%}"
    label = (
        f"Frame {row['frame']}   Frame holes {row['frameHoleShare']:.1%}   Subject {subject_label}"
    )
    cv2.putText(
        banner, label, (8, 21), cv2.FONT_HERSHEY_SIMPLEX, 0.46, (255, 255, 255), 1, cv2.LINE_AA
    )
    return np.vstack((banner, image))


def report(root, destination, count):
    frames = [measure(root, frame)[0] for frame in range(1, count + 1)]
    worst = sorted(frames, key=lambda row: -row["frameHoleShare"])
    subjects = sorted(
        (row for row in frames if row["subjectHoleShare"] is not None),
        key=lambda row: -row["subjectHoleShare"],
    )
    selected = list({row["frame"]: row for row in worst[:3] + subjects[:3]}.values())
    images = [tile(root, row) for row in selected]
    if len(images) % 2:
        images.append(np.zeros_like(images[0]))
    sheet = np.vstack([np.hstack(images[i : i + 2]) for i in range(0, len(images), 2)])
    height, width = picture(root, "combined", 1).shape[:2]
    banner = np.full((32, sheet.shape[1], 3), 25, np.uint8)
    label = f"{width} x {height}, 4 samples | Magenta: frame holes | Orange: subject hull gaps"
    cv2.putText(
        banner, label, (8, 21), cv2.FONT_HERSHEY_SIMPLEX, 0.55, (255, 255, 255), 1, cv2.LINE_AA
    )
    if not cv2.imwrite(str(destination / "coverage.png"), np.vstack((banner, sheet))):
        raise OSError("Cannot write coverage contact sheet")
    with (destination / "result.json").open("x") as out:
        json.dump(
            dict(
                resolution=dict(width=width, height=height),
                samples=4,
                worstFrame=worst[0]["frame"],
                worstSubjectFrame=subjects[0]["frame"] if subjects else None,
                sheetFrames=[row["frame"] for row in selected],
                frames=frames,
            ),
            out,
            indent=2,
        )
        out.write("\n")


if __name__ == "__main__":
    report(Path(sys.argv[1]), Path(sys.argv[2]), int(sys.argv[3]))
