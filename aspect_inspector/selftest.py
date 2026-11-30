"""End-to-end self-test: build synthetic clips, run the inspector, assert.

Also covers the pure-Python units (geometry, morphology, PNG round trip).
Run with ``python -m aspect_inspector selftest`` or directly via pytest.
"""

from __future__ import annotations

import json
import shutil
import tempfile
from pathlib import Path

from . import test_clips
from .analyze import AnalysisConfig, _bands, _close_mask, frame_content_box
from .ffmpeg_io import extract_single_frame, extract_window_frames
from .ffmpeg_probe import probe
from .geometry import (
    coded_rect_to_display,
    display_canvas_size,
    display_point_to_coded,
    display_rect_to_coded_box,
)
from .imageio import Image
from .inspector import Inspector, WindowSpec


class SelfTestFailure(AssertionError):
    pass


def _check(cond: bool, message: str) -> None:
    if not cond:
        raise SelfTestFailure(message)


def _approx(a, b, tol: float) -> bool:
    if a is None or b is None:
        return a is b
    return all(abs(x - y) <= tol for x, y in zip(a, b))


# --------------------------------------------------------------------------- #
# Pure-unit checks (no ffmpeg)
# --------------------------------------------------------------------------- #

def test_geometry() -> None:
    # Square pixels, no rotation: identity.
    r = coded_rect_to_display((10, 20, 110, 220), 320, 240, 1.0, 0)
    _check(_approx((r.x0, r.y0, r.x1, r.y1), (10, 20, 110, 220), 1e-9),
           "identity geometry broken")
    _check(abs(r.aspect - (100 / 200)) < 1e-9, "aspect broken")

    # 90 CCW rotation swaps the canvas and moves corners correctly.
    dw, dh = display_canvas_size(320, 240, 1.0, 90)
    _check((round(dw), round(dh)) == (240, 320), "90deg canvas swap failed")
    r90 = coded_rect_to_display((0, 0, 320, 240), 320, 240, 1.0, 90)
    _check(_approx((r90.x0, r90.y0, r90.x1, r90.y1), (0, 0, 240, 320), 1e-6),
           "full-frame 90deg mapping failed")
    # Point round trip for every rotation: map all four display corners
    # back; their bounding box must equal the original coded rectangle.
    for rot in (0, 90, 180, 270):
        rect = coded_rect_to_display((30, 40, 200, 180), 320, 240, 1.25, rot)
        back = display_rect_to_coded_box(rect, 320, 240, 1.25, rot)
        _check(_approx(back, (30, 40, 200, 180), 1.5),
               f"geometry round trip failed at rot={rot}: {back}")
        inv_corners = [
            display_point_to_coded(x, y, 320, 240, 1.25, rot)
            for x, y in ((rect.x0, rect.y0), (rect.x1, rect.y0),
                         (rect.x1, rect.y1), (rect.x0, rect.y1))
        ]
        xs = [p[0] for p in inv_corners]
        ys = [p[1] for p in inv_corners]
        _check(abs(min(xs) - 30) < 1.5 and abs(min(ys) - 40) < 1.5
               and abs(max(xs) - 200) < 1.5 and abs(max(ys) - 180) < 1.5,
               f"corner inverse span wrong at rot={rot}")

    # Non-square SAR stretches display width only.
    rs = coded_rect_to_display((0, 0, 100, 100), 100, 100, 40 / 33, 0)
    _check(abs(rs.width - 100 * 40 / 33) < 1e-6 and abs(rs.height - 100) < 1e-6,
           "SAR stretch failed")


def test_morphology() -> None:
    # Closing radius 1 seals single-cell gaps but leaves 3-cell gaps open.
    mask = [1, 1, 0, 0, 0, 1, 1, 1, 0, 0]
    _close_mask(mask, 1)
    _check(mask == [1, 1, 0, 0, 0, 1, 1, 1, 0, 0], f"closing wrong: {mask}")
    sealed = [1, 1, 0, 1, 1, 0, 0, 0, 0, 0]
    _close_mask(sealed, 1)
    _check(sealed == [1, 1, 1, 1, 1, 0, 0, 0, 0, 0],
           f"gap sealing wrong: {sealed}")
    # Border 1s must survive (clipped structuring element at the edge).
    border = [1, 0, 0, 1, 1]
    _close_mask(border, 1)
    _check(border[0] == 1 and border[3:] == [1, 1],
           f"border handling wrong: {border}")
    _check(_bands([0, 1, 1, 0, 1, 1, 1]) == [(1, 3), (4, 7)], "bands wrong")


def test_png_round_trip() -> None:
    img = Image.blank(7, 5, (10, 20, 30))
    img.fill_rect(1, 1, 4, 4, (200, 100, 50))
    with tempfile.TemporaryDirectory() as td:
        p = Path(td) / "x.png"
        img.save_png(p)
        data = p.read_bytes()
        _check(data[:8] == b"\x89PNG\r\n\x1a\n", "PNG signature missing")
        _check(len(data) > 32, "PNG suspiciously small")
        # Re-decode with ffmpeg to prove the file is a valid image.
        import subprocess

        proc = subprocess.run(
            ["ffmpeg", "-hide_banner", "-loglevel", "error", "-i", str(p),
             "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
            capture_output=True,
        )
        _check(proc.returncode == 0 and len(proc.stdout) == 7 * 5 * 3,
               "ffmpeg could not decode generated PNG")


# --------------------------------------------------------------------------- #
# End-to-end checks on synthetic clips
# --------------------------------------------------------------------------- #

def _build_clips(td: Path):
    master = test_clips.build_master(td / "master.mp4")
    good = test_clips.build_good_delivery(master.path, td / "delivery_good.mp4")
    bad = test_clips.build_bad_delivery(master.path, td / "delivery_bad.mp4")
    black = test_clips.build_black_clip(td / "black.mp4")
    fade = test_clips.build_fade_clip(td / "fade.mp4")
    rotated = test_clips.build_rotated_clip(master.path, td / "rotated.mkv", 90)
    anamorphic = test_clips.build_anamorphic_clip(master.path,
                                                  td / "anamorphic.mp4", "40/33")
    return master, good, bad, black, fade, rotated, anamorphic


def _window_results(result: dict, window: str) -> tuple[dict, dict]:
    for w in result["windows"]:
        if w["window"] == window:
            return w["master"], w["delivery"]
    raise SelfTestFailure(f"window {window} missing from report")


def test_end_to_end(td: Path) -> dict:
    clips = _build_clips(td)
    master, good, bad, black, fade, rotated, anamorphic = clips
    evidence = td / "evidence"

    # Probe-level geometry checks.
    rot_info = probe(rotated.path)
    _check(rot_info.rotation == 90, f"rotation probe wrong: {rot_info.rotation}")
    _check((round(rot_info.display_width), round(rot_info.display_height))
           == (240, 320), "rotated display canvas wrong")
    ana_info = probe(anamorphic.path)
    _check(abs(ana_info.sar - 40 / 33) < 1e-6, "SAR probe wrong")
    _check(abs(ana_info.display_width - 320 * 40 / 33) < 1e-3,
           "SAR display width wrong")

    inspector = Inspector(fps=6.0, analysis_width=320, evidence_dir=evidence)
    windows = [
        WindowSpec("leader", 0.0, 2.0),
        WindowSpec("switch", 3.0, 5.5),
        WindowSpec("tail", 6.0, 7.8),
    ]

    # 1. Constant framing: good delivery must match master, no differences.
    good_result = inspector.compare(master.path, good.path, windows)
    good_dict = _as_dict(good_result)
    good_diffs = [d for d in good_dict["differences"]
                  if d["kind"] != "aspect_switch"]
    _check(not good_diffs,
           f"good delivery produced false differences: {json.dumps(good_diffs)}")
    m_lead, d_lead = _window_results(good_dict, "leader")
    expected_a = [round(v, 4) for v in master.expected_boxes[0][2]]
    _check(_approx(m_lead["display_box_norm"], expected_a, 0.04),
           f"constant-bar box wrong: {m_lead['display_box_norm']} vs {expected_a}")
    _check(_approx(d_lead["display_box_norm"], expected_a, 0.04),
           "delivery constant-bar box wrong")

    # 2. Mid-clip aspect switch must be detected, and since both files carry
    #    the same source switch it must stay informational, not a defect.
    switches = [d for d in good_dict["differences"] if d["kind"] == "aspect_switch"]
    _check(len(switches) >= 1, "mid-clip aspect switch not detected")
    _check(all(d["severity"] == "info" for d in switches),
           f"shared source switch mis-reported as a defect: "
           f"{[d['severity'] for d in switches]}")
    _check(3.7 <= switches[0]["pts"] <= 4.4,
           f"aspect switch timestamp off: {switches[0]['pts']}")

    # 3. Bad delivery must produce a confirmed box mismatch + screenshot.
    bad_result = inspector.compare(master.path, bad.path, windows)
    bad_dict = _as_dict(bad_result)
    mismatches = [d for d in bad_dict["differences"]
                  if d["kind"] == "box_mismatch"]
    _check(mismatches, "bad delivery not flagged")
    _check(all(d["severity"] == "confirmed" for d in mismatches),
           "mismatch not confirmed")
    shots = [d["screenshot"] for d in mismatches if d.get("screenshot")]
    _check(shots, "evidence screenshot missing")
    for shot in shots:
        p = Path(shot)
        _check(p.is_file() and p.stat().st_size > 1000,
               f"evidence PNG missing/empty: {shot}")

    # 4. All-black window: reported, never treated as a framing error.
    black_windows = [WindowSpec("black", 0.0, 2.5)]
    black_result = inspector.compare(black.path, black.path, black_windows)
    black_dict = _as_dict(black_result)
    bm, bd = _window_results(black_dict, "black")
    _check(bm["status"] == "all_black" and bd["status"] == "all_black",
           "all-black window not classified correctly")
    _check(all(d["kind"] == "all_black" and d["severity"] == "unconfirmed"
               for d in black_dict["differences"]),
           "black window mis-escalated to a confirmed error")

    # 5. Fades: one stable box for the whole window, fades don't shrink it.
    fade_result = inspector.inspect_file(probe(fade.path),
                                         [WindowSpec("f", 0.0, 4.0)])[0]
    fr = fade_result[0]
    _check(fr.status == "ok", f"fade window status wrong: {fr.status}")
    _check(_approx(fr.display_box_norm, expected_a, 0.05),
           f"fade shrank the content box: {fr.display_box_norm}")

    # 6. Rotation metadata: display box lands on the rotated canvas.
    rot_result = inspector.inspect_file(rot_info,
                                        [WindowSpec("r", 0.0, 2.0)])[0][0]
    _check(rot_result.status == "ok", "rotated clip analysis failed")
    # Master box (0.125,0.2167,0.875,0.7833) rotated 90 CCW:
    # x' = 1-y_old, y' = x_old.
    exp_rot = [1 - 0.7833, 0.125, 1 - 0.2167, 0.875]
    _check(_approx(rot_result.display_box_norm, exp_rot, 0.05),
           f"rotated display box wrong: {rot_result.display_box_norm} vs {exp_rot}")

    # 7. Anamorphic SAR: normalized fractions must match the square-pixel
    #    master (fractions are SAR-invariant), but display pixels differ.
    ana_result = inspector.inspect_file(ana_info,
                                        [WindowSpec("a", 0.0, 2.0)])[0][0]
    _check(_approx(ana_result.display_box_norm, expected_a, 0.04),
           f"SAR normalized box drifted: {ana_result.display_box_norm}")
    _check(abs(ana_result.display_box["canvas_width"] - 320 * 40 / 33) < 1.0,
           "SAR canvas width not reflected in report")

    # 8. Watermark markers inside the top bar must not expand the box.
    #    Covered implicitly by master leader box; assert explicitly.
    m_info = probe(master.path)
    frames = extract_window_frames(m_info, 0.2, 1.5, 6.0, 320)
    box = frame_content_box(frames[len(frames) // 2], AnalysisConfig())
    _check(box is not None and box[1] >= 45,
           f"bar watermark expanded content upward: {box}")

    # 9. Screenshot pipeline on a rotated clip produces display-oriented
    #    output (portrait) and decodes cleanly.
    shot = extract_single_frame(rot_info, 1.0, 240)
    _check(shot.width == 240 and shot.height == 320,
           f"rotated screenshot orientation wrong: {shot.width}x{shot.height}")

    return {
        "good": good_dict,
        "bad": bad_dict,
        "black": black_dict,
    }


def _as_dict(result) -> dict:
    from dataclasses import asdict

    return asdict(result)


def run_selftest(workdir: Path | None = None, keep: bool = False) -> int:
    import traceback

    created_temp = workdir is None
    td = Path(workdir) if workdir else Path(tempfile.mkdtemp(prefix="aspect_inspector_"))
    td.mkdir(parents=True, exist_ok=True)
    checks = [
        ("geometry units", test_geometry),
        ("morphology units", test_morphology),
        ("png round trip", test_png_round_trip),
    ]
    failures: list[str] = []
    for name, fn in checks:
        try:
            fn()
            print(f"  PASS  {name}")
        except Exception as exc:  # noqa: BLE001 - report every failure
            failures.append(f"{name}: {exc}")
            traceback.print_exc()
    try:
        reports = test_end_to_end(td)
        print("  PASS  end-to-end synthetic clips")
        (td / "selftest_report.json").write_text(
            json.dumps(reports, indent=2, ensure_ascii=False)
        )
        print(f"  report written: {td / 'selftest_report.json'}")
    except Exception as exc:  # noqa: BLE001
        failures.append(f"end-to-end: {exc}")
        traceback.print_exc()

    if failures:
        print(f"\nSELF-TEST FAILED ({len(failures)} failure(s)):")
        for f in failures:
            print(f"  - {f}")
        return 1
    print(f"\nSELF-TEST OK — artifacts in {td}")
    if created_temp and not keep:
        shutil.rmtree(td, ignore_errors=True)
        print("(temp artifacts removed; re-run with --keep to retain them)")
    return 0
