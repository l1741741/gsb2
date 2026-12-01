import unittest

from aspect_audit.compare import (CompareSettings, WindowAnalysis, compare_window,
                                   evaluate_pair, rect_iou)
from aspect_audit.detect import (Gap, Sample, Segment, analyze_sample_list,
                                 bounds_from_fill, frame_profiles)
from aspect_audit.media import DisplayTransform

W, H = 96, 54


def gray_frame(card_rows=(7, 47), card_value=200, text=False, black=False,
               dim=1.0, w=W, h=H):
    buf = bytearray(w * h)
    if black:
        return bytes(buf)
    y0, y1 = card_rows
    for y in range(y0, y1):
        base = y * w
        for x in range(w):
            buf[base + x] = int(card_value * dim)
    if text:
        # sparse bright glyph-like pixels sitting in the TOP black bar
        for x in range(38, 58):
            if x % 3 != 0:
                buf[3 * w + x] = 220
        for x in range(40, 56):
            if x % 4 != 1:
                buf[4 * w + x] = 200
    return bytes(buf)


def make_sample(ts, buf, threshold=26, cut=0.20):
    rf, cf, mean, af = frame_profiles(buf, W, H, threshold)
    bounds = bounds_from_fill(rf, cf, cut, bridge=3)
    return Sample(ts=ts, mean=mean, active_frac=af, row_fill=rf,
                  col_fill=cf, bounds=bounds)


def synthetic_analysis(samples, start=0.0, end=4.0):
    tr = DisplayTransform(path="synthetic.mp4", coded_w=W, coded_h=H)
    return analyze_sample_list("t", "合成窗", start, end, "master",
                                tr, W, H, 4.0, samples, None)


class TestRobustBoundary(unittest.TestCase):
    def test_constant_borders_survive_black_frame_fade_and_bar_text(self):
        samples = []
        for i in range(16):
            ts = i * 0.25
            if i == 0:
                buf = gray_frame(black=True)          # single all-black frame
            elif i < 4:
                buf = gray_frame(dim=0.45)            # dim fade frames
            else:
                buf = gray_frame(text=True)            # persistent small text in bar
            samples.append(make_sample(ts, buf))
        res = synthetic_analysis(samples)
        self.assertEqual(res.status, "ok")
        self.assertEqual(len(res.segments), 1)
        seg = res.segments[0]
        l, t, r, b = seg.bounds
        # true card is rows 7..46 -> t~0.13, b~0.87; text rows 3-4 must not win
        self.assertGreater(t, 0.08, f"top edge pulled into bar text: {t}")
        self.assertLess(t, 0.18)
        self.assertGreater(b, 0.82)
        self.assertLess(b, 0.92)
        self.assertAlmostEqual(l, 0.0, delta=0.02)
        self.assertAlmostEqual(r, 1.0, delta=0.02)
        self.assertGreater(seg.aspect, 2.1)
        self.assertLess(seg.aspect, 2.7)
        self.assertEqual(seg.confidence, "strong")

    def test_in_film_switch_is_segmented_with_timing(self):
        samples = []
        for i in range(24):
            ts = i * 0.25
            if i < 8:
                buf = gray_frame(card_rows=(0, H), card_value=210)  # full 16:9
            else:
                buf = gray_frame(card_rows=(7, 47), card_value=200)  # 2.35 letterbox
            samples.append(make_sample(ts, buf))
        res = synthetic_analysis(samples, start=0.0, end=6.0)
        self.assertEqual(res.status, "ok")
        self.assertGreaterEqual(len(res.segments), 2)
        aspects = [s.aspect for s in res.segments]
        self.assertTrue(any(1.6 < a < 1.9 for a in aspects), aspects)
        self.assertTrue(any(2.1 < a < 2.7 for a in aspects), aspects)
        # cut happens at sample index 8 -> t=2.0s; boundary estimate within 0.5s
        boundary = (res.segments[0].end + res.segments[1].start) / 2
        self.assertAlmostEqual(boundary, 2.0, delta=0.5)

    def test_all_black_window_is_no_picture(self):
        samples = [make_sample(i * 0.25, gray_frame(black=True)) for i in range(8)]
        res = synthetic_analysis(samples, end=2.0)
        self.assertEqual(res.status, "no_picture")
        self.assertEqual(res.segments, [])
        self.assertTrue(any(g.kind == "black" for g in res.gaps))

    def test_profiles_ignore_sparse_text(self):
        clean = gray_frame(text=False)
        with_text = gray_frame(text=True)
        rf0, _, _, _ = frame_profiles(clean, W, H, 26)
        rf1, _, _, _ = frame_profiles(with_text, W, H, 26)
        # text only changes a couple of bar rows; card rows stay ~full
        self.assertGreater(rf0[20], 0.9)
        self.assertLess(rf1[3], 0.3)


class TestComparison(unittest.TestCase):
    def _seg(self, sid, bounds, aspect, start=1.0, end=4.0, confidence="strong"):
        return Segment(seg_id=sid, start=start, end=end, bounds=bounds,
                       aspect=aspect, samples=12, jitter=0.004,
                       confidence=confidence, persistent=True)

    def test_iou(self):
        self.assertAlmostEqual(rect_iou((0, 0, 1, 1), (0, 0, 1, 1)), 1.0)
        self.assertLess(rect_iou((0, 0.12, 1, 0.88), (0, 0, 1, 1)), 0.8)

    def test_pair_match_and_aspect_difference(self):
        settings = CompareSettings()
        m = self._seg("S1", (0.0, 0.12, 1.0, 0.88), 2.34)
        d_same = self._seg("S1", (0.0, 0.12, 1.0, 0.88), 2.34)
        pair = evaluate_pair("w", "w", m, d_same, 3.0, settings)
        self.assertEqual(pair["verdict"], "match")
        d_crop = self._seg("S1", (0.0, 0.0, 1.0, 1.0), 1.78)
        pair2 = evaluate_pair("w", "w", m, d_crop, 3.0, settings)
        self.assertEqual(pair2["verdict"], "difference")
        self.assertEqual(pair2["subtype"], "aspect_change")
        self.assertGreater(pair2["metrics"]["aspect_rel_delta"], 0.15)

    def test_weak_evidence_marks_review(self):
        settings = CompareSettings()
        m = self._seg("S1", (0, 0.12, 1, 0.88), 2.34, confidence="weak")
        d = self._seg("S1", (0, 0.12, 1, 0.88), 2.34)
        pair = evaluate_pair("w", "w", m, d, 3.0, settings)
        self.assertEqual(pair["verdict"], "needs_review")

    def test_compare_black_window(self):
        def analysis(status, segments, gaps):
            return WindowAnalysis(
                window_id="w", window_label="黑窗", start=0.5, end=2.5,
                side="master", source_path="x.mp4", transform={},
                grid_w=W, grid_h=H, sample_rate=4.0, sample_count=8,
                status=status, segments=segments, gaps=gaps)
        m = analysis("no_picture", [], [Gap("black", 0.5, 2.4, 8)])
        d = analysis("no_picture", [], [Gap("black", 0.5, 2.4, 8)])
        result = compare_window({"id": "w", "label": "黑窗"}, m, d, CompareSettings())
        self.assertEqual(result["verdict"], "black")
        self.assertTrue(any(f["type"] == "black_window" for f in result["findings"]))


if __name__ == "__main__":
    unittest.main()
