"""CLI 端到端测试：make-sample -> quantize -> dump 全链路。"""

import csv
import os
import subprocess
import sys
import unittest

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


class CliEndToEndTests(unittest.TestCase):
    def setUp(self):
        self.tmp = os.environ["TMPDIR"]
        self.dir1 = os.path.join(self.tmp, "sample_type1.mid")
        self.dir0 = os.path.join(self.tmp, "sample_type0.mid")
        self.out_mid = os.path.join(self.tmp, "cli_out.mid")
        self.out_csv = os.path.join(self.tmp, "cli_out.csv")

    def _run(self, *args: str) -> str:
        proc = subprocess.run(
            [sys.executable, "-m", "midi_quant", *args],
            cwd=REPO_ROOT, capture_output=True, text=True, check=True)
        return proc.stdout

    def test_full_pipeline_type1_and_type0(self):
        self._run("make-sample", "--outdir", self.tmp)
        self.assertTrue(os.path.exists(self.dir1))
        self.assertTrue(os.path.exists(self.dir0))

        self._run("quantize", self.dir1, self.out_mid, self.out_csv,
                  "--tracks", "1", "--channels", "1",
                  "--subdivisions", "2", "--swing", "0.62",
                  "--strength", "0.8", "--max-distance", "0.25beat",
                  "--min-length", "0.15beat", "--tie", "earlier")
        self.assertTrue(os.path.exists(self.out_mid))
        with open(self.out_csv, newline="", encoding="utf-8") as fh:
            rows = list(csv.DictReader(fh))
        self.assertTrue(rows)
        # 鼓轨未选中：全部 delta 为 0
        drums = [r for r in rows if r["track"] == "2"]
        self.assertTrue(drums)
        self.assertTrue(all(r["delta_ticks"] == "0" for r in drums))
        # 等距音被标记且按 earlier 裁决
        tie_rows = [r for r in rows if r["is_equidistant"] == "1"]
        self.assertTrue(tie_rows)
        self.assertTrue(all(r["tie_resolution"] == "earlier" for r in tie_rows))
        # tick 与 beat 列可互相复算
        for r in rows[:5]:
            self.assertAlmostEqual(
                int(r["old_on_tick"]) / 480,
                float(r["old_on_beat"]), places=6)

        dump_out = self._run("dump", self.out_mid)
        self.assertIn("format=1 ppq=480", dump_out)
        self.assertIn("end_of_track", dump_out)

    def test_type0_runs_and_stays_type0(self):
        self._run("make-sample", "--outdir", self.tmp)
        self._run("quantize", self.dir0,
                  os.path.join(self.tmp, "q0.mid"),
                  os.path.join(self.tmp, "q0.csv"),
                  "--channels", "1", "--swing", "0.62")
        dump_out = self._run("dump", os.path.join(self.tmp, "q0.mid"))
        self.assertIn("format=0", dump_out)


if __name__ == "__main__":
    unittest.main()
