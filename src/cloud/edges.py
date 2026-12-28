"""Rebuilds outlines, where the solve blurs depth and the plate blurs colour across a jump."""

import cv2
import numpy as np

EDGE_JUMP = 0.05
# Pixel sizes below were tuned on a 1920-pixel solve and shrink with smaller ones.
TUNED_SIZE = 1920
REACH = 5
SPECK = 60
WALL_COLOUR = 6
WALL_DEPTH = 1.3
STRAY_SHARE = 0.1


def scaled(pixels, shape):
    return max(1, round(pixels * max(shape[:2]) / TUNED_SIZE))


def disc(radius):
    return cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * radius + 1,) * 2)


def grow(mask, radius):
    return cv2.dilate(mask.astype(np.uint8), disc(radius)) > 0


def shrink(mask, radius):
    return cv2.erode(mask.astype(np.uint8), disc(radius)) > 0


def measured(depth):
    return np.isfinite(depth) & (depth > 0)


def usable(depth):
    valid = measured(depth)
    edges = np.zeros_like(valid)
    for a, b in ((np.s_[:, :-1], np.s_[:, 1:]), (np.s_[:-1, :], np.s_[1:, :])):
        with np.errstate(invalid="ignore"):
            jump = np.abs(depth[a] - depth[b]) > EDGE_JUMP * np.minimum(depth[a], depth[b])
        edge = valid[a] & valid[b] & jump
        edges[a] |= edge
        edges[b] |= edge
    return valid & ~edges


def nearest(values, good):
    """Gives every pixel the value of the nearest good pixel. Needs at least one good pixel."""
    _, labels = cv2.distanceTransformWithLabels(
        (~good).astype(np.uint8), cv2.DIST_L2, 5, labelType=cv2.DIST_LABEL_PIXEL
    )
    table = np.zeros((labels.max() + 1, *values.shape[2:]), values.dtype)
    table[labels[good]] = values[good]
    return table[labels]


def clean_set(depth, colours):
    """Moves blurred outline pixels onto the near or far surface. Returns depth, keep, colours
    and the pixels it treated as an outline."""
    valid = measured(depth)
    reach = scaled(REACH, depth.shape)
    near = cv2.erode(np.where(valid, depth, np.inf).astype(np.float32), disc(reach))
    far = cv2.dilate(np.where(valid, depth, 0).astype(np.float32), disc(reach))
    with np.errstate(invalid="ignore", over="ignore"):
        zone = grow(valid & ~usable(depth), reach) & valid & (far > near * (1 + EDGE_JUMP))
        front = zone & (depth * depth < near * far)
    back = zone & ~front
    steady = valid & ~zone
    if not steady.any():
        return depth, usable(depth), colours, zone
    snapped = np.where(front, near, np.where(back, far, depth)).astype(np.float32)
    # Plate colour mixes both surfaces here, so take it from further inside the same one.
    rim = front & grow(back, reach)
    with np.errstate(invalid="ignore", divide="ignore"):
        same = np.abs(nearest(snapped, steady) / snapped - 1) < EDGE_JUMP
    painted = np.where((rim & same)[..., None], nearest(colours, steady), colours)
    fringe = scaled(2, depth.shape)
    drop = (
        (back & grow(front, fringe))
        | (front & grow(back, scaled(1, depth.shape)))
        | (rim & ~same & grow(back, fringe))
    )
    return snapped, valid & ~drop, painted, zone


def trim_matte(subject, depth, colours):
    """Drops matte pixels near its outline that match the wall behind, then loose specks."""
    shape = subject.shape
    matte = shrink(subject, scaled(1, shape))
    outside = measured(depth) & ~grow(subject, scaled(6, shape))
    if outside.any():
        lab = cv2.cvtColor(cv2.GaussianBlur(colours, (3, 3), 0), cv2.COLOR_RGB2LAB)
        lab = lab.astype(np.float32) * np.array([0.6, 1, 1], np.float32)
        wall = nearest(lab, ~grow(subject, scaled(4, shape)))
        body = np.full(shape, np.inf, np.float32)
        count, blobs = cv2.connectedComponents(matte.astype(np.uint8), connectivity=8)
        for blob in range(1, count):
            here = blobs == blob
            if (known := depth[here & measured(depth)]).size:
                body[here] = np.median(known)
        # Feet share the floor's depth and often its colour, so only a distant wall counts.
        distant = nearest(depth, outside) > WALL_DEPTH * body
        matches = np.linalg.norm(lab - wall, axis=2) < WALL_COLOUR
        matte &= shrink(subject, scaled(9, shape)) | ~(distant & matches)
    closed = cv2.morphologyEx(matte.astype(np.uint8), cv2.MORPH_CLOSE, disc(scaled(1, shape)))
    sigma = 1.2 * min(1, max(shape) / TUNED_SIZE)
    smooth = cv2.GaussianBlur((closed & subject).astype(np.float32), (0, 0), sigma) > 0.5
    _, blobs, stats, _ = cv2.connectedComponentsWithStats(smooth.astype(np.uint8), connectivity=8)
    large = stats[:, cv2.CC_STAT_AREA] >= SPECK * min(1, max(shape) / TUNED_SIZE) ** 2
    return smooth & large[blobs]


def clean_subject(depth, snapped, subject, colours):
    """Trims the matte and gives stray depths inside it the nearest depth on the body.
    Takes the solved depth and the outline-snapped depth from clean_set."""
    matte = trim_matte(subject, depth, colours)
    _, blobs, stats, _ = cv2.connectedComponentsWithStats(matte.astype(np.uint8), connectivity=8)
    # A body is one smooth surface. Pieces cut off from it by a depth jump are the wall or blur.
    _, pieces, areas, _ = cv2.connectedComponentsWithStats(
        (matte & usable(snapped)).astype(np.uint8), connectivity=4
    )
    body = (pieces > 0) & (
        areas[pieces, cv2.CC_STAT_AREA] >= STRAY_SHARE * stats[blobs, cv2.CC_STAT_AREA]
    )
    if not body.any():
        return depth, matte & usable(depth)
    return np.where(matte & ~body, nearest(snapped, body), snapped), matte
