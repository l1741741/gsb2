import _bootstrap  # noqa: F401  必须先于 ledwall 导入
"""端到端测试：示例素材 -> 转包 -> 字节/统计/回放/校样/失败处理。

依赖本机 ffmpeg；环境缺失时整体跳过。
"""

import json
import os
import shutil
import struct
import subprocess
import tempfile
import unittest

from ledwall.ffmpeg import probe
from ledwall.layout import load_layout
from ledwall.packetize import FRAMES_DIR, build, is_complete_output
from ledwall.reconstruct import OutputError, WallOutput
from ledwall.sample import FRAME_COUNT, generate

FFMPEG = shutil.which("ffmpeg") and shutil.which("ffprobe")


@unittest.skipUnless(FFMPEG, "本机缺少 ffmpeg/ffprobe")
class EndToEndTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="ledwall-e2e-")
        cls.assets = generate(os.path.join(cls.tmp, "assets"))
        cls.out = os.path.join(cls.tmp, "out")
        info = probe(cls.assets["video"])
        cls.layout = load_layout(
            cls.assets["layout"], info["width"], info["height"]
        )
        cls.manifest = build(cls.assets["video"], cls.layout, cls.out)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def test_manifest_basics(self):
        m = self.manifest
        self.assertEqual(m["frame_count"], FRAME_COUNT)
        self.assertEqual(m["fps"], 10)
        self.assertEqual(m["wall"], {"width": 48, "height": 24})
        # 6 块 128 像素板
        self.assertEqual(m["frame_byte_length"], 6 * 128 * 3)
        # 帧文件齐全且每帧大小一致（固定布局）
        for i in range(FRAME_COUNT):
            p = os.path.join(self.out, FRAMES_DIR, f"frame_{i:06d}.rgb")
            self.assertEqual(os.path.getsize(p), m["frame_byte_length"])
        # 接收卡字节起点：A 从 0 开始，B 紧随其后
        offsets = [r["frame_byte_offset"] for r in m["receivers"]]
        self.assertEqual(offsets, [0, 4 * 128 * 3])
        # 板内顺序与链上序号一致
        for recv in m["receivers"]:
            positions = [s["chain_position"] for s in recv["panel_order"]]
            self.assertEqual(positions, sorted(positions))
            # 板区间首尾相接
            for prev, nxt in zip(recv["panel_order"], recv["panel_order"][1:]):
                self.assertEqual(
                    prev["frame_byte_offset"] + prev["byte_length"],
                    nxt["frame_byte_offset"],
                )

    def test_stats_brightness_cap(self):
        with open(os.path.join(self.out, "stats.json"), encoding="utf-8") as f:
            stats = json.load(f)
        # 亮块在 P5（链 B，cap=120），每帧至少 16 个纯白像素超限
        p5 = stats["per_panel"]["P5"]
        self.assertEqual(p5["frames_over_max"], FRAME_COUNT)
        self.assertGreaterEqual(p5["pixels_over_max"], 16 * FRAME_COUNT)
        self.assertGreater(p5["channels_clipped"], 0)
        # 链 A cap=255：任何 8-bit 值都不会超限
        for pid in ("P0", "P1", "P2", "P3"):
            self.assertEqual(stats["per_panel"][pid]["pixels_over_max"], 0)
            self.assertEqual(stats["per_panel"][pid]["channels_clipped"], 0)

    def test_grb_storage_and_rgb_reconstruction(self):
        output = WallOutput(self.out)
        data = output.read_frame_bytes(0)
        # 亮块源像素 (28,28) 在 P5 源区 (16,24,16x8) 内，先反查它的墙面坐标
        target = None
        for wy in range(output.wall_h):
            for wx in range(output.wall_w):
                c = output.resolve_click(0, wx, wy)
                if c.get("covered") and (c["source_x"], c["source_y"]) == (28, 28):
                    target = c
                    break
            if target:
                break
        self.assertIsNotNone(target, "亮块源像素 (28,28) 应能在墙面上反查到")
        self.assertEqual(target["panel_id"], "P5")
        self.assertEqual(target["color_order"], "GRB")
        off = target["frame_byte_offset"]
        # 源 (255,255,255) 经 cap=120 后三通道都是 120；GRB 对中性色无外观差异
        self.assertEqual(data[off:off + 3], b"\x78\x78\x78")

        # 再找一个 R!=G 的像素，验证 GRB 存储确实交换了 R/G
        found = False
        for wy in range(output.wall_h):
            for wx in range(output.wall_w):
                click_g = output.resolve_click(0, wx, wy)
                if not click_g["covered"] or click_g["chain"] != "B":
                    continue
                off = click_g["frame_byte_offset"]
                stored = list(data[off:off + 3])
                rgb = click_g["rgb_after_reconstruction"]
                if rgb[0] != rgb[1]:
                    self.assertEqual(stored[0], rgb[1])  # GRB: 存储位 0 是 G
                    self.assertEqual(stored[1], rgb[0])  # 存储位 1 是 R
                    self.assertEqual(stored[2], rgb[2])  # B 不动
                    found = True
                    break
            if found:
                break
        self.assertTrue(found, "链 B 上应存在 R!=G 的像素用于验证 GRB")

    def test_reconstruction_roundtrip_and_click_consistency(self):
        output = WallOutput(self.out)
        m = output.manifest
        for frame in (0, 7, FRAME_COUNT - 1):
            wall = output.reconstruct_wall(frame)
            data = output.read_frame_bytes(frame)
            # 遍历所有已铺板墙面像素：点击报告的字节偏移处还原出的 RGB
            # 必须与墙面重建字节完全一致（边界坐标与字节一致）
            for pspec in m["panels"]:
                geom_fw = pspec["panel_width"]
                geom_fh = pspec["panel_height"]
                if pspec["rotation"] in (90, 270):
                    geom_fw, geom_fh = geom_fh, geom_fw
                # 四角 + 随机风格的固定抽样点
                samples = [(0, 0), (geom_fw - 1, 0), (0, geom_fh - 1),
                           (geom_fw - 1, geom_fh - 1),
                           (geom_fw // 2, geom_fh // 2)]
                for lx, ly in samples:
                    wx, wy = pspec["x"] + lx, pspec["y"] + ly
                    info = output.resolve_click(frame, wx, wy)
                    off = info["frame_byte_offset"]
                    rgb = info["rgb_after_reconstruction"]
                    wall_off = (wy * output.wall_w + wx) * 3
                    self.assertEqual(
                        rgb, list(wall[wall_off:wall_off + 3]),
                        f"frame={frame} panel={pspec['id']} ({wx},{wy})",
                    )
                    self.assertEqual(off % 3, 0)
                    # 源图坐标必须落在该板裁剪区内
                    sx, sy = pspec["source"]["x"], pspec["source"]["y"]
                    self.assertTrue(sx <= info["source_x"] < sx + pspec["panel_width"])
                    self.assertTrue(sy <= info["source_y"] < sy + pspec["panel_height"])

    def test_uncovered_wall_pixel(self):
        output = WallOutput(self.out)
        # 墙面 (16,16) 一带没有铺板（P1 只到 y15，P5 从 x24 起）
        info = output.resolve_click(0, 20, 20)
        self.assertFalse(info["covered"])

    def test_png_proof_signature(self):
        from ledwall.reconstruct import write_png

        output = WallOutput(self.out)
        wall = output.reconstruct_wall(3)
        png_path = os.path.join(self.tmp, "proof.png")
        write_png(png_path, wall, output.wall_w, output.wall_h)
        with open(png_path, "rb") as f:
            head = f.read(8)
        self.assertEqual(head, b"\x89PNG\r\n\x1a\n")
        # IHDR 宽高
        with open(png_path, "rb") as f:
            data = f.read()
        w, h = struct.unpack(">II", data[16:24])
        self.assertEqual((w, h), (48, 24))

    def test_failure_marks_incomplete_output(self):
        # 截断 AVI：砍掉文件尾部，保证 ffmpeg 在输出若干帧后读断
        src = self.assets["video"]
        size = os.path.getsize(src)
        truncated = os.path.join(self.tmp, "truncated.avi")
        with open(src, "rb") as fin, open(truncated, "wb") as fout:
            fout.write(fin.read(size // 2))
        bad_out = os.path.join(self.tmp, "bad_out")
        info = probe(truncated)
        layout = load_layout(self.assets["layout"], info["width"], info["height"])
        with self.assertRaises(Exception):
            build(truncated, layout, bad_out)
        self.assertTrue(os.path.isfile(os.path.join(bad_out, "build_failed.json")))
        self.assertFalse(os.path.isfile(os.path.join(bad_out, "manifest.json")))
        self.assertFalse(is_complete_output(bad_out))
        with self.assertRaises(OutputError):
            WallOutput(bad_out)

    def test_dimension_change_detected(self):
        # 用 concat 协议把两段不同尺寸的 rawvideo AVI 接在一起，
        # ffmpeg 解码到分辨率切换点会报错，build 必须留下失败位置而非成品
        seg1 = os.path.join(self.tmp, "seg1.avi")
        seg2 = os.path.join(self.tmp, "seg2.avi")
        subprocess.run([
            "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
            "-f", "lavfi", "-i", "color=c=red:s=64x48:r=10:d=0.2",
            "-c:v", "rawvideo", seg1,
        ], check=True)
        subprocess.run([
            "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
            "-f", "lavfi", "-i", "color=c=blue:s=32x24:r=10:d=0.2",
            "-c:v", "rawvideo", seg2,
        ], check=True)
        list_path = os.path.join(self.tmp, "concat.txt")
        with open(list_path, "w") as f:
            f.write(f"file '{seg1}'\nfile '{seg2}'\n")
        concat_path = os.path.join(self.tmp, "concat.avi")
        proc = subprocess.run([
            "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
            "-f", "concat", "-safe", "0", "-i", list_path,
            "-c", "copy", concat_path,
        ], capture_output=True)
        if proc.returncode != 0 or not os.path.exists(concat_path):
            self.skipTest("ffmpeg 不接受该 concat 输入，跳过尺寸变化分支")
        bad_out = os.path.join(self.tmp, "dim_out")
        info = probe(concat_path)
        layout = load_layout(self.assets["layout"], info["width"], info["height"])
        with self.assertRaises(Exception):
            build(concat_path, layout, bad_out)
        self.assertFalse(is_complete_output(bad_out))

    def test_invalid_layout_refuses_build(self):
        info = probe(self.assets["video"])
        with self.assertRaises(Exception):
            load_layout(self.assets["invalid_layout"], info["width"], info["height"])


if __name__ == "__main__":
    unittest.main()
