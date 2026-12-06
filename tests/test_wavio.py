"""wavio 的格式校验与读写往返测试。"""

import os
import struct
import unittest
import wave

from squeal.wavio import WavFormatError, load_wav, write_wav


def _write_pcm(path, sr=48000, channels=1, width=2, frames=None, raw=None,
               comptype="NONE", compname="not compressed"):
    with wave.open(path, "wb") as wf:
        wf.setnchannels(channels)
        wf.setsampwidth(width)
        wf.setframerate(sr)
        wf.setcomptype(comptype, compname)
        if raw is not None:
            wf.writeframes(raw)
        else:
            frames = frames or []
            wf.writeframes(struct.pack("<" + "h" * len(frames), *frames))


class WavIOTest(unittest.TestCase):
    def setUp(self):
        import tempfile

        self.tmp = tempfile.mkdtemp()

    def _path(self, name):
        return os.path.join(self.tmp, name)

    def test_mono_roundtrip_preserves_samples(self):
        frames = [0, 1, -1, 32767, -32768, 12345]
        path = self._path("mono.wav")
        _write_pcm(path, sr=44100, channels=1, frames=frames)
        wav = load_wav(path)
        self.assertEqual(wav.sample_rate, 44100)
        self.assertEqual(wav.n_channels, 1)
        self.assertEqual(wav.channels[0], frames)

        out = self._path("mono_out.wav")
        write_wav(out, 44100, wav.channels)
        self.assertEqual(load_wav(out).channels[0], frames)

    def test_stereo_interleaving_and_48k(self):
        path = self._path("stereo.wav")
        samples = [(10, -10), (20, -20), (30, -30)]
        raw = b"".join(struct.pack("<hh", l, r) for l, r in samples)
        _write_pcm(path, sr=48000, channels=2, raw=raw)
        wav = load_wav(path)
        self.assertEqual(wav.channels[0], [10, 20, 30])
        self.assertEqual(wav.channels[1], [-10, -20, -30])
        self.assertAlmostEqual(wav.duration, 3 / 48000)

    def test_rejected_formats(self):
        cases = [
            dict(sr=22050, channels=1),
            dict(sr=48000, channels=3),
            dict(sr=48000, channels=1, width=3),
        ]
        for i, kw in enumerate(cases):
            path = self._path(f"bad{i}.wav")
            _write_pcm(path, frames=[1, 2], **kw)
            with self.assertRaises(WavFormatError):
                load_wav(path)

    def test_truncated_data_block_rejected(self):
        import struct

        path = self._path("trunc.wav")
        # 头部声明 4 个立体声帧(16 字节数据),实际只给 4 字节。
        header = b"RIFF" + struct.pack("<I", 36 + 4) + b"WAVE"
        fmt = (b"fmt " + struct.pack("<IHHIIHH", 16, 1, 2, 48000,
                                     48000 * 2 * 2, 2 * 2, 16))
        data = b"data" + struct.pack("<I", 16) + b"\x00\x00\x00\x00"
        with open(path, "wb") as fh:
            fh.write(header + fmt + data)
        with self.assertRaises(WavFormatError):
            load_wav(path)

    def test_write_clips_saturates_out_of_range(self):
        path = self._path("clip.wav")
        write_wav(path, 48000, ([99999, -99999, 100],))
        self.assertEqual(load_wav(path).channels[0], [32767, -32768, 100])


if __name__ == "__main__":
    unittest.main()
