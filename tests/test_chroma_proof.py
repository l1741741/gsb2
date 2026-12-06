"""chroma_proof 单元/端到端测试。

运行: .venv/bin/python -m unittest discover -s tests -v
"""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

import numpy as np
from PIL import Image

from chroma_proof.cli import main as cli_main
from chroma_proof.color import rgb_to_ycbcr
from chroma_proof.jpegio import decode_rgb, encode_jpeg, read_jpeg_info
from chroma_proof.report import write_reports
from chroma_proof.runner import JobRunner, resolve_box_rect
from chroma_proof.synth import CHROMA_COLORS, CHROMA_TARGETS, build_demo_job


def make_tiny_chart(path: Path, w: int = 17, h: int = 13) -> None:
    """造一张奇数尺寸小图: 灰底 + 红色竖线 + 蓝色横线 + 中性灰字点。"""
    img = np.full((h, w, 3), (238, 238, 238), dtype=np.uint8)
    img[0, :, :] = (70, 70, 70)
    img[h - 1, :, :] = (70, 70, 70)
    img[:, 0, :] = (70, 70, 70)
    img[:, w - 1, :] = (70, 70, 70)
    img[2:11, 5, :] = (220, 30, 45)      # 红竖线 x=5
    img[9, 2:15, :] = (25, 64, 214)      # 蓝横线 y=9
    img[4:6, 9:12, :] = (96, 96, 96)     # 灰色细块(代替细字)
    Image.fromarray(img, "RGB").save(path, format="PNG")


class JpegSamplingTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.rgb = (np.random.default_rng(0).integers(0, 256, (53, 61, 3))).astype(np.uint8)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_three_modes_read_back_from_file(self) -> None:
        expected = {0: "4:4:4", 1: "4:2:2", 2: "4:2:0"}
        for ss, label in expected.items():
            p = self.dir / f"t_{ss}.jpg"
            rec = encode_jpeg(self.rgb, p, quality=80, subsampling=ss)
            info = read_jpeg_info(p)
            self.assertEqual(info.sampling_label(), label)
            self.assertEqual(rec["sampling_label_from_file"], label)
            # SOF 帧尺寸必须是原图奇数尺寸, 不含 MCU 填充
            self.assertEqual((info.width, info.height), (61, 53))
            dec = decode_rgb(p)
            self.assertEqual(dec.shape, (53, 61, 3))

    def test_inspect_cli(self) -> None:
        p = self.dir / "t_2.jpg"
        encode_jpeg(self.rgb, p, quality=80, subsampling=2)
        rc = cli_main(["inspect", str(p)])
        self.assertEqual(rc, 0)

    def test_bad_jpeg_raises(self) -> None:
        p = self.dir / "bad.jpg"
        p.write_bytes(b"not a jpeg")
        with self.assertRaises(ValueError):
            read_jpeg_info(p)


class ColorTests(unittest.TestCase):
    def test_line_array_supported(self) -> None:
        line = np.zeros((5, 3), dtype=np.uint8)
        ycc = rgb_to_ycbcr(line)
        self.assertEqual(ycc.shape, (5, 3))
        self.assertAlmostEqual(float(ycc[0, 1]), 128.0, places=6)
        self.assertAlmostEqual(float(ycc[0, 2]), 128.0, places=6)

    def test_synth_chroma_lines_near_equal_luma(self) -> None:
        ys = [float(rgb_to_ycbcr(np.array([[rgb]], dtype=np.float64))[0, 0, 0])
              for rgb in CHROMA_COLORS]
        self.assertLess(max(ys) - min(ys), 4.0)  # 尽量等亮

    def test_chroma_targets_count(self) -> None:
        self.assertEqual(len(CHROMA_TARGETS), 6)
        self.assertEqual(len(CHROMA_COLORS), 6)


class BoxRectTests(unittest.TestCase):
    def test_edge_box_keeps_coords_and_not_clipped(self) -> None:
        req, rect, clipped, edges = resolve_box_rect(
            {"name": "e", "x": 11, "y": 7, "w": 6, "h": 6}, 17, 13
        )
        self.assertFalse(clipped)
        self.assertEqual(rect, {"x": 11, "y": 7, "w": 6, "h": 6})
        self.assertTrue(edges["right"] and edges["bottom"])

    def test_out_of_range_clamped(self) -> None:
        _, rect, clipped, _ = resolve_box_rect(
            {"x": 14, "y": 10, "w": 10, "h": 10}, 17, 13
        )
        self.assertTrue(clipped)
        self.assertEqual(rect, {"x": 14, "y": 10, "w": 3, "h": 3})

    def test_no_intersection_raises(self) -> None:
        with self.assertRaises(ValueError):
            resolve_box_rect({"x": 100, "y": 100, "w": 2, "h": 2}, 17, 13)

    def test_bad_dims_raise(self) -> None:
        with self.assertRaises(ValueError):
            resolve_box_rect({"x": 0, "y": 0, "w": 0, "h": 4}, 17, 13)


class EndToEndJobTests(unittest.TestCase):
    def test_job_with_bad_input_and_shift_boxes(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            img = root / "tiny_odd.png"
            make_tiny_chart(img)
            job_path = root / "job.json"
            out = root / "out"
            job = {
                "job": "unit",
                "quality": 80,
                "diff_range": "auto",
                "images": [
                    {
                        "name": "tiny",
                        "path": str(img),
                        "boxes": [
                            {"name": "edge_br", "x": 11, "y": 7, "w": 6, "h": 6},
                            {"name": "shift0", "x": 3, "y": 2, "w": 8, "h": 8},
                            {"name": "shift1", "x": 4, "y": 2, "w": 8, "h": 8},
                        ],
                        "lines": [
                            {"name": "lv", "box": "shift1", "orient": "v", "at": 1},
                            {"name": "lh", "box": "edge_br", "orient": "h", "at": 2},
                        ],
                    },
                    {"name": "missing", "path": str(root / "nope.png"), "boxes": []},
                    {"name": "corrupt", "path": str(root / "broken.png"), "boxes": []},
                ],
            }
            (root / "broken.png").write_bytes(b"not png")
            job_path.write_text(json.dumps(job), encoding="utf-8")

            runner = JobRunner(job, job_path, out, 80, "auto")
            manifest = runner.run()
            write_reports(out, manifest)

            t = manifest["totals"]
            self.assertEqual(t["images_total"], 3)
            self.assertEqual(t["images_ok"], 1)
            self.assertEqual(t["images_failed"], 2)
            self.assertEqual(t["boxes_analyzed"], 3)
            self.assertEqual(t["line_probes"], 2)
            # 3 whole + 3 boxes*3 crop = 12 个 JPEG
            self.assertEqual(t["jpeg_files_written"], 12)

            ok = manifest["images"][0]
            self.assertEqual(ok["status"], "ok")
            self.assertEqual((ok["width"], ok["height"]), (17, 13))
            labels = {e["chain_id"]: e["sampling_label_from_file"] for e in ok["encodings"]}
            self.assertEqual(labels["whole_444"], "4:4:4")
            self.assertEqual(labels["whole_422"], "4:2:2")
            self.assertEqual(labels["whole_420"], "4:2:0")

            by_name = {b["name"]: b for b in ok["boxes"]}
            for b in ok["boxes"]:
                r = b["rect"]
                for c in b["chains"]:
                    # 回读可见尺寸必须等于框在原图内的尺寸(填充不计入)
                    self.assertEqual(c["output_size"], [r["w"], r["h"]])
                    self.assertTrue((out / c["file"]).exists())
                self.assertTrue((out / b["artifacts"]["zoom_sheet"]).exists())
                self.assertTrue((out / b["artifacts"]["diff_overview"]).exists())
            # 1px 起点组: 两个框坐标确实差 1, 且都保留原图坐标
            self.assertEqual(by_name["shift0"]["rect"]["x"], 3)
            self.assertEqual(by_name["shift1"]["rect"]["x"], 4)
            self.assertEqual(len(by_name["shift1"]["lines"]), 1)
            self.assertTrue((out / by_name["shift1"]["lines"][0]["csv"]).exists())
            self.assertTrue((out / by_name["shift1"]["lines"][0]["svg"]).exists())

            # 坏输入条目带明确错误
            bad = [im for im in manifest["images"] if im["status"] == "error"]
            self.assertEqual({b["name"] for b in bad}, {"missing", "corrupt"})
            for b in bad:
                self.assertTrue(b["error_type"])
                self.assertEqual(b["boxes"], [])  # 失败图不产出选区
                self.assertEqual(b["lines"], [])

            # 报告与网页生成, 且 HTML 引用的资源全部存在、标签配平
            self.assertTrue((out / "report.md").exists())
            html_text = (out / "index.html").read_text(encoding="utf-8")
            self.assertIn("tiny", html_text)
            self.assertIn("missing", html_text)
            import re
            for ref in re.findall(r'(?:src|href)="(artifacts/[^"]+)"', html_text):
                self.assertTrue((out / ref).exists(), ref)

            from html.parser import HTMLParser

            class _Balance(HTMLParser):
                VOID = {"meta", "br", "img", "hr", "input", "link"}

                def __init__(self):
                    super().__init__(convert_charrefs=True)
                    self.stack: list[str] = []
                    self.errors: list[str] = []

                def handle_starttag(self, tag, attrs):
                    if tag not in self.VOID:
                        self.stack.append(tag)

                def handle_endtag(self, tag):
                    if tag in self.VOID:
                        return
                    if not self.stack or self.stack.pop() != tag:
                        self.errors.append(tag)

            bal = _Balance()
            bal.feed(html_text)
            self.assertEqual(bal.errors, [])
            self.assertEqual(bal.stack, [])
            # manifest 可序列化
            json.dumps(manifest, ensure_ascii=False)

    def test_synth_demo_job_builds(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            job = build_demo_job(td)
            self.assertTrue((Path(td) / "chart_odd_121x99.png").exists())
            self.assertTrue((Path(td) / "chart_even_64x48.png").exists())
            self.assertTrue((Path(td) / "job.demo.json").exists())
            odd = job["images"][0]
            # 演示作业里必须有只差 1 像素起点的裁框组
            xs = [b["x"] for b in odd["boxes"] if b["name"].startswith("vshift_")]
            self.assertEqual(xs, [9, 10, 11, 12])
            ys = [b["y"] for b in odd["boxes"] if b["name"].startswith("hshift_")]
            self.assertEqual(ys, [30, 31, 32, 33])
            with Image.open(Path(td) / "chart_odd_121x99.png") as im:
                self.assertEqual(im.size, (121, 99))  # 奇数宽高


if __name__ == "__main__":
    unittest.main()
