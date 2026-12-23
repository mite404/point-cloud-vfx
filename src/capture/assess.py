import base64
import json
import math
import subprocess
import sys

import cv2 as cv
import numpy as np

SHEET = "contact-sheet.jpg"
ANALYSIS_WIDTH = 640


def frame_times(source):
    probe = subprocess.run(
        [
            "ffprobe",
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_frames",
            "-show_entries",
            "frame=best_effort_timestamp_time",
            "-of",
            "json",
            source,
        ],
        check=True,
        capture_output=True,
    )
    times = [
        float(frame["best_effort_timestamp_time"]) for frame in json.loads(probe.stdout)["frames"]
    ]
    if (
        not times
        or not all(map(math.isfinite, times))
        or any(a > b for a, b in zip(times, times[1:], strict=False))
    ):
        raise ValueError("Missing or unordered source timestamps")
    return times


def fitted_motion(before, after, shape):
    points, descriptors = before
    next_points, next_descriptors = after
    if descriptors is None or next_descriptors is None or len(next_descriptors) < 2:
        return None

    matches = cv.BFMatcher().knnMatch(descriptors, next_descriptors, k=2)
    good = [a for a, b in matches if a.distance < 0.72 * b.distance]
    if len(good) < 24:
        return None
    start = np.float32([points[m.queryIdx].pt for m in good])
    stop = np.float32([next_points[m.trainIdx].pt for m in good])
    model, inlier = cv.findHomography(start, stop, cv.USAC_MAGSAC, 2.0)
    if model is None:
        return None

    height, width = shape
    cells = np.minimum((start / [width, height] * [4, 8]).astype(int), [3, 7])
    inlier = inlier.ravel().astype(bool)
    supported = cells[inlier]
    if len(supported) < 20 or len(np.unique(supported // [1, 2], axis=0)) < 6:
        return None

    residual = stop - cv.perspectiveTransform(start[None], model)[0]
    # One outlier cluster is not convincing. Require repeatable, spatially coherent motion.
    coherent = {}
    for x, y in np.unique(cells, axis=0):
        local = residual[(cells == [x, y]).all(axis=1)]
        median = np.median(local, axis=0)
        size = np.linalg.norm(median)
        if (
            len(local) >= 4
            and size >= 2.8
            and np.median(np.linalg.norm(local - median, axis=1)) < max(1.5, size * 0.4)
        ):
            coherent[int(x), int(y)] = median

    bent_rows = [
        y
        for y in range(8)
        if any(
            sum(
                r == y and sign * dx > 2.8 and abs(dy) < abs(dx) / 2
                for (_, r), (dx, dy) in coherent.items()
            )
            >= 3
            for sign in (-1, 1)
        )
    ]
    row_bend = len(bent_rows) >= 2 and any(
        len(set(supported[supported[:, 1] == y, 0])) >= 3
        for y in range(bent_rows[0] + 1, bent_rows[-1])
        if y not in bent_rows
    )
    aligned = [(y, delta) for (_, y), delta in coherent.items()]
    layered = any(
        len(
            {
                y
                for y, candidate in aligned
                if np.linalg.norm(candidate - reference) < max(2, np.linalg.norm(reference) * 0.45)
            }
        )
        >= 3
        for reference in coherent.values()
    )
    grid = np.float32([[[x * width, y * height] for y in (0.2, 0.5, 0.8) for x in (0.2, 0.5, 0.8)]])
    mapped = cv.perspectiveTransform(grid, model)[0]
    if not np.isfinite(mapped).all():
        return None
    motion = np.median(np.linalg.norm(mapped - grid[0], axis=1))
    horizontal = (mapped[[2, 5, 8]] - mapped[[0, 3, 6]])[:, 0] / (0.6 * width)
    vertical = (mapped[[6, 7, 8]] - mapped[[0, 1, 2]])[:, 1] / (0.6 * height)
    scale = np.r_[horizontal, vertical] - 1
    # Perspective alone can change scale; require similar scale changes across both axes.
    zoom = (min(scale) > 0.025 or max(scale) < -0.025) and np.ptp(scale) < 0.045
    return bool(layered and motion >= 2.0 and not row_bend), bool(zoom), bool(row_bend)


def contact_sheet(tiles):
    width, height = 256, 170
    sheet = np.full((math.ceil(len(tiles) / 4) * height, 4 * width, 3), 24, np.uint8)
    for i, (index, seconds, frame) in enumerate(tiles):
        x, y = (i % 4) * width, (i // 4) * height
        h, w = frame.shape[:2]
        scale = min((width - 8) / w, (height - 30) / h)
        image = cv.resize(frame, (max(1, round(w * scale)), max(1, round(h * scale))))
        h, w = image.shape[:2]
        left = x + (width - w) // 2
        top = y + (height - 24 - h) // 2
        sheet[top : top + h, left : left + w] = image
        cv.putText(
            sheet,
            f"Frame {index}  |  {seconds:.3f}s",
            (x + 8, y + height - 8),
            cv.FONT_HERSHEY_SIMPLEX,
            0.5,
            (242, 242, 242),
            1,
            cv.LINE_AA,
        )
    ok, jpeg = cv.imencode(".jpg", sheet)
    if not ok:
        raise ValueError("Could not write the contact sheet")
    return base64.b64encode(jpeg).decode("ascii")


def contiguous(indexes):
    ranges = []
    for index in indexes:
        if ranges and ranges[-1][1] == index - 1:
            ranges[-1][1] = index
        else:
            ranges.append([index, index])
    return ranges


def finding(status, ranges, evidence, action):
    return dict(
        status=status,
        ranges=[dict(start=a, end=b) for a, b in ranges],
        evidence=evidence,
        action=action,
    )


def measure(source, times):
    tiles, cuts, scores, motion = [], [], [], []
    unknown_cuts = []
    sample_indexes = set(np.round(np.linspace(0, len(times) - 1, min(len(times), 12))).astype(int))
    capture = cv.VideoCapture(source, cv.CAP_FFMPEG)
    capture.set(cv.CAP_PROP_ORIENTATION_AUTO, 1)
    sift = cv.SIFT_create(nfeatures=900)
    previous_gray = previous_thumb = previous_features = None
    anchor = 0
    try:
        for index, seconds in enumerate(times):
            ok, frame = capture.read()
            if not ok:
                raise ValueError(f"Could not decode source frame {index}")
            h, w = frame.shape[:2]
            scale = min(1, ANALYSIS_WIDTH / max(w, h))
            frame = cv.resize(
                frame,
                (max(1, round(w * scale)), max(1, round(h * scale))),
                interpolation=cv.INTER_AREA,
            )
            if index in sample_indexes:
                tiles.append((index, seconds, frame))
            gray = cv.cvtColor(frame, cv.COLOR_BGR2GRAY)
            scores.append((float(cv.Laplacian(gray, cv.CV_32F).var()), float(gray.std())))
            thumb = cv.resize(gray, (96, 64), interpolation=cv.INTER_AREA)
            boundary = False
            if index > 0 and cv.absdiff(thumb, previous_thumb).mean() > 11:
                continuity = fitted_motion(
                    sift.detectAndCompute(previous_gray, None),
                    sift.detectAndCompute(gray, None),
                    gray.shape,
                )
                if continuity is None:
                    boundary = True
                    if min(scores[-1][0], scores[-2][0]) > 18:
                        cuts.append((index - 1, index))
                    else:
                        unknown_cuts.append((index - 1, index))
            if index == 0 or boundary:
                anchor = index
                previous_features = sift.detectAndCompute(gray, None)
            elif seconds - times[anchor] >= 0.68 or index == len(times) - 1:
                features = sift.detectAndCompute(gray, None)
                fit = fitted_motion(previous_features, features, gray.shape)
                if fit is not None:
                    motion.append(((anchor, index), fit))
                anchor, previous_features = index, features
            previous_gray, previous_thumb = gray, thumb
        if capture.read()[0]:
            raise ValueError("Decoder and timestamp frame counts disagree")
    finally:
        capture.release()
    return tiles, cuts, unknown_cuts, scores, motion


def assess(source):
    cv.setNumThreads(1)
    times = frame_times(source)
    tiles, cuts, unknown_cuts, scores, motion = measure(source, times)
    whole = [(0, len(times) - 1)]
    sharpness, contrast = np.array(scores).T
    typical = np.percentile(sharpness, 80)
    blurred = contiguous(
        np.flatnonzero((contrast > 9) & (sharpness < max(8, typical * 0.3))).tolist()
    )
    layered = [span for span, fit in motion if fit[0]]
    zoom = [span for span, fit in motion if fit[1]]
    wobble = [span for span, fit in motion if fit[2]]
    spans = [span for span, _ in motion]
    enough = len(motion) >= 2
    blurred_count = sum(b - a + 1 for a, b in blurred)
    if cuts:
        cut_finding = finding(
            "risk",
            cuts,
            "Abrupt image change without matching scene geometry.",
            "Make a new trim on one side of each cut. Assess that trim as a new shot.",
        )
    elif unknown_cuts or not enough:
        cut_finding = finding(
            "unknown",
            unknown_cuts or whole,
            "Too little matching detail to verify continuity.",
            "Check the source for edits. Use a single continuous trim.",
        )
    else:
        cut_finding = finding(
            "clear",
            whole,
            "No hard cut detected between adjacent frames.",
            "Check the trim against the source before solving.",
        )
    findings = dict(
        cuts=cut_finding,
        blur=finding(
            "risk" if blurred else "clear" if typical > 18 else "unknown",
            blurred or whole,
            f"{blurred_count} soft frames; 80th percentile Laplacian variance {typical:.1f}.",
            "Use a faster shutter and add light, or trim the soft frames."
            if blurred
            else "Check edge sharpness and focus at full size.",
        ),
        zoom=finding(
            "risk" if zoom else "clear" if enough else "unknown",
            zoom or spans or whole,
            f"{len(zoom)} of {len(motion)} fitted intervals showed uniform image scaling. "
            "Lens zoom or camera motion can cause this.",
            "Lock focal length and disable digital zoom. Check for a push-in or stabilization.",
        ),
        rollingShutter=finding(
            "risk" if len(wobble) >= 2 else "unknown" if wobble or not enough else "clear",
            wobble or spans or whole,
            f"{len(wobble)} of {len(motion)} fitted intervals showed broad horizontal shifts "
            "that changed by row. This cue does not measure sensor readout.",
            "Repeat the move more slowly if edges wobble. Review vertical lines at full size.",
        ),
    )
    if len(layered) >= 2 and not wobble:
        parallax = finding(
            "pass",
            layered,
            f"Coherent local shifts survived the global homography in {len(layered)} intervals "
            "with scene motion.",
            "Check framing. Confirm shifting features belong to fixed objects at different depths.",
        )
    elif enough and not layered and not wobble:
        parallax = finding(
            "weak",
            spans,
            f"None of {len(motion)} fitted intervals showed repeatable local shifts beyond a "
            "global warp with scene motion. A pan or zoom alone cannot establish translation.",
            "Move the camera past visible near and far fixed objects with focal length locked.",
        )
    else:
        parallax = finding(
            "unknown",
            layered or spans or whole,
            "Too little repeatable local motion beyond the global warp, or possible wobble.",
            "Check for fixed detail at two depths. If it does not shift, reshoot.",
        )
    findings["parallax"] = parallax
    verdict = "review"
    if cuts:
        verdict = "new-trim-required"
    elif parallax["status"] == "weak":
        verdict = "reshoot"
    elif parallax["status"] == "pass" and all(
        f["status"] == "clear" for k, f in findings.items() if k != "parallax"
    ):
        verdict = "candidate"
    return dict(
        verdict=verdict,
        findings=findings,
        contactSheet=dict(file=SHEET, frames=[dict(index=i, seconds=t) for i, t, _ in tiles]),
    ), contact_sheet(tiles)


if __name__ == "__main__":
    try:
        report, jpeg = assess(sys.argv[1])
        print(json.dumps(dict(report=report, jpeg=jpeg), allow_nan=False))
    except (ValueError, KeyError, subprocess.CalledProcessError, cv.error) as error:
        sys.exit(str(error))
