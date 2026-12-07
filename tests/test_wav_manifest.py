"""WAV 读写与交接表解析的单元测试。"""

import math
import os
import sys
import tempfile
import unittest

# 隔离模式（python -I）下 discover 不注入仓库根，显式补入。
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from audio_check.errors import CheckerError
from audio_check.manifest import parse_manifest
from audio_check.wavio import (
    read_wav, write_float_wav, write_pcm_wav,
    probe_with_wave_module,
)


SR = 48000


def _sine(n: int, freq: float = 440.0, amp: float = 0.5) -> list[float]:
    return [amp * math.sin(2 * math.pi * freq * i / SR) for i in range(n)]


class TestWavRoundTrip(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp()

    def _path(self, name: str) -> str:
        return os.path.join(self.tmp, name)

    def test_pcm_16_24_32_roundtrip(self) -> None:
        sig = _sine(2048)
        for bits, tol in ((16, 2e-5), (24, 1e-7), (32, 1e-9)):
            path = self._path(f"x{bits}.wav")
            write_pcm_wav(path, SR, [sig, sig], bits=bits)
            wav = read_wav(path)
            self.assertEqual(wav.sample_rate, SR)
            self.assertEqual(wav.n_channels, 2)
            self.assertEqual(wav.n_frames, 2048)
            for a, b in zip(wav.channels[0], sig):
                self.assertLess(abs(a - b), tol)

    def test_8bit_unsigned_offset(self) -> None:
        path = self._path("u8.wav")
        write_pcm_wav(path, SR, [[0.0, 0.5, -0.5]], bits=8)
        wav = read_wav(path)
        self.assertAlmostEqual(wav.channels[0][0], 0.0, delta=1 / 128)
        self.assertAlmostEqual(wav.channels[0][1], 0.5, delta=1 / 128)

    def test_float_wav_preserves_over_level_and_tiny_diff(self) -> None:
        # 关键约束：超过 1.0 的重混与极小残差都不能被限幅。
        over = [1.5, -2.0, 0.25]
        tiny = [1e-9, -3e-8, 0.0]
        path = self._path("f32.wav")
        write_float_wav(path, SR, [over, tiny])
        wav = read_wav(path)
        for a, b in zip(wav.channels[0], over):
            self.assertAlmostEqual(a, b, places=6)
        for a, b in zip(wav.channels[1], tiny):
            self.assertAlmostEqual(a, b, delta=1e-9)
        self.assertTrue(any(abs(v) > 1.0 for v in wav.channels[0]))

    def test_mono_and_stereo(self) -> None:
        mono = _sine(1024)
        p_mono = self._path("mono.wav")
        write_pcm_wav(p_mono, SR, [mono], bits=16)
        self.assertEqual(read_wav(p_mono).n_channels, 1)
        p_st = self._path("st.wav")
        write_pcm_wav(p_st, SR, [mono, mono], bits=16)
        self.assertEqual(read_wav(p_st).n_channels, 2)
        probe_with_wave_module(p_st)  # 标准库 wave 兼容自检

    def test_bad_file_rejected(self) -> None:
        path = self._path("bad.wav")
        with open(path, "wb") as fh:
            fh.write(b"NOTAWAVE" * 8)
        with self.assertRaises(CheckerError):
            read_wav(path)


class TestManifest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp()

    def test_gains_offsets_bools_db(self) -> None:
        csv_path = os.path.join(self.tmp, "m.csv")
        with open(csv_path, "w", encoding="utf-8") as fh:
            fh.write(
                "stem,path,gain_l,gain_r,offset,invert_l,invert_r\n"
                "a,a.wav,0.5,0.25,-120,1,0\n"
                "b,sub/b.wav,-6.02dB,dB:-6.02,240,true,false\n"
            )
        specs = parse_manifest(csv_path)
        self.assertEqual(specs[0].name, "a")
        self.assertEqual(specs[0].offset, -120)
        self.assertTrue(specs[0].invert_l)
        self.assertFalse(specs[0].invert_r)
        # -6.02 dB ≈ 线性 0.5
        self.assertAlmostEqual(specs[1].gain_l, 0.5, places=3)
        self.assertAlmostEqual(specs[1].gain_r, 0.5, places=3)
        self.assertEqual(specs[1].offset, 240)
        self.assertTrue(
            specs[1].path.endswith(os.path.join("sub", "b.wav"))
        )

    def test_duplicate_stem_rejected(self) -> None:
        csv_path = os.path.join(self.tmp, "d.csv")
        with open(csv_path, "w", encoding="utf-8") as fh:
            fh.write(
                "stem,path,gain_l,gain_r,offset,invert_l,invert_r\n"
                "a,a.wav,1,1,0,0,0\n"
                "a,b.wav,1,1,0,0,0\n"
            )
        with self.assertRaises(CheckerError):
            parse_manifest(csv_path)

    def test_bad_gain_and_offset(self) -> None:
        csv_path = os.path.join(self.tmp, "b.csv")
        with open(csv_path, "w", encoding="utf-8") as fh:
            fh.write(
                "stem,path,gain_l,gain_r,offset,invert_l,invert_r\n"
                "a,a.wav,loud,1,0.7,0,0\n"
            )
        with self.assertRaises(CheckerError):
            parse_manifest(csv_path)


if __name__ == "__main__":
    unittest.main()
