import sys

import cv2 as cv
import numpy as np

WIDTH, HEIGHT = 480, 320
K = np.array([[380, 0, WIDTH / 2], [0, 380, HEIGHT / 2], [0, 0, 1]])


def texture(seed):
    rng = np.random.default_rng(seed)
    canvas = np.full((HEIGHT, WIDTH, 3), (45, 55, 65), dtype=np.uint8)
    for x, y in rng.integers([0, 0], [WIDTH, HEIGHT], (650, 2)):
        color = tuple(float(value) for value in rng.integers(70, 256, 3))
        cv.circle(canvas, (int(x), int(y)), int(rng.integers(2, 9)), color, -1)
    return canvas


def matched_luminance(seed):
    rng = np.random.default_rng(seed)
    tile = np.array([48] * 12 + [128] + [208] * 12, dtype=np.uint8)
    cells = rng.permuted(np.broadcast_to(tile, (64, 96, 25)), axis=2)
    gray = cells.reshape(64, 96, 5, 5).transpose(0, 2, 1, 3).reshape(HEIGHT, WIDTH)
    return cv.cvtColor(gray, cv.COLOR_GRAY2BGR)


def render(path, mode):
    back, front, other = (texture(seed) for seed in (11, 47, 99))
    mask = np.zeros((HEIGHT, WIDTH), dtype=np.uint8)
    if mode in {"arc", "arc-tail"}:
        mask[:, 20:110] = 255
        mask[:, 375:465] = 255
    else:
        mask[:, 25:175] = 255
    writer = cv.VideoWriter(
        path,
        cv.VideoWriter_fourcc(*"FFV1"),  # ty: ignore[missing-attribute] # opencv stubs omit it
        24,
        (WIDTH, HEIGHT),
    )
    assert writer.isOpened()
    x, y = np.meshgrid(np.arange(WIDTH, dtype=np.float32), np.arange(HEIGHT, dtype=np.float32))
    if mode == "matched-cut":
        back, other = (matched_luminance(seed) for seed in (63, 97))
    if mode in {"modest-cut", "steady-sweep"}:
        wall = np.hstack([back, front, other])
    if mode == "moving-cut":
        walls = (np.hstack([back, front]), np.hstack([other, texture(157)]))
    if mode == "blurred-pan":
        wall = np.hstack([back, front, other, texture(157)])
    length = {"arc-tail": 73, "slow-zoom": 171, "zoom-cut": 102}.get(mode, 49)
    for index in range(length):
        if mode == "blurred-pan":
            # A whip pan of 180 pixels per frame, smeared by a half-frame exposure.
            strip = np.roll(wall, -180 * index, axis=1)[:, : WIDTH + 90]
            writer.write(cv.blur(strip, (90, 1), anchor=(0, 0))[:, :WIDTH])
            continue
        if mode == "moving-cut":
            wall, offset = (walls[0], 6 * index) if index < 23 else (walls[1], 6 * (48 - index))
            writer.write(wall[:, offset : offset + WIDTH])
            continue
        if mode in {"modest-cut", "steady-sweep"}:
            offset = 16 * (index if mode == "steady-sweep" else int(index >= 23))
            writer.write(wall[:, offset : offset + WIDTH])
            continue
        if mode == "slat-pan":
            slats = np.where(((np.arange(WIDTH) + 7 * index) // 9) % 2, 210, 40)
            gray = np.broadcast_to(slats.astype(np.uint8), (HEIGHT, WIDTH))
            writer.write(cv.cvtColor(gray, cv.COLOR_GRAY2BGR))
            continue
        t = min(index, 48) / 48
        angle = 0.13 * t if mode in {"arc", "arc-tail", "pan", "moving-subject-pan"} else 0.0
        if mode == "framing-cut":
            angle = 0.18 if index >= 23 else 0.0
        if mode == "rapid-pan":
            angle = 0.35 * t + (0.18 if index >= 23 else 0.0)
        roll = t * np.deg2rad(45) if mode == "roll" else 0.0
        rotation = cv.Rodrigues(np.array([0, angle, roll]))[0]
        center = np.array([2.4 * np.sin(angle), 0, 2.4 * (1 - np.cos(angle))])
        translation = -rotation @ center if mode in {"arc", "arc-tail"} else np.zeros(3)
        lens = K.copy()
        if mode == "zoom":
            lens[:2, :2] *= 1 + 0.33 * t
        if mode in {"slow-zoom", "zoom-cut"}:
            lens[:2, :2] *= 1.02 ** ((index % 51 if mode == "zoom-cut" else index) / 17)

        far_plane, near_plane = (
            lens @ (rotation + np.outer(translation, [0, 0, 1 / depth])) @ np.linalg.inv(K)
            for depth in (8, 2)
        )
        frame = cv.warpPerspective(back, far_plane, (WIDTH, HEIGHT))
        if mode == "moving-subject-pan":
            near_plane = near_plane @ np.array([[1, 0, 27 * index / 17], [0, 1, 0], [0, 0, 1]])
        near = cv.warpPerspective(front, near_plane, (WIDTH, HEIGHT))
        occupied = cv.warpPerspective(mask, near_plane, (WIDTH, HEIGHT)) > 127
        frame[occupied] = near[occupied]
        if mode == "cut" and index >= 23:
            frame = other
        if mode == "zoom-cut" and index == 50:
            back, front = other, texture(157)
        if mode == "matched-cut":
            frame = back if index < 23 else other
        if mode == "arc-tail" and index >= 35:
            frame = cv.addWeighted(cv.GaussianBlur(frame, (101, 101), 30), 0.25, frame, 0, 55)
        if mode == "blur" and 17 <= index <= 27:
            frame = cv.GaussianBlur(frame, (29, 29), 8)
        if mode == "wobble":
            bend = x + np.float32(18 * np.sin(t * 6)) * np.cos(y / 21)
            frame = cv.remap(frame, bend, y, cv.INTER_LINEAR)
        if mode == "blank":
            frame = np.full_like(frame, 128)
        writer.write(frame)
    writer.release()


if __name__ == "__main__":
    render(*sys.argv[1:])
