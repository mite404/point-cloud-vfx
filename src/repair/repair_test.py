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


if __name__ == "__main__":
    check()
