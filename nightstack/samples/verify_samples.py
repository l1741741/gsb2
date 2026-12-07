"""Check a stack of the committed sample against params.json.

Run from the repository root::

    python3 nightstack/samples/verify_samples.py

It regenerates nothing.  It stacks the committed frames with the parameters
written next to them and asserts the sample's contract:

* the mean stack shows the single-frame trail, the robust stack does not,
* the faint stars survive the robust stack near their generated peaks,
* the hot pixel is absent from both stacks and stays marked bad,
* the masked corner has fewer valid samples than ``min_valid`` and is marked.
"""

from __future__ import annotations

import json
import math
import os
import sys
from typing import List, Tuple

HERE = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(os.path.dirname(HERE))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

from nightstack.engine import (  # noqa: E402
    MASK_BAD,
    STATUS_INSUFFICIENT,
    StackSettings,
    compute_stack,
    explain_point,
)
from nightstack.cli import _load_frames, _manifest_specs  # noqa: E402


def _segment_distance(px: float, py: float, seg) -> float:
    x0, y0, x1, y1 = seg
    dx, dy = x1 - x0, y1 - y0
    length2 = dx * dx + dy * dy
    t = ((px - x0) * dx + (py - y0) * dy) / float(length2)
    t = max(0.0, min(1.0, t))
    cx, cy = x0 + t * dx, y0 + t * dy
    return math.hypot(px - cx, py - cy)


def main() -> int:
    with open(os.path.join(HERE, "params.json"), "r", encoding="utf-8") as handle:
        params = json.load(handle)
    specs = _manifest_specs(os.path.join(HERE, "manifest.json"))
    frames = _load_frames(specs)
    reference_index = next(
        i for i, frame in enumerate(frames) if frame.frame_id == params["reference"]
    )
    settings = StackSettings(
        reference=reference_index,
        min_valid=3,
        clip_k=4.0,
        sigma_floor=6.0,
        outlier_min_samples=3,
    )
    result = compute_stack(frames, settings, compare=True)
    width = result.width
    background = params["background_counts"]
    failures: List[str] = []

    # --- trail: exists in the mean stack, gone from the robust stack ---------
    trail_frame = next(
        frame for frame in frames if frame.frame_id == params["trail"]["frame"]
    )
    trail_reference: Tuple[float, float, float, float] = (
        params["trail"]["x0"] - trail_frame.dx,
        params["trail"]["y0"] - trail_frame.dy,
        params["trail"]["x1"] - trail_frame.dx,
        params["trail"]["y1"] - trail_frame.dy,
    )
    mean = result.stacks["mean"]
    robust = result.stacks["robust"]
    trail_pixels = 0
    trail_max_excess_mean = 0
    trail_brightest_robust = 0
    for y in range(result.height):
        for x in range(width):
            if _segment_distance(x, y, trail_reference) <= 2.5:
                idx = y * width + x
                trail_pixels += 1
                trail_max_excess_mean = max(
                    trail_max_excess_mean, mean[idx] - robust[idx]
                )
                trail_brightest_robust = max(trail_brightest_robust, robust[idx])
    if trail_max_excess_mean < 50:
        failures.append(
            "mean stack does not show the trail (max mean-robust excess %d)"
            % trail_max_excess_mean
        )
    if trail_brightest_robust > background + 100:
        failures.append(
            "robust stack still bright on the trail (%d, background %d)"
            % (trail_brightest_robust, background)
        )

    # --- faint stars: keep a weak but real signal above the background ------
    star_report = {}
    for star in params["stars"]:
        x, y = star["x"], star["y"]
        value = explain_point(frames, settings, x, y)["modes"]["robust"]["value"]
        star_report["(%d,%d)" % (x, y)] = value
        if value < background + star["peak"] * 0.8:
            failures.append(
                "star at (%d,%d) too faint in robust stack: %d (expected ~%d)"
                % (x, y, value, background + star["peak"])
            )

    # --- hot pixel: excluded, and traceable at both positions ---------------
    hot = params["hot_pixel"]
    hot_index, hot_frame = next(
        (i, frame)
        for i, frame in enumerate(frames)
        if frame.frame_id == hot["frame"]
    )
    hot_reference = (hot["x"] - hot_frame.dx, hot["y"] - hot_frame.dy)
    rx, ry = hot_reference
    if 0 <= rx < width and 0 <= ry < result.height:
        idx = ry * width + rx
        for mode, stack in (("mean", mean), ("robust", robust)):
            if stack[idx] > background + 50:
                failures.append(
                    "hot pixel survived into %s stack at reference (%d,%d): %d"
                    % (mode, rx, ry, stack[idx])
                )
    else:
        failures.append("hot pixel reference position is outside the output")
    mask_idx = hot["y"] * hot_frame.width + hot["x"]
    if result.frame_masks["robust"][hot_index][mask_idx] != MASK_BAD:
        failures.append("hot pixel is not marked bad at its frame position")

    # --- thin-data corner ----------------------------------------------------
    region = params["expected"]["insufficient_reference_region"]
    corner_ok = all(
        result.statuses["robust"][y * width + x] == STATUS_INSUFFICIENT
        and result.counts["robust"][y * width + x]
        <= region["max_valid_samples"]
        for y in range(region["y0"], region["y1"] + 1)
        for x in range(region["x0"], region["x1"] + 1)
    )
    if not corner_ok:
        failures.append(
            "reference corner (%d..%d, %d..%d) is not marked insufficient"
            % (region["x0"], region["x1"], region["y0"], region["y1"])
        )

    report = {
        "trail_pixels_checked": trail_pixels,
        "trail_max_excess_in_mean": trail_max_excess_mean,
        "trail_brightest_in_robust": trail_brightest_robust,
        "stars_robust_value": star_report,
        "mean_vs_robust": result.totals["mean_vs_robust"],
        "insufficient_robust": result.totals["insufficient_pixels_robust"],
        "transient_rejected_robust": result.totals[
            "transient_rejected_samples_robust"
        ],
        "failures": failures,
    }
    print(json.dumps(report, indent=2, ensure_ascii=False))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
