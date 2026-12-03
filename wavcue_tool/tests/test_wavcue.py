#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""wavcue 单元/端到端测试（纯标准库 unittest）。

运行：
    cd wavcue_tool
    python3 -m unittest discover -s tests -v
"""

from __future__ import annotations

import json
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
import wave

TOOL_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, TOOL_DIR)

import wavcue  # noqa: E402
import make_demo  # noqa: E402


def write_manifest(tmp: str, obj, name: str = "manifest.json") -> str:
    path = os.path.join(tmp, name)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False)
    return path


def read_span(path: str, offset: int, length: int) -> bytes:
    with open(path, "rb") as f:
        f.seek(offset)
        return f.read(length)


def read_bytes(path: str) -> bytes:
    with open(path, "rb") as f:
        return f.read()


def find_chunk(model: wavcue.WavModel, cid: bytes, list_type: bytes | None = None):
    for ch in model.layout.chunks:
        if ch.cid != cid:
            continue
        if list_type is not None:
            with open(model.path, "rb") as f:
                f.seek(ch.data_offset)
                lt = f.read(4)
            if lt != list_type:
                continue
        return ch
    return None


class DemoSampleTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="wavcue-demo-test-")
        cls.sample = os.path.join(cls.tmp, "demo_sample.wav")
        make_demo.build_sample(cls.sample, seconds=2.0)
        cls.model = wavcue.load_model(cls.sample)

    def test_01_audio_format_and_frame_count(self):
        a = self.model.audio
        self.assertEqual(a.channels, 2)
        self.assertEqual(a.sample_rate, 44100)
        self.assertEqual(a.bits_per_sample, 16)
        self.assertEqual(a.frame_size, 4)  # 立体声 16bit：每帧 4 字节
        self.assertEqual(a.total_frames, 88200)  # 2 秒
        self.assertEqual(a.data_bytes, 88200 * 4)

    def test_02_two_markers_same_position_one_point_one_segment(self):
        self.assertEqual([c.id for c in self.model.cues], [1, 2])
        self.assertTrue(all(c.position == 44100 for c in self.model.cues))
        self.assertEqual(self.model.labels.get(1), "剪辑点 A")
        self.assertEqual(self.model.labels.get(2), "选段 B")
        self.assertNotIn(1, self.model.segments)  # ID=1 是单点
        self.assertIn(2, self.model.segments)
        self.assertEqual(self.model.segments[2].length, 22050)  # 0.5s

    def test_03_inspect_json_distinguishes_point_and_segment(self):
        info = wavcue.inspect_wav(self.sample)
        by_id = {m["id"]: m for m in info["markers"]}
        self.assertEqual(by_id[1]["type"], "point")
        self.assertIsNone(by_id[1]["length"])
        self.assertEqual(by_id[1]["position_seconds"], 1.0)
        self.assertEqual(by_id[2]["type"], "segment")
        self.assertEqual(by_id[2]["length"], 22050)
        self.assertEqual(by_id[2]["length_seconds"], 0.5)
        text = wavcue.render_inspect_text(info)
        self.assertIn("单点", text)
        self.assertIn("选段", text)
        self.assertIn("剪辑点 A", text)

    def test_04_odd_chunks_and_unknown_adtl_subchunks(self):
        xunk = find_chunk(self.model, b"XUNK")
        self.assertIsNotNone(xunk)
        self.assertEqual((xunk.size, xunk.pad), (5, 1))  # 奇数顶层块
        self.assertIsNotNone(find_chunk(self.model, b"bext"))
        self.assertIsNotNone(find_chunk(self.model, b"LIST", b"INFO"))
        self.assertIsNotNone(find_chunk(self.model, b"LIST", b"adtl"))

        subs = self.model.adtl.subs
        ids = [s.cid for s in subs]
        self.assertIn(b"z9u1", ids)
        self.assertIn(b"z9u2", ids)
        z1 = next(s for s in subs if s.cid == b"z9u1")
        z2 = next(s for s in subs if s.cid == b"z9u2")
        self.assertEqual((z1.size, z1.span_len), (3, 12))  # 8+3+1
        # 奇数填充后下一个子块必须紧接（不错位）
        self.assertEqual(z2.file_offset, z1.file_offset + z1.span_len)
        self.assertEqual(z2.data, b"OK!!")


class UpdateMergeTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="wavcue-upd-test-")
        self.src = os.path.join(self.tmp, "src.wav")
        make_demo.build_sample(self.src, seconds=2.0)

    def update(self, obj, out_name="out.wav", src=None):
        manifest = write_manifest(self.tmp, obj, name=f"man_{out_name}.json")
        dst = os.path.join(self.tmp, out_name)
        summary = wavcue.update_wav(src or self.src, manifest, dst=dst)
        return dst, summary

    def test_remove_id2_removes_all_id_traces_and_preserves_bytes(self):
        out, summary = self.update({"remove": [2]}, "removed.wav")
        self.assertEqual(summary["removed"], [2])
        self.assertEqual(summary["added"], [])
        self.assertEqual(summary["updated"], [])

        m0 = wavcue.load_model(self.src)
        m1 = wavcue.load_model(out)
        self.assertEqual([c.id for c in m1.cues], [1])
        self.assertEqual(m1.cues[0].position, 44100)
        self.assertEqual(m1.labels.get(1), "剪辑点 A")
        for store in (m1.labels, m1.segments, m1.notes):
            self.assertNotIn(2, store)

        # adtl 未知子块仍在且对齐
        sub_ids = [s.cid for s in m1.adtl.subs]
        self.assertIn(b"z9u1", sub_ids)
        self.assertIn(b"z9u2", sub_ids)

        # 音频正文逐字节一致（流式区间比较）
        with open(self.src, "rb") as f0, open(out, "rb") as f1:
            wavcue.compare_ranges(
                f0, m0.data_chunk.data_offset,
                f1, m1.data_chunk.data_offset,
                m0.data_chunk.size, label="data")

        # 所有无关顶层块整块逐字节保留（按 cid / list 类型配对）
        for cid, lt in ((b"fmt ", None), (b"bext", None), (b"XUNK", None),
                        (b"LIST", b"INFO")):
            c0 = find_chunk(m0, cid, lt)
            c1 = find_chunk(m1, cid, lt)
            self.assertIsNotNone(c0, f"源缺少 {cid}")
            self.assertIsNotNone(c1, f"成品缺少 {cid}")
            b0 = read_span(self.src, c0.offset, c0.end - c0.offset)
            b1 = read_span(out, c1.offset, c1.end - c1.offset)
            self.assertEqual(b0, b1, f"块 {cid} 未逐字节保留")

        # bext 素材编号保留
        bext = find_chunk(m1, b"bext")
        self.assertIn(b"MAT-47430-DEMO-0001",
                      read_span(out, bext.data_offset, bext.size))

        # 标准库 wave 与 macOS afinfo 风格读取均正常
        with wave.open(out, "rb") as w:
            self.assertEqual((w.getnchannels(), w.getframerate(),
                              w.getsampwidth(), w.getnframes()),
                             (2, 44100, 2, 88200))

    def test_same_position_different_ids_coexist(self):
        out, _ = self.update({
            "markers": [
                {"id": 1, "position": 44100, "label": "P1"},
                {"id": 77, "position": 44100, "label": "P77", "length": 1000},
            ]
        }, "coexist.wav")
        m = wavcue.load_model(out)
        pairs = sorted((c.id, c.position) for c in m.cues)
        self.assertIn((1, 44100), pairs)
        self.assertIn((2, 44100), pairs)   # 未提及的 ID=2 保持
        self.assertIn((77, 44100), pairs)  # 同位置不同 ID 共存
        self.assertEqual(m.labels[77], "P77")
        self.assertEqual(m.segments[77].length, 1000)
        info = wavcue.inspect_wav(out)
        self.assertEqual(len(info["markers"]), 3)

    def test_add_update_remove_and_idempotent_bytes(self):
        manifest = {
            "markers": [
                {"id": 1, "position": 44100, "label": "剪辑点 A"},
                {"id": 100, "position": 0, "label": "新增片头选段", "length": 8820},
                {"id": 101, "position": 88200, "label": "结尾点"},
            ],
            "remove": [2],
        }
        p1 = os.path.join(self.tmp, "p1.wav")
        p2 = os.path.join(self.tmp, "p2.wav")
        mp = write_manifest(self.tmp, manifest, "rich.json")
        s1 = wavcue.update_wav(self.src, mp, dst=p1)
        self.assertEqual(s1["added"], [100, 101])
        self.assertEqual(s1["updated"], [1])
        self.assertEqual(s1["removed"], [2])

        m1 = wavcue.load_model(p1)
        self.assertEqual(sorted(c.id for c in m1.cues), [1, 100, 101])
        self.assertEqual(m1.segments[100].length, 8820)
        self.assertEqual(m1.labels[101], "结尾点")
        self.assertEqual(m1.cues[-1].position, 88200)  # 恰好末帧允许

        # 同一清单再次应用到上一次产物
        s2 = wavcue.update_wav(p1, mp, dst=p2)
        m2 = wavcue.load_model(p2)
        self.assertEqual(sorted(c.id for c in m2.cues), [1, 100, 101])
        # 幂等：两次产物逐字节相同（不重复添加）
        self.assertEqual(read_span(p1, 0, os.path.getsize(p1)),
                         read_span(p2, 0, os.path.getsize(p2)))

    def test_remove_only_manifest_reapply_byte_identical(self):
        p1 = os.path.join(self.tmp, "r1.wav")
        p2 = os.path.join(self.tmp, "r2.wav")
        wavcue.update_wav(self.src, {"remove": [2]}, dst=p1)
        wavcue.update_wav(p1, {"remove": [2]}, dst=p2)
        self.assertEqual(read_bytes(p1), read_bytes(p2))

    def test_segment_to_point_with_length_zero_and_label_omission_keeps_name(self):
        out1, _ = self.update({
            "markers": [{"id": 5, "position": 1000, "label": "段5", "length": 5000}]
        }, "seg.wav")
        m1 = wavcue.load_model(out1)
        self.assertEqual(m1.segments[5].length, 5000)

        # 显式 length=0 -> 选段降级为单点，ltxt 被移除
        out2, _ = self.update({
            "markers": [{"id": 5, "position": 1000, "length": 0}]
        }, "point.wav", src=out1)
        m2 = wavcue.load_model(out2)
        self.assertNotIn(5, m2.segments)
        self.assertEqual(m2.labels.get(5), "段5")  # 未给 label -> 保留原名
        self.assertEqual(wavcue.inspect_wav(out2)["markers"][-1]["type"], "point")

        # 再给长度 -> 重新成为选段，名称仍在
        out3, _ = self.update({
            "markers": [{"id": 5, "position": 1000, "length": 1234}]
        }, "seg2.wav", src=out2)
        m3 = wavcue.load_model(out3)
        self.assertEqual(m3.segments[5].length, 1234)
        self.assertEqual(m3.labels.get(5), "段5")

    def test_manifest_array_action_remove_and_field_aliases(self):
        # 裸数组 + action=remove
        out1, _ = self.update([{"id": 2, "action": "remove"}], "arr.wav")
        self.assertEqual([c.id for c in wavcue.load_model(out1).cues], [1])

        # 字段别名 cue_id/pos/name/duration
        out2, _ = self.update({
            "markers": [{"cue_id": 9, "pos": 100, "name": "别名字段", "duration": 50}]
        }, "alias.wav")
        m = wavcue.load_model(out2)
        cue9 = next(c for c in m.cues if c.id == 9)
        self.assertEqual(cue9.position, 100)
        self.assertEqual(m.labels[9], "别名字段")
        self.assertEqual(m.segments[9].length, 50)

    def test_remove_unknown_id_is_idempotent_noop(self):
        out, summary = self.update({"remove": [9999]}, "noop.wav")
        self.assertEqual(summary["removed"], [])
        self.assertEqual(summary["remove_not_present"], [9999])
        m = wavcue.load_model(out)
        self.assertEqual([c.id for c in m.cues], [1, 2])

    def test_remove_clears_note_and_keeps_unknown_adtl_sub(self):
        def chunk(cid: bytes, data: bytes) -> bytes:
            pad = b"\x00" if len(data) & 1 else b""
            return cid + struct.pack("<I", len(data)) + data + pad

        sr = 44100
        fmt = struct.pack("<HHIIHH", 1, 1, sr, sr * 2, 2, 16)  # 单声道 16bit
        pcm = b"\x00" * (sr * 2)

        def labl(cid: int, text: str) -> bytes:
            return chunk(b"labl", struct.pack("<I", cid) + text.encode() + b"\x00")

        def ltxt(cid: int, length: int) -> bytes:
            return chunk(b"ltxt",
                         struct.pack("<II4sHHHH", cid, length, b"rgn ", 0, 0, 0, 0))

        def note(cid: int, text: str) -> bytes:
            return chunk(b"note", struct.pack("<I", cid) + text.encode() + b"\x00")

        cue = chunk(b"cue ", struct.pack(
            "<I", 2) + struct.pack("<II4sIII", 1, 0, b"data", 0, 0, 0)
            + struct.pack("<II4sIII", 2, 1000, b"data", 0, 0, 1000))
        adtl_body = (b"adtl" + labl(1, "甲") + labl(2, "乙")
                     + ltxt(2, 500) + note(2, "剪辑员备注")
                     + chunk(b"unk?", b"\x01\x02"))
        adtl = chunk(b"LIST", adtl_body)
        body = b"WAVE" + chunk(b"fmt ", fmt) + cue + adtl + chunk(b"data", pcm)
        crafted = os.path.join(self.tmp, "crafted.wav")
        with open(crafted, "wb") as f:
            f.write(b"RIFF" + struct.pack("<I", len(body)) + body)

        out = os.path.join(self.tmp, "crafted_out.wav")
        wavcue.update_wav(crafted, {"remove": [2]}, dst=out)
        m = wavcue.load_model(out)
        self.assertEqual([c.id for c in m.cues], [1])
        self.assertNotIn(2, m.labels)
        self.assertNotIn(2, m.segments)
        self.assertNotIn(2, m.notes)  # note 引用一并清除
        self.assertEqual(m.labels.get(1), "甲")
        self.assertIn(b"unk?", [s.cid for s in m.adtl.subs])  # 未知子块保留
        # 音频仍可读
        with wave.open(out, "rb") as w:
            self.assertEqual(w.getnframes(), sr)


class PlainWavAndInplaceTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="wavcue-plain-")
        self.plain = os.path.join(self.tmp, "plain.wav")
        with wave.open(self.plain, "wb") as w:
            w.setnchannels(2)
            w.setsampwidth(2)
            w.setframerate(44100)
            w.writeframes(b"\x00" * (44100 * 2 * 2))  # 1 秒静音

    def test_plain_wav_without_cue_gets_chunks(self):
        man = write_manifest(self.tmp, {
            "markers": [{"id": 1, "position": 0, "label": "起点", "length": 44100}]
        })
        out = os.path.join(self.tmp, "plain_out.wav")
        wavcue.update_wav(self.plain, man, dst=out)
        m = wavcue.load_model(out)
        self.assertEqual([c.id for c in m.cues], [1])
        self.assertEqual(m.cues[0].position, 0)
        self.assertEqual(m.labels[1], "起点")
        self.assertEqual(m.segments[1].length, 44100)
        with wave.open(out, "rb") as w:
            self.assertEqual(w.getnframes(), 44100)
        # 二次应用幂等
        out2 = os.path.join(self.tmp, "plain_out2.wav")
        wavcue.update_wav(out, man, dst=out2)
        self.assertEqual(read_bytes(out), read_bytes(out2))

    def test_inplace_update_replaces_source_atomically(self):
        src = os.path.join(self.tmp, "inplace.wav")
        seed = _make_demo(self.tmp)
        shutil.copyfile(seed, src)
        before = read_bytes(src)
        wavcue.update_wav(src, {"remove": [2]})  # 不传 -o -> 原子替换源
        after = read_bytes(src)
        self.assertNotEqual(before, after)  # cue/adtl 变了
        m = wavcue.load_model(src)
        self.assertEqual([c.id for c in m.cues], [1])
        self.assertEqual([f for f in os.listdir(self.tmp)
                          if f.startswith(".wavcue-")], [])


def _make_demo(tmp: str) -> str:
    p = os.path.join(tmp, "seed.wav")
    make_demo.build_sample(p)
    return p


class ValidationAndSafetyTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="wavcue-valid-")
        self.src = os.path.join(self.tmp, "src.wav")
        make_demo.build_sample(self.src, seconds=2.0)
        self.out = os.path.join(self.tmp, "out.wav")

    def _expect_error(self, obj, *fragments, raw_manifest=None):
        if raw_manifest is not None:
            mp = os.path.join(self.tmp, "bad.json")
            with open(mp, "w", encoding="utf-8") as f:
                f.write(raw_manifest)
        else:
            mp = write_manifest(self.tmp, obj, "bad.json")
        with self.assertRaises(wavcue.WavCueError) as cm:
            wavcue.update_wav(self.src, mp, dst=self.out)
        msg = str(cm.exception)
        for frag in fragments:
            self.assertIn(frag, msg, f"错误消息缺少 {frag!r}：{msg}")
        self.assertFalse(os.path.exists(self.out), "失败时不应写出目标文件")
        leftovers = [f for f in os.listdir(self.tmp) if f.startswith(".wavcue-")]
        self.assertEqual(leftovers, [], f"残留临时文件: {leftovers}")
        return msg

    def test_position_beyond_frames(self):
        self._expect_error({"markers": [{"id": 1, "position": 88201}]},
                           "越界", "88201", "88200")

    def test_segment_end_beyond_frames(self):
        self._expect_error(
            {"markers": [{"id": 1, "position": 88200, "length": 1}]},
            "选段越界", "88201")

    def test_negative_position(self):
        self._expect_error({"markers": [{"id": 1, "position": -5}]}, "uint32")

    def test_duplicate_id_in_manifest(self):
        self._expect_error({
            "markers": [{"id": 9, "position": 0},
                        {"id": 9, "position": 10}]},
            "ID 冲突", "id=9", "markers[1]")

    def test_same_id_in_markers_and_remove(self):
        self._expect_error(
            {"markers": [{"id": 3, "position": 0}], "remove": [3]},
            "ID 冲突", "id=3")

    def test_missing_position(self):
        self._expect_error({"markers": [{"id": 1}]}, "缺少 position")

    def test_bad_json_syntax(self):
        self._expect_error(None, "JSON", raw_manifest="{not valid json")

    def test_chunk_size_declared_beyond_file(self):
        bad = os.path.join(self.tmp, "corrupt.wav")
        layout = wavcue.parse_layout(self.src)
        xunk = next(c for c in layout.chunks if c.cid == b"XUNK")
        buf = bytearray(read_bytes(self.src))
        struct.pack_into("<I", buf, xunk.offset + 4, 0xFFFFFFFF)
        with open(bad, "wb") as f:
            f.write(buf)
        # inspect 也要能指出位置
        with self.assertRaises(wavcue.WavCueError) as cm:
            wavcue.inspect_wav(bad)
        msg = str(cm.exception)
        self.assertIn("XUNK", msg)
        self.assertIn("offset", msg)
        # update 同样停止且不写出
        man = write_manifest(self.tmp, {"remove": [2]}, "ok.json")
        out2 = os.path.join(self.tmp, "should-not-exist.wav")
        with self.assertRaises(wavcue.WavCueError):
            wavcue.update_wav(bad, man, dst=out2)
        self.assertFalse(os.path.exists(out2))

    def test_non_riff_file_rejected(self):
        bad = os.path.join(self.tmp, "notwav.wav")
        with open(bad, "wb") as f:
            f.write(b"NOTRIFF" + b"\x00" * 64)
        with self.assertRaises(wavcue.WavCueError) as cm:
            wavcue.inspect_wav(bad)
        self.assertIn("RIFF", str(cm.exception))

    def test_failed_write_keeps_existing_product_and_source(self):
        product = os.path.join(self.tmp, "product.wav")
        sentinel = b"EXISTING-PRODUCT-CONTENT-" * 16
        with open(product, "wb") as f:
            f.write(sentinel)
        self._expect_error(
            {"markers": [{"id": 1, "position": 999999}]}, "越界")
        # _expect_error 用的是 self.out；这里单独对 product 再跑一次
        mp = write_manifest(self.tmp,
                            {"markers": [{"id": 1, "position": 999999}]},
                            "bad2.json")
        with self.assertRaises(wavcue.WavCueError):
            wavcue.update_wav(self.src, mp, dst=product)
        self.assertEqual(read_bytes(product), sentinel)

        src_before = read_bytes(self.src)
        with self.assertRaises(wavcue.WavCueError):
            wavcue.update_wav(self.src, mp)  # 原地更新失败
        self.assertEqual(read_bytes(self.src), src_before)


class LongFileStreamingTest(unittest.TestCase):
    def test_long_stereo_file_data_preserved(self):
        tmp = tempfile.mkdtemp(prefix="wavcue-long-")
        big = os.path.join(tmp, "long30s.wav")
        make_demo.build_sample(big, seconds=30.0)  # ~5.3MB 音频正文
        size_before = os.path.getsize(big)
        self.assertGreater(size_before, 5_000_000)
        man = write_manifest(tmp, {
            "markers": [{"id": 1, "position": 44100 * 20,
                         "label": "二十秒点"}]
        })
        out = os.path.join(tmp, "long_out.wav")
        wavcue.update_wav(big, man, dst=out)

        m0 = wavcue.load_model(big)
        m1 = wavcue.load_model(out)
        self.assertEqual(m1.cues[0].position, 44100 * 20)
        with open(big, "rb") as f0, open(out, "rb") as f1:
            wavcue.compare_ranges(
                f0, m0.data_chunk.data_offset,
                f1, m1.data_chunk.data_offset,
                m0.data_chunk.size, label="long data")
        with wave.open(out, "rb") as w:
            self.assertEqual(w.getnframes(), 44100 * 30)


class CliTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="wavcue-cli-")
        cls.sample = os.path.join(cls.tmp, "cli_sample.wav")
        make_demo.build_sample(cls.sample)
        cls.tool = os.path.join(TOOL_DIR, "wavcue.py")
        cls.root_launcher = os.path.join(os.path.dirname(TOOL_DIR), "wavcue.py")

    def run_cli(self, args):
        return subprocess.run([sys.executable, self.tool] + args,
                             capture_output=True, text=True)

    def test_inspect_json_and_alias_text(self):
        r = self.run_cli(["inspect", self.sample, "--json"])
        self.assertEqual(r.returncode, 0, r.stderr)
        info = json.loads(r.stdout)
        self.assertEqual(len(info["markers"]), 2)

        r2 = self.run_cli(["check", self.sample, "--text"])  # 别名
        self.assertEqual(r2.returncode, 0, r2.stderr)
        self.assertIn("选段", r2.stdout)
        self.assertIn("剪辑点 A", r2.stdout)

    def test_update_cli_json_and_root_launcher(self):
        man = write_manifest(self.tmp, {"remove": [2]}, "cli_rm.json")
        out = os.path.join(self.tmp, "cli_out.wav")
        r = self.run_cli(["update", self.sample, man, "-o", out, "--json"])
        self.assertEqual(r.returncode, 0, r.stderr)
        summary = json.loads(r.stdout)
        self.assertTrue(summary["ok"])
        self.assertEqual(summary["removed"], [2])
        self.assertTrue(os.path.exists(out))

        # 仓库根目录的便捷入口 wavcue.py
        rl = subprocess.run([sys.executable, self.root_launcher,
                              "inspect", out, "--json"],
                             capture_output=True, text=True)
        self.assertEqual(rl.returncode, 0, rl.stderr)
        info = json.loads(rl.stdout)
        self.assertEqual([m["id"] for m in info["markers"]], [1])

    def test_update_cli_error_exit_code(self):
        man = write_manifest(self.tmp,
                            {"markers": [{"id": 1, "position": 123456789}]},
                            "cli_bad.json")
        out = os.path.join(self.tmp, "cli_bad_out.wav")
        r = self.run_cli(["update", self.sample, man, "-o", out])
        self.assertEqual(r.returncode, 1)
        self.assertIn("错误", r.stderr)
        self.assertFalse(os.path.exists(out))

    def test_bare_path_defaults_to_inspect(self):
        r = self.run_cli([self.sample])
        self.assertEqual(r.returncode, 0, r.stderr)
        json.loads(r.stdout)  # 默认 JSON


class FormatSupportTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="wavcue-fmt-")

    def _write_wav(self, path: str, fmt_payload: bytes, pcm: bytes,
                   extra_chunks: bytes = b"") -> None:
        def chunk(cid: bytes, data: bytes) -> bytes:
            pad = b"\x00" if len(data) & 1 else b""
            return cid + struct.pack("<I", len(data)) + data + pad

        body = (b"WAVE" + chunk(b"fmt ", fmt_payload)
                + extra_chunks + chunk(b"data", pcm))
        with open(path, "wb") as f:
            f.write(b"RIFF" + struct.pack("<I", len(body)) + body)

    def test_wave_format_extensible_pcm_24bit_stereo(self):
        rate, ch, bits = 48000, 2, 24
        align = ch * bits // 8  # 6 字节/帧
        nframes = 4800
        fmt = struct.pack("<HHIIHH", 0xFFFE, ch, rate, rate * align, align, bits)
        fmt += struct.pack("<HH", 22, bits)          # cbSize=22, wValidBitsPerSample
        fmt += struct.pack("<I", 0x3)                # dwChannelMask: FL+FR
        fmt += wavcue.PCM_SUBTYPE_GUID
        self.assertEqual(len(fmt), 40)
        path = os.path.join(self.tmp, "ext24.wav")
        self._write_wav(path, fmt, b"\x00" * (nframes * align))

        m = wavcue.load_model(path)
        self.assertEqual(m.audio.tag, 0xFFFE)
        self.assertEqual(m.audio.frame_size, 6)
        self.assertEqual(m.audio.total_frames, nframes)

        man = write_manifest(self.tmp, {
            "markers": [{"id": 1, "position": 1000, "length": 2000,
                         "label": "24bit 选段"}]})
        out = os.path.join(self.tmp, "ext24_out.wav")
        wavcue.update_wav(path, man, dst=out)
        m2 = wavcue.load_model(out)
        self.assertEqual(m2.segments[1].length, 2000)
        self.assertEqual(m2.labels[1], "24bit 选段")
        with open(out, "rb") as f:  # 音频正文逐字节保留
            f.seek(m2.data_chunk.data_offset)
            self.assertEqual(len(f.read(m2.data_chunk.size)), nframes * align)

    def test_8bit_mono_pcm_frame_accounting(self):
        rate, ch, bits = 8000, 1, 8
        align = ch * bits // 8  # 1
        nframes = 8000
        fmt = struct.pack("<HHIIHH", 1, ch, rate, rate * align, align, bits)
        path = os.path.join(self.tmp, "u8.wav")
        self._write_wav(path, fmt, bytes([128]) * nframes)

        m = wavcue.load_model(path)
        self.assertEqual(m.audio.frame_size, 1)
        self.assertEqual(m.audio.total_frames, nframes)

        man = write_manifest(self.tmp, {
            "markers": [{"id": 1, "position": 7000, "length": 1000},
                        {"id": 2, "position": 7999}]})
        out = os.path.join(self.tmp, "u8_out.wav")
        wavcue.update_wav(path, man, dst=out)  # 选段恰好结束于末帧，合法
        m2 = wavcue.load_model(out)
        self.assertEqual({c.id: c.position for c in m2.cues},
                         {1: 7000, 2: 7999})
        with wave.open(out, "rb") as w:
            self.assertEqual((w.getsampwidth(), w.getnchannels(),
                              w.getframerate(), w.getnframes()),
                             (1, 1, 8000, 8000))

    def test_ieee_float_rejected_with_location(self):
        fmt = struct.pack("<HHIIHH", 3, 1, 44100, 44100 * 2, 2, 16)
        path = os.path.join(self.tmp, "float.wav")
        self._write_wav(path, fmt, b"\x00" * 44100 * 2)
        with self.assertRaises(wavcue.WavCueError) as cm:
            wavcue.load_model(path)
        self.assertIn("PCM", str(cm.exception))
        self.assertIn("fmt", str(cm.exception))


if __name__ == "__main__":
    unittest.main(verbosity=2)
