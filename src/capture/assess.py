import base64
import json
import math
import subprocess
import sys
from contextlib import closing
from itertools import chain
from typing import Literal, NamedTuple

import cv2 as cv
import numpy as np

SHEET = "contact-sheet.jpg"
ANALYSIS_WIDTH = 640
# Fewer features than this agree on one motion across a real cut. Measured on made-up clips: 0 to 9
# across cuts, 17 or more across blurred, flashed and whipped pans.
SURVIVING_DETAIL = 12
# Allow only containers that can be decoded from the pinned descriptor. Even if a container
# requests external data, the decoder can neither open a pathname nor connect to a network.
INPUT = ["-protocol_whitelist", "fd", "-format_whitelist", "mov,matroska", "-i", "fd:"]


class Fit(NamedTuple):
    displacement: float
    parallax: Literal["none", "localized", "distributed"]
    zoom: bool
    log_scale: float
    wobble: bool


def frame_times(source):
    with open(source, "rb") as media:
        probe = subprocess.run(
            [
                "ffprobe",
                "-v",
                "error",
                *INPUT,
                "-select_streams",
                "V:0",
                "-show_frames",
                "-show_entries",
                "frame=best_effort_timestamp_time",
                "-of",
                "json",
            ],
            stdin=media,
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


def video_frames(source):
    limit = rf"min({ANALYSIS_WIDTH}\,iw):min({ANALYSIS_WIDTH}\,ih)"
    with (
        open(source, "rb") as media,
        subprocess.Popen(
            [
                "ffmpeg",
                "-v",
                "error",
                *INPUT,
                "-map",
                "0:V:0",
                "-fps_mode",
                "passthrough",
                "-vf",
                f"scale={limit}:force_original_aspect_ratio=decrease",
                "-f",
                "image2pipe",
                "-c:v",
                "ppm",
                "-threads",
                "1",
                "pipe:1",
            ],
            stdin=media,
            stdout=subprocess.PIPE,
        ) as decoder,
    ):
        assert decoder.stdout is not None
        while signature := decoder.stdout.readline():
            width, height = map(int, decoder.stdout.readline().split())
            if signature != b"P6\n" or decoder.stdout.readline() != b"255\n":
                raise ValueError("Unexpected decoded image format")
            pixels = decoder.stdout.read(width * height * 3)
            rgb = np.frombuffer(pixels, np.uint8).reshape(height, width, 3)
            yield cv.cvtColor(rgb, cv.COLOR_RGB2BGR)
        if decoder.wait():
            raise ValueError("Video decode failed")


def residual_support(coherent, supported):
    # ponytail: spaced image regions screen out one foreground patch; ruling out multiple
    # moving objects would require identifying and tracking fixed scene features.
    localized = False
    for reference in coherent.values():
        columns = {}
        tolerance = max(2, np.linalg.norm(reference) * 0.45)
        for (x, y), delta in coherent.items():
            if np.linalg.norm(delta - reference) < tolerance:
                columns.setdefault(x, set()).add(y)
        if len(set().union(*columns.values())) >= 3:
            localized = True
            for left, rows in columns.items():
                for right, other in columns.items():
                    if left + 1 >= right:
                        continue
                    between = {y for x, y in supported if left < x < right and x not in columns}
                    if len(rows & other & between) >= 2:
                        return "distributed"
    return "localized" if localized else "none"


def matched_motion(before, after):
    """Fits one motion to the matching features and marks which of them support it."""
    points, descriptors = before
    next_points, next_descriptors = after
    if descriptors is None or next_descriptors is None or len(next_descriptors) < 2:
        return None

    matches = cv.BFMatcher().knnMatch(descriptors, next_descriptors, k=2)
    good = [a for a, b in matches if a.distance < 0.72 * b.distance]
    if len(good) < 4:
        return None
    start = np.asarray([points[m.queryIdx].pt for m in good], np.float32)
    stop = np.asarray([next_points[m.trainIdx].pt for m in good], np.float32)
    model, inlier = cv.findHomography(start, stop, cv.USAC_MAGSAC, 2.0)
    return None if model is None else (start, stop, model, inlier.ravel().astype(bool))


def fitted_motion(before, after, shape):
    match = matched_motion(before, after)
    if match is None or len(match[0]) < 24:
        return None
    start, stop, model, inlier = match

    height, width = shape
    cells = np.minimum((start / [width, height] * [4, 8]).astype(int), [3, 7])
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
    grid = np.asarray(
        [[[x * width, y * height] for y in (0.2, 0.5, 0.8) for x in (0.2, 0.5, 0.8)]], np.float32
    )
    mapped = cv.perspectiveTransform(grid, model)[0]
    if not np.isfinite(mapped).all():
        return None
    displacement = float(np.median(np.linalg.norm(mapped - grid[0], axis=1)))
    horizontal = np.linalg.norm(mapped[[2, 5, 8]] - mapped[[0, 3, 6]], axis=1) / (0.6 * width)
    vertical = np.linalg.norm(mapped[[6, 7, 8]] - mapped[[0, 1, 2]], axis=1) / (0.6 * height)
    scale = np.r_[horizontal, vertical] - 1
    # Perspective alone can change scale; require similar scale changes across both axes.
    uniform = np.ptp(scale) < 0.045
    zoom = uniform and (min(scale) > 0.025 or max(scale) < -0.025)
    log_scale = (
        math.log1p(float(np.median(scale)))
        if uniform and (min(scale) > 0.005 or max(scale) < -0.005)
        else 0.0
    )
    parallax = (
        residual_support(coherent, supported) if displacement >= 2 and not row_bend else "none"
    )
    return Fit(displacement, parallax, bool(zoom), log_scale, row_bend)


def scale_ranges(attempted):
    zoom = set()
    total = 0.0
    start, last = 0, None
    for (a, b), fit in attempted:
        scale = fit.log_scale if fit else 0.0
        if fit and fit.zoom:
            zoom.add((a, b))
        if not scale or a != last or total * scale < 0:
            total, start = 0.0, a
        total += scale
        last = b
        if abs(total) >= math.log(1.08):
            zoom.add((start, b))
    merged = []
    for a, b in sorted(zoom):
        if merged and merged[-1][1] >= a:
            merged[-1] = (merged[-1][0], max(b, merged[-1][1]))
        else:
            merged.append((a, b))
    return merged


def discontinuity(sift, before, previous, current, after, sharp):
    previous_features = sift.detectAndCompute(previous, None)
    current_features = sift.detectAndCompute(current, None)
    jump = fitted_motion(previous_features, current_features, current.shape)
    if jump is not None and jump.displacement < max(current.shape) * 0.0125:
        return None

    # Both shots must track on their own. Then a cut is a jump between still frames, or a join
    # that almost no detail survives. A weak fit alone can be a blurred or flashed pan.
    left = (
        fitted_motion(sift.detectAndCompute(before, None), previous_features, current.shape)
        if before is not None
        else None
    )
    right = (
        fitted_motion(current_features, sift.detectAndCompute(after, None), current.shape)
        if after is not None
        else None
    )
    neighbors = [fit.displacement for fit in (left, right) if fit is not None]
    if sharp and len(neighbors) == 2:
        match = matched_motion(previous_features, current_features)
        if max(neighbors) <= 1 or match is None or match[3].sum() < SURVIVING_DETAIL:
            return "cut"
    if jump is None or not neighbors or jump.displacement > 3 * max(neighbors):
        return "unknown"
    return None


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


def measure(frames, times):
    tiles, cuts, scores, motion = [], [], [], []
    unknown_cuts = []
    sample_indexes = set(np.round(np.linspace(0, len(times) - 1, min(len(times), 12))).astype(int))
    sift = cv.SIFT_create(nfeatures=900)  # ty: ignore[missing-attribute] # opencv stubs omit it
    before = previous_gray = previous_thumb = previous_features = None
    anchor = 0
    timed = zip(times, frames, strict=True)
    current = next(timed)
    for index, following in enumerate(chain(timed, [None])):
        assert current is not None
        seconds, frame = current
        current = following
        if index in sample_indexes:
            tiles.append((index, seconds, frame))
        gray = cv.cvtColor(frame, cv.COLOR_BGR2GRAY)
        scores.append((float(cv.Laplacian(gray, cv.CV_32F).var()), float(gray.std())))
        thumb = cv.resize(gray, (96, 64), interpolation=cv.INTER_AREA)
        boundary = None
        # Fine texture can change abruptly even when downsampling leaves the same thumbnail.
        # Both previous images exist exactly after the first frame.
        if (
            previous_gray is not None
            and previous_thumb is not None
            and (
                cv.absdiff(thumb, previous_thumb).mean() > 11
                or cv.absdiff(gray, previous_gray).mean() > 22
            )
        ):
            after = cv.cvtColor(following[1], cv.COLOR_BGR2GRAY) if following else None
            boundary = discontinuity(
                sift, before, previous_gray, gray, after, min(scores[-1][0], scores[-2][0]) > 18
            )
            if boundary:
                (cuts if boundary == "cut" else unknown_cuts).append((index - 1, index))
        if index == 0 or boundary:
            if anchor < index:
                motion.append(((anchor, index - 1), None))
            anchor = index
            previous_features = sift.detectAndCompute(gray, None)
        elif seconds - times[anchor] >= 0.68 or index == len(times) - 1:
            features = sift.detectAndCompute(gray, None)
            motion.append(((anchor, index), fitted_motion(previous_features, features, gray.shape)))
            anchor, previous_features = index, features
        before, previous_gray, previous_thumb = previous_gray, gray, thumb
    return tiles, cuts, unknown_cuts, scores, motion


def assess(source):
    cv.setNumThreads(1)
    times = frame_times(source)
    with closing(video_frames(source)) as frames:
        tiles, cuts, unknown_cuts, scores, attempted = measure(frames, times)
    whole = [(0, len(times) - 1)]
    sharpness, contrast = np.array(scores).T
    typical = np.percentile(sharpness, 80)
    unmeasurable_blur = contiguous(np.flatnonzero(contrast <= 9).tolist())
    blurred = contiguous(
        np.flatnonzero((contrast > 9) & (sharpness < max(8, typical * 0.3))).tolist()
    )
    missing = [span for span, fit in attempted if fit is None]
    motion = [(span, fit) for span, fit in attempted if fit is not None]
    layered = [span for span, fit in motion if fit.parallax == "distributed"]
    localized = [span for span, fit in motion if fit.parallax == "localized"]
    zoom = scale_ranges(attempted)
    wobble = [span for span, fit in motion if fit.wobble]
    spans = [span for span, _ in motion]
    enough = len(motion) >= 2 and not missing
    coverage = f"{len(motion)} of {len(attempted)} intervals fit a scene warp."
    blurred_count = sum(b - a + 1 for a, b in blurred)
    if cuts:
        cut_finding = finding(
            "risk",
            cuts,
            "Tracking broke between trackable shots, or the framing jumped between still frames.",
            "Make a new trim on one side of each cut. Assess that trim as a new shot.",
        )
    elif unknown_cuts or not enough:
        cut_finding = finding(
            "unknown",
            sorted(set(unknown_cuts + missing)) or whole,
            "An abrupt move or insufficient matching detail leaves continuity unverified.",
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
            "risk" if blurred else "unknown" if unmeasurable_blur or typical <= 18 else "clear",
            blurred or unmeasurable_blur or whole,
            f"{blurred_count} soft frames; 80th percentile Laplacian variance {typical:.1f}. "
            f"{len(unmeasurable_blur)} ranges lacked enough contrast to judge sharpness.",
            "Use a faster shutter and add light, or trim the soft frames."
            if blurred
            else "Check edge sharpness and focus at full size.",
        ),
        zoom=finding(
            "risk" if zoom else "clear" if enough else "unknown",
            zoom or missing or spans or whole,
            f"{len(zoom)} ranges showed abrupt or sustained uniform image scaling. "
            f"Lens zoom or camera motion can cause this. {coverage}",
            "Lock focal length and disable digital zoom. Check for a push-in or stabilization.",
        ),
        rollingShutter=finding(
            "risk" if len(wobble) >= 2 else "unknown" if wobble or not enough else "clear",
            wobble or missing or spans or whole,
            f"{len(wobble)} of {len(motion)} fitted intervals showed broad horizontal shifts "
            f"that changed by row. This cue does not measure sensor readout. {coverage}",
            "Repeat the move more slowly if edges wobble. Review vertical lines at full size.",
        ),
    )
    if enough and len(layered) >= 2 and not wobble:
        parallax = finding(
            "pass",
            layered,
            f"Coherent local shifts survived the global homography in {len(layered)} intervals "
            "with scene motion.",
            "Check framing. Confirm shifting features belong to fixed objects at different depths.",
        )
    elif enough and not layered and not localized and not wobble:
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
            missing or sorted(layered + localized) or spans or whole,
            "A single moving region, wobble or insufficient matches can explain the evidence. "
            f"{coverage}",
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
        stabilization="Not assessed. Digital stabilization can break the camera solve. Check the "
        "camera and export settings. If it was on, use the unstabilized original or reshoot.",
        unmeasuredMotion=[dict(start=a, end=b) for a, b in missing],
        contactSheet=dict(file=SHEET, frames=[dict(index=i, seconds=t) for i, t, _ in tiles]),
    ), contact_sheet(tiles)


if __name__ == "__main__":
    try:
        report, jpeg = assess(sys.argv[1])
        print(json.dumps(dict(report=report, jpeg=jpeg), allow_nan=False))
    except (ValueError, KeyError, subprocess.CalledProcessError, cv.error) as error:
        sys.exit(str(error))
