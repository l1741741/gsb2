"""Unit tests for the pure-Python components (no ffmpeg required).

End-to-end behaviour on synthetic video lives in
``aspect_inspector/selftest.py`` (``python aspect-inspect.py selftest``).
Run these with either ``python -m pytest`` (if available) or the tiny
stdlib runner at the bottom: ``python -I tests/test_units.py``.
"""

import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent.parent))

from aspect_inspector.analyze import (  # noqa: E402
    AnalysisConfig,
    _bands,
    _close_mask,
    analyze_window,
)
from aspect_inspector.ffmpeg_io import RawFrame  # noqa: E402
from aspect_inspector.geometry import (  # noqa: E402
    coded_rect_to_display,
    display_canvas_size,
    display_rect_to_coded_box,
)
from aspect_inspector.imageio import Image  # noqa: E402
from aspect_inspector.inspector import WindowSpec  # noqa: E402


def test_identity_geometry():
    r = coded_rect_to_display((10, 20, 110, 220), 320, 240, 1.0, 0)
    assert (round(r.x0), round(r.y0), round(r.x1), round(r.y1)) == (10, 20, 110, 220)
    assert abs(r.aspect - 0.5) < 1e-9


def test_rotation_canvas_swap():
    assert tuple(round(v) for v in display_canvas_size(320, 240, 1.0, 90)) == (240, 320)
    assert tuple(round(v) for v in display_canvas_size(320, 240, 1.0, 270)) == (240, 320)
    r = coded_rect_to_display((0, 0, 320, 240), 320, 240, 1.0, 90)
    assert (round(r.x0), round(r.y0), round(r.x1), round(r.y1)) == (0, 0, 240, 320)


def test_geometry_round_trip_all_rotations():
    for rot in (0, 90, 180, 270):
        rect = coded_rect_to_display((30, 40, 200, 180), 320, 240, 1.25, rot)
        back = display_rect_to_coded_box(rect, 320, 240, 1.25, rot)
        for got, want in zip(back, (30, 40, 200, 180)):
            assert abs(got - want) <= 1.5, (rot, back)


def test_sar_stretches_width_only():
    r = coded_rect_to_display((0, 0, 100, 100), 100, 100, 40 / 33, 0)
    assert abs(r.width - 100 * 40 / 33) < 1e-6
    assert abs(r.height - 100) < 1e-6


def test_closing_seals_small_gaps_only():
    mask = [1, 1, 0, 0, 0, 1, 1, 1, 0, 0]
    _close_mask(mask, 1)
    assert mask == [1, 1, 0, 0, 0, 1, 1, 1, 0, 0]
    sealed = [1, 1, 0, 1, 1, 0, 0, 0, 0, 0]
    _close_mask(sealed, 1)
    assert sealed == [1, 1, 1, 1, 1, 0, 0, 0, 0, 0]


def test_closing_keeps_border_pixels():
    mask = [1, 0, 0, 1, 1]
    _close_mask(mask, 1)
    assert mask[0] == 1 and mask[3:] == [1, 1]


def test_bands():
    assert _bands([0, 1, 1, 0, 1, 1, 1]) == [(1, 3), (4, 7)]
    assert _bands([0, 0, 0]) == []


def test_window_spec_parsing():
    w = WindowSpec.parse("leader:0.0-2.5")
    assert w.name == "leader" and w.start == 0.0 and w.end == 2.5
    anon = WindowSpec.parse("5-9.5")
    assert anon.name == "W5-9.5"
    try:
        WindowSpec.parse("bad")
    except ValueError:
        pass
    else:
        raise AssertionError("expected ValueError for window without dash")


def test_png_signature_and_decode():
    img = Image.blank(7, 5, (10, 20, 30))
    img.fill_rect(1, 1, 4, 4, (200, 100, 50))
    with tempfile.TemporaryDirectory() as td:
        p = Path(td) / "x.png"
        img.save_png(p)
        data = p.read_bytes()
        assert data[:8] == b"\x89PNG\r\n\x1a\n"


def test_fill_rect_clipping_never_paints_back():
    img = Image.blank(4, 4, (0, 0, 0))
    img.fill_rect(0, 3, 4, 99, (255, 255, 255))  # extends past canvas
    # Only the in-bounds row may change.
    for y in range(3):
        off = y * 4 * 3
        assert all(v == 0 for v in img.pixels[off:off + 12])
    assert all(v == 255 for v in img.pixels[3 * 12:4 * 12])


def test_single_black_frame_does_not_skew_box():
    """One all-black frame (leader/dissolve dip) must not shrink the box."""
    w, h = 160, 120

    def content_frame(i):
        buf = bytearray(w * h * 3)
        for y in range(h):
            for x in range(w):
                if 20 <= x < 140 and 26 <= y < 94:
                    off = (y * w + x) * 3
                    buf[off:off + 3] = bytes((180, 120, 90))
        return RawFrame(i, i * 0.25, w, h, bytes(buf))

    frames = [content_frame(i) for i in range(12)]
    frames[5] = RawFrame(5, 1.25, w, h, bytes(w * h * 3))  # one black dip
    rep = analyze_window(frames, 0.0, 3.0, AnalysisConfig())
    assert rep.status == "ok"
    assert rep.black_frame_count == 1
    assert rep.content_box == (20, 26, 140, 94)


def test_all_black_window_is_flagged_not_errored():
    w, h = 40, 30
    frames = [RawFrame(i, i * 0.25, w, h, bytes(w * h * 3)) for i in range(8)]
    rep = analyze_window(frames, 0.0, 2.0, AnalysisConfig())
    assert rep.status == "all_black"
    assert rep.content_box is None
    assert rep.black_frame_count == 8


def _run_all():
    fns = [v for k, v in sorted(globals().items()) if k.startswith("test_")]
    failed = 0
    for fn in fns:
        try:
            fn()
            print(f"PASS {fn.__name__}")
        except Exception as exc:  # noqa: BLE001
            failed += 1
            print(f"FAIL {fn.__name__}: {exc}")
    print(f"\n{len(fns) - failed}/{len(fns)} passed")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(_run_all())
