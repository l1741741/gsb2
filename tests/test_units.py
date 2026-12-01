"""不依赖 ffmpeg 的纯单元测试: 语言/用途归一化、标识音 DSP、静音块、清单校验。"""

import json
import sys
import tempfile
import unittest
import wave
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT))

from audio_delivery.manifest import (  # noqa: E402
    load_manifest,
    normalize_language,
    role_matches,
    language_tag_for_mux,
)
from audio_delivery.tones import (  # noqa: E402
    ToneEvent,
    analyze_bursts,
    render_id_track_wav,
    verify_timeline,
    write_silence_wav,
)
from audio_delivery.errors import ManifestError  # noqa: E402


class LanguageTests(unittest.TestCase):
    def test_normalize(self) -> None:
        self.assertEqual(normalize_language("zh"), "zh")
        self.assertEqual(normalize_language("chi"), "zh")
        self.assertEqual(normalize_language("zho"), "zh")
        self.assertEqual(normalize_language("zh-CN"), "zh")
        self.assertEqual(normalize_language("EN"), "en")
        self.assertEqual(normalize_language("eng"), "en")
        self.assertIsNone(normalize_language(None))
        self.assertIsNone(normalize_language("und"))
        self.assertIsNone(normalize_language(""))
        self.assertEqual(normalize_language("xyz"), "xyz")

    def test_mux_tag(self) -> None:
        self.assertEqual(language_tag_for_mux("zh"), "chi")
        self.assertEqual(language_tag_for_mux("en"), "eng")
        self.assertEqual(language_tag_for_mux("jpn"), "jpn")


class RoleMatchTests(unittest.TestCase):
    def test_chinese_substring(self) -> None:
        self.assertTrue(role_matches("中文讲解 第1段", ["讲解", "解说", "旁白"]))
        self.assertTrue(role_matches("中文讲解 第2段B(备选轨)", ["讲解"]))

    def test_ascii_word_boundary(self) -> None:
        self.assertTrue(role_matches("english narration seg1", ["narration", "commentary"]))
        # 短关键词不能在更长单词里误匹配
        self.assertFalse(role_matches("soundhandler", ["vo"]))
        self.assertTrue(role_matches("voice-over commentary", ["voiceover", "commentary"]))


class ToneDspTests(unittest.TestCase):
    def test_synthesis_detection_roundtrip(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            wav = Path(td) / "id.wav"
            tones = [(0.30, 0.30, 660.0), (1.10, 0.30, 1046.5)]
            render_id_track_wav(wav, tones, sample_rate=48000, channels=2)
            bursts = analyze_bursts(wav, [660.0, 1046.5])
            self.assertEqual(len(bursts), 2)
            self.assertAlmostEqual(bursts[0].onset, 0.30, delta=0.03)
            self.assertAlmostEqual(bursts[0].freq, 660.0, delta=6.0)
            self.assertAlmostEqual(bursts[1].onset, 1.10, delta=0.03)
            self.assertAlmostEqual(bursts[1].freq, 1046.5, delta=8.0)

            rep = verify_timeline(
                wav,
                [ToneEvent("a", 660.0, 0.30), ToneEvent("b", 1046.5, 1.10)],
                time_tol=0.08,
            )
            self.assertTrue(rep["all_ok"], msg=rep)
            self.assertLess(max(abs(m["drift"]) for m in rep["matches"]), 0.04)

    def test_silence_wav_exact_frames(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "sil.wav"
            write_silence_wav(p, 12345, sample_rate=48000, channels=2)
            with wave.open(str(p), "rb") as w:
                self.assertEqual(w.getnframes(), 12345)
                self.assertEqual(w.getframerate(), 48000)
                self.assertEqual(w.getnchannels(), 2)
                self.assertEqual(w.getsampwidth(), 2)


class ManifestTests(unittest.TestCase):
    def _write_manifest(self, td: Path, data: dict) -> Path:
        (td / "m.mp4").write_bytes(b"not-a-real-media")  # 加载阶段只检查存在
        p = td / "manifest.json"
        p.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        return p

    def _base(self) -> dict:
        return {
            "project": "unit",
            "missing_track": "silence",
            "tracks": [
                {"id": "zh", "language": "zh", "purpose": "narration", "default": True},
                {"id": "en", "language": "en", "purpose": "narration", "default": False},
            ],
            "segments": [
                {"id": "s1", "file": "m.mp4"},
                {"id": "s2", "file": "m.mp4", "missing_track": "stop",
                 "picks": {"en": {"audio_stream": 1, "source_trim": 0.2, "slot_offset": 0.1}}},
            ],
        }

    def test_load_ok(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            p = self._write_manifest(Path(td), self._base())
            m = load_manifest(p)
            self.assertEqual([t.id for t in m.tracks], ["zh", "en"])
            self.assertEqual(m.tracks[0].lang_tag, "chi")
            self.assertEqual(m.missing_track, "silence")
            self.assertEqual(m.segments[1].missing_policy, "stop")
            self.assertEqual(m.segments[1].picks["en"].audio_ordinal, 1)
            self.assertAlmostEqual(m.segments[1].picks["en"].source_trim, 0.2)
            self.assertEqual(len(m.segments), 2)
            self.assertTrue(m.video_out.name.endswith(".multitrack.mp4"))

    def test_two_defaults_rejected(self) -> None:
        data = self._base()
        data["tracks"][1]["default"] = True
        with tempfile.TemporaryDirectory() as td:
            p = self._write_manifest(Path(td), data)
            with self.assertRaises(ManifestError):
                load_manifest(p)

    def test_bad_policy_rejected(self) -> None:
        data = self._base()
        data["missing_track"] = "borrow"
        with tempfile.TemporaryDirectory() as td:
            p = self._write_manifest(Path(td), data)
            with self.assertRaises(ManifestError):
                load_manifest(p)

    def test_pick_unknown_track_rejected(self) -> None:
        data = self._base()
        data["segments"][0]["picks"] = {"fr": {"audio_stream": 0}}
        with tempfile.TemporaryDirectory() as td:
            p = self._write_manifest(Path(td), data)
            with self.assertRaises(ManifestError):
                load_manifest(p)


if __name__ == "__main__":
    unittest.main(verbosity=2)
