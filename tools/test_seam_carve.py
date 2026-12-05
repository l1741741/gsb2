#!/usr/bin/env python3
"""test_seam_carve.py — seam_carve 的两项验收测试。

测试 A：目标被横贯全高的保护带挡住 —— 宽度方向应中途停止，报告须给出
         具体原因、当前可达尺寸和离目标的差距；高度方向不受影响。
测试 B：横纵都缩 —— 用 --dump-map 导出的原图坐标映射独立复核：
         结果像素与原图逐点一致、保护像素全部保留、对照图标红区域
         恰好等于被删像素、透明边被优先移除、遮罩冲突按保护处理。

运行：.venv/bin/python tools/test_seam_carve.py
"""

import json
import os
import subprocess
import sys

import numpy as np
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
OUT = os.path.join(ROOT, "out")
TOOL = os.path.join(HERE, "seam_carve.py")
PY = sys.executable

sys.path.insert(0, HERE)
import make_sample  # noqa: E402


def run_tool(args: list[str]) -> subprocess.CompletedProcess:
    return subprocess.run([PY, TOOL, *args], capture_output=True, text=True)


def test_a_blocked_by_band(paths):
    print("== 测试 A：目标被保护带挡住 ==")
    out, overlay, report_p = (os.path.join(OUT, f"a_{n}") for n in
                              ("small.png", "paths.png", "report.json"))
    # 宽要砍掉 200px，但 y∈[130,154) 有一条横贯全宽的保护带 →
    # 任何竖直路径都穿过它，宽度方向必然被挡。
    r = run_tool([paths["sample.png"], "--target", "280x240",
                  "--protect", paths["mask_band.png"],
                  "--out", out, "--overlay", overlay, "--report", report_p])
    assert r.returncode == 2, f"应返回未达目标(2)，实际 {r.returncode}\n{r.stderr}"
    rep = json.load(open(report_p, encoding="utf-8"))
    print("  报告:", json.dumps({k: rep[k] for k in
          ("final_size", "reached", "sequence", "remaining_gap", "reasons")},
          ensure_ascii=False))
    assert not rep["reached"] and rep["blocked"]
    # 保护带横贯全宽 → 一条竖直路径也删不了，宽度停在原宽 480。
    assert rep["final_size"] == [480, 240], rep["final_size"]
    assert rep["remaining_gap"] == {"width": 200, "height": 0}
    assert any("保护" in s for s in rep["reasons"]), "须说明被保护带挡住"
    # 对照图里不得有任何保护带像素被标红。
    ov = np.asarray(Image.open(overlay).convert("RGBA"))
    orig = np.asarray(Image.open(paths["sample.png"]).convert("RGBA"))
    band = np.asarray(Image.open(paths["mask_band.png"]).convert("L")) >= 128
    changed = np.any(ov != orig, axis=2)
    assert not np.any(changed & band), "保护带像素被移除，违反保护约束"
    print("  通过：宽度停在 480（差 200px），高度达标，保护带零删除")


def test_b_shrink_both_axes(paths):
    print("== 测试 B：横纵都缩，核对保留像素与原坐标映射 ==")
    out, overlay, report_p, map_p = (os.path.join(OUT, f"b_{n}") for n in
                                     ("small.png", "paths.png", "report.json",
                                      "map.npy"))
    r = run_tool([paths["sample.png"], "--target", "360x220",
                  "--protect", paths["mask_protect.png"],
                  "--remove", paths["mask_remove.png"],
                  "--out", out, "--overlay", overlay, "--report", report_p,
                  "--dump-map", map_p])
    assert r.returncode == 0, f"应达到目标\n{r.stdout}\n{r.stderr}"
    assert "重叠" in r.stderr, "遮罩重叠应给出警告"
    rep = json.load(open(report_p, encoding="utf-8"))
    print("  报告:", json.dumps({k: rep[k] for k in
          ("final_size", "sequence", "mask_conflict_pixels")},
          ensure_ascii=False))
    assert rep["reached"] and rep["final_size"] == [360, 220]
    assert rep["mask_conflict_pixels"] == 300, "样图 protect/remove 重叠 300px"
    assert rep["seams_removed"] == {"width": 120, "height": 80}

    orig = np.asarray(Image.open(paths["sample.png"]).convert("RGBA"))
    res = np.asarray(Image.open(out).convert("RGBA"))
    protect = np.asarray(Image.open(paths["mask_protect.png"]).convert("L")) >= 128

    # 1) 原坐标映射：结果每个像素必须等于原图在映射坐标处的像素。
    m = np.load(map_p)
    oy, ox = m[..., 0], m[..., 1]
    assert m.shape == (220, 360, 2)
    assert np.array_equal(res, orig[oy, ox]), "结果像素与原坐标映射不一致"

    # 2) 保护像素一个也不能少：每个保护像素的原坐标都必须仍在映射中。
    presence = np.zeros(orig.shape[:2], dtype=bool)
    presence[oy, ox] = True
    assert presence[protect].all(), "有保护像素被删除"

    # 3) 对照图标红区域必须恰好等于被删像素（presence 的补集）。
    ov = np.asarray(Image.open(overlay).convert("RGBA"))
    removed_marked = np.any(ov != orig, axis=2)
    assert np.array_equal(removed_marked, ~presence), \
        "对照图标注与实际移除路径不一致"

    # 4) 透明边应被优先移除：被删像素含大量原透明像素。
    transparent = orig[:, :, 3] == 0
    n_trans_removed = int(np.count_nonzero(~presence & transparent))
    print(f"  透明像素被移除 {n_trans_removed} / {int(transparent.sum())}")
    assert n_trans_removed > 0, "透明边应可移除"

    # 5) 冲突区按保护处理：protect∩remove 的 300 个像素全部保留。
    remove_mask = np.asarray(Image.open(paths["mask_remove.png"]).convert("L")) >= 128
    conflict = protect & remove_mask
    assert int(conflict.sum()) == 300
    assert presence[conflict].all(), "冲突区像素应按保护处理却被删除"
    print("  通过：映射逐点一致，保护像素零删除，对照图与实际路径完全吻合")


def main():
    paths = make_sample.build(OUT)
    test_a_blocked_by_band(paths)
    test_b_shrink_both_axes(paths)
    print("全部测试通过")


if __name__ == "__main__":
    main()
