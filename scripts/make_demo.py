#!/usr/bin/env python3
"""End-to-end demo + verification for shutter_export (task requirement 5).

This script:

1. Programmatically draws an 8-frame uniform-speed square sequence at 12 fps
   (128x128 RGBA).  Frames 0-3 are a red square (shot A), frames 4-7 a blue
   square after a hard cut at t = 4/12 s.  Every fully-transparent texel is
   deliberately filled with "poison" magenta RGB so that leaks from hidden
   colors would be visible.
2. Renders six timing cases through the real library:
     - two_half        : shutter = one input frame, centered on an internal
                         frame boundary -> exactly two half-frame intersections
                         (weights 1/2 + 1/2).
     - cut_truncate_A  : window straddles the hard cut while the sample belongs
                         to shot A -> clipped at the cut, renormalized to
                         weights 1/5 + 4/5; the next (blue) shot is excluded.
     - cut_boundary_B  : sample exactly on the cut -> half-open ownership goes
                         to shot B; the window is clipped to B (weight 1).
     - zero_frame      : shutter 0 -> the owning original frame, byte-exact.
     - tail_truncate   : window crosses the end of the sequence -> tail clip,
                         weights 1/5 + 4/5.
     - head_clip       : centered window at t=0 crosses the head -> head clip.
3. Runs the full CLI end-to-end (fps-in 12 -> fps-out 6, shutter 1/12, cut 1/3,
   checker preview) and validates frames/, preview/, weights.csv, frames.csv
   and report.json.
4. Compares pixels against an independently written reference compositor and
   checks transparent edges, cut truncation and whole-frame sampling.

Usage:  python scripts/make_demo.py
Exit code is 0 only if every check passes.
"""

from __future__ import annotations

import csv
import os
import sys
from fractions import Fraction
from pathlib import Path

# --- interpreter bootstrap: prefer the repo venv that has numpy/Pillow ------
try:
    import numpy as np  # noqa: F401
    from PIL import Image, ImageDraw  # noqa: F401
except ImportError:
    _repo_root = Path(__file__).resolve().parent.parent
    _venv_python = _repo_root / ".venv-shutter" / "bin" / "python"
    if _venv_python.exists() and Path(sys.executable).resolve() != _venv_python.resolve():
        os.execv(str(_venv_python), [str(_venv_python), str(Path(__file__).resolve()), *sys.argv[1:]])
    print(
        "Missing dependencies (numpy, Pillow). Install with:\n"
        "  python3 -m pip install -r requirements.txt\n"
        "or create the repo venv:  uv venv .venv-shutter --python 3.12 && "
        "uv pip install --python .venv-shutter/bin/python -r requirements.txt",
        file=sys.stderr,
    )
    sys.exit(2)

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import numpy as np
from PIL import Image, ImageDraw

from shutter_export import cli
from shutter_export.compose import (
    composite_over_background,
    linear_to_srgb,
    parse_background,
    render_plan,
    srgb_to_linear,
)
from shutter_export.report import (
    output_filename,
    write_frames_csv,
    write_report_json,
    write_weights_csv,
)
from shutter_export.sequences import (
    discover_pngs,
    load_rgba_sequence,
    save_rgb_png,
    save_rgba_png,
)
from shutter_export.timebase import ShotTable, Timeline, plan_sample

# ---------------------------------------------------------------- constants --
W = H = 128
N_FRAMES = 8
FPS_IN = "12"
DT = Fraction(1, 12)                 # one input frame = 1/12 s
CUT = 4 * DT                         # hard cut after frame index 3 -> 1/3 s
TOTAL = N_FRAMES * DT                # 2/3 s

SQ = 36                              # square edge in pixels
Y0 = (H - SQ) // 2                   # 46
X0 = 12                              # first square left edge
STEP = 10                            # uniform motion: 10 px per input frame

RED = (220, 64, 64)                  # shot A color (sRGB)
BLUE = (56, 112, 224)                # shot B color (sRGB)
POISON = (255, 0, 255)               # hidden color planted in transparent texels

ART = ROOT / "demo" / "artifacts"
INPUT_DIR = ART / "input"
CASES_DIR = ART / "cases"
CLI_DIR = ART / "cli_export"
REPORT_PATH = ART / "VERIFICATION_REPORT.txt"


# ----------------------------------------------------------------- reporting --
class CheckReport:
    def __init__(self) -> None:
        self.lines: list[str] = []
        self.failures: list[str] = []
        self.passed = 0

    def emit(self, text: str = "") -> None:
        print(text)
        self.lines.append(text)

    def section(self, title: str) -> None:
        self.emit("")
        self.emit("=" * 78)
        self.emit(title)
        self.emit("=" * 78)

    def check(self, name: str, ok: bool, detail: str = "") -> bool:
        if ok:
            self.passed += 1
            self.emit(f"  [PASS] {name}" + (f"  ({detail})" if detail else ""))
        else:
            self.failures.append(name)
            self.emit(f"  [FAIL] {name}" + (f"  ({detail})" if detail else ""))
        return ok

    def write_report_file(self) -> None:
        REPORT_PATH.parent.mkdir(parents=True, exist_ok=True)
        REPORT_PATH.write_text("\n".join(self.lines) + "\n", encoding="utf-8")


REPORT = CheckReport()


def exact(value: Fraction) -> str:
    return str(value)


def format_plan(plan, source_files: list[Path]) -> str:
    lines = [
        f"  out_frame={plan.out_index} sample_t={exact(plan.sample_time)}s "
        f"shutter={exact(plan.shutter)}s anchor={plan.anchor} "
        f"point_sample={plan.point_sample}",
        f"  requested window [{exact(plan.window_start)}, "
        f"{exact(plan.window_end)})  shot {plan.shot.id} "
        f"[{exact(plan.shot.start)}, {exact(plan.shot.end)})",
        f"  clipped   window [{exact(plan.clipped_start)}, "
        f"{exact(plan.clipped_end)})  covered={exact(plan.covered_seconds)}s",
        "  contributions / weights:",
    ]
    for c in plan.contributions:
        src_name = source_files[c.frame_index].name if c.frame_index < len(source_files) else "?"
        lines.append(
            f"    - src {c.frame_index} ({src_name}): interval "
            f"[{exact(c.src_start)},{exact(c.src_end)}) used "
            f"[{exact(c.use_start)},{exact(c.use_end)}) "
            f"duration={exact(c.use_seconds)}s weight={exact(c.weight)} "
            f"({float(c.weight):.4f})"
        )
    return "\n".join(lines)


# ------------------------------------------------------------- fixture draw --
def draw_frame(index: int, color: tuple[int, int, int]) -> np.ndarray:
    """Draw one hard-edged square pose; poison RGB into fully transparent px."""
    image = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    drawer = ImageDraw.Draw(image)
    x = X0 + index * STEP  # uniform velocity in frame-index space
    drawer.rectangle(
        [x, Y0, x + SQ - 1, Y0 + SQ - 1],
        fill=color + (255,),
    )
    arr = np.asarray(image, dtype=np.uint8).copy()
    transparent = arr[..., 3] == 0
    arr[transparent, 0:3] = POISON  # hidden color that must never be composited
    return arr


def generate_sequence() -> list[Path]:
    INPUT_DIR.mkdir(parents=True, exist_ok=True)
    paths = []
    for i in range(N_FRAMES):
        color = RED if i < 4 else BLUE  # hard cut between index 3 and 4
        arr = draw_frame(i, color)
        path = INPUT_DIR / f"frame_{i + 1:04d}.png"
        save_rgba_png(path, arr)
        paths.append(path)
    return paths


# ------------------------------------------- independent reference compositor --
def ref_srgb_to_linear(c: np.ndarray) -> np.ndarray:
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def ref_linear_to_srgb(c: np.ndarray) -> np.ndarray:
    c = np.clip(c, 0.0, 1.0)
    return np.where(c <= 0.0031308, 12.92 * c, 1.055 * c ** (1 / 2.4) - 0.055)


def reference_render(frames: list[np.ndarray], plan) -> np.ndarray:
    """Straight-from-spec reimplementation used to cross-check the library."""
    if plan.point_sample:
        return frames[plan.contributions[0].frame_index].copy()
    color_sum = np.zeros((H, W, 3), dtype=np.float64)
    alpha_sum = np.zeros((H, W), dtype=np.float64)
    for c in plan.contributions:
        sample = frames[c.frame_index].astype(np.float64) / 255.0
        linear_rgb = ref_srgb_to_linear(sample[..., :3])
        alpha = sample[..., 3]
        w = float(c.weight)
        color_sum += w * linear_rgb * alpha[..., None]
        alpha_sum += w * alpha
    alpha_out = np.clip(alpha_sum, 0.0, 1.0)
    rgb_linear = np.zeros_like(color_sum)
    covered = alpha_sum > 1e-12
    rgb_linear[covered] = color_sum[covered] / alpha_sum[covered, None]
    out = np.empty((H, W, 4), dtype=np.uint8)
    out[..., :3] = np.rint(ref_linear_to_srgb(rgb_linear) * 255.0).astype(np.uint8)
    out[..., 3] = np.rint(alpha_out * 255.0).astype(np.uint8)
    return out


def manual_compose(frames: list[np.ndarray], items: list[tuple[int, Fraction]]) -> np.ndarray:
    """Ad-hoc weighted composite (used for the deliberately-unclipped leak demo)."""
    color_sum = np.zeros((H, W, 3), dtype=np.float64)
    alpha_sum = np.zeros((H, W), dtype=np.float64)
    for frame_index, weight in items:
        sample = frames[frame_index].astype(np.float64) / 255.0
        linear_rgb = ref_srgb_to_linear(sample[..., :3])
        alpha = sample[..., 3]
        w = float(weight)
        color_sum += w * linear_rgb * alpha[..., None]
        alpha_sum += w * alpha
    alpha_out = np.clip(alpha_sum, 0.0, 1.0)
    rgb_linear = np.zeros_like(color_sum)
    covered = alpha_sum > 1e-12
    rgb_linear[covered] = color_sum[covered] / alpha_sum[covered, None]
    out = np.empty((H, W, 4), dtype=np.uint8)
    out[..., :3] = np.rint(ref_linear_to_srgb(rgb_linear) * 255.0).astype(np.uint8)
    out[..., 3] = np.rint(alpha_out * 255.0).astype(np.uint8)
    return out


def read_rgba(path: Path) -> np.ndarray:
    with Image.open(path) as image:
        return np.asarray(image.convert("RGBA"), dtype=np.uint8)


def blue_mask(rgba: np.ndarray) -> np.ndarray:
    return (rgba[..., 2] > 150) & (rgba[..., 0] < 150) & (rgba[..., 1] < 190)


def poison_mask(rgba: np.ndarray) -> np.ndarray:
    return (rgba[..., 0] >= 240) & (rgba[..., 1] <= 16) & (rgba[..., 2] >= 240)


def zero_alpha_rgb_zero(rgba: np.ndarray) -> bool:
    empty = rgba[..., 3] == 0
    return bool(np.all(rgba[empty, 0:3] == 0)) if np.any(empty) else True


# ---------------------------------------------------------------- case runner --
def render_named_case(
    name: str,
    t: Fraction,
    shutter: Fraction,
    timeline: Timeline,
    shots: ShotTable,
    source_frames: list[np.ndarray],
    source_paths: list[Path],
) -> tuple[object, np.ndarray, Path]:
    plan = plan_sample(0, t, shutter, "center", timeline, shots)
    rgba, rgb_linear, alpha_out = render_plan(source_frames, plan)

    case_dir = CASES_DIR / name
    case_dir.mkdir(parents=True, exist_ok=True)
    prefix = f"{name}_"
    image_name = output_filename(prefix, 0)
    image_path = case_dir / image_name
    save_rgba_png(image_path, rgba)

    background = parse_background("checker:16", (W, H))
    preview = composite_over_background(rgb_linear, alpha_out, background)
    save_rgb_png(case_dir / image_name.replace(".png", "_preview.png"), preview)

    write_weights_csv(case_dir / "weights.csv", [plan], source_files=source_paths, prefix=prefix)
    write_frames_csv(case_dir / "frames.csv", [plan], prefix=prefix)
    write_report_json(
        case_dir / "report.json",
        {"case": name, "sample_time": str(t), "shutter": str(shutter),
         "cuts": [str(c) for c in shots.cuts]},
        [plan],
        prefix=prefix,
    )

    REPORT.section(f"CASE {name}: t={exact(t)}s shutter={exact(shutter)}s")
    REPORT.emit(format_plan(plan, source_paths))
    return plan, rgba, image_path


def assert_weights(plan, expected: dict[int, Fraction], label: str) -> None:
    actual = {c.frame_index: c.weight for c in plan.contributions}
    ok = actual == expected
    detail = f"expected { {k: str(v) for k, v in expected.items()} }, got { {k: str(v) for k, v in actual.items()} }"
    REPORT.check(f"{label}: exact normalized weights", ok, detail)


# ----------------------------------------------------------------------- main --
def main() -> int:
    ART.mkdir(parents=True, exist_ok=True)
    REPORT.section("STEP 1  Generate synthetic high-frame-rate RGBA sequence")
    source_paths = generate_sequence()
    REPORT.emit(f"  wrote {N_FRAMES} {W}x{H} RGBA frames to {INPUT_DIR}")
    REPORT.emit(f"  fps_in={FPS_IN} (dt={exact(DT)}s), hard cut at {exact(CUT)}s "
                f"(between frame 0004 red and 0005 blue)")
    discovered = discover_pngs(INPUT_DIR, "frame_*.png")
    source_frames, size = load_rgba_sequence(discovered)
    poison_count = int(sum(int(np.count_nonzero(poison_mask(f))) for f in source_frames))
    transparent_count = int(sum(int(np.count_nonzero(f[..., 3] == 0)) for f in source_frames))
    REPORT.check("input sequence discovered and all frames same size",
                 len(discovered) == N_FRAMES and size == (W, H),
                 f"{len(discovered)} frames, size={size}")
    REPORT.check("fixture plants hidden poison color in transparent texels",
                 poison_count > 0 and poison_count == transparent_count,
                 f"{poison_count}/{transparent_count} transparent texels carry magenta")

    timeline = Timeline(len(source_frames), FPS_IN)
    shots = ShotTable([CUT], timeline.duration)

    # ---- Case 1: two half-frames around an internal boundary --------------
    t_two_half = 2 * DT  # boundary between src index 1 and 2
    p1, out1, path1 = render_named_case(
        "two_half", t_two_half, DT, timeline, shots, source_frames, discovered
    )
    assert_weights(p1, {1: Fraction(1, 2), 2: Fraction(1, 2)}, "two_half")
    REPORT.check("two_half window is exactly one input frame, centered on boundary",
                 p1.window_start == Fraction(3, 2) * DT and p1.window_end == Fraction(5, 2) * DT,
                 f"window [{exact(p1.window_start)}, {exact(p1.window_end)})")
    saved1 = read_rgba(path1)
    ref1 = reference_render(source_frames, p1)
    diff1 = int(np.abs(saved1.astype(np.int16) - ref1.astype(np.int16)).max())
    REPORT.check("two_half: written PNG matches independent reference compositor",
                 diff1 <= 1, f"max channel diff={diff1}")
    REPORT.check("two_half: no poison magenta in export", not np.any(poison_mask(saved1)))
    REPORT.check("two_half: all fully-transparent pixels have RGB=0",
                 zero_alpha_rgb_zero(saved1))
    # Edge probes derived from the real source alpha masks (geometry-independent).
    f1, f2 = source_frames[1], source_frames[2]
    only_f1 = (f1[..., 3] == 255) & (f2[..., 3] == 0)
    only_f2 = (f1[..., 3] == 0) & (f2[..., 3] == 255)
    both = (f1[..., 3] == 255) & (f2[..., 3] == 255)
    neither = (f1[..., 3] == 0) & (f2[..., 3] == 0)
    yx = lambda mask: (int(np.where(mask)[0][0]), int(np.where(mask)[1][0]))
    yA, xA = yx(only_f1)
    yB, xB = yx(only_f2)
    yC, xC = yx(both)
    yD, xD = yx(neither)
    REPORT.check("two_half: frame1-only edge is ~50% alpha with full red color",
                 abs(int(saved1[yA, xA, 3]) - 128) <= 2
                 and np.max(np.abs(saved1[yA, xA, 0:3].astype(int) - np.array(RED))) <= 2,
                 f"at ({yA},{xA}) rgba={tuple(int(v) for v in saved1[yA, xA])}")
    REPORT.check("two_half: frame2-only edge is ~50% alpha with full red color",
                 abs(int(saved1[yB, xB, 3]) - 128) <= 2
                 and np.max(np.abs(saved1[yB, xB, 0:3].astype(int) - np.array(RED))) <= 2,
                 f"at ({yB},{xB}) rgba={tuple(int(v) for v in saved1[yB, xB])}")
    REPORT.check("two_half: overlap core is fully opaque red",
                 saved1[yC, xC, 3] == 255
                 and np.max(np.abs(saved1[yC, xC, 0:3].astype(int) - np.array(RED))) <= 2,
                 f"at ({yC},{xC}) rgba={tuple(int(v) for v in saved1[yC, xC])}")
    REPORT.check("two_half: uncovered pixel is clean transparent (hidden color absent)",
                 saved1[yD, xD, 3] == 0 and tuple(int(v) for v in saved1[yD, xD, 0:3]) == (0, 0, 0),
                 f"at ({yD},{xD}) rgba={tuple(int(v) for v in saved1[yD, xD])}")
    edge_pixels = saved1[(saved1[..., 3] > 0) & (saved1[..., 3] < 255)]
    REPORT.check("two_half: motion-blur semi-transparent edge exists and stays red",
                 len(edge_pixels) > 100
                 and bool(np.all((edge_pixels[:, 0] > 150) & (edge_pixels[:, 1] < 120)
                                 & (edge_pixels[:, 2] < 120))),
                 f"{len(edge_pixels)} soft-edge texels")

    # ---- Case 2: window straddles the cut, sample belongs to shot A ------
    t_cut_A = Fraction(7, 2) * DT          # center of last red frame (index 3)
    shutter_cut = Fraction(3, 2) * DT       # 1.5 input frames -> crosses cut
    p2, out2, path2 = render_named_case(
        "cut_truncate_A", t_cut_A, shutter_cut, timeline, shots, source_frames, discovered
    )
    assert_weights(p2, {2: Fraction(1, 5), 3: Fraction(4, 5)}, "cut_truncate_A")
    REPORT.check("cut_truncate_A: window clipped at the hard cut and covered time recorded",
                 p2.clipped_end == CUT
                 and p2.clipped_start == Fraction(11, 48)
                 and p2.covered_seconds == Fraction(5, 48),
                 f"clipped [{exact(p2.clipped_start)}, {exact(p2.clipped_end)}) "
                 f"covered={exact(p2.covered_seconds)}")
    saved2 = read_rgba(path2)
    ref2 = reference_render(source_frames, p2)
    diff2 = int(np.abs(saved2.astype(np.int16) - ref2.astype(np.int16)).max())
    REPORT.check("cut_truncate_A: matches A-only reference compositor", diff2 <= 1,
                 f"max channel diff={diff2}")
    REPORT.check("cut_truncate_A: NO blue (next-shot) pixels leak into shot A export",
                 int(np.count_nonzero(blue_mask(saved2))) == 0,
                 f"blue-ish texels={int(np.count_nonzero(blue_mask(saved2)))}")
    REPORT.check("cut_truncate_A: no poison / clean zero-alpha",
                 not np.any(poison_mask(saved2)) and zero_alpha_rgb_zero(saved2))
    # Probe that a naive unclipped window would light up with the blue frame.
    naive2 = manual_compose(
        source_frames,
        [(2, Fraction(1, 6)), (3, Fraction(4, 6)), (4, Fraction(1, 6))],
    )
    py, px = 64, 83  # inside blue frame 4 only; outside red frames 2/3
    REPORT.check("cut_truncate_A: truncation probe pixel is empty in clipped export",
                 tuple(int(v) for v in saved2[py, px]) == (0, 0, 0, 0),
                 f"export@{py},{px}={tuple(int(v) for v in saved2[py, px])}")
    REPORT.check("cut_truncate_A: the unclipped naive window WOULD leak blue there",
                 38 <= int(naive2[py, px, 3]) <= 46 and int(naive2[py, px, 2]) > 200,
                 f"naive@{py},{px}={tuple(int(v) for v in naive2[py, px])}")
    leak_diff = int(np.abs(saved2.astype(np.int16) - naive2.astype(np.int16)).max())
    REPORT.check("cut_truncate_A: clipped vs naive-unclipped outputs differ materially "
                 "(test has teeth)", leak_diff > 100, f"max diff={leak_diff}")
    # Weighted-alpha probes inside shot A.
    REPORT.check("cut_truncate_A: frame3-only region gets 4/5 coverage alpha",
                 abs(int(saved2[64, 75, 3]) - 204) <= 1,
                 f"alpha@(64,75)={int(saved2[64,75,3])}")
    REPORT.check("cut_truncate_A: frame2-only region gets 1/5 coverage alpha",
                 abs(int(saved2[64, 35, 3]) - 51) <= 1,
                 f"alpha@(64,35)={int(saved2[64,35,3])}")

    # ---- Case 3: sample exactly on the cut -> belongs to shot B ----------
    p3, out3, path3 = render_named_case(
        "cut_boundary_B", CUT, DT, timeline, shots, source_frames, discovered
    )
    assert_weights(p3, {4: Fraction(1, 1)}, "cut_boundary_B")
    REPORT.check("cut_boundary_B: sample on cut is assigned to the new shot (half-open)",
                 p3.shot.id == 1 and p3.shot.start == CUT
                 and p3.clipped_start == CUT
                 and p3.clipped_end == CUT + DT / 2,
                 f"shot={p3.shot.id} clipped=[{exact(p3.clipped_start)},"
                 f"{exact(p3.clipped_end)})")
    saved3 = read_rgba(path3)
    ref3 = reference_render(source_frames, p3)
    diff3 = int(np.abs(saved3.astype(np.int16) - ref3.astype(np.int16)).max())
    visible3 = source_frames[4][..., 3] == 255
    vis_diff3 = int(
        np.abs(
            saved3[visible3, 0:3].astype(np.int16)
            - source_frames[4][visible3, 0:3].astype(np.int16)
        ).max()
    )
    REPORT.check("cut_boundary_B: renormalized single-frame plan matches reference and "
                 "keeps blue frame_0005 visible pixels (poison in transparent texels dropped)",
                 diff3 <= 1 and vis_diff3 <= 2
                 and int(np.count_nonzero(blue_mask(saved3))) > 1000
                 and zero_alpha_rgb_zero(saved3),
                 f"ref diff={diff3}, visible rgb diff={vis_diff3}, blue texels="
                 f"{int(np.count_nonzero(blue_mask(saved3)))}")

    # ---- Case 4: zero shutter -> owning original frame, byte exact -------
    t_zero = Fraction(5, 2) * DT  # mid of frame index 2
    p4, out4, path4 = render_named_case(
        "zero_frame", t_zero, Fraction(0), timeline, shots, source_frames, discovered
    )
    assert_weights(p4, {2: Fraction(1, 1)}, "zero_frame")
    REPORT.check("zero_frame: plan is point sample of owning frame index 2",
                 p4.point_sample is True and p4.contributions[0].frame_index == 2)
    saved4 = read_rgba(path4)
    REPORT.check("zero_frame: exported PNG is byte-identical to original frame_0003",
                 np.array_equal(saved4, source_frames[2]),
                 f"shape={saved4.shape}")
    with (CASES_DIR / "zero_frame" / "weights.csv").open(encoding="utf-8") as fh:
        rows = list(csv.DictReader(fh))
    REPORT.check("zero_frame: case weight table records point_sample=1 / weight 1",
                 len(rows) == 1 and rows[0]["point_sample"] == "1"
                 and rows[0]["weight_exact"] == "1",
                 str(rows[0]))

    # ---- Case 5: tail truncation ------------------------------------------
    # Sample at the center of the last frame (7.5dt); the 1.5dt centered
    # window reaches 8.25dt and is clipped at T = 8dt.
    t_tail = Fraction(15, 2) * DT
    p5, out5, path5 = render_named_case(
        "tail_truncate", t_tail, Fraction(3, 2) * DT, timeline, shots,
        source_frames, discovered,
    )
    assert_weights(p5, {6: Fraction(1, 5), 7: Fraction(4, 5)}, "tail_truncate")
    REPORT.check("tail_truncate: window clipped at sequence end",
                 p5.clipped_end == TOTAL and p5.covered_seconds == Fraction(5, 48),
                 f"clipped end={exact(p5.clipped_end)} total={exact(TOTAL)}")
    saved5 = read_rgba(path5)
    ref5 = reference_render(source_frames, p5)
    diff5 = int(np.abs(saved5.astype(np.int16) - ref5.astype(np.int16)).max())
    REPORT.check("tail_truncate: matches independent reference and stays blue",
                 diff5 <= 1 and int(np.count_nonzero(blue_mask(saved5))) > 1000
                 and not np.any(poison_mask(saved5)),
                 f"max diff={diff5}, blue texels={int(np.count_nonzero(blue_mask(saved5)))}")
    REPORT.check("tail_truncate: coverage probes 1/5 and 4/5",
                 abs(int(saved5[64, 75, 3]) - 51) <= 1
                 and abs(int(saved5[64, 112, 3]) - 204) <= 1,
                 f"alphas@(64,75)={int(saved5[64,75,3])} @(64,112)="
                 f"{int(saved5[64,112,3])}")

    # ---- Case 6: head truncation (used by CLI frame 1) --------------------
    p6, out6, path6 = render_named_case(
        "head_clip", Fraction(0), DT, timeline, shots, source_frames, discovered
    )
    assert_weights(p6, {0: Fraction(1, 1)}, "head_clip")
    REPORT.check("head_clip: centered window at t=0 clipped to [0, dt/2)",
                 p6.clipped_start == 0 and p6.clipped_end == DT / 2
                 and p6.covered_seconds == DT / 2,
                 f"clipped=[{exact(p6.clipped_start)},{exact(p6.clipped_end)})")
    saved6 = read_rgba(path6)
    ref6 = reference_render(source_frames, p6)
    diff6 = int(np.abs(saved6.astype(np.int16) - ref6.astype(np.int16)).max())
    visible6 = source_frames[0][..., 3] == 255
    vis_diff6 = int(
        np.abs(
            saved6[visible6, 0:3].astype(np.int16)
            - source_frames[0][visible6, 0:3].astype(np.int16)
        ).max()
    )
    REPORT.check("head_clip: single normalized frame matches reference and keeps "
                 "frame_0001 visible pixels",
                 diff6 <= 1 and vis_diff6 <= 2 and zero_alpha_rgb_zero(saved6),
                 f"ref diff={diff6}, visible rgb diff={vis_diff6}")

    # ---- Step 2: full CLI end-to-end export --------------------------------
    REPORT.section("STEP 2  CLI end-to-end export (fps-in 12 -> fps-out 6, "
                   "shutter 1/12, cut 1/3, checker preview)")
    cli_argv = [
        "export",
        "--input", str(INPUT_DIR),
        "--output", str(CLI_DIR),
        "--fps-in", FPS_IN,
        "--fps-out", "6",
        "--shutter", "1/12",
        "--anchor", "center",
        "--cuts", "1/3",
        "--background", "checker:16",
    ]
    rc = cli.main(cli_argv)
    REPORT.check("cli.main returns 0", rc == 0, f"rc={rc}")

    expected_cli_frames = [CLI_DIR / "frames" / f"frame_{k:04d}.png" for k in range(1, 5)]
    expected_cli_previews = [CLI_DIR / "preview" / f"frame_{k:04d}.png" for k in range(1, 5)]
    REPORT.check("CLI writes 4 transparent RGBA frames",
                 all(p.exists() for p in expected_cli_frames),
                 ", ".join(p.name for p in expected_cli_frames))
    REPORT.check("CLI writes 4 checker-overlay preview RGB frames",
                 all(p.exists() for p in expected_cli_previews))
    for p in expected_cli_frames:
        arr = read_rgba(p)
        REPORT.check(f"CLI {p.name} is 128x128 RGBA with clean zero-alpha",
                     arr.shape == (H, W, 4) and zero_alpha_rgb_zero(arr)
                     and not np.any(poison_mask(arr)))
    for p in expected_cli_previews:
        with Image.open(p) as im:
            preview_arr = np.asarray(im)
        REPORT.check(f"CLI {p.name} is 128x128 RGB preview",
                     preview_arr.shape == (H, W, 3))

    # ---- Weight table verification ----------------------------------------
    weights_csv = CLI_DIR / "weights.csv"
    frames_csv = CLI_DIR / "frames.csv"
    report_json = CLI_DIR / "report.json"
    REPORT.check("weights.csv / frames.csv / report.json all exist",
                 weights_csv.exists() and frames_csv.exists() and report_json.exists())

    with weights_csv.open(encoding="utf-8", newline="") as fh:
        weight_rows = list(csv.DictReader(fh))
    table_map: dict[tuple[int, int], str] = {
        (int(r["out_frame"]), int(r["src_frame"])): r["weight_exact"] for r in weight_rows
    }
    expected_table = {
        (0, 0): "1",
        (1, 1): "1/2", (1, 2): "1/2",
        (2, 4): "1",
        (3, 5): "1/2", (3, 6): "1/2",
    }
    REPORT.check("weights.csv contains the exact expected intersection weights",
                 table_map == expected_table,
                 f"rows={sorted(table_map.items())}")
    REPORT.check("weights.csv records actual covered intervals",
                 all(float(r["use_seconds"]) > 0 for r in weight_rows)
                 and any(r["out_frame"] == "0" and abs(float(r["use_seconds"]) - 1 / 24) < 1e-12
                         for r in weight_rows),
                 f"{len(weight_rows)} contribution rows")

    with frames_csv.open(encoding="utf-8", newline="") as fh:
        summary_rows = list(csv.DictReader(fh))
    REPORT.check("frames.csv has 4 per-output summaries with normalized weight sums",
                 len(summary_rows) == 4
                 and all(r["weight_sum"] in ("1", "1/1") for r in summary_rows)
                 and all(r["point_sample"] == "0" for r in summary_rows),
                 f"out frames={[r['out_frame'] for r in summary_rows]}")
    head_row = summary_rows[0]
    REPORT.check("frames.csv records head clipping for output frame 1 "
                 "(covered 1/24s instead of requested 1/12s window)",
                 abs(float(head_row["covered_sec"]) - 1 / 24) < 1e-9
                 and abs(float(head_row["window_end_sec"]) - 1 / 24) < 1e-9
                 and abs(float(head_row["clipped_end_sec"]) - 1 / 24) < 1e-9,
                 f"covered={head_row['covered_sec']}")

    import json
    report_data = json.loads(report_json.read_text(encoding="utf-8"))
    json_weights = {
        (f["out_frame"], c["src_frame"]): c["weight"]
        for f in report_data["frames"] for c in f["contributions"]
    }
    REPORT.check("report.json carries exact rational plan matching the CSV",
                 json_weights == expected_table,
                 f"json={sorted(json_weights.items())}")

    # ---- CLI frames must equal the targeted case renders -------------------
    cli_f1 = read_rgba(expected_cli_frames[0])   # out index 0 = head_clip plan
    cli_f2 = read_rgba(expected_cli_frames[1])   # out index 1 = two_half plan
    cli_f3 = read_rgba(expected_cli_frames[2])   # out index 2 = cut_boundary_B
    cli_f4 = read_rgba(expected_cli_frames[3])   # out index 3 = frames 5+6 half
    REPORT.check("CLI frame_0001 equals head_clip case render",
                 np.array_equal(cli_f1, saved6))
    REPORT.check("CLI frame_0002 equals two_half case render (the two-half setting)",
                 np.array_equal(cli_f2, saved1))
    REPORT.check("CLI frame_0003 equals cut_boundary_B case render",
                 np.array_equal(cli_f3, saved3))
    # CLI frame 4 is another internal two-half blend (src 5/6, both blue).
    ref_cli4 = manual_compose(source_frames, [(5, Fraction(1, 2)), (6, Fraction(1, 2))])
    diff_cli4 = int(np.abs(cli_f4.astype(np.int16) - ref_cli4.astype(np.int16)).max())
    REPORT.check("CLI frame_0004 matches independent 1/2+1/2 reference",
                 diff_cli4 <= 1 and int(np.count_nonzero(blue_mask(cli_f4))) > 500,
                 f"max diff={diff_cli4}")

    # ---- Preview backdrop verification ------------------------------------
    preview_f2 = np.asarray(Image.open(expected_cli_previews[1]).convert("RGB"))
    corner = tuple(int(v) for v in preview_f2[2, 2])  # checker cell (0,0) = 204
    REPORT.check("preview composites over checker backdrop in empty corner",
                 max(abs(preview_f2[2, 2].astype(int) - np.array((204, 204, 204)))) <= 2,
                 f"corner={corner}")
    core = tuple(int(v) for v in preview_f2[64, 45])  # fully opaque red core
    REPORT.check("preview keeps square color where alpha=1",
                 max(abs(preview_f2[64, 45].astype(int) - np.array(RED))) <= 2,
                 f"core@{64,45}={core}")

    # ---- Step 3: low-frame-rate trial matrix (editor compares versions) ----
    REPORT.section("STEP 3  Low-frame-rate trial matrix (different output rates/shutters)")
    matrix_dir = ART / "matrix"

    # Variant A: 6 fps with zero shutter -> each output is the owning original.
    zero_dir = matrix_dir / "fps6_shutter0"
    rc_a = cli.main([
        "export", "--input", str(INPUT_DIR), "--output", str(zero_dir),
        "--fps-in", FPS_IN, "--fps-out", "6", "--shutter", "0",
        "--cuts", "1/3", "--background", "none", "--no-preview",
    ])
    REPORT.check("matrix fps6/shutter0 CLI rc=0", rc_a == 0)
    zero_owners = [0, 2, 4, 6]  # k/6 s == k*2*dt -> owning frame index k*2
    owner_details = []
    zero_ok = True
    for k, owner in enumerate(zero_owners):
        out_arr = read_rgba(zero_dir / "frames" / f"frame_{k + 1:04d}.png")
        same = np.array_equal(out_arr, source_frames[owner])
        zero_ok &= same
        owner_details.append(f"frame_{k + 1:04d}->src{owner}:{'exact' if same else 'DIFF'}")
    REPORT.check("matrix fps6/shutter0: every output is byte-array-exact to its owning frame",
                 zero_ok, "; ".join(owner_details))

    # Variant B: 3 fps with a 2-input-frame (1/6 s) centered shutter; the
    # second sample sits exactly on the cut and must stay in shot B.
    slow_dir = matrix_dir / "fps3_shutter2dt"
    rc_b = cli.main([
        "export", "--input", str(INPUT_DIR), "--output", str(slow_dir),
        "--fps-in", FPS_IN, "--fps-out", "3", "--shutter", "1/6",
        "--anchor", "center", "--cuts", "1/3", "--background", "checker:16",
    ])
    REPORT.check("matrix fps3/shutter1/6 CLI rc=0", rc_b == 0)
    with (slow_dir / "weights.csv").open(encoding="utf-8", newline="") as fh:
        mrows = list(csv.DictReader(fh))
    mmap = {
        (int(r["out_frame"]), int(r["src_frame"])): r["weight_exact"] for r in mrows
    }
    REPORT.check("matrix fps3: head-clipped frame1 uses src0; cut-aligned frame2 uses src4 (shot B)",
                 mmap == {(0, 0): "1", (1, 4): "1"}, str(sorted(mmap.items())))
    REPORT.check("matrix fps3: exactly 2 output frames (samples t=0 and t=1/3)",
                 len(list((slow_dir / "frames").glob("*.png"))) == 2)

    # ---- Summary -----------------------------------------------------------
    REPORT.section("SUMMARY")
    REPORT.emit(f"  checks passed: {REPORT.passed}")
    REPORT.emit(f"  checks failed: {len(REPORT.failures)}")
    if REPORT.failures:
        for name in REPORT.failures:
            REPORT.emit(f"    - FAILED: {name}")
        REPORT.emit("  RESULT: FAILURE")
        REPORT.write_report_file()
        print(f"\nVerification report written to {REPORT_PATH}")
        return 1
    REPORT.emit("  RESULT: ALL CHECKS PASSED")
    REPORT.emit("")
    REPORT.emit("Artifacts:")
    REPORT.emit(f"  synthetic input sequence : {INPUT_DIR}")
    REPORT.emit(f"  comparison case renders   : {CASES_DIR}/<case>/*.png + weights.csv")
    REPORT.emit(f"  full CLI export           : {CLI_DIR}/")
    REPORT.emit(f"  low-rate trial matrix     : {matrix_dir}/")
    REPORT.emit(f"  this report               : {REPORT_PATH}")
    REPORT.write_report_file()
    print(f"\nVerification report written to {REPORT_PATH}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
