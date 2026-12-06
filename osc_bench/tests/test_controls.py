import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from oscbench.controls import ControlError, ParamTrack, Point, load_spec, spec_from_dict  # noqa: E402
from oscbench.presets import PRESETS, preset_dict  # noqa: E402

INPUTS = Path(__file__).resolve().parent.parent / "inputs"


def base_dict(**over):
    d = {
        "name": "t",
        "sample_rate": 48000,
        "duration_samples": 4800,
        "waveform": "saw",
        "controls": {
            "frequency": [{"t": 0, "v": 1000}, {"t": 4800, "v": 2000}],
            "amplitude": [{"t": 0, "v": 0.0}, {"t": 4800, "v": 0.8}],
        },
    }
    d.update(over)
    return d


class TestControlParsing(unittest.TestCase):
    def test_three_attached_inputs_load(self):
        files = sorted(INPUTS.glob("[0-9][0-9]_*.json"))
        self.assertEqual(len(files), 3, f"inputs/ 下应有三枚输入，实际 {files}")
        for p in files:
            spec = load_spec(p)
            self.assertIn(spec.fs, (44100, 48000))
            self.assertGreater(spec.n, 0)
            self.assertEqual(spec.frequency.points[0].t, 0)
            if spec.waveform == "square":
                self.assertIsNotNone(spec.duty)
            # JSON 文件必须与内置预设同源
            data = json.loads(p.read_text(encoding="utf-8"))
            pid = p.name[:2]
            preset = next(x for x in PRESETS if x["filename"][:2] == pid)
            self.assertEqual(data, preset["data"])

    def test_preset_dicts_valid(self):
        for p in PRESETS:
            spec = spec_from_dict(preset_dict(p["id"]))
            self.assertGreater(spec.n, 0)
            self.assertLessEqual(spec.frequency.points[-1].t, spec.n)
            self.assertLessEqual(spec.amplitude.points[-1].t, spec.n)

    def test_bad_sample_rate(self):
        with self.assertRaises(ControlError):
            spec_from_dict(base_dict(sample_rate=44100.5))
        with self.assertRaises(ControlError):
            spec_from_dict(base_dict(sample_rate=22050))

    def test_duty_range_and_near_ends(self):
        good = base_dict(
            waveform="square",
            controls={
                "frequency": [{"t": 0, "v": 440}, {"t": 4800, "v": 440}],
                "amplitude": [{"t": 0, "v": 0.8}, {"t": 4800, "v": 0.8}],
                "duty": [
                    {"t": 0, "v": 0.001, "shape": "hold"},
                    {"t": 2400, "v": 0.999, "shape": "hold"},
                    {"t": 4800, "v": 0.999},
                ],
            },
        )
        spec = spec_from_dict(good)
        self.assertAlmostEqual(spec.duty.value_at(100), 0.001)
        self.assertAlmostEqual(spec.duty.value_at(3000), 0.999)

        for bad in (1.05, -0.01, 0.0, 1.0):
            bad_duty = json.loads(json.dumps(good))
            bad_duty["controls"]["duty"] = [{"t": 0, "v": bad}, {"t": 4800, "v": bad}]
            with self.assertRaises(ControlError) as ctx:
                spec_from_dict(bad_duty)
            self.assertIn("duty", str(ctx.exception))

    def test_frequency_above_nyquist_rejected(self):
        with self.assertRaises(ControlError):
            spec_from_dict(base_dict(sample_rate=48000,
                                     controls={
                                         "frequency": [{"t": 0, "v": 25000}],
                                         "amplitude": [{"t": 0, "v": 1}, {"t": 4800, "v": 1}],
                                     }))

    def test_time_must_be_integer_strict_increasing(self):
        d = base_dict()
        d["controls"]["frequency"] = [{"t": 0, "v": 1000}, {"t": 100.5, "v": 2000}]
        with self.assertRaises(ControlError):
            spec_from_dict(d)
        d = base_dict()
        d["controls"]["frequency"] = [{"t": 10, "v": 1000}, {"t": 4800, "v": 2000}]
        with self.assertRaises(ControlError):  # 首点必须 t=0
            spec_from_dict(d)
        d = base_dict()
        d["controls"]["frequency"] = [{"t": 0, "v": 1000}, {"t": 100, "v": 2000}, {"t": 100, "v": 3000}]
        with self.assertRaises(ControlError):
            spec_from_dict(d)

    def test_square_requires_duty(self):
        with self.assertRaises(ControlError):
            spec_from_dict(base_dict(waveform="square"))

    def test_bad_shape_and_amplitude(self):
        d = base_dict()
        d["controls"]["frequency"][0]["shape"] = "exponential"
        with self.assertRaises(ControlError):
            spec_from_dict(d)
        d = base_dict()
        d["controls"]["amplitude"] = [{"t": 0, "v": -0.1}, {"t": 4800, "v": 0.8}]
        with self.assertRaises(ControlError):
            spec_from_dict(d)


class TestTrackInterpolation(unittest.TestCase):
    def test_linear_value_and_step_integral(self):
        tr = ParamTrack("f", [Point(0, 1000, "linear"), Point(1000, 2000, "linear")], 1000)
        self.assertAlmostEqual(tr.value_at(0), 1000)
        self.assertAlmostEqual(tr.value_at(500), 1500)
        self.assertAlmostEqual(tr.value_at(1000), 2000)
        # 步 [k,k+1] 中点积分 = 中点频率
        self.assertAlmostEqual(tr.step_integral(0), 1000.5)
        self.assertAlmostEqual(tr.step_integral(999), 1999.5)

    def test_hold_segment(self):
        tr = ParamTrack("d", [Point(0, 0.2, "hold"), Point(500, 0.8, "linear"), Point(1000, 0.8)], 1000)
        for k in range(0, 500):
            self.assertAlmostEqual(tr.value_at(k), 0.2)
            self.assertAlmostEqual(tr.step_integral(k), 0.2)
        # 控制点 t=500 取新值，随后线性
        self.assertAlmostEqual(tr.value_at(500), 0.8)
        self.assertAlmostEqual(tr.value_at(750), 0.8)  # 末段点都是 0.8（linear 等端点）


if __name__ == "__main__":
    unittest.main(verbosity=2)
