import json
import sys
from os import fstat
from pathlib import Path
from typing import Any

import cv2
import numpy as np

KINDS = ("subject", "sky")
PNG_HEADER = b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR"


def mask_at(path, name, width, height, byte_limit):
    if not path.is_file():
        raise ValueError(f"Missing mask: {name}")
    with path.open("rb") as source:
        size = fstat(source.fileno()).st_size
        if size > byte_limit:
            raise ValueError(f"{name}: exceeds the encoded size limit of {byte_limit} bytes")
        header = source.read(33)
        # IMREAD_UNCHANGED alone accepts palette PNGs and non-PNG formats.
        if len(header) != 33 or not header.startswith(PNG_HEADER) or header[24:26] != b"\x08\x00":
            raise ValueError(f"{name}: expected an 8-bit grayscale PNG")
        if header[16:24] != width.to_bytes(4, "big") + height.to_bytes(4, "big"):
            raise ValueError(f"{name}: expected {width}x{height} pixels")
        if size < len(header):
            raise ValueError(f"{name}: changed while reading")
        data = header + source.read(size - len(header) + 1)
        if len(data) != size:
            raise ValueError(f"{name}: changed while reading")
    image = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_UNCHANGED)
    if image is None or image.shape != (height, width) or image.dtype != np.uint8:
        raise ValueError(f"{name}: expected a readable 8-bit grayscale PNG")
    return image > 127


def save(path, pixels):
    if not cv2.imwrite(str(path), pixels):
        raise OSError(f"Could not write {path}")


def compose(stage, plate, count, width, height, byte_limit, generation):
    for folder in (*KINDS, "overlays"):
        (stage / folder).mkdir()
    report: dict[str, Any] = dict(
        version=1,
        width=width,
        height=height,
        frameCount=count,
        generation=generation,
        frames=[],
        noSubject=[],
        suddenAreaChange=[],
        artistFrames=[],
        overlapPixels=0,
    )
    cap = cv2.VideoCapture(plate)
    previous = None
    try:
        for index in range(count):
            name = f"{index:05}.png"
            ok, frame = cap.read()
            if not ok or frame.shape[:2] != (height, width):
                raise ValueError(f"Invalid plate frame {name}")
            row = {"index": index}
            masks = []
            for kind in KINDS:
                relative = Path(kind) / name
                artist = stage / "mattes" / relative
                source = "artist" if artist.is_file() else "generated"
                folder = "mattes" if source == "artist" else "generated"
                masks.append(
                    mask_at(
                        stage / folder / relative,
                        Path(folder) / relative,
                        width,
                        height,
                        byte_limit,
                    )
                )
                row[kind] = source
            subject, sky = masks
            overlap = int(np.count_nonzero(subject & sky))
            sky &= ~subject
            area = int(np.count_nonzero(subject))
            row.update(
                subjectPixels=area, skyPixels=int(np.count_nonzero(sky)), overlapPixels=overlap
            )
            report["frames"].append(row)
            report["overlapPixels"] += overlap
            if area == 0:
                report["noSubject"].append(index)
            if previous is not None and abs(area - previous) > max(area, previous) / 2:
                report["suddenAreaChange"].append(index)
            if any(row[kind] == "artist" for kind in KINDS):
                report["artistFrames"].append(index)
            previous = area

            for kind, mask, color in [
                ("sky", sky, (255, 255, 0)),
                ("subject", subject, (0, 255, 255)),
            ]:
                pixels = mask.astype(np.uint8) * 255
                save(stage / kind / name, pixels)
                interior = cv2.erode(
                    pixels, np.ones((3, 3), np.uint8), borderType=cv2.BORDER_CONSTANT, borderValue=0
                )
                frame[pixels != interior] = color
            save(stage / "overlays" / name, frame)
        if cap.grab():
            raise ValueError(f"Unexpected plate frame {count:05}.png")
    finally:
        cap.release()
    (stage / "result.json").write_text(json.dumps(report, indent=2) + "\n")


if __name__ == "__main__":
    mode, directory, plate, count, width, height, limit, metadata = sys.argv[1:]
    stage = Path(directory)
    width, height, byte_limit = int(width), int(height), int(limit)
    try:
        if mode == "validate":
            for kind in KINDS:
                for path in sorted((stage / "mattes" / kind).glob("*.png")):
                    mask_at(path, path.relative_to(stage), width, height, byte_limit)
        else:
            compose(stage, plate, int(count), width, height, byte_limit, json.loads(metadata))
    except (ValueError, OSError, cv2.error) as err:
        print(json.dumps(str(err)))
    else:
        print("null")
