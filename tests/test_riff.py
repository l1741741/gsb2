"""RIFF/WAV 解析与样本夹具结构的测试。"""

import unittest
from pathlib import Path
import sys

REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from wavcut.riff import read_wav_info, decode_text
from wavcut.samplegen import standard_fixture_specs, build_fixture_wav, write_fixture


class TestFixtureParsing(unittest.TestCase):
    def setUp(self):
        import tempfile

        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.specs = standard_fixture_specs()
        for spec in self.specs:
            write_fixture(spec, self.dir)

    def tearDown(self):
        self.tmp.cleanup()

    def test_all_standard_fixtures_parse(self):
        expected = {s.filename: s for s in self.specs}
        for path in sorted(self.dir.glob("*.wav")):
            with self.subTest(file=path.name):
                spec = expected[path.name]
                wav = read_wav_info(path)
                self.assertEqual(wav.sample_rate, spec.sample_rate)
                self.assertEqual(wav.channels, spec.channels)
                self.assertEqual(wav.bits_per_sample, spec.bits_per_sample)
                self.assertEqual(wav.total_frames, spec.frames)
                self.assertEqual(
                    wav.block_align, spec.channels * spec.bits_per_sample // 8
                )
                # data 载荷大小与帧数控件一致
                self.assertEqual(
                    wav.data_size, spec.frames * wav.block_align
                )
                # cue 点数量、帧位置、名称全部解析出来
                self.assertEqual(
                    [(c.cue_id, c.sample_offset) for c in wav.cues],
                    [(cid, frame) for cid, frame, _name in spec.cues],
                )
                for cid, _frame, name in spec.cues:
                    self.assertEqual(wav.cue_names[cid], name)
                    cue = next(c for c in wav.cues if c.cue_id == cid)
                    self.assertEqual(cue.name, name)
                # LIST/INFO 非音频块被识别为可原样保留
                self.assertGreaterEqual(len(wav.info_chunk_refs), 1)

    def test_trailing_custom_chunk_does_not_break_scan(self):
        # 自定义 note 块位于 data 之后；解析仍应拿到 data 与全部 cue。
        wav = read_wav_info(self.dir / "field_24stereo_16k.wav")
        self.assertEqual(wav.total_frames, 2000)
        self.assertEqual(len(wav.cues), 3)

    def test_committed_samples_match_generator(self):
        # 仓库 samples/ 中已提交的样本必须能由生成器确定性复现（逐字节）。
        samples_dir = REPO_ROOT / "samples"
        if not samples_dir.exists():
            self.skipTest("samples/ 目录不存在")
        for spec in self.specs:
            committed = samples_dir / spec.filename
            if not committed.exists():
                self.skipTest(f"缺少已生成样本 {committed}")
            with self.subTest(file=spec.filename):
                self.assertEqual(
                    committed.read_bytes(),
                    build_fixture_wav(spec),
                    f"{spec.filename} 与生成器输出不一致，请运行 "
                    f"python3 scripts/make_samples.py 重新生成",
                )

    def test_decode_text_fallbacks(self):
        self.assertEqual(decode_text("中文标记".encode("utf-8")), "中文标记")
        self.assertEqual(decode_text("现场录音".encode("gbk")), "现场录音")
        self.assertEqual(decode_text(b"caf\xe9"), "caf\xe9")  # latin-1 兜底

    def test_cue_chunk_has_standard_count_prefix(self):
        # 不经过 wavcut 的 cue 构造/解析，独立按 RIFF 字节检查标准 dwNumCuePoints。
        import struct

        path = self.dir / "field_16mono_8k.wav"
        blob = path.read_bytes()
        off = 12
        found = False
        while off + 8 <= len(blob):
            cid = blob[off:off + 4]
            size = struct.unpack_from("<I", blob, off + 4)[0]
            if cid == b"cue ":
                count = struct.unpack_from("<I", blob, off + 8)[0]
                self.assertEqual(count, 3)
                self.assertEqual(size, 4 + count * 24)
                found = True
                break
            off += 8 + size + (size & 1)
        self.assertTrue(found, "未找到 cue 块")

    def test_standard_external_cue_with_gbk_name_parsed(self):
        # 模拟第三方工具写出的标准 cue（带计数前缀）+ GBK labl 名称。
        import struct
        import tempfile
        from wavcut.riff import chunk_bytes

        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        path = Path(td.name) / "external.wav"
        sr, ch, bits, frames = 8000, 1, 16, 1000
        ba = ch * bits // 8
        fmt = struct.pack("<HHIIHH", 1, ch, sr, sr * ba, ba, bits)
        cue_id, frame = 7, 123
        cue_payload = struct.pack("<I", 1) + struct.pack(
            "<II4sIII", cue_id, frame, b"data", 0, 0, frame
        )
        gbk_name = "现场标记".encode("gbk")
        labl = chunk_bytes(b"labl", struct.pack("<I", cue_id) + gbk_name + b"\x00")
        adtl = chunk_bytes(b"LIST", b"adtl" + labl)
        audio = b"\x00" * (frames * ba)
        chunks = (
            chunk_bytes(b"fmt ", fmt)
            + chunk_bytes(b"cue ", cue_payload)
            + adtl
            + chunk_bytes(b"data", audio)
        )
        body = b"WAVE" + chunks
        path.write_bytes(b"RIFF" + struct.pack("<I", len(body)) + body)

        wav = read_wav_info(path)
        self.assertEqual(len(wav.cues), 1)
        self.assertEqual((wav.cues[0].cue_id, wav.cues[0].sample_offset), (7, 123))
        self.assertEqual(wav.cue_names[7], "现场标记")
        self.assertEqual(wav.cues[0].name, "现场标记")


if __name__ == "__main__":
    unittest.main()
