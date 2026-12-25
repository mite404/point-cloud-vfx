import cv2
import numpy as np

from src.repair.repair import blend


def check():
    height, width = 26, 42
    y, x = np.indices((height, width))
    plate = np.stack((x * 5, y * 7, 40 + (x >= 31) * 170), axis=-1).astype(np.uint8)
    cv2.rectangle(plate, (16, 6), (26, 18), (40, 70, 170), -1)
    cv2.putText(plate, "E", (17, 15), cv2.FONT_HERSHEY_SIMPLEX, 0.35, (240, 240, 240), 1)
    solve_to_plate = np.array([[2, 0, 2], [0, 2, 1], [0, 0, 1]])
    lens = np.array([20, 20, (width / 2 - 2) / 2, (height / 2 - 1) / 2])
    rays = [-width / 80, width / 80, -height / 80, height / 80]
    centres = np.zeros((height, width, 3))
    centres[..., 2] = 4
    # Solve at half resolution; this foreground object appears only in the source camera.
    source_depth = np.full((height // 2, width // 2), 4.0, dtype=np.float16)
    for offset in (0, 3, 7):
        expected = plate[y, (x + offset).clip(0, width - 1)]
        source_x = x + offset
        sign = (source_x >= 15) & (source_x < 27)
        edge = (source_x >= 28) & (source_x < 36)
        matte = ((y >= 5) & (y < 20) & (sign | edge)).astype(np.uint8)
        damaged = expected.copy()
        damaged[matte != 0] = [10, 20, 30]
        source_depth[:] = 4
        if offset == 3:
            source_depth[4:7, 10:12] = 3.95
        hidden = (y >= 9) & (y < 15) & (source_x >= 22) & (source_x < 26) & (matte != 0)
        if offset != 3:
            hidden[:] = False
        # Blender local Y points up and -Z forward; the source solve uses Y down and +Z forward.
        transform = np.diag([1.0, -1.0, -1.0, 1.0])
        transform[0, 3] = offset / 10
        repaired = damaged.copy()
        counts = blend(
            repaired,
            matte,
            2,
            plate,
            source_depth,
            solve_to_plate,
            lens,
            centres,
            centres,
            rays,
            transform,
            (0, 0, width, height),
        )
        np.testing.assert_array_equal(repaired[matte == 0], damaged[matte == 0])
        np.testing.assert_array_equal(repaired[hidden], damaged[hidden])
        assert counts["depthMismatch"] == hidden.sum()
        distance = cv2.distanceTransform(matte, cv2.DIST_L2, cv2.DIST_MASK_PRECISE)
        alpha = np.minimum(distance / 2, 1)[..., None]
        reference = np.rint(damaged * (1 - alpha) + expected * alpha).astype(np.uint8)
        np.testing.assert_allclose(repaired[~hidden], reference[~hidden], atol=1, rtol=0)


def check_enlarged_footprint():
    centres = np.zeros((8, 8, 3))
    centres[..., 2] = 4
    centres[:, 4] = np.nan
    centres[:, 6] = [0, 0, 5]
    native = np.zeros((16, 18, 3), dtype=np.uint8)
    matte = np.zeros(native.shape[:2], dtype=np.uint8)
    # At 2x, the native pixels immediately on either side of a guide edge mix both cells.
    matte[6, [1, 5, 8, 12]] = 255
    counts = blend(
        native,
        matte,
        0,
        np.full((8, 8, 3), 170, dtype=np.uint8),
        np.full((8, 8), 4, dtype=np.float16),
        np.eye(3),
        np.array([8, 8, 4, 4]),
        centres,
        centres,
        [-0.5, 0.5, -0.5, 0.5],
        np.diag([1.0, -1.0, -1.0, 1.0]),
        (1, 0, 16, 16),
    )
    assert native[6, 5, 0] == 170
    assert not native[6, [1, 8, 12]].any(), counts


def check_slanted_sign(scale):
    y, x = np.indices((24, 24))
    z = 1 / (0.25 + 0.004 * (x - 12) - 0.002 * (y - 12))
    depth = z.astype(np.float16)
    plate = np.stack((x * 9, y * 8, x * 4 + y * 3), axis=-1).astype(np.uint8)
    px, py = np.array([7, 13, 17]), np.array([8, 10, 15])
    nx, ny = px * scale, py * scale
    pose = np.diag([1.0, -1.0, -1.0, 1.0])
    pose[:3, 3] = [0.07, 0.05, 0]
    u, v = ((nx + 0.5) / scale - 12) / 24, ((ny + 0.5) / scale - 12) / 24
    # Intersect each moved view ray with the analytic plane, then evaluate the linear texture.
    distance = (1 - 24 * np.dot([0.004, -0.002], pose[:2, 3])) / (
        0.249 + 24 * (0.004 * u - 0.002 * v)
    )
    sx, sy = 24 * u + 11.5 + 24 * pose[0, 3] / distance, 24 * v + 11.5 + 24 * pose[1, 3] / distance
    expected = np.rint(np.stack((sx * 9, sy * 8, sx * 4 + sy * 3), axis=-1))
    solved_z = depth.astype(np.float64)
    centres = np.stack(
        ((x + 0.5 - 12) * solved_z / 24, (y + 0.5 - 12) * solved_z / 24, solved_z), axis=-1
    )
    depth[py[1], px[1] + 1] -= 0.05
    plate[py[1], px[1] + 1] = 250
    size = 24 * scale
    matte = np.zeros((size, size), dtype=np.uint8)
    matte[ny, nx] = 255
    damaged = np.zeros((size, size, 3), dtype=np.uint8)
    counts = blend(
        damaged,
        matte,
        0,
        plate,
        depth,
        np.eye(3),
        np.array([24, 24, 12, 12]),
        centres,
        centres,
        [-0.5, 0.5, -0.5, 0.5],
        pose,
        (0, 0, size, size),
    )
    assert counts["depthMismatch"] == 1 and counts["repaired"] == 2, counts
    np.testing.assert_array_equal(damaged[ny[1], nx[1]], [0, 0, 0])
    np.testing.assert_allclose(damaged[ny[[0, 2]], nx[[0, 2]]], expected[[0, 2]], atol=1, rtol=0)


if __name__ == "__main__":
    check()
    check_enlarged_footprint()
    check_slanted_sign(1)
    check_slanted_sign(2)
