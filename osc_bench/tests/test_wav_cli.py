import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from oscbench.cli import main  # noqa: E402
from oscbench.controls import spec_from_dict  # noqa: E402
from oscbench.presets import preset_dict  # noqa: E402
from oscbench.synth import render_full  # noqa: E402
from oscbench.wavio import WavWriter, read_wav, write_wav  # noqa: E402


class TestWavIo(unittest.TestCase):
    def test_writer_header_and_roundtrip(self):
        d = Path(os.environ.get("TMPDIR", "/tmp"))
        path = d / "oscbench_test_roundtrip.wav"
        samples = [0.1 * (i % 7 - 3) for i in range(1000)]
        write_wav(path, samples, 44100, chunk=37)
        fs, back = read_wav(path)
        self.assertEqual(fs, 44100)
        self.assertEqual(len(back), 1000)
        self.assertLess(max(abs(a - b) for a, b in zip(back, samples)), 2e-5)
        header = path.read_bytes()[:44]
        self.assertEqual(header[0:4], b"RIFF")
        self.assertEqual(header[8:12], b"WAVE")
        self.assertEqual(int.from_bytes(header[22:24], "little"), 1)  # mono
        self.assertEqual(int.from_bytes(header[34:36], "little"), 16)  # PCM16

    def test_chunk_sizes_byte_identical(self):
        spec = spec_from_dict(preset_dict("fixed-high"))
        samples = render_full(spec, "naive")[:20000]
        d = Path(os.environ.get("TMPDIR", "/tmp"))
        p1 = d / "oscbench_chunk_1.wav"
        p2 = d / "oscbench_chunk_big.wav"
        write_wav(p1, samples, spec.fs, chunk=1)
        write_wav(p2, samples, spec.fs, chunk=4096)
        self.assertEqual(p1.read_bytes(), p2.read_bytes())

    def test_writer_context_patches_sizes(self):
        d = Path(os.environ.get("TMPDIR", "/tmp"))
        path = d / "oscbench_ctx.wav"
        with WavWriter(path, 48000) as w:
            w.write_samples([0.5, -0.5, 0.25])
        data = path.read_bytes()
        riff_size = int.from_bytes(data[4:8], "little")
        data_size = int.from_bytes(data[40:44], "little")
        self.assertEqual(data_size, 6)
        self.assertEqual(riff_size, 36 + 6)


class TestCliIntegration(unittest.TestCase):
    def test_write_inputs_and_generate(self):
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            inputs = td / "inputs"
            rc = main(["write-inputs", "--dir", str(inputs)])
            self.assertEqual(rc, 0)
            jsons = sorted(inputs.glob("*.json"))
            self.assertEqual(len(jsons), 3)
            out = td / "out"
            rc = main(["generate", "--input", str(inputs / "01_fixed_high_saw.json"),
                       "--out", str(out), "--chunk", "257"])
            self.assertEqual(rc, 0)
            d = out / "fixed-high-saw-8k"
            for name in ("naive.wav", "blep.wav", "report.md", "report.json",
                         "report.html", "preset.svg", "peak_tracks.csv",
                         "spectrogram_naive.png", "spectrogram_blep.png", "index.html"):
                self.assertTrue((d / name).exists() or (out / name).exists(), msg=name)
            fs_n, samp_n = read_wav(d / "naive.wav")
            fs_b, samp_b = read_wav(d / "blep.wav")
            self.assertEqual(fs_n, 44100)
            self.assertEqual(fs_b, 44100)
            self.assertEqual(len(samp_n), 88200)
            self.assertEqual(len(samp_b), 88200)
            rep = json.loads((d / "report.json").read_text(encoding="utf-8"))
            self.assertGreater(rep["analysis"]["summary"]["median_alias_attenuation_db"], 30)

    def test_invalid_duty_cli_returns_2(self):
        with tempfile.TemporaryDirectory() as td:
            bad = Path(td) / "bad.json"
            bad.write_text(json.dumps({
                "name": "bad", "sample_rate": 44100, "duration_samples": 1000,
                "waveform": "square",
                "controls": {
                    "frequency": [{"t": 0, "v": 440}, {"t": 1000, "v": 440}],
                    "amplitude": [{"t": 0, "v": 0.8}, {"t": 1000, "v": 0.8}],
                    "duty": [{"t": 0, "v": 1.2}, {"t": 1000, "v": 1.2}],
                },
            }), encoding="utf-8")
            rc = main(["generate", "--input", str(bad), "--out", str(Path(td) / "out")])
            self.assertEqual(rc, 2)

    def test_segment_command_exact(self):
        with tempfile.TemporaryDirectory() as td:
            out = Path(td) / "seg"
            rc = main(["segment", "--preset", "duty-square", "--start", "12000",
                       "--length", "8192", "--out", str(out), "--chunk", "333"])
            self.assertEqual(rc, 0)
            check = json.loads((out / "segment_check.json").read_text(encoding="utf-8"))
            self.assertTrue(check["naive"]["exact_match"])
            self.assertTrue(check["blep"]["exact_match"])
            self.assertEqual(check["naive"]["frames"], 8192)


if __name__ == "__main__":
    unittest.main(verbosity=2)
