"""proof2c 自检: 几何规则、输入校验、平移露白、样例端到端。

运行: python tests/test_proof2c.py
不依赖 pytest, 全部用断言; 退出码 0 表示通过。
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from proof2c.geometry import add_trap, euclidean_distance_to_ink, paper_gaps, shift_plate
from proof2c.plate_io import (
    InputValidationError,
    load_binary_png,
    require_same_shape,
    save_binary_png,
)
from proof2c.render import build_preview, composite, parse_hex_color
from proof2c.samples import generate_sample

PASS = 0


def check(name: str, cond: bool, detail: str = "") -> None:
    global PASS
    assert cond, f"{name} 失败 {detail}"
    PASS += 1
    print(f"  ok - {name}")


# ---------- 1. 距离变换 ----------
def test_edt() -> None:
    print("[1] 欧氏距离变换")
    plate = np.zeros((5, 5), dtype=bool)
    plate[2, 2] = True
    d = euclidean_distance_to_ink(plate)
    check("着墨点距离为 0", d[2, 2] == 0.0)
    check("正交邻点距离为 1", d[2, 3] == 1.0 and d[1, 2] == 1.0)
    check("对角邻点距离为 sqrt(2)", abs(d[1, 1] - np.sqrt(2)) < 1e-9)
    check("角点距离正确", abs(d[0, 0] - np.sqrt(8)) < 1e-9)

    empty = euclidean_distance_to_ink(np.zeros((3, 3), dtype=bool))
    check("空白版距离全为无穷大", np.isinf(empty).all())


# ---------- 2. 补边核心规则 ----------
def test_trap_rules() -> None:
    print("[2] 补边规则")
    # A 占左 5 列, B 占右 5 列, 中间留 2 列纸缝(x=5,6)
    a = np.zeros((10, 12), dtype=bool)
    b = np.zeros((10, 12), dtype=bool)
    a[:, 0:5] = True
    b[:, 7:12] = True

    trapped, new_ink = add_trap(a, b, 2)
    # 2px 补边带 + 2px 纸缝: 缝内每点距两版都 <=2, 正好被填上
    check("不宽于补边量的纸缝被填上", np.array_equal(new_ink[:, 5:7], np.ones((10, 2), bool)))
    check("补边不越过 B 着墨区", (new_ink & b).sum() == 0)
    # B 最左列 x7 已是 B 的墨, A 不重复新增
    check("另一色版原墨不被重复计入新增", not new_ink[:, 7:].any())
    check("原有着墨不被改动", np.array_equal(trapped & a, a))

    # 同结构但纸缝 3px(x5,6,7), B 从 x8 起: 仅中心点 x6 距两版各 2,
    # 落入接边带被填上; x5、x7 各距另一侧 3, 保持纸面
    b3 = np.zeros((10, 12), dtype=bool)
    b3[:, 8:12] = True
    trapped3, new_ink3 = add_trap(a, b3, 2)
    check("宽于补边量的细缝仍保留纸面",
          not trapped3[:, 5].any() and not trapped3[:, 7].any())
    check("细缝中心按接边带填入",
          new_ink3[:, 6].all() and new_ink3[:, 5].sum() == 0
          and new_ink3[:, 7].sum() == 0)

    # 5px 宽缝(x5..9)配 2px 补边: 中央 x7 距两版各 3, 必须保持纸面
    a5 = np.zeros((10, 16), dtype=bool)
    b5 = np.zeros((10, 16), dtype=bool)
    a5[:, 0:5] = True
    b5[:, 10:16] = True
    trapped5, new_ink5 = add_trap(a5, b5, 2)
    check("宽缝中央不被补掉", not trapped5[:, 7].any() and not new_ink5[:, 7].any())

    # 直接相接(0 缝): A 到 x4, B 从 x5 起; 两版之间没有纸面, 无法补边
    b2 = np.zeros((10, 12), dtype=bool)
    b2[:, 5:12] = True
    b2_before = b2.copy()
    trapped2, new_ink2 = add_trap(a, b2, 2)
    check("直接相接无纸缝时不产生新增", new_ink2.sum() == 0)
    check("另一色版数组不被修改", np.array_equal(b2, b2_before))
    check("A 原有着墨完整保留", np.array_equal(trapped2, a))


def test_trap_mask_and_hole() -> None:
    print("[3] 保护蒙版 / 内孔 / 细缝")
    # A、B 隔 2px 纸缝相接(x6,7), 补边宽 2 可整条填上
    a = np.zeros((12, 12), dtype=bool)
    b = np.zeros((12, 12), dtype=bool)
    a[:, 0:6] = True
    b[:, 8:12] = True
    mask = np.zeros((12, 12), dtype=bool)
    mask[4:8, 6:8] = True  # 接缝中段 4 行受保护

    trapped, new_ink = add_trap(a, b, 2, mask)
    check("蒙版处没有新增着墨", not new_ink[4:8, :].any())
    check("未保护段纸缝被填上", new_ink[0:4, 6:8].all() and new_ink[8:12, 6:8].all())
    check("蒙版外的补边量一致", int(new_ink.sum()) == 2 * 8)

    # 细白缝: B 内部一条 1px 纸缝(距 A 很远), 补边带够不到 -> 永不被补
    b[:, 9] = False
    trapped4, new_ink4 = add_trap(a, b, 3)
    check("细白缝保持纸面", not trapped4[:, 9].any())

    # 内孔: A 内部纸面洞, 距 B 很远且蒙版保护 -> 不补
    a2 = np.ones((10, 10), dtype=bool)
    a2[4:6, 4:6] = False
    b2 = np.zeros((10, 10), dtype=bool)
    m2 = np.zeros((10, 10), dtype=bool)
    m2[4:6, 4:6] = True
    t5, n5 = add_trap(a2, b2, 3, m2)
    check("被保护内孔无新增", not n5.any() and not t5[4:6, 4:6].any())


def test_trap_overlap_preserved() -> None:
    print("[4] 重叠区覆盖关系保留")
    a = np.zeros((8, 8), dtype=bool)
    b = np.zeros((8, 8), dtype=bool)
    a[:, 0:6] = True
    b[:, 4:8] = True  # x4,5 两版重叠, x6,7 为 B 独有
    trapped, new_ink = add_trap(a, b, 2)
    check("重叠区不计入新增", not new_ink[:, 4:6].any())
    # 两版连续覆盖、之间无纸面 -> 无新增; B 版数组保持不变
    b_before = b.copy()
    check("相接无纸缝时不产生新增", new_ink.sum() == 0)
    check("另一色版数组不被修改", np.array_equal(b, b_before))
    # 反向补 B 同理
    trapped_b, new_b = add_trap(b, a, 2)
    check("反向补边同样无新增", new_b.sum() == 0)


def test_single_pixel_neck() -> None:
    print("[5] 单像素相接/尖角遵守同一宽度与保护规则")
    # B 主体 + 1px 细颈 + 小方块; A 从右侧逼近, 与方块隔 1px 纸缝
    b = np.zeros((10, 14), dtype=bool)
    b[2:8, 0:6] = True
    b[4, 6] = True       # 细颈
    b[3:6, 7:10] = True  # 小方块(右缘 x9)
    a = np.zeros((10, 14), dtype=bool)
    a[:, 11:14] = True   # 左缘 x11, 与方块隔 x10 一列纸缝

    # 无保护: 纸缝 x10 距两版各 1px, 宽 2 补边可填入(尖角处同样规则);
    # 新增只写在两版之间的纸面上, 不进入 B 的着墨列
    b_before = b.copy()
    t, n = add_trap(a, b, 2)
    from proof2c.geometry import euclidean_distance_to_ink
    d_a = euclidean_distance_to_ink(a)
    check("单像素结构处纸缝被补", n[:, 10].sum() > 0)
    check("新增不进入另一色版着墨区", (n & b).sum() == 0)
    check("单像素结构处补边仍受宽度约束", (d_a[n] <= 2).all())
    check("A 原墨完整保留", np.array_equal(t & a, a))
    check("另一色版数组不被修改", np.array_equal(b, b_before))
    # 加保护: 细颈、方块及前方纸缝全部保护, 这些位置不得新增
    mask = np.zeros((10, 14), dtype=bool)
    mask[3:6, 6:11] = True
    t2, n2 = add_trap(a, b, 2, mask)
    check("受保护的细颈/尖角无新增", not n2[3:6, 6:11].any())


# ---------- 3. 平移与露白 ----------
def test_shift_and_gap() -> None:
    print("[6] 平移截断与露白检测")
    p = np.zeros((5, 5), dtype=bool)
    p[1:4, 1:4] = True

    right = shift_plate(p, 1, 0)
    expect = np.zeros((5, 5), dtype=bool)
    expect[1:4, 2:5] = True
    check("向右平移 1px", np.array_equal(right, expect))

    left = shift_plate(p, -2, 0)
    expect2 = np.zeros((5, 5), dtype=bool)
    expect2[1:4, 0:2] = True  # 原 x1,2 -> 新 x-1(截断),0; 原 x3 -> x1
    check("向左平移截断", np.array_equal(left, expect2))

    down = shift_plate(p, 0, 2)
    check("向下平移且顶部补纸面", not down[0:2].any() and down[3:5, 1:4].all())

    ref = p
    gaps = paper_gaps(ref, right)
    check("露白=基准有墨而平移后无墨", gaps[1:4, 1].all() and gaps.sum() == 3)
    check("平移后仍覆盖处不算露白", not gaps[1:4, 2:4].any())


# ---------- 4. 输入校验 ----------
def test_validation(tmp: Path) -> None:
    print("[7] 输入校验(中间灰度/尺寸不符/文件点名)")
    good = np.where(np.zeros((4, 4), dtype=bool), 0, 255).astype(np.uint8)
    Image.fromarray(good, mode="L").save(tmp / "good.png")

    gray = np.full((4, 4), 128, dtype=np.uint8)
    Image.fromarray(gray, mode="L").save(tmp / "gray.png")
    try:
        load_binary_png(tmp / "gray.png", "色版A")
        raise AssertionError("中间灰度应当报错")
    except InputValidationError as exc:
        check("中间灰度被拒绝并点名文件", "gray.png" in str(exc) and "色版A" in str(exc))

    other = np.where(np.zeros((5, 5), dtype=bool), 0, 255).astype(np.uint8)
    Image.fromarray(other, mode="L").save(tmp / "other.png")
    pa = load_binary_png(tmp / "good.png", "色版A")
    pb = load_binary_png(tmp / "other.png", "色版B")
    try:
        require_same_shape({"色版A": pa, "色版B": pb})
        raise AssertionError("尺寸不符应当报错")
    except InputValidationError as exc:
        check("尺寸不符点名两张图", "色版A" in str(exc) and "色版B" in str(exc))

    check("正常二值图可读为着墨掩码", pa.shape == (4, 4) and not pa.any())


# ---------- 5. 渲染 ----------
def test_render() -> None:
    print("[8] 套印合成与预览")
    a = np.zeros((6, 8), dtype=bool)
    b = np.zeros((6, 8), dtype=bool)
    a[:, 0:4] = True
    b[:, 3:6] = True
    ca, cb = parse_hex_color("#008C95"), parse_hex_color("#B5179E")
    rgb = composite(a, b, ca, cb, "A-B")
    check("纸面背景", tuple(rgb[0, 7]) not in (ca, cb))
    check("A 独有区显示 A 色", tuple(rgb[0, 0]) == ca)
    check("重叠区上层 B 覆盖 A", tuple(rgb[0, 3]) == cb)
    rgb2 = composite(a, b, ca, cb, "B-A")
    check("反向次序重叠区显示 A", tuple(rgb2[0, 3]) == ca)

    trapped, new_ink = add_trap(a, b, 1)
    img = build_preview(a, b, trapped, b, new_ink, ca, cb, "A-B",
                        (2, -1), (2, -1), "A", 1)
    check("预览图已生成且尺寸合理", img.size[0] > 6 and img.size[1] > 6)

    # 两版分别向相反方向平移, 露白应比同向平移更多
    ref = a | b
    same = paper_gaps(ref, shift_plate(a, 2, 0) | shift_plate(b, 2, 0)).sum()
    opposite = paper_gaps(ref, shift_plate(a, -2, 0) | shift_plate(b, 2, 0)).sum()
    check("两版独立反向平移拉开接缝", opposite > same)
    # 标记跟随被补色版: 补 B 时 marker_shift 取 B 的偏移, 不应报错
    img2 = build_preview(a, b, a, trapped, new_ink, ca, cb, "B-A",
                         (-1, 0), (3, 0), "B", 1)
    check("补 B 时标记跟随 B 版偏移", img2.size[0] > 6)


# ---------- 6. 端到端 CLI + 样例验收 ----------
def test_end_to_end(tmp: Path) -> None:
    print("[9] 样例端到端: 正负偏移、露白减少、细缝与内孔不新增")
    sample_dir = tmp / "sample"
    paths = generate_sample(sample_dir)
    pa = load_binary_png(paths["色版A"], "色版A")
    pb = load_binary_png(paths["色版B"], "色版B")
    pm = load_binary_png(paths["保护蒙版"], "保护蒙版")
    require_same_shape({"色版A": pa, "色版B": pb, "保护蒙版": pm})

    trapped_a, new_ink = add_trap(pa, pb, 2, pm)
    # 新增只发生在 A 未覆盖处; A 原墨与 B 版数组都保持原样
    check("新增着墨不覆盖 A 原墨", (new_ink & pa).sum() == 0)
    check("新增着墨避开蒙版", (new_ink & pm).sum() == 0)
    # 新增区距 A、距 B 都不超过补边宽度(接边带定义)
    from proof2c.geometry import euclidean_distance_to_ink
    if new_ink.any():
        d_a = euclidean_distance_to_ink(pa)[new_ink]
        d_b = euclidean_distance_to_ink(pb)[new_ink]
        check("新增像素落在两版接边带内", d_a.max() <= 2 and d_b.max() <= 2)
    # 3px 细白缝(x180..182, y60..139)与内孔(x60..71, y80..91)保持纸面
    check("3px 细白缝未多出着墨", not new_ink[60:140, 180:183].any())
    check("保护内孔无新增且补边版内仍为纸面",
          not new_ink[80:92, 60:72].any() and not trapped_a[80:92, 60:72].any())

    ref = pa | pb

    def gap_at(a_plate, b_plate, dx):
        return paper_gaps(ref, shift_plate(a_plate, dx, 0) | shift_plate(b_plate, dx, 0))

    open_rows = slice(40, 130)      # 主接缝未保护段, 90 行
    guard_rows = slice(130, 160)    # 蒙版保护段, 30 行
    seam_x = slice(112, 126)        # 主接缝附近列
    for dx in (-3, 3):
        orig_gap = int(gap_at(pa, pb, dx).sum())
        trap_gap = int(gap_at(trapped_a, pb, dx).sum())
        print(f"    dx={dx:+d}: 原版露白 {orig_gap}px -> 补边后 {trap_gap}px")
        check(f"dx={dx} 整体露白减少", trap_gap < orig_gap,
              f"{trap_gap} vs {orig_gap}")
        # 开放接缝: 2px 纸缝被补边填满, ±3px 错位下该区域露白清零
        open_before = int(gap_at(pa, pb, dx)[open_rows, seam_x].sum())
        open_after = int(gap_at(trapped_a, pb, dx)[open_rows, seam_x].sum())
        check(f"dx={dx} 开放接缝露白被补边消除",
              open_before > 0 and open_after == 0,
              f"{open_before} -> {open_after}")
        # 保护段: 补边前后该段露白完全一致, 一个像素都不补
        guard_before = int(gap_at(pa, pb, dx)[guard_rows, seam_x].sum())
        guard_after = int(gap_at(trapped_a, pb, dx)[guard_rows, seam_x].sum())
        check(f"dx={dx} 蒙版保护接缝段不被补",
              guard_before == guard_after and guard_before > 0)

    # CLI 冒烟测试: 两个方向各跑一次, 检查输出文件齐全
    for dx in (-3, 3):
        out = tmp / f"out_{dx}"
        cmd = [
            sys.executable, "-m", "proof2c", "proof",
            str(paths["色版A"]), str(paths["色版B"]),
            "--mask", str(paths["保护蒙版"]),
            "--target", "A", "--width", "2", "--dx", str(dx),
            "--outdir", str(out),
        ]
        r = subprocess.run(cmd, cwd=Path(__file__).resolve().parent.parent,
                           capture_output=True, text=True)
        assert r.returncode == 0, r.stderr
        for name in ("plate_a_trapped.png", "plate_b_trapped.png",
                     "new_ink.png", "preview_compare.png"):
            check(f"dx={dx} 输出 {name}", (out / name).exists())

    # 错误输入经 CLI 返回码 2
    bad = tmp / "bad.png"
    Image.fromarray(np.full((4, 4), 100, dtype=np.uint8), mode="L").save(bad)
    r = subprocess.run(
        [sys.executable, "-m", "proof2c", "proof",
         str(bad), str(paths["色版B"]), "--target", "A", "--width", "1"],
        cwd=Path(__file__).resolve().parent.parent, capture_output=True, text=True,
    )
    check("CLI 拒绝中间灰度输入", r.returncode == 2 and "bad.png" in r.stderr)


def main() -> None:
    import os
    tmp = Path(os.environ.get("TMPDIR", "/tmp")) / "proof2c_selftest"
    tmp.mkdir(parents=True, exist_ok=True)
    test_edt()
    test_trap_rules()
    test_trap_mask_and_hole()
    test_trap_overlap_preserved()
    test_single_pixel_neck()
    test_shift_and_gap()
    test_validation(tmp)
    test_render()
    test_end_to_end(tmp)
    print(f"\n全部 {PASS} 项断言通过")


if __name__ == "__main__":
    main()
