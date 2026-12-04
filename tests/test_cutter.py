"""切割引擎端到端测试：逐字节一致、余量裁切、边界标记、乱序重叠、预检与报告。"""

import csv
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from wavcut.cutter import ManifestValidationError, run_cut
from wavcut.riff import read_wav_info, copy_audio_range
from wavcut.samplegen import FixtureSpec, build_fixture_wav, write_fixture


def make_source(tmp: Path, *, filename: str = "src.wav", channels: int = 1,
                rate: int = 8000, bits: int = 16, frames: int = 4000,
                cues=((1, 0, "C1"), (2, 1999, "C2"), (3, 3999, "C3"))) -> Path:
    spec = FixtureSpec(
        filename=filename, channels=channels, sample_rate=rate,
        bits_per_sample=bits, frames=frames, cues=tuple(cues),
        info={"INAM": "test source"}, custom_chunk=(b"note", b"x\x00"),
    )
    return write_fixture(spec, tmp)


def data_payload(path: Path) -> bytes:
    wav = read_wav_info(path)
    with open(path, "rb") as f:
        f.seek(wav.data_offset)
        return f.read(wav.data_size)


def slice_audio(source: Path, start_frame: int, end_frame: int) -> bytes:
    wav = read_wav_info(source)
    with open(source, "rb") as f:
        f.seek(wav.data_offset + start_frame * wav.block_align)
        return f.read((end_frame - start_frame) * wav.block_align)


def write_csv_manifest(tmp: Path, rows: list[list], header=None, name="manifest.csv") -> Path:
    header = header or ["name", "source", "start", "end", "margin_before", "margin_after"]
    path = tmp / name
    with open(path, "w", encoding="utf-8-sig", newline="") as f:
        w = csv.writer(f)
        w.writerow(header)
        w.writerows(rows)
    return path


class CutterByteIdentityTests(unittest.TestCase):
    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.tmp = Path(self._td.name)

    def tearDown(self):
        self._td.cleanup()

    def test_each_bitdepth_channel_combo_byte_identical(self):
        from wavcut.samplegen import standard_fixture_specs
        for spec in standard_fixture_specs():
            with self.subTest(file=spec.filename):
                src = write_fixture(spec, self.tmp)
                manifest = write_csv_manifest(
                    self.tmp,
                    [[spec.filename.replace(".wav", "_cut"), spec.filename,
                      0, spec.frames]],
                    name=f"m_{spec.filename}.csv",
                )
                out = self.tmp / "out" / spec.filename.replace(".wav", "_cut")
                report = run_cut(manifest, self.tmp / "out", overwrite=True)
                seg = report["segments"][0]
                out_wav = Path(seg["output_path"])
                self.assertTrue(out_wav.exists())
                # 整段无余量：输出 data 必须与源 data 逐字节一致
                self.assertEqual(data_payload(out_wav), data_payload(src))
                # 参数保持
                info = read_wav_info(out_wav)
                self.assertEqual((info.sample_rate, info.channels, info.bits_per_sample),
                                 (spec.sample_rate, spec.channels, spec.bits_per_sample))

    def test_partial_range_bytes_match_exact_slice(self):
        src = make_source(self.tmp)
        manifest = write_csv_manifest(
            self.tmp, [["part", "src.wav", "1000", "3000", "100", "200"]]
        )
        report = run_cut(manifest, self.tmp / "out")
        seg = report["segments"][0]
        # 核心 [1000,3000)，前余量 100、后余量 200 -> 实际 [900,3200)
        self.assertEqual(seg["actual_cut"]["start_source_sample"], 900)
        self.assertEqual(seg["actual_cut"]["end_source_sample_exclusive"], 3200)
        out_wav = Path(seg["output_path"])
        self.assertEqual(
            data_payload(out_wav), slice_audio(src, 900, 3200)
        )
        # 输出坐标里的核心区
        self.assertEqual(seg["core"]["start_output_sample"], 100)
        self.assertEqual(seg["core"]["end_output_sample_exclusive"], 2100)
        # 来自原文件的首尾采样
        self.assertEqual(seg["actual_cut"]["first_source_sample"], 900)
        self.assertEqual(seg["actual_cut"]["last_source_sample"], 3199)


class MarginClippingTests(unittest.TestCase):
    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.tmp = Path(self._td.name)
        self.src = make_source(self.tmp, frames=4000)

    def tearDown(self):
        self._td.cleanup()

    def test_margins_beyond_file_are_clipped(self):
        manifest = write_csv_manifest(
            self.tmp, [["wide", "src.wav", "1000", "2000", "5000", "5000"]]
        )
        report = run_cut(manifest, self.tmp / "out")
        cut = report["segments"][0]["actual_cut"]
        self.assertEqual((cut["start_source_sample"], cut["end_source_sample_exclusive"]),
                         (0, 4000))
        self.assertTrue(cut["margin_before_clipped_to_file_edge"])
        self.assertTrue(cut["margin_after_clipped_to_file_edge"])
        self.assertEqual(cut["output_frames"], 4000)
        # 裁切后实际拿到整条源音频，逐字节一致
        out = Path(report["segments"][0]["output_path"])
        self.assertEqual(data_payload(out), data_payload(self.src))
        # 核心区在输出中的坐标随前裁切平移
        core = report["segments"][0]["core"]
        self.assertEqual((core["start_output_sample"], core["end_output_sample_exclusive"]),
                         (1000, 2000))

    def test_no_margin_no_clipping_flags(self):
        manifest = write_csv_manifest(
            self.tmp, [["core_only", "src.wav", "2000", "3000", "0", "0"]]
        )
        report = run_cut(manifest, self.tmp / "out")
        cut = report["segments"][0]["actual_cut"]
        self.assertFalse(cut["margin_before_clipped_to_file_edge"])
        self.assertFalse(cut["margin_after_clipped_to_file_edge"])
        self.assertEqual((cut["start_source_sample"], cut["end_source_sample_exclusive"]),
                         (2000, 3000))


class MarkerBoundaryTests(unittest.TestCase):
    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.tmp = Path(self._td.name)
        cues = (
            (1, 0, "HEAD@0"),
            (2, 999, "BEFORE@999"),
            (3, 1000, "START@1000"),
            (4, 2000, "END_BOUNDARY@2000"),
            (5, 2001, "AFTER@2001"),
            (6, 3999, "TAIL@3999"),
        )
        self.src = make_source(self.tmp, cues=cues)
        self.cues = cues

    def tearDown(self):
        self._td.cleanup()

    def _marker_sound_matches(self, out_path: Path, source: Path, marker: dict):
        out_wav = read_wav_info(out_path)
        src_wav = read_wav_info(source)
        ba = out_wav.block_align
        self.assertEqual(ba, src_wav.block_align)
        with open(out_path, "rb") as f:
            f.seek(out_wav.data_offset + marker["output_sample"] * ba)
            out_frame = f.read(ba)
        with open(source, "rb") as f:
            f.seek(src_wav.data_offset + marker["source_sample"] * ba)
            src_frame = f.read(ba)
        self.assertEqual(out_frame, src_frame,
                         f"标记 {marker['cue_id']} 切后指向的声音与源不一致")

    def test_half_open_boundary_rules(self):
        manifest = write_csv_manifest(
            self.tmp, [["boundary", "src.wav", "1000", "2000"]]  # 无余量
        )
        report = run_cut(manifest, self.tmp / "out")
        seg = report["segments"][0]
        included_ids = {m["cue_id"] for m in seg["markers_included"]}
        # 起始边界 1000 包含；结束边界 2000 不写入
        self.assertEqual(included_ids, {3})
        m = seg["markers_included"][0]
        self.assertEqual((m["source_sample"], m["output_sample"]), (1000, 0))
        excluded = {m["cue_id"]: m["reason"] for m in seg["markers_excluded"]}
        self.assertEqual(excluded[4], "at_or_after_cut_end")  # 恰在结束边界
        self.assertEqual(excluded[1], "before_cut_start")

        # 重新解析输出 WAV 内的 cue/labl，名称与 ID 不错配
        out_wav = read_wav_info(Path(seg["output_path"]))
        self.assertEqual([c.cue_id for c in out_wav.cues], [3])
        self.assertEqual(out_wav.cue_names[3], "START@1000")
        self._marker_sound_matches(Path(seg["output_path"]), self.src, m)

    def test_margin_shifts_marker_coordinates(self):
        manifest = write_csv_manifest(
            self.tmp, [["padded", "src.wav", "1000", "2000", "100", "100"]]
        )
        report = run_cut(manifest, self.tmp / "out")
        seg = report["segments"][0]
        # 实际截取 [900,2100)：999/1000/2000/2001 都在范围内
        by_id = {m["cue_id"]: m for m in seg["markers_included"]}
        self.assertEqual(set(by_id), {2, 3, 4, 5})
        self.assertEqual(by_id[2]["output_sample"], 99)
        self.assertEqual(by_id[3]["output_sample"], 100)
        self.assertEqual(by_id[4]["output_sample"], 1100)  # 原核心结束边界随余量进入
        self.assertEqual(by_id[5]["output_sample"], 1101)
        # 输出文件里的 cue 块位置与名称
        out_wav = read_wav_info(Path(seg["output_path"]))
        self.assertEqual(
            sorted((c.cue_id, c.sample_offset, c.name) for c in out_wav.cues),
            sorted((mid, m["output_sample"], m["name"])
                   for mid, m in by_id.items()),
        )
        for m in seg["markers_included"]:
            self._marker_sound_matches(Path(seg["output_path"]), self.src, m)


class OverlapOrderTests(unittest.TestCase):
    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.tmp = Path(self._td.name)
        cues = tuple((i + 1, f, f"MK{i+1}@{f}") for i, f in
                     enumerate([0, 500, 1000, 2000, 2500, 3999]))
        self.src = make_source(self.tmp, cues=cues)

    def tearDown(self):
        self._td.cleanup()

    def test_overlapping_out_of_order_segments(self):
        rows = [
            ["z_tail", "src.wav", "3000", "4000"],
            ["a_head", "src.wav", "0", "1000"],
            ["m_mid", "src.wav", "1500", "2500"],
        ]
        manifest = write_csv_manifest(self.tmp, rows)
        report = run_cut(manifest, self.tmp / "out")
        self.assertEqual([s["name"] for s in report["segments"]],
                         ["z_tail", "a_head", "m_mid"])
        expected = {
            "z_tail": ((3000, 4000), {6: 999}),
            "a_head": ((0, 1000), {1: 0, 2: 500}),
            "m_mid": ((1500, 2500), {4: 500}),
        }
        for seg in report["segments"]:
            name = seg["name"]
            (cs, ce), markers = expected[name]
            cut = seg["actual_cut"]
            self.assertEqual((cut["start_source_sample"],
                              cut["end_source_sample_exclusive"]), (cs, ce))
            out = Path(seg["output_path"])
            # 每段音频都精确等于各自区间切片（证明没有沿用上一段读取位置）
            self.assertEqual(data_payload(out), slice_audio(self.src, cs, ce))
            got = {m["cue_id"]: m["output_sample"] for m in seg["markers_included"]}
            self.assertEqual(got, markers)
            out_wav = read_wav_info(out)
            for cid, pos in markers.items():
                cue = next(c for c in out_wav.cues if c.cue_id == cid)
                self.assertEqual(cue.sample_offset, pos)
                self.assertEqual(cue.name, f"MK{cid}@{[0,500,1000,2000,2500,3999][cid-1]}")


class PreflightTests(unittest.TestCase):
    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.tmp = Path(self._td.name)
        self.src = make_source(self.tmp)

    def tearDown(self):
        self._td.cleanup()

    def test_duplicate_names_abort_before_writing(self):
        manifest = write_csv_manifest(
            self.tmp, [["dup", "src.wav", "0", "1000"],
                       ["dup", "src.wav", "1000", "2000"]],
                     name="dup.csv")
        out = self.tmp / "out"
        with self.assertRaises(ManifestValidationError) as ctx:
            run_cut(manifest, out)
        self.assertTrue(any("重复" in e for e in ctx.exception.errors))
        self.assertFalse(out.exists(), "预检失败时不应创建输出目录")

    def test_case_fold_collision_rejected(self):
        manifest = write_csv_manifest(
            self.tmp, [["Foo", "src.wav", "0", "1000"],
                       ["foo", "src.wav", "1000", "2000"]],
                     name="case.csv")
        with self.assertRaises(ManifestValidationError) as ctx:
            run_cut(manifest, self.tmp / "out")
        self.assertTrue(any("大小写" in e for e in ctx.exception.errors))

    def test_existing_output_not_overwritten(self):
        out = self.tmp / "out"
        out.mkdir()
        sentinel = out / "seg.wav"
        sentinel.write_bytes(b"NOT-A-WAV-SENTINEL")
        manifest = write_csv_manifest(self.tmp, [["seg", "src.wav", "0", "1000"]])
        with self.assertRaises(ManifestValidationError) as ctx:
            run_cut(manifest, out)
        self.assertTrue(any("已存在" in e for e in ctx.exception.errors))
        self.assertEqual(sentinel.read_bytes(), b"NOT-A-WAV-SENTINEL",
                         "默认不得覆盖已有文件")
        # --overwrite 后正常替换
        report = run_cut(manifest, out, overwrite=True)
        self.assertEqual(report["segment_count"], 1)
        self.assertEqual(read_wav_info(sentinel).total_frames, 1000)

    def test_invalid_ranges_collected(self):
        cases = [
            [["bad_end", "src.wav", "100", "99999"]],
            [["bad_order", "src.wav", "2000", "1000"]],
            [["bad_neg", "src.wav", "-5", "1000"]],
            [["bad_time", "src.wav", "abc", "1000"]],
            [["no_end", "src.wav", "0", ""]],
        ]
        for rows in cases:
            with self.subTest(rows=rows):
                manifest = write_csv_manifest(self.tmp, rows, name="invalid.csv")
                with self.assertRaises(ManifestValidationError):
                    run_cut(manifest, self.tmp / f"out_{rows[0][0]}")

    def test_missing_source_reported(self):
        manifest = write_csv_manifest(
            self.tmp, [["nosrc", "ghost.wav", "0", "1000"]], name="nosrc.csv")
        with self.assertRaises(ManifestValidationError) as ctx:
            run_cut(manifest, self.tmp / "out")
        self.assertTrue(any("无法读取" in e or "不存在" in e for e in ctx.exception.errors))

    def test_unsafe_name_rejected(self):
        manifest = write_csv_manifest(
            self.tmp, [["../escape", "src.wav", "0", "1000"]], name="unsafe.csv")
        with self.assertRaises(ManifestValidationError):
            run_cut(manifest, self.tmp / "out")


class ManifestFormatTests(unittest.TestCase):
    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.tmp = Path(self._td.name)
        self.src = make_source(self.tmp, rate=8000, frames=4000)

    def tearDown(self):
        self._td.cleanup()

    def test_decimal_seconds_rounding_in_manifest(self):
        manifest = write_csv_manifest(
            self.tmp, [["sec", "src.wav", "0.125", "0.25s"]], name="sec.csv")
        report = run_cut(manifest, self.tmp / "out")
        seg = report["segments"][0]
        self.assertEqual(seg["input"]["core_start_samples"], 1000)
        self.assertEqual(seg["input"]["core_end_samples"], 2000)

    def test_chinese_csv_headers(self):
        manifest = self.tmp / "cn.csv"
        manifest.write_text(
            "名称,源文件,开始,结束,前余量,后余量\n"
            "中文段名,src.wav,100,2000,50,60\n",
            encoding="utf-8-sig",
        )
        report = run_cut(manifest, self.tmp / "out")
        self.assertEqual(report["segments"][0]["name"], "中文段名")
        self.assertTrue((self.tmp / "out" / "中文段名.wav").exists())

    def test_json_manifest(self):
        manifest = self.tmp / "m.json"
        manifest.write_text(json.dumps({
            "segments": [
                {"name": "json段", "source": "src.wav",
                 "start": 0, "end": 1000, "margin_before": 10, "margin_after": 20}
            ]
        }, ensure_ascii=False), encoding="utf-8")
        report = run_cut(manifest, self.tmp / "out")
        self.assertEqual(report["segment_count"], 1)
        self.assertEqual(report["segments"][0]["actual_cut"]["start_source_sample"], 0)
        self.assertEqual(report["segments"][0]["actual_cut"]["end_source_sample_exclusive"], 1020)

    def test_report_files_written(self):
        manifest = write_csv_manifest(
            self.tmp, [["rpt", "src.wav", "0", "1000"]], name="rpt.csv")
        out = self.tmp / "out"
        report = run_cut(manifest, out)
        jpath = out / "segments_report.json"
        cpath = out / "segments_report.csv"
        self.assertTrue(jpath.exists() and cpath.exists())
        loaded = json.loads(jpath.read_text(encoding="utf-8"))
        for key in ("rounding_rule", "coordinate_convention", "segments"):
            self.assertIn(key, loaded)
        with open(cpath, encoding="utf-8-sig", newline="") as f:
            rows = list(csv.DictReader(f))
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["段名"], "rpt")
        self.assertEqual(rows[0]["核心起_源采样"], "0")
        self.assertEqual(rows[0]["输出帧数"], "1000")
        # sha256 与实际文件一致
        h = hashlib.sha256((out / "rpt.wav").read_bytes()).hexdigest()
        self.assertEqual(rows[0]["输出SHA256"], h)
        self.assertEqual(report["segments"][0]["sha256"], h)


class StreamingPrimitiveTests(unittest.TestCase):
    def test_copy_audio_range_matches(self):
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        tmp = Path(td.name)
        src = make_source(tmp)
        wav = read_wav_info(src)
        buf = io.BytesIO()
        n = copy_audio_range(src, wav, 100, 300, buf, chunk_size=37)
        self.assertEqual(n, 200 * wav.block_align)
        self.assertEqual(buf.getvalue(), slice_audio(src, 100, 300))
        with self.assertRaises(Exception):
            copy_audio_range(src, wav, 0, wav.total_frames + 1, io.BytesIO())


class ExampleManifestEndToEndTests(unittest.TestCase):
    """对仓库自带 samples/ + manifest.example.csv 跑完整流程并逐条核验。"""

    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.out = Path(self._td.name) / "out"

    def tearDown(self):
        self._td.cleanup()

    def test_example_manifest(self):
        samples = REPO_ROOT / "samples"
        manifest = samples / "manifest.example.csv"
        if not manifest.exists() or not (samples / "field_16mono_8k.wav").exists():
            self.skipTest("仓库样本未生成；先运行 python3 scripts/make_samples.py")
        report = run_cut(manifest, self.out)
        self.assertEqual(report["segment_count"], 6)
        for seg in report["segments"]:
            src = Path(seg["source"]["path"])
            out_path = Path(seg["output_path"])
            cut = seg["actual_cut"]
            self.assertEqual(
                data_payload(out_path),
                slice_audio(src, cut["start_source_sample"],
                            cut["end_source_sample_exclusive"]),
                f"{seg['name']} 音频内容与切片不一致",
            )
            # 每个携带标记都指向同源同帧声音
            out_wav = read_wav_info(out_path)
            src_wav = read_wav_info(src)
            for m in seg["markers_included"]:
                ba = out_wav.block_align
                with open(out_path, "rb") as f:
                    f.seek(out_wav.data_offset + m["output_sample"] * ba)
                    out_frame = f.read(ba)
                with open(src, "rb") as f:
                    f.seek(src_wav.data_offset + m["source_sample"] * ba)
                    src_frame = f.read(ba)
                self.assertEqual(out_frame, src_frame,
                                 f"{seg['name']} 标记 {m['cue_id']} 声音错位")
        # 关键坐标抽查（与示例清单设计一致）
        by_name = {s["name"]: s for s in report["segments"]}
        self.assertEqual(
            (by_name["开场_16m_贴边"]["actual_cut"]["start_source_sample"],
             by_name["开场_16m_贴边"]["actual_cut"]["end_source_sample_exclusive"]),
            (0, 2400),
        )
        self.assertTrue(by_name["开场_16m_贴边"]["actual_cut"]
                        ["margin_before_clipped_to_file_edge"])
        self.assertEqual(
            len(by_name["24bit立体声_大余量"]["markers_included"]), 3
        )


if __name__ == "__main__":
    unittest.main()
