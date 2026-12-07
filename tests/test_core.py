"""Core unit tests for shutter_export.

Runs standalone:  .venv-shutter/bin/python tests/test_core.py
(also discoverable by pytest).
"""

from __future__ import annotations

import sys
from fractions import Fraction
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from shutter_export.compose import render_plan  # noqa: E402
from shutter_export.timebase import (  # noqa: E402
    ShotTable,
    Timeline,
    output_sample_times,
    parse_rate,
    plan_sample,
)

FAILURES: list[str] = []


def check(name: str, condition: bool, detail: str = "") -> None:
    """Assertion helper that also prints a line.

    Raises ``AssertionError`` on failure so pytest sees it natively; the
    standalone runner in ``main`` collects failures across all test functions.
    """
    if condition:
        print(f"  PASS  {name}")
    else:
        print(f"  FAIL  {name}  {detail}")
        raise AssertionError(f"{name}: {detail}")


def test_rate_parsing() -> None:
    print("test_rate_parsing")
    check("integer rate", parse_rate("24") == Fraction(24))
    check("rational rate", parse_rate("24000/1001") == Fraction(24000, 1001))
    check("decimal rate exact", parse_rate("23.976") == Fraction(2997, 125))
    check("Fraction passthrough", parse_rate(Fraction(30)) == Fraction(30))
    try:
        parse_rate("0")
        check("zero rate rejected", False)
    except ValueError:
        check("zero rate rejected", True)


def test_frame_intervals_and_times() -> None:
    print("test_frame_intervals_and_times")
    tl = Timeline(8, "12")
    check("frame dt", tl.frame_dt == Fraction(1, 12))
    check("duration", tl.duration == Fraction(2, 3))
    check("frame 0 interval", tl.frames[0].start == 0 and tl.frames[0].end == Fraction(1, 12))
    check("frame at boundary owns next (half-open)",
          tl.frame_at_time(Fraction(1, 12)).index == 1)
    check("frame mid", tl.frame_at_time(Fraction(5, 24)).index == 2)
    times = output_sample_times("6", duration=tl.duration)
    check("default output count covers duration exactly",
          times == [Fraction(k, 6) for k in range(4)], str(times))
    times2 = output_sample_times("24000/1001", frame_count=3)
    check("explicit frame count", len(times2) == 3 and times2[1] == Fraction(1, 1) / parse_rate("24000/1001"))


def test_two_half_intersection_weights() -> None:
    print("test_two_half_intersection_weights")
    tl = Timeline(8, "12")
    shots = ShotTable([Fraction(1, 3)], tl.duration)
    dt = tl.frame_dt
    plan = plan_sample(0, 2 * dt, dt, "center", tl, shots)
    check("two contributions", len(plan.contributions) == 2)
    by_frame = {c.frame_index: c for c in plan.contributions}
    check("frame 1 half use",
          by_frame[1].use_seconds == dt / 2 and by_frame[1].weight == Fraction(1, 2))
    check("frame 2 half use",
          by_frame[2].use_seconds == dt / 2 and by_frame[2].weight == Fraction(1, 2))
    check("weights sum to 1", plan.weight_sum() == 1)
    check("window exact",
          plan.window_start == Fraction(3, 2) * dt and plan.window_end == Fraction(5, 2) * dt)


def test_cut_clipping_and_normalization() -> None:
    print("test_cut_clipping_and_normalization")
    tl = Timeline(8, "12")
    cut = 4 * tl.frame_dt
    shots = ShotTable([cut], tl.duration)
    # Sample inside shot A (center of last red frame), 1.5-frame window crossing cut.
    t = Fraction(7, 2) * tl.frame_dt
    plan = plan_sample(1, t, Fraction(3, 2) * tl.frame_dt, "center", tl, shots)
    frames_used = {c.frame_index for c in plan.contributions}
    check("only shot-A frames used", frames_used <= {0, 1, 2, 3}, str(frames_used))
    check("blue frame 4 excluded", 4 not in frames_used)
    check("clipped at cut", plan.clipped_end == cut)
    weights = {c.frame_index: c.weight for c in plan.contributions}
    check("renormalized 1/5 + 4/5", weights == {2: Fraction(1, 5), 3: Fraction(4, 5)}, str(weights))
    check("covered recorded", plan.covered_seconds == Fraction(5, 48))
    check("weight sum exact 1", plan.weight_sum() == 1)

    # Sample exactly on cut -> shot B (half-open), window clipped to B start.
    plan_b = plan_sample(2, cut, tl.frame_dt, "center", tl, shots)
    check("cut boundary belongs to new shot", plan_b.shot.id == 1)
    check("cut window clipped start", plan_b.clipped_start == cut)
    check("single B contribution normalized to 1",
          len(plan_b.contributions) == 1 and plan_b.contributions[0].frame_index == 4
          and plan_b.contributions[0].weight == 1)


def test_head_and_tail_clip() -> None:
    print("test_head_and_tail_clip")
    tl = Timeline(8, "12")
    shots = ShotTable([], tl.duration)
    head = plan_sample(0, Fraction(0), tl.frame_dt, "center", tl, shots)
    check("head clip length", head.clipped_start == 0 and head.covered_seconds == tl.frame_dt / 2)
    check("head weight 1", head.contributions[0].weight == 1 and head.contributions[0].frame_index == 0)

    t_tail = tl.duration - Fraction(1, 2) * tl.frame_dt  # center of last frame (7.5dt)
    tail = plan_sample(3, t_tail, Fraction(3, 2) * tl.frame_dt, "center", tl, shots)
    check("tail clipped at duration", tail.clipped_end == tl.duration)
    weights = {c.frame_index: c.weight for c in tail.contributions}
    check("tail weights 1/5 + 4/5 on frames 6,7",
          weights == {6: Fraction(1, 5), 7: Fraction(4, 5)}, str(weights))


def test_zero_shutter_owns_frame() -> None:
    print("test_zero_shutter_owns_frame")
    tl = Timeline(8, "12")
    shots = ShotTable([Fraction(1, 3)], tl.duration)
    plan = plan_sample(0, Fraction(5, 24), Fraction(0), "center", tl, shots)
    check("point sample flag", plan.point_sample is True)
    check("owns frame index 2", plan.contributions[0].frame_index == 2)
    check("weight exactly 1", plan.contributions[0].weight == 1)
    # At the cut instant zero-shutter picks the first frame of shot B.
    plan_cut = plan_sample(0, Fraction(1, 3), Fraction(0), "center", tl, shots)
    check("zero shutter at cut picks frame 4",
          plan_cut.contributions[0].frame_index == 4)


def test_poison_color_is_isolated() -> None:
    print("test_poison_color_is_isolated")
    # Two tiny frames: an opaque red square moving one pixel; all transparent
    # texels carry magenta poison.
    h = w = 8
    f0 = np.zeros((h, w, 4), dtype=np.uint8)
    f1 = np.zeros((h, w, 4), dtype=np.uint8)
    for f in (f0, f1):
        empty = f[..., 3] == 0
        f[empty, 0:3] = (255, 0, 255)  # poison
    f0[3:6, 2:5] = (220, 64, 64, 255)
    f1[3:6, 3:6] = (220, 64, 64, 255)
    tl = Timeline(2, "1")  # dt = 1s, boundary at t=1
    shots = ShotTable([], tl.duration)
    plan = plan_sample(0, Fraction(1), Fraction(1), "center", tl, shots)
    # window [0.5, 1.5) clipped to [0,2): frame0 use [0.5,1) d=0.5; frame1 use [1,1.5) d=0.5
    rgba, _rl, alpha = render_plan([f0, f1], plan)
    check("two contributions half weights",
          {c.frame_index: c.weight for c in plan.contributions} == {0: Fraction(1, 2), 1: Fraction(1, 2)})
    empty = rgba[..., 3] == 0
    check("fully transparent output pixels have RGB zero (no poison leak)",
          bool(np.all(rgba[empty, 0:3] == 0)),
          str(rgba[empty][:3].tolist()))
    check("no magenta anywhere in output",
          not bool(np.any((rgba[..., 0] >= 240) & (rgba[..., 2] >= 240) & (rgba[..., 1] <= 16))))
    # Non-overlap edge pixel gets ~half alpha and red color.
    check("moving edge alpha is averaged coverage",
          abs(int(rgba[4, 2, 3]) - 128) <= 2, f"alpha={int(rgba[4, 2, 3])}")
    check("edge straight color stays red",
          int(rgba[4, 2, 0]) > 200 and int(rgba[4, 2, 1]) < 120 and int(rgba[4, 2, 2]) < 120)
    # Zero-shutter path returns the source array untouched.
    plan0 = plan_sample(0, Fraction(0), Fraction(0), "center", tl, shots)
    rgba0, _, _ = render_plan([f0, f1], plan0)
    check("zero shutter returns exact source frame bytes", np.array_equal(rgba0, f0))


def main() -> int:
    failures: list[tuple[str, BaseException]] = []
    for name, fn in list(globals().items()):
        if name.startswith("test_") and callable(fn):
            try:
                fn()
            except BaseException as exc:  # report every suite, then exit nonzero
                failures.append((name, exc))
                print(f"  ERROR in {name}: {exc}")
    print("")
    if failures:
        for name, exc in failures:
            print(f"TEST(S) FAILED: {name} -> {exc}")
        return 1
    print("ALL UNIT TESTS PASSED")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
