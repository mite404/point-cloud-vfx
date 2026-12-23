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


def render(path, mode):
    back, front, other = (texture(seed) for seed in (11, 47, 99))
    mask = np.zeros((HEIGHT, WIDTH), dtype=np.uint8)
    mask[:, 25:175] = 255
    writer = cv.VideoWriter(path, cv.VideoWriter_fourcc(*"FFV1"), 24, (WIDTH, HEIGHT))
    assert writer.isOpened()
    x, y = np.meshgrid(np.arange(WIDTH, dtype=np.float32), np.arange(HEIGHT, dtype=np.float32))
    for index in range(49):
        t = index / 48
        angle = 0.13 * t if mode in {"arc", "pan"} else 0.0
        rotation = cv.Rodrigues(np.array([0, angle, 0]))[0]
        center = np.array([2.4 * np.sin(angle), 0, 2.4 * (1 - np.cos(angle))])
        translation = -rotation @ center if mode == "arc" else np.zeros(3)
        lens = K.copy()
        if mode == "zoom":
            lens[:2, :2] *= 1 + 0.33 * t

        far_plane, near_plane = (
            lens @ (rotation + np.outer(translation, [0, 0, 1 / depth])) @ np.linalg.inv(K)
            for depth in (8, 2)
        )
        frame = cv.warpPerspective(back, far_plane, (WIDTH, HEIGHT))
        near = cv.warpPerspective(front, near_plane, (WIDTH, HEIGHT))
        occupied = cv.warpPerspective(mask, near_plane, (WIDTH, HEIGHT)) > 127
        frame[occupied] = near[occupied]
        if mode == "cut" and index >= 23:
            frame = other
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
