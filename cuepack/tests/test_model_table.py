"""区间表读取、表头别名与提示位置表达式测试。

回归点：表头归一化会去掉下划线，别名表也必须按同样规则归一化，
否则 ``pad_before`` / ``cue_at`` 等列会被静默忽略、回退默认值。
"""

import csv
import json
import tempfile
import unittest
from pathlib import Path

from cuepack.errors import TableError
from cuepack.model import load_rows, resolve_anchor


def write_csv(path: Path, header: list[str], data: list[list[str]]) -> Path:
    with path.open("w", encoding="utf-8-sig", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(header)
        w.writerows(data)
    return path


class TestTableLoading(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_english_underscore_headers_are_mapped(self):
        # 这是曾经的 bug：下划线被归一化去掉后别名查不到
        p = write_csv(
            self.dir / "t.csv",
            ["id", "name", "start", "end", "pad_before", "pad_after", "cue", "cue_at"],
            [["A", "x", "2.0", "3.0", "0.25", "0.5", "beep", "end"]],
        )
        rows = load_rows(p, default_pad_before=1.0, default_pad_after=1.5)
        self.assertEqual(len(rows), 1)
        r = rows[0]
        self.assertEqual(r.id, "A")
        self.assertAlmostEqual(r.start, 2.0)
        self.assertAlmostEqual(r.end, 3.0)
        self.assertAlmostEqual(r.pad_before, 0.25)
        self.assertAlmostEqual(r.pad_after, 0.5)
        self.assertEqual(r.cue_spec, "beep")
        self.assertEqual(r.cue_at, "end")
        self.assertAlmostEqual(resolve_anchor(r.cue_at, r), 3.0)

    def test_chinese_headers_and_timecode(self):
        p = write_csv(
            self.dir / "zh.csv",
            ["编号", "名称", "起点", "终点", "前余量", "后余量", "提示音", "提示位置"],
            [["P1", "练习一", "00:01:00.000", "00:01:10.000", "1", "2", "high", "start+0.5"]],
        )
        rows = load_rows(p)
        r = rows[0]
        self.assertEqual(r.id, "P1")
        self.assertAlmostEqual(r.start, 60.0)
        self.assertAlmostEqual(r.end, 70.0)
        self.assertAlmostEqual(r.pad_before, 1.0)
        self.assertAlmostEqual(r.pad_after, 2.0)
        self.assertAlmostEqual(resolve_anchor(r.cue_at, r), 60.5)

    def test_default_margins_when_columns_blank(self):
        p = write_csv(
            self.dir / "d.csv",
            ["id", "start", "end", "pad_before", "pad_after"],
            [["D", "1", "2", "", ""]],
        )
        r = load_rows(p, default_pad_before=0.3, default_pad_after=0.7)[0]
        self.assertAlmostEqual(r.pad_before, 0.3)
        self.assertAlmostEqual(r.pad_after, 0.7)

    def test_duplicate_id_rejected(self):
        p = write_csv(self.dir / "dup.csv", ["id", "start", "end"],
                      [["A", "1", "2"], ["A", "3", "4"]])
        with self.assertRaises(TableError) as cm:
            load_rows(p)
        self.assertIn("重复", str(cm.exception))

    def test_missing_required_column(self):
        p = write_csv(self.dir / "no.csv", ["id", "start"], [["A", "1"]])
        with self.assertRaises(TableError):
            load_rows(p)

    def test_end_before_start_rejected(self):
        p = write_csv(self.dir / "bad.csv", ["id", "start", "end"],
                      [["A", "5", "2"]])
        with self.assertRaises(TableError):
            load_rows(p)

    def test_bad_time_rejected(self):
        p = write_csv(self.dir / "bt.csv", ["id", "start", "end"],
                      [["A", "abc", "2"]])
        with self.assertRaises(TableError):
            load_rows(p)

    def test_cues_json_events(self):
        cues = [
            {"id": "c1", "at": "start", "spec": "beep"},
            {"at": "end-0.2", "spec": "tone:1200:0.1"},
        ]
        p = write_csv(
            self.dir / "multi.csv",
            ["id", "start", "end", "cue", "cue_at", "cues"],
            [["M", "10", "20", "high", "start", json.dumps(cues, ensure_ascii=False)]],
        )
        r = load_rows(p)[0]
        events = r.cue_events()
        # 主 cue 1 条 + JSON 2 条
        self.assertEqual(len(events), 3)
        self.assertEqual(events[0].cue_id, "M:cue1")
        self.assertEqual(events[1].cue_id, "c1")
        self.assertAlmostEqual(resolve_anchor(events[2].at_expr, r), 19.8)

    def test_disabled_row(self):
        p = write_csv(self.dir / "en.csv", ["id", "start", "end", "enabled"],
                      [["On", "1", "2", "true"], ["Off", "3", "4", "否"]])
        rows = load_rows(p)
        self.assertTrue(rows[0].enabled)
        self.assertFalse(rows[1].enabled)

    def test_anchor_expressions(self):
        from cuepack.model import Row
        r = Row(id="X", start=10.0, end=20.0, pad_before=1, pad_after=1)
        self.assertEqual(resolve_anchor("start", r), 10.0)
        self.assertEqual(resolve_anchor("end", r), 20.0)
        self.assertAlmostEqual(resolve_anchor("start+0.25", r), 10.25)
        self.assertAlmostEqual(resolve_anchor("end-1", r), 19.0)
        self.assertAlmostEqual(resolve_anchor("00:01:30", r), 90.0)


if __name__ == "__main__":
    unittest.main()
