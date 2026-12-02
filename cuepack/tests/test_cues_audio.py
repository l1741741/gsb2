"""提示音合成、混音饱和、WAV 往返、冲突策略与脉冲夹具的单元测试。"""

import tempfile
import unittest
from array import array
from pathlib import Path

from cuepack import audio, cues, fixtures
from cuepack.config import CueDefaults
from cuepack.errors import ItemBuildError


class TestCueSpecAndRender(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.defaults = CueDefaults()

    def tearDown(self):
        self.tmp.cleanup()

    def test_beep_pattern_exact_span_and_frequency(self):
        sound = cues.parse_cue_spec("beep", self.dir, self.defaults)
        self.assertEqual(sound.kind, "tone")
        mono = cues.render_pattern_mono(sound.pattern, 48000)
        # 默认 0.20s → 9600 样本（定点）
        self.assertEqual(len(mono), 9600)
        track = array("h", (int(max(-32768, min(32767, v * 32767))) for v in mono))
        hit, ratio, level = audio.tone_present(track, 1, 48000, 880.0, 0, len(track))
        self.assertTrue(hit, f"ratio={ratio} level={level}")
        self.assertGreater(level, 5000)

    def test_tone_spec_parameters(self):
        sound = cues.parse_cue_spec("tone:1200:0.1:0.5", self.dir, self.defaults)
        atom = sound.pattern.atoms[0]
        self.assertEqual(atom.freq, 1200.0)
        self.assertAlmostEqual(atom.dur_sec, 0.1)
        self.assertAlmostEqual(atom.gain, 0.5)
        self.assertEqual(sound.pattern.span_samples(48000), 4800)

    def test_double_preset_has_two_atoms(self):
        sound = cues.parse_cue_spec("double", self.dir, self.defaults)
        self.assertEqual(len(sound.pattern.atoms), 2)
        self.assertEqual(sound.pattern.span_samples(48000),
                         cues.TonePattern(sound.pattern.atoms).span_samples(48000))
        mono = cues.render_pattern_mono(sound.pattern, 48000)
        # 第二声起点 0.18s + 0.12s = 0.30s → 14400 样本
        self.assertEqual(len(mono), 14400)

    def test_unknown_preset_and_missing_file(self):
        with self.assertRaises(ValueError):
            cues.parse_cue_spec("not-a-preset", self.dir, self.defaults)
        with self.assertRaises(ValueError):
            cues.parse_cue_spec("ghost.wav", self.dir, self.defaults)

    def test_custom_wav_spec_resolves(self):
        wav = fixtures.make_cue_clip_wav(self.dir / "cue_clip.wav")
        sound = cues.parse_cue_spec("cue_clip.wav", self.dir, self.defaults)
        self.assertEqual(sound.kind, "file")
        self.assertEqual(sound.path.resolve(), wav.resolve())

    def test_mix_payload_wav_roundtrip(self):
        sr, ch = 48000, 2
        track = array("h", [0]) * (sr * ch)  # 1 秒立体声
        sound = cues.parse_cue_spec("beep", self.dir, self.defaults)
        payload = cues.prepare_payload(sound, sr, ch, "ffmpeg")  # tone 不需要 ffmpeg
        self.assertEqual(payload.span_frames, 9600)
        cues.mix_payload(track, ch, 12000, payload)  # 0.25s 处
        # 落点附近应有提示音，起点之前保持静音
        self.assertTrue(all(v == 0 for v in track[: 12000 * ch]))
        hit, ratio, _ = audio.tone_present(track, ch, sr, 880.0, 12000, payload.span_frames)
        self.assertTrue(hit, f"ratio={ratio}")
        out = self.dir / "mixed.wav"
        audio.write_wav(out, sr, ch, track)
        rb_sr, rb_ch, rb = audio.read_wav(out)
        self.assertEqual((rb_sr, rb_ch), (sr, ch))
        self.assertEqual(list(rb), list(track))  # s16 WAV 往返逐样本一致

    def test_conflict_policy(self):
        placements = [("a", 0, 1000), ("b", 500, 1000)]  # 重叠
        cues.check_cue_conflicts(placements, "mix")  # 不抛
        with self.assertRaises(ItemBuildError) as cm:
            cues.check_cue_conflicts(placements, "error")
        self.assertEqual(cm.exception.code, "cue-overlap")
        # 不重叠不抛
        cues.check_cue_conflicts([("a", 0, 1000), ("b", 1000, 1000)], "error")


class TestMarkerSynthesis(unittest.TestCase):
    def test_pulses_anchor_to_exact_samples(self):
        events = [fixtures.MarkerEvent(at_sec=1.0, freq=1000.0, dur_sec=0.05, channel=0)]
        samples = fixtures.synthesize_marker_audio(2.0, 48000, 2, events)
        self.assertEqual(len(samples), 2 * 48000 * 2)
        # t=1.0 之前完全为零（定点）
        self.assertTrue(all(v == 0 for v in samples[: 48000 * 2]))
        # 脉冲窗口内能检测到 1000Hz（左声道混合后仍可检出）
        hit, ratio, level = audio.tone_present(samples, 2, 48000, 1000.0, 48000, 2400)
        self.assertTrue(hit, f"ratio={ratio} level={level}")
        self.assertGreater(level, 2000)

    def test_multichannel_markers_per_channel(self):
        events = [
            fixtures.MarkerEvent(1.0, 1000.0, 0.05, channel=0),
            fixtures.MarkerEvent(1.0, 1400.0, 0.05, channel=2),
        ]
        samples = fixtures.synthesize_marker_audio(2.0, 48000, 6, events)
        self.assertEqual(len(samples), 2 * 48000 * 6)
        # 第 2 声道（索引 2）在脉冲处有能量，其它无关位置为零
        ch2 = [samples[f * 6 + 2] for f in range(48000, 50400)]
        self.assertGreater(max(abs(v) for v in ch2), 10000)
        ch1 = [samples[f * 6 + 1] for f in range(48000, 50400)]
        self.assertTrue(all(v == 0 for v in ch1))


if __name__ == "__main__":
    unittest.main()
