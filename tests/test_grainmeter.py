"""grainmeter 端到端与不变量测试（仅用标准库；运行：python3 -m unittest discover -s tests）。"""

from __future__ import annotations

import csv
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

from grainmeter.engine import (  # noqa: E402
    EngineError, apply_add_seed, apply_merge, build_bundle, compare_runs,
    load_gray_and_mask, load_run_state, read_label_map)
from grainmeter.geom import (edt_squared_to_background, find_auto_seeds,
                             label_components)
from grainmeter.metrics import Calibration
from grainmeter.outputs import write_run
from grainmeter.pngcodec import read_png, write_gray16, write_rgb8, write_gray8
from grainmeter.samplegen import SCENARIOS, generate_samples
from grainmeter.seeds import make_registry


def sha(path: str) -> str:
    return hashlib.sha256(open(path, "rb").read()).hexdigest()


class GrainmeterTestBase(unittest.TestCase):
    tmp: str = None  # type: ignore
    samples: str = None  # type: ignore

    @classmethod
    def setUpClass(cls) -> None:
        cls.tmp = tempfile.mkdtemp(prefix="grainmeter-test-")
        cls.samples = os.path.join(cls.tmp, "samples")
        generate_samples(cls.samples, ss=3)

    @classmethod
    def tearDownClass(cls) -> None:
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def sample_paths(self, key: str):
        d = os.path.join(self.samples, key)
        return os.path.join(d, "gray.png"), os.path.join(d, "mask.png")

    def run_pipeline(self, key: str, raw_entries=None, auto: bool = False,
                     name: str = "run", lpp: float = 0.02, unit: str = "mm"):
        gray_p, mask_p = self.sample_paths(key)
        gray, mask, w, h, hashes = load_gray_and_mask(gray_p, mask_p)
        auto_seeds = []
        params = {"test": True}
        if auto:
            comp_of, comps = label_components(mask, w, h)
            d2 = edt_squared_to_background(mask, w, h)
            auto_seeds = find_auto_seeds(mask, w, h, comp_of, comps, d2)
            params["auto_seed_count"] = len(auto_seeds)
        seeds = make_registry(raw_entries or [], auto_seeds=auto_seeds)
        cal = Calibration(lpp, unit)
        bundle = build_bundle(gray, mask, w, h, cal, seeds, params=params,
                              source_paths={"gray": gray_p, "mask": mask_p},
                              hashes=hashes)
        out = os.path.join(self.tmp, name)
        write_run(bundle, out, gray_src=gray_p, mask_src=mask_p)
        return out, bundle


class TestPngCodec(unittest.TestCase):
    def test_roundtrips(self):
        d = tempfile.mkdtemp(prefix="gm-png-")
        try:
            w = h = 17
            g8 = [(x * 7 + y * 13) & 0xFF for y in range(h) for x in range(w)]
            p8 = os.path.join(d, "g8.png")
            write_gray8(p8, w, h, g8)
            img = read_png(p8)
            self.assertEqual(img.gray8(), bytearray(g8))

            g16 = [((x * 257 + y * 6553) & 0xFFFF) for y in range(h) for x in range(w)]
            p16 = os.path.join(d, "g16.png")
            write_gray16(p16, w, h, g16)
            img16 = read_png(p16)
            vals = [(img16.data[2 * i] << 8) | img16.data[2 * i + 1]
                    for i in range(w * h)]
            self.assertEqual(vals, g16)
            lab = read_label_map(p16, w, h)
            self.assertEqual(lab, g16)

            rgb = [(i * 3) & 0xFF for i in range(w * h * 3)]
            prgb = os.path.join(d, "rgb.png")
            write_rgb8(prgb, w, h, rgb)
            imrgb = read_png(prgb)
            self.assertEqual(imrgb.data, bytes(rgb))
        finally:
            shutil.rmtree(d, ignore_errors=True)

    def test_stdlib_only_runtime(self):
        pkg = os.path.join(ROOT, "grainmeter")
        banned = ("import numpy", "import scipy", "import PIL", "import skimage",
                  "import cv2", "import pandas", "import matplotlib",
                  "from numpy", "from scipy", "from PIL", "from skimage")
        for fn in os.listdir(pkg):
            if not fn.endswith(".py"):
                continue
            text = open(os.path.join(pkg, fn), encoding="utf-8").read()
            for b in banned:
                self.assertNotIn(b, text, f"{fn} 依赖了第三方库 {b}")


class TestSamples(GrainmeterTestBase):
    def test_all_scenarios_generated(self):
        for key in SCENARIOS:
            for fn in ("gray.png", "mask.png", "truth.json"):
                self.assertTrue(os.path.isfile(os.path.join(self.samples, key, fn)),
                                f"{key}/{fn} 缺失")
        manifest = json.load(open(os.path.join(self.samples, "manifest.json"), encoding="utf-8"))
        self.assertEqual(len(manifest["scenarios"]), 5)

    def test_generation_deterministic(self):
        from grainmeter.samplegen import render_scenario
        a, ma = render_scenario("double_touch", ss=2)
        b, mb = render_scenario("double_touch", ss=2)
        self.assertEqual(list(a), list(b))
        self.assertEqual(list(ma), list(mb))


class TestAutoSegmentation(GrainmeterTestBase):
    def test_expected_counts(self):
        expectations = {
            "double_touch": (1, 2, 0),
            "triple_touch": (1, 3, 0),
            "unequal_sizes": (1, 2, 0),
            "top_truncated": (3, 4, 1),   # 连通区, 区域, 截断区域数
            "holed_ring": (1, 1, 0),
        }
        for key, (ncomp, nlab, ntrunc) in expectations.items():
            out, b = self.run_pipeline(key, auto=True, name=f"auto_{key}")
            rep = json.load(open(os.path.join(out, "report.json"), encoding="utf-8"))
            self.assertEqual(rep["counts"]["components"], ncomp, key)
            self.assertEqual(rep["counts"]["labels"], nlab, key)
            trunc = [w for w in b.warnings if w["code"] == "truncated_region"]
            self.assertEqual(len(trunc), ntrunc, f"{key} 截断提示数")
            self.assertTrue(rep["reconciliation"]["reconciled"], key)

    def test_double_centroids_near_truth(self):
        out, b = self.run_pipeline("double_touch", auto=True, name="auto_double_geo")
        truth = [(185, 180), (295, 180)]
        cents = sorted((st.cx_px, st.cy_px) for st in b.stats.values())
        for (tx, ty), (cx, cy) in zip(truth, cents):
            self.assertLess(((cx - tx) ** 2 + (cy - ty) ** 2) ** 0.5, 6.0)

    def test_unequal_area_ordering(self):
        _, b = self.run_pipeline("unequal_sizes", auto=True, name="auto_uneq")
        areas = sorted(st.area_px for st in b.stats.values())
        self.assertGreater(areas[1] / areas[0], 1.8)  # 大粒面积明显更大

    def test_holed_ring_keeps_hole_background(self):
        out, b = self.run_pipeline("holed_ring", auto=True, name="auto_hole")
        self.assertEqual(len(b.stats), 1)
        lab = b.label_map
        # 孔洞中心 (240,180) 必须仍是 0；环上像素为唯一标签
        self.assertEqual(lab[180 * b.w + 240], 0)
        ring_label = next(iter(b.stats))
        self.assertTrue(all(v == ring_label for i, v in enumerate(lab)
                            if b.mask[i]))
        truth = json.load(open(os.path.join(self.samples, "holed_ring", "truth.json"),
                                encoding="utf-8"))
        ring = truth["shapes"][0]
        import math
        geo_area = math.pi * (ring["r"] ** 2 - ring["hole_r"] ** 2)
        self.assertAlmostEqual(b.stats[ring_label].area_px, geo_area, delta=250)

    def test_top_truncated_flagged_on_top_edge(self):
        out, b = self.run_pipeline("top_truncated", auto=True, name="auto_top")
        trunc_w = [w for w in b.warnings if w["code"] == "truncated_region"]
        self.assertTrue(any("上" in w["edges"] for w in trunc_w))
        rep = json.load(open(os.path.join(out, "report.json"), encoding="utf-8"))
        row = next(r for r in rep["regions"] if r["truncated"] == "true")
        self.assertEqual(row["component_id"], "C0001")
        self.assertIn(row["label_id"], {1, 2})


class TestReconciliationAndUnits(GrainmeterTestBase):
    def test_reconciliation_and_calibration(self):
        out, b = self.run_pipeline("double_touch", auto=True, name="rec")
        rec = b.recon
        self.assertEqual(rec["difference_px"], 0)
        self.assertEqual(rec["unlabeled_foreground_px"], 0)
        self.assertEqual(rec["label_on_background_px"], 0)
        self.assertEqual(sum(st.area_px for st in b.stats.values()), rec["mask_foreground_px"])
        rows = list(csv.DictReader(open(os.path.join(out, "metrics.csv"), encoding="utf-8")))
        for r in rows:
            self.assertAlmostEqual(float(r["area_calibrated"]),
                                   int(r["area_px"]) * 0.02 ** 2, places=5)
            self.assertAlmostEqual(float(r["eq_diameter_calibrated"]),
                                   float(r["eq_diameter_px"]) * 0.02, places=3)
        cal = json.load(open(os.path.join(out, "calibration.json"), encoding="utf-8"))
        self.assertAlmostEqual(cal["pixels_per_unit"], 50.0)

    def test_deterministic_labels_and_png_bytes(self):
        o1, b1 = self.run_pipeline("double_touch", auto=True, name="det1")
        o2, b2 = self.run_pipeline("double_touch", auto=True, name="det2")
        self.assertEqual(b1.label_map, b2.label_map)
        self.assertEqual(sha(os.path.join(o1, "labels.png")),
                         sha(os.path.join(o2, "labels.png")))
        # 同一 run 再读标签图应得到相同数组
        lm = read_label_map(os.path.join(o1, "labels.png"), b1.w, b1.h)
        self.assertEqual(lm, b1.label_map)


class TestSeedValidationAndPending(GrainmeterTestBase):
    def test_duplicate_background_oob_reported_separately(self):
        entries = [
            {"x": 185, "y": 180},
            {"x": 185, "y": 180},            # 重复
            {"x": 10, "y": 10},              # 背景
            {"x": 500, "y": 200},            # 越界
        ]
        out, b = self.run_pipeline("double_touch", raw_entries=entries, name="warn")
        codes = {w["code"] for w in b.warnings}
        self.assertIn("duplicate", codes)
        self.assertIn("on_background", codes)
        self.assertIn("out_of_bounds", codes)
        statuses = {s.seed_id: s.status for s in b.seeds}
        self.assertEqual(sum(1 for v in statuses.values() if v == "used"), 1)
        # 只有一个有效种子 -> 整个粘连区为一个区域，但面积仍全额对账
        self.assertEqual(len(b.stats), 1)
        self.assertEqual(b.stats[1].area_px, b.recon["mask_foreground_px"])
        rep_md = open(os.path.join(out, "report.md"), encoding="utf-8").read()
        for section in ("重复种子点", "落在背景/孔洞的种子", "越界种子", "待确认连通区"):
            self.assertIn(section, rep_md)

    def test_no_seeds_all_pending(self):
        out, b = self.run_pipeline("top_truncated", raw_entries=[], name="pending")
        self.assertEqual(len(b.region_meta), 3)  # 三个连通区各一个待确认标签
        self.assertTrue(all(m["status"] == "pending" for m in b.region_meta.values()))
        rep = json.load(open(os.path.join(out, "report.json"), encoding="utf-8"))
        self.assertEqual(rep["counts"]["pending_regions"], 3)
        self.assertTrue(rep["reconciliation"]["reconciled"])
        # 待确认面积合计 == 前景总面积（没有任何面积被丢给背景）
        self.assertEqual(rep["reconciliation"]["pending_px"],
                         rep["reconciliation"]["mask_foreground_px"])


class TestCorrectionsAndCompare(GrainmeterTestBase):
    def _double_chain(self):
        before, _ = self.run_pipeline(
            "double_touch", raw_entries=[{"x": 185, "y": 180}], name="chain_before")
        st = load_run_state(before)
        after_b = apply_add_seed(st, 295, 180, note="右粒中心")
        after = os.path.join(self.tmp, "chain_after")
        write_run(after_b, after,
                  gray_src=os.path.join(st.run_dir, "inputs", "gray.png"),
                  mask_src=os.path.join(st.run_dir, "inputs", "mask.png"))
        return before, after, after_b

    def test_add_seed_splits_and_preserves_area(self):
        before, after, b_after = self._double_chain()
        rep = json.load(open(os.path.join(after, "report.json"), encoding="utf-8"))
        self.assertEqual(rep["counts"]["components"], 1)
        self.assertEqual(rep["counts"]["labels"], 2)
        self.assertEqual(rep["reconciliation"]["mask_foreground_px"],
                         rep["reconciliation"]["labeled_px"])
        self.assertEqual(rep["adjacency"]["1"], [2])
        self.assertEqual(rep["adjacency"]["2"], [1])
        # 旧标签 1 的面积应等于左粒盆地（与自动分割一致量级）
        rows = {r["label_id"]: r for r in rep["regions"]}
        self.assertAlmostEqual(rows[1]["area_px"] + rows[2]["area_px"],
                              rep["reconciliation"]["mask_foreground_px"])

    def test_compare_before_after(self):
        before, after, _ = self._double_chain()
        cmp = compare_runs(before, after)
        self.assertEqual(cmp["delta"]["n_labels"], 1)
        self.assertEqual(cmp["delta"]["foreground_px"], 0)
        self.assertEqual(len(cmp["events"]["splits"]), 1)
        self.assertEqual(cmp["events"]["splits"][0]["a_label"], 1)
        self.assertEqual(set(cmp["events"]["splits"][0]["b_labels"]), {1, 2})
        changed = [d for d in cmp["adjacency_diff"] if d["a_label"] == 1]
        self.assertTrue(any(set(d["added"]) == {2} for d in changed))

    def test_merge_pair(self):
        _, after, _ = self._double_chain()
        st = load_run_state(after)
        merged_b = apply_merge(st, 1, 2)
        merged = os.path.join(self.tmp, "chain_merged")
        write_run(merged_b, merged,
                  gray_src=os.path.join(st.run_dir, "inputs", "gray.png"),
                  mask_src=os.path.join(st.run_dir, "inputs", "mask.png"))
        lm = read_label_map(os.path.join(merged, "labels.png"))
        self.assertNotIn(2, set(lm))
        self.assertIn(1, set(lm))
        rep = json.load(open(os.path.join(merged, "report.json"), encoding="utf-8"))
        self.assertEqual(rep["counts"]["labels"], 1)
        row = rep["regions"][0]
        self.assertEqual(set(row["seed_ids"].split(";")), {"S0001", "S0002"})
        self.assertEqual(row["area_px"], rep["reconciliation"]["mask_foreground_px"])
        cmp = compare_runs(after, merged)
        self.assertEqual(cmp["delta"]["n_labels"], -1)
        self.assertEqual(len(cmp["events"]["merges"]), 1)

    def test_merge_cross_component_rejected(self):
        top, _ = self.run_pipeline("top_truncated", auto=True, name="top_for_merge")
        st = load_run_state(top)
        with self.assertRaises(EngineError) as cm:
            apply_merge(st, 1, 3)
        self.assertEqual(cm.exception.code, "merge_cross_component")

    def test_add_seed_bad_points_rejected(self):
        before, _ = self.run_pipeline("double_touch",
                                     raw_entries=[{"x": 185, "y": 180}],
                                     name="bad_seed_parent")
        st = load_run_state(before)
        with self.assertRaises(EngineError) as cm:
            apply_add_seed(st, 10, 10)
        self.assertEqual(cm.exception.code, "on_background")
        with self.assertRaises(EngineError) as cm:
            apply_add_seed(st, 500, 200)
        self.assertEqual(cm.exception.code, "out_of_bounds")
        with self.assertRaises(EngineError) as cm:
            apply_add_seed(st, 185, 180)
        self.assertEqual(cm.exception.code, "duplicate")

    def test_patch_keeps_other_components_pixels_identical(self):
        parent, _ = self.run_pipeline("top_truncated", auto=True, name="inv_parent")
        st = load_run_state(parent)
        b = apply_add_seed(st, 95, 250)  # 落在 C0002（左侧独立粒）
        patch = os.path.join(self.tmp, "inv_patch")
        write_run(b, patch,
                  gray_src=os.path.join(st.run_dir, "inputs", "gray.png"),
                  mask_src=os.path.join(st.run_dir, "inputs", "mask.png"))
        st2 = load_run_state(patch)
        rep2 = json.load(open(os.path.join(patch, "report.json"), encoding="utf-8"))
        self.assertEqual(rep2["counts"]["components"], 3)
        comp_of, _ = label_components(st.mask, st.w, st.h)
        cid = comp_of[250 * st.w + 95]
        outside_changes = sum(
            1 for i, (a, q) in enumerate(zip(st.label_map, st2.label_map))
            if comp_of[i] != cid and a != q)
        self.assertEqual(outside_changes, 0)
        # 目标连通区出现新标签
        self.assertIn(b.lineage["new_label"], set(st2.label_map) - {0})


class TestCli(GrainmeterTestBase):
    def _run_cli(self, *args):
        return subprocess.run(
            [sys.executable, "-m", "grainmeter", *args], cwd=ROOT,
            capture_output=True, text=True, timeout=240)

    def test_cli_run_compare_merge(self):
        gray_p, mask_p = self.sample_paths("double_touch")
        seeds_csv = os.path.join(self.tmp, "manual_one.csv")
        with open(seeds_csv, "w", newline="", encoding="utf-8") as f:
            w = csv.writer(f)
            w.writerow(["x", "y", "source"])
            w.writerow(["185", "180", "manual"])
        before = os.path.join(self.tmp, "cli_before")
        r = self._run_cli("run", "--gray", gray_p, "--mask", mask_p,
                          "--length-per-pixel", "0.02", "--unit", "mm",
                          "--seeds", seeds_csv, "--out", before)
        self.assertEqual(r.returncode, 0, r.stderr)
        for fn in ("labels.png", "labels_color.png", "boundaries.png", "metrics.csv",
                   "seeds.csv", "report.md", "report.json", "calibration.json",
                   "inputs/gray.png", "inputs/mask.png"):
            self.assertTrue(os.path.isfile(os.path.join(before, fn)), fn)
        after = os.path.join(self.tmp, "cli_after")
        r = self._run_cli("add-seed", "--run", before, "--x", "295", "--y", "180",
                          "--out", after)
        self.assertEqual(r.returncode, 0, r.stderr)
        md = os.path.join(self.tmp, "cli_compare.md")
        js = os.path.join(self.tmp, "cli_compare.json")
        r = self._run_cli("compare", "--a", before, "--b", after,
                          "--out-md", md, "--out-json", js)
        self.assertEqual(r.returncode, 0, r.stderr)
        cmp = json.load(open(js, encoding="utf-8"))
        self.assertEqual(cmp["delta"]["n_labels"], 1)
        merged = os.path.join(self.tmp, "cli_merged")
        r = self._run_cli("merge", "--run", after, "--label-a", "1", "--label-b", "2",
                          "--out", merged)
        self.assertEqual(r.returncode, 0, r.stderr)
        r = self._run_cli("merge", "--run", before, "--label-a", "1", "--label-b", "99",
                          "--out", os.path.join(self.tmp, "bad_merge"))
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("label_not_found", r.stderr)

    def test_cli_generate_samples(self):
        out = os.path.join(self.tmp, "cli_samples")
        r = self._run_cli("generate-samples", "--dir", out, "--ss", "2")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue(os.path.isfile(os.path.join(out, "triple_touch", "mask.png")))


if __name__ == "__main__":
    unittest.main(verbosity=2)
