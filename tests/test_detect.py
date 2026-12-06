"""检测规则测试: 持续声纹、间断合并、频率分裂、谐波、尖峰、双声道独立性。"""

import math
import unittest

from squeal.detect import (
    DetectConfig,
    annotate_harmonics,
    assign_verdicts,
    detect_channel,
    finalize_tracks,
    merge_stereo,
    run_detection,
)
from squeal.refs import ReferenceInterval

SR = 16000  # 测试用小采样率,配合小窗跑得快
CFG = DetectConfig(nfft=1024, hop=256, min_freq=100.0, strength_db=12.0,
                   abs_dbfs=-60.0, max_gap=0.12, min_duration=0.2, freq_tol=0.05)


def tone(freq, dur, sr=SR, amp=0.3, phase0=0.0):
    n = int(sr * dur)
    return [amp * math.sin(phase0 + 2 * math.pi * freq * i / sr) for i in range(n)]


def concat(*parts, gap=0):
    out = []
    for part in parts:
        if out and gap:
            out.extend([0.0] * int(SR * gap))
        out.extend(part)
    return out


def place(total_dur, *items):
    """items: (起点秒, 信号 list)。"""
    buf = [0.0] * int(SR * total_dur)
    for start, sig in items:
        off = int(SR * start)
        for i, v in enumerate(sig):
            buf[off + i] += v
    return buf


def tracks_of(signal, cfg=CFG):
    raw = detect_channel(signal, 0, SR, cfg)
    return finalize_tracks(raw, SR, cfg)


class BasicDetectionTest(unittest.TestCase):
    def test_single_persistent_tone_one_track(self):
        sig = place(2.0, (0.4, tone(2000, 1.0)))
        trs = tracks_of(sig)
        self.assertEqual(len(trs), 1)
        tr = trs[0]
        self.assertGreaterEqual(tr.active_seconds, 0.9)
        self.assertLess(abs(tr.freq_median - 2000), 60)
        self.assertTrue(tr.start_time <= 0.45)
        self.assertTrue(tr.end_time >= 1.35)
        self.assertEqual(tr.n_gaps, 0)

    def test_gap_within_max_gap_merges(self):
        sig = place(2.0, (0.2, concat(tone(2000, 0.4), tone(2000, 0.4), gap=0.08)))
        trs = tracks_of(sig)
        self.assertEqual(len(trs), 1)
        self.assertGreaterEqual(trs[0].n_gaps, 1)

    def test_gap_beyond_max_gap_splits(self):
        sig = place(3.0, (0.2, concat(tone(3000, 0.4), tone(3000, 0.4), gap=0.5)))
        trs = tracks_of(sig)
        self.assertEqual(len(trs), 2)
        for tr in trs:
            self.assertGreaterEqual(tr.active_seconds, CFG.min_duration - 0.05)

    def test_different_frequencies_never_merge(self):
        sig = place(2.0, (0.2, tone(1500, 0.6)), (0.2, tone(4000, 0.6)))
        trs = tracks_of(sig)
        freqs = sorted(round(t.freq_median) for t in trs)
        self.assertEqual(freqs, [1500, 4000])

    def test_short_tone_below_min_duration_dropped_but_spike_kept(self):
        # 0.08s 的单峰短于 min_duration,默认作为孤立尖峰保留。
        sig = place(1.0, (0.3, tone(2500, 0.08)))
        trs = tracks_of(sig)
        self.assertEqual(len(trs), 1)
        self.assertIn("spike", trs[0].labels)

        cfg = DetectConfig(**{**CFG.__dict__, "keep_submin": False})
        # 更短的 0.03s(约 2 帧)仍在 spike 窗口内,保留。
        sig2 = place(1.0, (0.3, tone(2500, 0.03)))
        self.assertEqual(len(tracks_of(sig2, cfg)), 1)

    def test_min_duration_gate_blocks_marginal_segment(self):
        cfg = DetectConfig(**{**CFG.__dict__, "min_duration": 0.5})
        sig = place(1.5, (0.2, tone(2000, 0.3)))
        trs = [t for t in tracks_of(sig, cfg) if "spike" not in t.labels]
        self.assertEqual(trs, [])

    def test_absolute_gate_rejects_quiet_tone(self):
        sig = place(1.0, (0.2, tone(2000, 0.6, amp=0.0008)))  # 约 -62 dBFS
        cfg = DetectConfig(**{**CFG.__dict__, "abs_dbfs": -50.0})
        self.assertEqual(tracks_of(sig, cfg), [])

    def test_strength_gate_rejects_band_limited_noise_floor(self):
        # 纯宽带随机噪声没有稳定窄带峰: 高相对强度门限下不应形成声纹。
        import random

        rng = random.Random(1)
        sig = [0.25 * rng.uniform(-1, 1) for _ in range(int(SR * 1.0))]
        cfg = DetectConfig(**{**CFG.__dict__, "strength_db": 25.0})
        self.assertEqual(tracks_of(sig, cfg), [])


class DriftAndHarmonicTest(unittest.TestCase):
    def test_slow_glide_is_one_drifting_track(self):
        n = int(SR * 1.5)
        sig = [0.25 * math.sin(2 * math.pi * (1800 * i / SR + 400 * i * i / (SR * n)))
               for i in range(n)]
        trs = tracks_of(sig)
        self.assertEqual(len(trs), 1)
        tr = trs[0]
        self.assertIn("drifting", tr.labels)
        self.assertLess(tr.freq_min, 1900)
        self.assertGreater(tr.freq_max, 2500)

    def test_harmonic_family_all_labeled(self):
        n = int(SR * 1.2)
        sig = [0.0] * n
        for amp, mult in ((0.3, 1.0), (0.2, 2.0), (0.12, 3.0)):
            for i in range(n):
                sig[i] += amp * math.sin(2 * math.pi * 800 * mult * i / SR)
        trs = tracks_of(sig)
        annotate_harmonics(trs)
        self.assertGreaterEqual(len(trs), 2)
        for tr in trs:
            self.assertIn("harmonic", tr.labels)
        self.assertTrue(all(tr.harmonic_count >= 2 for tr in trs))

    def test_spike_label_verdict(self):
        sig = place(1.0, (0.3, tone(2500, 0.08)))
        trs = tracks_of(sig)
        assign_verdicts(trs)
        self.assertTrue(trs[0].verdict.startswith("ambiguous"))
        self.assertIn("孤立尖峰", trs[0].verdict)

    def test_reference_overlap_requires_time_and_freq(self):
        from squeal.detect import annotate_references

        sig = place(2.0, (0.3, tone(2000, 0.6)))
        trs = tracks_of(sig)
        good = ReferenceInterval(0.2, 1.0, 1800, 2200, "试音")
        wrong_band = ReferenceInterval(0.2, 1.0, 400, 600, "低频试音")
        wrong_time = ReferenceInterval(1.5, 1.9, 1800, 2200, "别处试音")
        annotate_references(trs, [wrong_band, wrong_time])
        self.assertNotIn("ref-overlap", trs[0].labels)
        annotate_references(trs, [good])
        self.assertIn("ref-overlap", trs[0].labels)
        self.assertEqual(trs[0].ref_notes, ["试音"])


class StereoTest(unittest.TestCase):
    def test_channels_detected_independently_and_offsets_preserved(self):
        left = place(3.0, (0.5, tone(2200, 0.8)))
        right = place(3.0, (1.6, tone(2200, 0.8)))
        tracks, events = run_detection([left, right], SR, CFG)
        by_ch = {t.channel: t for t in tracks}
        self.assertEqual(set(by_ch), {0, 1})
        # 左声道的结束点绝不能套给右声道。
        self.assertLess(by_ch[0].end_sample, by_ch[1].start_sample)
        self.assertNotEqual(by_ch[0].end_sample, by_ch[1].end_sample)

        ev = merge_stereo(tracks, 2, CFG)
        # 时间不重叠 -> 各自成事件,另一侧为空。
        solo = [e for e in ev if e.left is None or e.right is None]
        self.assertEqual(len(solo), 2)

    def test_overlapping_same_freq_pairs_into_one_event(self):
        left = place(3.0, (0.5, tone(3000, 0.8)))
        right = place(3.0, (0.55, tone(3000, 0.8)))
        tracks, _ = run_detection([left, right], SR, CFG)
        events = merge_stereo(tracks, 2, CFG)
        self.assertEqual(len(events), 1)
        ev = events[0]
        self.assertIsNotNone(ev.left)
        self.assertIsNotNone(ev.right)
        self.assertNotEqual(ev.left.start_sample, ev.right.start_sample)
        # 声道内各自的起止仍可追溯。
        self.assertEqual(ev.left.channel, 0)
        self.assertEqual(ev.right.channel, 1)

    def test_mono_input_wraps_each_track_as_event(self):
        sig = place(2.0, (0.2, tone(2000, 0.6)))
        tracks, events = run_detection([sig], SR, CFG)
        self.assertEqual(len(tracks), len(events))
        self.assertIsNone(events[0].right)


if __name__ == "__main__":
    unittest.main()
