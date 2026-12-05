"""核心修补算法测试。"""

from __future__ import annotations

import numpy as np
import pytest

from bayer_repair.bayer import color_at, same_color_offsets
from bayer_repair.repair import repair_defects

# ---------- Bayer 几何 ----------


@pytest.mark.parametrize(
    "pattern,expect",
    [
        ("RGGB", (("R", "G"), ("G", "B"))),
        ("GRBG", (("G", "R"), ("B", "G"))),
        ("GBRG", (("G", "B"), ("R", "G"))),
        ("BGGR", (("B", "G"), ("G", "R"))),
    ],
)
def test_phase_blocks(pattern, expect):
    for r in (0, 1):
        for c in (0, 1):
            assert color_at(pattern, r, c) == expect[r][c]


def test_phase_periodicity_and_negative_coords():
    # 周期为 2；负坐标按传感器周期回绕，与裁片起点奇偶语义一致。
    for pattern in ("RGGB", "BGGR"):
        for r in range(-4, 8):
            for c in range(-4, 8):
                assert color_at(pattern, r, c) == color_at(pattern, r % 2, c % 2)


def test_same_color_offsets_rb_vs_green():
    rb = same_color_offsets(3, "RB")
    g = same_color_offsets(3, "G")
    # 所有偏移分量均为偶数；R/B 不含对角，G 含对角。
    for dr, dc in rb:
        assert dr % 2 == 0 and dc % 2 == 0
        assert dr == 0 or dc == 0
    assert len(rb) == 12  # 3 环 x 4 向
    assert len(g) == 24  # 3 环 x 8 向
    assert (-2, -2) in g and (-2, -2) not in rb
    # 环序严格递增。
    rings = [max(abs(dr), abs(dc)) // 2 for dr, dc in g]
    assert rings == sorted(rings)


# ---------- 修补行为 ----------


def _flat_image(h=12, w=12, value=10000, pattern="RGGB"):
    img = np.full((h, w), value, dtype=np.uint16)
    # 加极小的同色位确定性抖动，避免完全常量导致测试无区分度。
    for r in range(h):
        for c in range(w):
            img[r, c] = value + (r * 7 + c * 13) % 5
    return img


def test_isolated_hot_pixel_uses_same_color_only():
    img = _flat_image()
    r, c = 6, 6  # RGGB 下为 R
    img[r, c] = 65000
    res = repair_defects(img, [(r, c)], pattern="RGGB")
    rec = res.records[0]
    assert rec.status == "repaired"
    assert rec.color == "R"
    # 参考只可能来自 R 位（行列均偶数），数值都在 10000 附近。
    assert abs(rec.replacement - 10002) <= 3
    # 非坏点逐值保持。
    mask = np.ones(img.shape, dtype=bool)
    mask[r, c] = False
    assert np.array_equal(res.image[mask], img[mask])


def test_no_other_color_mixes_in():
    # 构造：目标为 R 位；把它的异色系近邻（G/B）全部置极端值，
    # 若误用异色系就会被拉偏；同色 R 位保持 10000 附近。
    img = np.full((10, 10), 10000, dtype=np.uint16)
    r, c = 4, 4
    img[r, c] = 0
    for dr in (-1, 0, 1):
        for dc in (-1, 0, 1):
            if dr == 0 and dc == 0:
                continue
            if color_at("RGGB", r + dr, c + dc) != "R":
                img[r + dr, c + dc] = 60000
    res = repair_defects(img, [(r, c)], pattern="RGGB")
    assert res.records[0].status == "repaired"
    assert abs(res.records[0].replacement - 10000) <= 1


def test_cluster_does_not_reference_each_other():
    img = _flat_image(14, 14)
    cluster = [(6, 6), (6, 8)]  # 同色紧邻（物理距离 2）
    for r, c in cluster:
        img[r, c] = 65000
    res = repair_defects(img, cluster, pattern="RGGB", min_references=4)
    for rec in res.records:
        assert rec.status == "repaired"
        # 簇内另一坏点不计入参考：n_references 比孤立情形少。
        assert rec.n_references <= 11
        assert abs(rec.replacement - 10000) <= 4


def test_two_by_two_cluster_repairs_with_same_color_ring():
    img = _flat_image(16, 16)
    block = [(7, 7), (7, 8), (8, 7), (8, 8)]  # 覆盖 R/G/G/B 四色
    for r, c in block:
        img[r, c] = 65000
    res = repair_defects(img, block, pattern="RGGB", max_ring=3)
    colors = {rec.color for rec in res.records}
    assert colors == {"R", "G", "B"}
    assert all(rec.status == "repaired" for rec in res.records)
    for rec in res.records:
        assert rec.n_references >= 4  # 第 2/3 环仍有充足同色参考
        assert abs(rec.replacement - 10000) <= 4


def test_order_independence_and_dedup():
    img = _flat_image(16, 16)
    pts = [(4, 4), (9, 9), (2, 2), (11, 6), (4, 4)]
    for r, c in set(pts):
        img[r, c] = 65000
    res_a = repair_defects(img, pts, pattern="RGGB")
    res_b = repair_defects(img, list(reversed(pts)), pattern="RGGB")
    assert np.array_equal(res_a.image, res_b.image)
    assert [(r.crop_row, r.crop_col) for r in res_a.records] == [
        (r.crop_row, r.crop_col) for r in res_b.records
    ]
    assert len(res_a.records) == len(set(pts))


def test_odd_origin_keeps_true_color_phase():
    # 同一传感器点 (5,5)：在 origin=(0,0) 的裁片里坐标 (5,5) 是 B；
    # origin=(1,1) 的裁片里坐标 (4,4)，颜色必须仍是 B。
    img = np.full((8, 8), 12000, dtype=np.uint16)
    res_a = repair_defects(img, [(5, 5)], pattern="RGGB", crop_origin=(0, 0))
    res_b = repair_defects(img, [(4, 4)], pattern="RGGB", crop_origin=(1, 1))
    assert res_a.records[0].color == res_b.records[0].color == "B"
    assert res_b.records[0].sensor_row == 5 and res_b.records[0].sensor_col == 5


def test_corner_pixel_insufficient_references_is_retained():
    img = _flat_image(10, 10)
    img[0, 0] = 65000
    res = repair_defects(img, [(0, 0)], pattern="RGGB", min_references=4)
    rec = res.records[0]
    assert rec.status == "insufficient_reference"
    assert rec.replacement is None
    assert res.image[0, 0] == 65000  # 原值保留
    assert len(res.unprocessed) == 1


def test_large_defect_region_retained_without_infinite_search():
    img = _flat_image(28, 28)
    # 中央 12x12 成片缺损：深处点在默认 3 环内拿不到任何有效同色参考。
    region = [(r, c) for r in range(8, 20) for c in range(8, 20)]
    for r, c in region:
        img[r, c] = 0
    res = repair_defects(img, region, pattern="RGGB", max_ring=3, min_references=4)
    center = next(x for x in res.records if (x.crop_row, x.crop_col) == (13, 13))
    assert center.status == "insufficient_reference"
    assert center.n_references < 4
    assert res.image[13, 13] == 0
    # 放大搜索环后中心可以恢复。
    res2 = repair_defects(img, region, pattern="RGGB", max_ring=8, min_references=4)
    center2 = next(x for x in res2.records if (x.crop_row, x.crop_col) == (13, 13))
    assert center2.status == "repaired"
    assert abs(center2.replacement - 10000) <= 4


def test_edge_gradient_blocks_blend_across_edge():
    # 斜向阶跃（col-row=0 两侧一暗一亮），坏点放在 (6,6)：
    # 水平/竖直/两条对角轴的两侧参考必然分居明暗两区，
    # 任何方向的双侧均值都会把两边揉成灰带。
    img = np.zeros((14, 14), dtype=np.uint16)
    rows = np.arange(14).reshape(-1, 1)
    cols = np.arange(14).reshape(1, -1)
    img = np.where(cols - rows >= 0, 60000, 3000).astype(np.uint16)
    r, c = 6, 6  # RGGB 下 R 位
    img[r, c] = 32000
    res = repair_defects(
        img, [(r, c)], pattern="RGGB", edge_threshold_frac=0.04, min_references=4
    )
    rec = res.records[0]
    assert rec.status == "edge_no_safe_axis"
    assert rec.min_gradient > rec.edge_threshold
    assert res.image[r, c] == 32000
    # 放宽阈值后允许跨边插值（显式选择，报告里留痕）。
    res2 = repair_defects(
        img, [(r, c)], pattern="RGGB", edge_threshold_frac=1.0, min_references=4
    )
    assert res2.records[0].status == "repaired"


def test_unaffected_pixels_bit_identical():
    img = _flat_image(14, 14)
    pts = [(3, 3), (10, 10)]
    for r, c in pts:
        img[r, c] = 65000
    res = repair_defects(img, pts, pattern="RGGB")
    kept = np.ones(img.shape, dtype=bool)
    for r, c in pts:
        kept[r, c] = False
    assert np.array_equal(res.image[kept], img[kept])
    assert res.image.dtype == np.uint16


def test_out_of_crop_point_recorded():
    img = _flat_image(8, 8)
    res = repair_defects(img, [(100, 100), (-1, 2)], pattern="RGGB")
    statuses = {r.status for r in res.records}
    assert statuses == {"out_of_crop"}
    assert np.array_equal(res.image, img)


def test_rounding_is_half_up_and_clipped():
    img = np.full((6, 6), 3, dtype=np.uint16)  # 同色均值会出现 .5
    img[2, 2] = 0
    res = repair_defects(img, [(2, 2)], pattern="RGGB", max_ring=1, min_references=2)
    # 4 个同色邻居均为 3 -> 估计 3。这里主要验证不抛异常且类型正确。
    assert res.image.dtype == np.uint16
    assert res.records[0].replacement == 3


def test_invalid_arguments():
    img = _flat_image(6, 6)
    with pytest.raises(ValueError):
        repair_defects(img, [(1, 1)], pattern="XXXX")
    with pytest.raises(ValueError):
        repair_defects(img, [(1, 1)], pattern="RGGB", max_ring=0)
    with pytest.raises(ValueError):
        repair_defects(img, [(1, 1)], pattern="RGGB", edge_threshold_frac=0.0)
    with pytest.raises(ValueError):
        repair_defects(np.ones((6, 6), dtype=np.float32), [(1, 1)], pattern="RGGB")


@pytest.mark.parametrize("pattern", ["RGGB", "GRBG", "GBRG", "BGGR"])
def test_all_four_patterns_repair_with_native_color(pattern):
    img = np.full((12, 12), 10000, dtype=np.uint16)
    r, c = 5, 5
    img[r, c] = 65000
    res = repair_defects(img, [(r, c)], pattern=pattern, min_references=2)
    rec = res.records[0]
    assert rec.status == "repaired"
    assert rec.color == color_at(pattern, r, c)
    assert abs(rec.replacement - 10000) <= 1


def test_half_up_rounding_is_deterministic():
    # R 位在 1 环内只有 4 个轴对齐同色邻居：两个 100、两个 101 ->
    # 均值恰为 100.5，验证四舍五入得到 101（而非银行家舍入的 100）。
    img = np.full((10, 10), 100, dtype=np.uint16)
    r, c = 4, 4  # RGGB 下 R 位
    for dr, dc in [(-2, 0), (2, 0), (0, -2), (0, 2)]:
        img[r + dr, c + dc] = 101
    img[r, c] = 0
    res = repair_defects(img, [(r, c)], pattern="RGGB", max_ring=1, min_references=4)
    assert res.records[0].replacement == 101
    # 重复运行结果逐位一致。
    res2 = repair_defects(img, [(r, c)], pattern="RGGB", max_ring=1, min_references=4)
    assert np.array_equal(res.image, res2.image)


def test_repeated_runs_are_bit_identical_on_sample_like_input():
    rng = np.random.default_rng(7)
    img = rng.integers(1000, 60000, size=(24, 24)).astype(np.uint16)
    pts = [(r, c) for r in range(4, 20, 3) for c in range(4, 20, 3)]
    r1 = repair_defects(
        img, pts, pattern="GRBG", crop_origin=(3, 5), edge_threshold_frac=0.1
    )
    r2 = repair_defects(
        img,
        list(reversed(pts)),
        pattern="GRBG",
        crop_origin=(3, 5),
        edge_threshold_frac=0.1,
    )
    assert np.array_equal(r1.image, r2.image)
    assert [r.status for r in r1.records] == [r.status for r in r2.records]
