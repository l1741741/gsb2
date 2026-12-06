#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
test_mp4_audit.py — mp4_sample_report 的端到端复查(一条命令)。

直接运行:
    python3 mp4_audit/test_mp4_audit.py
或:
    bash mp4_audit/run_check.sh

它会:
  1. 用 make_fixtures 调本机 ffmpeg 生成全部短样本(已存在则复用);
  2. 对三种规定场景(显示/解码顺序不同、片头空段、切进样本中间)逐条断言
     原始整数刻度、ctts 偏移、elst 映射、半段可见范围与右端开区间查询;
  3. 验证分片/双视频轨/坏速率/截断/偏移越界的退出码、原因码与“不产出 CSV”;
  4. 若本机有 ffprobe, 用原生解复用器交叉核对 PTS 整数;
  5. 打印「整数刻度复查表」, 人工可直接与剪辑表对照。

退出码 0 = 全部通过。
"""

from __future__ import annotations

import csv
import json
import shutil
import subprocess
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import mp4_sample_report as aud  # noqa: E402
import make_fixtures as fx  # noqa: E402

FIX = HERE / "fixtures"
SCRIPT = HERE / "mp4_sample_report.py"


def ensure_fixtures() -> dict:
    if not (FIX / "manifest.json").exists() or not (FIX / "case_order.mp4").exists():
        fx.build_all()
    return json.loads((FIX / "manifest.json").read_text(encoding="utf-8"))


MANIFEST = ensure_fixtures()


def cli(*args: str, csv_path: Path | None = None) -> subprocess.CompletedProcess:
    cmd = [sys.executable, "-I", str(SCRIPT), "inspect"]
    cmd.extend(str(a) for a in args)
    if csv_path is not None:
        cmd += ["--csv", str(csv_path)]
    return subprocess.run(cmd, capture_output=True, text=True, check=False)


def read_csv_rows(path: Path) -> list[dict]:
    with path.open("r", encoding="utf-8-sig", newline="") as f:
        return list(csv.DictReader(f))


def occ_for(r: aud.Report, sample_idx: int, edit_index: int) -> aud.Occurrence:
    for o in r.occurrences:
        if o.sample.idx == sample_idx and o.edit_index == edit_index:
            return o
    raise AssertionError(f"未找到样本 #{sample_idx} 在编辑 #{edit_index} 的映射")


def hit_samples(r: aud.Report, spec: str) -> list[int]:
    q0, q1 = aud.parse_query(spec, r.movie_timescale)
    return [h.occ.sample.idx for h in aud.apply_query(r, q0, q1)]


# ---------------------------------------------------------------------------
# 场景 A: 显示顺序 != 解码顺序(带符号 ctts v1)
# ---------------------------------------------------------------------------

class TestOrderReorder(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.path = FIX / "case_order.mp4"
        cls.r = aud.analyze(cls.path)
        cls.exp = MANIFEST["scenarios"]["case_order"]

    def test_timescales_and_counts(self):
        r = self.r
        self.assertEqual(r.movie_timescale, 30000)
        self.assertEqual(r.media_timescale, 30000)
        self.assertEqual(len(r.samples), 12)
        self.assertEqual([s.idx for s in r.samples], list(range(1, 13)))
        self.assertEqual([s.idx for s in r.samples if s.key], MANIFEST["key_samples"])

    def test_signed_ctts_and_pts_integer_ticks(self):
        r = self.r
        self.assertTrue(r.ctts_present)
        self.assertEqual(r.ctts_version, 1)  # 带符号表
        self.assertEqual([s.cttoff for s in r.samples], self.exp["ctts_offset_ticks"])
        self.assertEqual([s.dts for s in r.samples], [i * 1000 for i in range(12)])
        self.assertEqual([s.pts for s in r.samples], self.exp["pts_ticks"])
        # PTS = DTS + 有符号偏移, 逐样本可回算
        for s in r.samples:
            self.assertEqual(s.pts, s.dts + s.cttoff)

    def test_presentation_permutation(self):
        self.assertEqual(self.r.present_order, self.exp["present_order_1based"])
        self.assertEqual(self.r.present_order, [1, 3, 4, 2, 6, 5, 7, 9, 10, 8, 12, 11])
        self.assertNotEqual(self.r.present_order, list(range(1, 13)))

    def test_offsets_and_chunk_table(self):
        r = self.r
        self.assertEqual(len(r.chunk_offsets), 1)
        self.assertEqual(r.chunk_offsets[0], self.exp["chunk_offset"])
        for s in r.samples:
            self.assertTrue(s.offset_ok, f"样本 #{s.idx} 偏移越界: {s.offset_note}")
            self.assertEqual(s.chunk, 1)
            self.assertEqual(s.offset, r.chunk_offsets[0] + sum(
                x.size for x in r.samples[:s.idx - 1]))

    def test_cli_decode_and_present_views_and_csv(self):
        import re
        import tempfile

        def table_sample_order(stdout: str) -> list[int]:
            # 逐样本表行形如: "1      1         K     911 ..." (首列样本号, 第二列显示名次)
            order = []
            for line in stdout.splitlines():
                m = re.match(r"^(\d+)\s+(\d+)\s+([K.])\s+\d+\s+\d+", line)
                if m:
                    order.append(int(m.group(1)))
            return order

        with tempfile.TemporaryDirectory() as td:
            csvp = Path(td) / "order.csv"
            p = cli(self.path, "--view", "decode", "--csv", csvp)
            self.assertEqual(p.returncode, 0, p.stderr)
            self.assertTrue(csvp.exists())
            rows = read_csv_rows(csvp)
            self.assertEqual(len(rows), 12)  # 每条样本一次映射
            by_idx = {int(r["sample_index"]): r for r in rows}
            self.assertEqual(by_idx[2]["ctts_version"], "1")
            self.assertEqual(by_idx[2]["ctts_offset_ticks"], "2000")
            self.assertEqual(by_idx[2]["pts_ticks"], "3000")
            self.assertEqual(int(by_idx[3]["presentation_rank"]), 2)
            self.assertEqual(by_idx[1]["presentation_rank"], "1")
            # 解码视图: 终端表严格按样本号 1..12
            self.assertEqual(table_sample_order(p.stdout), list(range(1, 13)))

        # 显示视图: 终端表按 PTS 名次排列
        p2 = cli(self.path, "--view", "present", "--no-csv")
        self.assertEqual(p2.returncode, 0, p2.stderr)
        self.assertEqual(table_sample_order(p2.stdout), self.exp["present_order_1based"])


# ---------------------------------------------------------------------------
# 场景 B: 片头空段 + 裁掉轨道前几帧
# ---------------------------------------------------------------------------

class TestIntroGap(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.path = FIX / "case_intro_gap.mp4"
        cls.r = aud.analyze(cls.path)

    def test_empty_intro_edit(self):
        r = self.r
        self.assertEqual(len(r.edits), 2)
        e0, e1 = r.edits
        self.assertTrue(e0.empty)
        self.assertEqual((e0.m0, e0.m1, e0.duration_movie, e0.media_time), (0, 3000, 3000, -1))
        self.assertFalse(e1.empty)
        self.assertEqual((e1.m0, e1.m1, e1.duration_movie, e1.media_time), (3000, 13000, 10000, 2000))
        self.assertEqual(e1.rate_raw, 0x00010000)

    def test_trimmed_samples_untracked_but_present(self):
        r = self.r
        self.assertEqual(r.unused_indices, [1, 2])
        self.assertEqual(len(r.samples), 12)  # 未选入样本仍在报告中

    def test_movie_clock_mapping_integer(self):
        r = self.r
        o3 = occ_for(r, 3, 1)
        self.assertEqual((o3.media_lo, o3.media_hi), (2000, 3000))
        self.assertEqual((o3.movie_lo, o3.movie_hi), (3000, 4000))
        self.assertTrue(o3.full_in_edit)
        o12 = occ_for(r, 12, 1)
        self.assertEqual((o12.movie_lo, o12.movie_hi), (12000, 13000))

    def test_query_right_open_boundary(self):
        r = self.r
        self.assertEqual(hit_samples(r, "0:3000"), [])          # #3 起点恰在右端 -> 排除
        self.assertEqual(hit_samples(r, "0:4000"), [3])         # #3 完整 [3000,4000)
        hits = aud.apply_query(r, *aud.parse_query("2500:3500", r.movie_timescale))
        self.assertEqual([h.occ.sample.idx for h in hits], [3])
        h = hits[0]
        self.assertEqual((h.q_lo, h.q_hi), (3000, 3500))
        self.assertEqual((h.q_media_lo, h.q_media_hi), (2000, 2500))  # 查询截出的半段
        self.assertEqual((h.occ.sample.pts, h.occ.sample.pts + h.occ.sample.duration), (2000, 3000))

    def test_cli_query_csv_columns(self):
        import tempfile
        with tempfile.TemporaryDirectory() as td:
            csvp = Path(td) / "intro_q.csv"
            p = cli(self.path, "--query", "2500:3500", "--csv", csvp)
            self.assertEqual(p.returncode, 0, p.stderr)
            rows = read_csv_rows(csvp)
            qrows = [r for r in rows if r["query_movie_start_ticks"]]
            self.assertEqual(len(qrows), 1)
            self.assertEqual((qrows[0]["sample_index"], qrows[0]["query_movie_start_ticks"],
                              qrows[0]["query_movie_end_ticks"],
                              qrows[0]["query_media_start_ticks"],
                              qrows[0]["query_media_end_ticks"]),
                             ("3", "3000", "3500", "2000", "2500"))
            # 未入选样本也在 CSV 中且 film_used=false
            unused = {r["sample_index"]: r["film_used"] for r in rows}
            self.assertEqual(unused["1"], "false")
            self.assertEqual(unused["2"], "false")


# ---------------------------------------------------------------------------
# 场景 C: 切进样本中间 + 同一源区间多次出现
# ---------------------------------------------------------------------------

class TestMidCutRepeat(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.path = FIX / "case_midcut.mp4"
        cls.r = aud.analyze(cls.path)

    def test_mid_sample_cut_visible_vs_original(self):
        r = self.r
        o0 = occ_for(r, 3, 0)
        self.assertTrue(o0.partial)
        self.assertEqual(o0.cut_side, "start")
        self.assertEqual((o0.sample.pts, o0.sample.pts + o0.sample.duration), (2000, 3000))
        self.assertEqual((o0.media_lo, o0.media_hi), (2500, 3000))   # 可见部分(后半段)
        self.assertEqual((o0.movie_lo, o0.movie_hi), (0, 500))

    def test_same_source_interval_repeated(self):
        r = self.r
        self.assertEqual(r.unused_indices, [1, 2, 8, 9, 10, 11, 12])
        for idx in (3, 4, 5):
            occs = [o for o in r.occurrences if o.sample.idx == idx]
            self.assertEqual(len(occs), 2, f"样本 #{idx} 应出现两次")
        o3_e1 = occ_for(r, 3, 1)
        self.assertFalse(o3_e1.partial)
        self.assertEqual((o3_e1.movie_lo, o3_e1.movie_hi), (4500, 5500))

    def test_query_hits_and_half_clamping(self):
        r = self.r
        self.assertEqual(hit_samples(r, "0:500"), [3])
        hits = aud.apply_query(r, *aud.parse_query("0:1000", r.movie_timescale))
        self.assertEqual([(h.occ.sample.idx, h.occ.edit_index) for h in hits], [(3, 0), (4, 0)])
        h4 = hits[1]
        self.assertEqual((h4.q_lo, h4.q_hi), (500, 1000))
        self.assertEqual((h4.q_media_lo, h4.q_media_hi), (3000, 3500))
        # 第二段整区间查询: 右端 7500 开边界, 样本 #5 恰终于 7500 仍命中
        self.assertEqual(hit_samples(r, "4500:7500"), [3, 4, 5])
        tail = aud.apply_query(r, *aud.parse_query("7400:7500", r.movie_timescale))
        self.assertEqual(len(tail), 1)
        self.assertEqual(tail[0].occ.sample.idx, 5)
        self.assertEqual((tail[0].q_media_lo, tail[0].q_media_hi), (4900, 5000))

    def test_cli_exit_zero_and_summary_mentions_half(self):
        p = cli(self.path, "--query", "0:500", "--no-csv")
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn("切进样本 #3 中间", p.stdout)
        self.assertIn("[0,500)", p.stdout)


# ---------------------------------------------------------------------------
# 真实 ffmpeg 原生文件: 不同 timescale + ctts v0 正偏移 + 自动 elst
# ---------------------------------------------------------------------------

class TestNativeFFmpeg(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.path = FIX / "case_native_ffmpeg.mp4"
        cls.r = aud.analyze(cls.path)
        cls.exp = MANIFEST["scenarios"]["case_native_ffmpeg"]

    def test_native_ticks_and_rational_mapping(self):
        r = self.r
        self.assertEqual((r.movie_timescale, r.media_timescale), (1000, 30000))
        self.assertEqual(r.ctts_version, 0)  # 无符号正偏移表
        self.assertEqual([s.pts for s in r.samples], self.exp["pts_ticks"])
        e = r.edits[0]
        self.assertEqual((e.m0, e.m1, e.media_time, e.duration_movie), (0, 400, 2000, 400))
        # 源窗口按刻度换算为 [2000, 14000) mdhd
        o1 = occ_for(r, 1, 0)
        self.assertEqual((o1.media_lo, o1.media_hi), (2000, 3000))
        self.assertEqual((o1.movie_lo, o1.movie_hi), (aud.Fraction(0), aud.Fraction(100, 3)))

    def test_fractional_query_open_boundary(self):
        r = self.r
        # movie 刻度 100 = 0.1s; 命中 #1[0,100/3) #3[100/3,200/3) #4[200/3,100);
        # #2 起点恰为 100, 被右端开边界排除
        self.assertEqual(hit_samples(r, "0:100"), [1, 3, 4])
        # 秒后缀解析: 0.1s == 100 movie ticks @1000
        q = aud.parse_query("0:0.1s", r.movie_timescale)
        self.assertEqual(q[1], aud.Fraction(100))


# ---------------------------------------------------------------------------
# 无 elst(隐式映射) 与 co64 块偏移表
# ---------------------------------------------------------------------------

class TestImplicitEditAndCo64(unittest.TestCase):
    def test_no_elst_uses_implicit_identity(self):
        path = FIX / "case_no_edit.mp4"
        r = aud.analyze(path)
        self.assertTrue(r.implicit_edit)
        self.assertEqual(len(r.edits), 1)
        e = r.edits[0]
        self.assertEqual(e.index, -1)
        self.assertEqual((e.m0, e.m1, e.media_time, e.rate_raw), (0, 12000, 0, 0x00010000))
        self.assertEqual(len(r.occurrences), 12)
        self.assertEqual(r.unused_indices, [])
        # 盒子层面确实没有 edts
        with aud.MP4File(path) as mp4:
            self.assertIsNone(mp4.find_path((b"moov", b"trak", b"edts", b"elst")))

    def test_co64_chunk_offsets_parsed(self):
        path = FIX / "case_co64.mp4"
        r = aud.analyze(path)
        exp = MANIFEST["scenarios"]["case_co64"]
        self.assertEqual(r.chunk_offsets, [exp["chunk_offset"]])
        for s in r.samples:
            self.assertTrue(s.offset_ok, s.offset_note)
            self.assertEqual(s.offset, exp["chunk_offset"] + sum(
                x.size for x in r.samples[:s.idx - 1]))
        with aud.MP4File(path) as mp4:
            self.assertIsNotNone(mp4.find_path(
                (b"moov", b"trak", b"mdia", b"minf", b"stbl", b"co64")))
            self.assertIsNone(mp4.find_path(
                (b"moov", b"trak", b"mdia", b"minf", b"stbl", b"stco")))
        p = cli(path, "--no-csv")
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn("co64", p.stdout)

    def test_per_sample_chunks_walk(self):
        path = FIX / "case_multichunk.mp4"
        r = aud.analyze(path)
        exp = MANIFEST["scenarios"]["case_multichunk"]
        self.assertEqual(len(r.chunk_offsets), 12)
        self.assertEqual(r.chunk_offsets, exp["chunk_offsets"])
        # 每块一个样本: 样本 i 的偏移就是第 i 个块偏移; 块间按字节数连续
        for s in r.samples:
            self.assertEqual(s.chunk, s.idx)
            self.assertEqual(s.in_chunk, 0)
            self.assertEqual(s.offset, r.chunk_offsets[s.idx - 1])
            self.assertTrue(s.offset_ok, s.offset_note)
        for i in range(11):
            self.assertEqual(r.chunk_offsets[i + 1],
                             r.chunk_offsets[i] + r.samples[i].size)
        p = cli(path, "--no-csv")
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertIn("块偏移表: 12 个块", p.stdout)


# ---------------------------------------------------------------------------
# 偏移越界
# ---------------------------------------------------------------------------

class TestOffsetOutOfRange(unittest.TestCase):
    def test_bad_offset_flags_sample(self):
        path = FIX / "case_bad_offset.mp4"
        r = aud.analyze(path)  # 表仍可解析
        self.assertEqual([v.sample_idx for v in r.violations], [12])
        v = r.violations[0]
        self.assertEqual((v.offset, v.end), (8529, 8777))
        s12 = r.samples[-1]
        self.assertFalse(s12.offset_ok)

    def test_cli_exit_4_but_csv_written_and_flagged(self):
        import tempfile
        with tempfile.TemporaryDirectory() as td:
            csvp = Path(td) / "bad.csv"
            p = cli(FIX / "case_bad_offset.mp4", "--csv", csvp)
            self.assertEqual(p.returncode, 4)
            self.assertTrue(csvp.exists())  # 诚实标注的报告仍然产出
            rows = read_csv_rows(csvp)
            flagged = [r for r in rows if r["offset_in_media"] == "false"]
            self.assertEqual([r["sample_index"] for r in flagged], ["12"])
            self.assertIn("offset_out_of_media", flagged[0]["range_flags"])


# ---------------------------------------------------------------------------
# 负例: 必须明确拒绝且不生成 CSV
# ---------------------------------------------------------------------------

class TestRejections(unittest.TestCase):
    def _assert_rejected(self, name: str):
        spec = MANIFEST["negative"][name]
        path = FIX / spec["file"]
        import tempfile
        with tempfile.TemporaryDirectory() as td:
            csvp = Path(td) / "should_not_exist.csv"
            p = cli(path, "--csv", csvp)
            self.assertEqual(p.returncode, spec["expect_exit"],
                             f"{name}: exit={p.returncode} stderr={p.stderr}")
            self.assertIn(f"code={spec['code']}", p.stderr)
            self.assertFalse(csvp.exists(), f"{name} 被拒绝时不应写出 CSV")

    def test_fragmented(self):
        self._assert_rejected("case_fragmented")

    def test_multi_video(self):
        self._assert_rejected("case_multi_video")

    def test_unsupported_rate(self):
        self._assert_rejected("case_bad_rate")

    def test_truncated_tables(self):
        self._assert_rejected("case_truncated")

    def test_missing_file_is_io_error(self):
        p = cli(FIX / "does_not_exist.mp4", "--no-csv")
        self.assertEqual(p.returncode, 1)
        self.assertIn("code=IO_ERROR", p.stderr)


# ---------------------------------------------------------------------------
# ffprobe 原生交叉核对(本机有 ffprobe 时执行)
# ---------------------------------------------------------------------------

@unittest.skipUnless(shutil.which("ffprobe"), "本机无 ffprobe, 跳过原生交叉核对")
class TestFFprobeCrossCheck(unittest.TestCase):
    def _probe_packet_pts(self, path: Path, extra: list[str]) -> list[int]:
        out = subprocess.run(
            ["ffprobe", "-v", "error"] + extra +
            ["-select_streams", "v", "-show_packets", "-show_entries", "packet=pts",
             "-of", "json", str(path)],
            capture_output=True, text=True, check=True,
        )
        data = json.loads(out.stdout)
        return [int(pkt["pts"]) for pkt in data["packets"]]

    def test_order_pts_match_ffprobe_ignore_editlist(self):
        got = self._probe_packet_pts(FIX / "case_order.mp4", ["-ignore_editlist", "1"])
        self.assertEqual(got, MANIFEST["scenarios"]["case_order"]["pts_ticks"])

    def test_native_pts_match_ffprobe(self):
        got = self._probe_packet_pts(FIX / "case_native_ffmpeg.mp4", ["-ignore_editlist", "1"])
        self.assertEqual(got, MANIFEST["scenarios"]["case_native_ffmpeg"]["pts_ticks"])

    def test_intro_first_displayed_frame_at_gap_end(self):
        out = subprocess.run(
            ["ffprobe", "-v", "error", "-select_streams", "v", "-show_frames",
             "-show_entries", "frame=pts", "-of", "json",
             str(FIX / "case_intro_gap.mp4")],
            capture_output=True, text=True, check=True,
        )
        pts = sorted({int(f["pts"]) for f in json.loads(out.stdout)["frames"]})
        # 空段 3000 + 裁前 2 帧(2000): 首个展示样本映射到 movie 3000, 之后每格 1000
        self.assertEqual(pts, list(range(3000, 13000, 1000)))


# ---------------------------------------------------------------------------
# 一条命令的整数刻度复查表(人工对照剪辑表用)
# ---------------------------------------------------------------------------

def print_recheck_table() -> None:
    print("\n" + "=" * 96)
    print("整数刻度 / 偏移复查表 (由 mp4_sample_report 直接解析盒子得到, 与 manifest 期望值比对)")
    print("=" * 96)
    header = f"{'场景':<22}{'mv/md 刻度':<14}{'样本':<6}{'关键帧':<10}{'PTS 整数序列(解码顺序)':<46}编辑映射要点"
    print(header)
    print("-" * 96)
    rows = [
        ("case_order", "order",
         "显示/解码顺序不同: ctts v1 带符号偏移, PTS 次序 "
         + ",".join(map(str, MANIFEST["scenarios"]["case_order"]["present_order_1based"]))),
        ("case_intro_gap", "intro",
         "空段 [0,3000); e1 media_time=2000 -> 样本#3 映射 movie[3000,4000), #12->[12000,13000); "
         "未选入 #1,#2"),
        ("case_midcut", "mid",
         "e0 media_time=2500 切进 #3[2000,3000): 可见媒体[2500,3000)=影片[0,500); "
         "e1 重复源[2000,5000) -> #3/#4/#5 二次出现于 [4500,7500)"),
        ("case_native_ffmpeg", "native",
         "真实 ffmpeg 文件: mvhd=1000/mdhd=30000; ctts v0 正偏移; elst media_time=2000 "
         "窗口[2000,14000) -> 片首对齐首个 PTS"),
        ("case_bad_offset", "bad",
         "stco +64 -> 样本 #12 offset=8529 end=8777 超出 mdat[799,8713), 退出码 4"),
        ("case_no_edit", "noedit",
         "无 elst -> 隐式 identity 映射 [0,12000) media_time=0, 12 样本全部入选"),
        ("case_co64", "co64",
         "co64(u64) 块偏移表解析正确, 全部样本偏移落在 mdat 内"),
        ("case_multichunk", "chunk",
         "12 个块/每块 1 样本: stsc spc=1 + stco 12 项, 偏移按大小连续, 定位全部正确"),
    ]
    for name, _key, note in rows:
        exp = MANIFEST["scenarios"][name]
        r = aud.analyze(FIX / exp["file"])
        ts = f"{r.movie_timescale}/{r.media_timescale}"
        keys = ",".join(str(s.idx) for s in r.samples if s.key)
        pts = ",".join(map(str, [s.pts for s in r.samples]))
        ok = "✓"
        if name == "case_bad_offset":
            actual = [v.sample_idx for v in r.violations]
            ok = "✓" if actual == exp["expected_violations"] else "✗"
        elif "pts_ticks" in exp:
            ok = "✓" if [s.pts for s in r.samples] == exp["pts_ticks"] else "✗"
        print(f"{ok} {name:<20}{ts:<14}{len(r.samples):<6}{keys:<10}{pts:<46}")
        print(f"    └ {note}")
    print("-" * 96)
    print("复查命令示例(可直接对展映机器上的真实文件使用):")
    print("  python3 mp4_audit/mp4_sample_report.py inspect <file.mp4> --view present")
    print("  python3 mp4_audit/mp4_sample_report.py inspect <file.mp4> --query <A>:<B> --csv out.csv")
    print("  python3 mp4_audit/test_mp4_audit.py   # 本命令: 生成样本 + 全部断言 + 本表")
    print("=" * 96)


def main() -> int:
    ensure_fixtures()
    loader = unittest.TestLoader()
    suite = loader.loadTestsFromModule(sys.modules[__name__])
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    print_recheck_table()
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    sys.exit(main())
