"""lutproof 内置核对套件（也可 `python -m lutproof.selftest`）。

覆盖任务要求 5 的全部硬性核对点：

* 恒等表对 16 位 RGBA 输入端到端逐码值一致（CLI + PNG 落盘 + 回读）；
* 格点 / 格边 / 最外层采样一致，越界三种处理与数量统计；
* 两张表串接、顺序可调、float64 中途精度、交换后结果不同（非对易）；
* 串接实例与表边缘实例的数值和透明度（含完全透明像素不污染预览）；
* 可重建边界色卡的 manifest 逐色块中心码值核对；
* CLI 子命令冒烟与比较图产物有效性。

退出码 0 表示全部通过。
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

from . import DEFAULT_OOR_MODE
from .compare import build_comparison_sheet
from .draw import composite_panel
from .colorconv import norm_to_code
from .fixtures import (
    BUNDLED_LUTS,
    boundary_card,
    build_product,
    build_still_16,
    build_rb_swap,
    build_warm_bias,
    build_warm_tint,
    warm_bias_map,
    write_assets,
)
from .interp import apply_lut_rgb, chain_apply, sample_pixel
from .lut import LUT3D, identity_lut, load_lut, parse_cube_text
from .pipeline import process_image
from .pngcodec import (
    COLOR_TYPE_RGBA,
    PNGImage,
    decode_png,
    encode_png,
    read_png,
    write_png,
)

REPO_ROOT = Path(__file__).resolve().parent.parent


class Recorder:
    def __init__(self) -> None:
        self.passed = 0
        self.failed = 0
        self.failures: List[Tuple[str, str]] = []

    def section(self, title: str) -> None:
        print(f"\n{'='*72}\n{title}\n{'='*72}")

    def check(self, name: str, cond: bool, detail: str = "") -> bool:
        if cond:
            self.passed += 1
            print(f"  PASS  {name}")
        else:
            self.failed += 1
            self.failures.append((name, detail))
            print(f"  FAIL  {name}  {detail}")
        return bool(cond)


def _run_cli(args: Sequence[str], cwd: Path, env_extra: Optional[Dict[str, str]] = None
             ) -> subprocess.CompletedProcess:
    env = dict(os.environ)
    env["PYTHONPATH"] = str(REPO_ROOT) + os.pathsep + env.get("PYTHONPATH", "")
    if env_extra:
        env.update(env_extra)
    return subprocess.run(
        [sys.executable, "-m", "lutproof.cli", *args],
        cwd=str(cwd), env=env, capture_output=True, text=True, timeout=300,
    )


def _write_curated_16_rgba(path: Path) -> PNGImage:
    """9x2 16 位 RGBA 核对图：覆盖 0/1/边界码/全量程与多种 alpha，含 alpha=0 杂色 RGB。"""
    w, h = 9, 2
    rows: List[List[Tuple[int, int, int, int]]] = [
        [
            (65535, 0, 65535, 0),      # 完全透明 + 杂色 RGB（不得影响任何东西）
            (1, 2, 3, 1),
            (255, 256, 257, 128),
            (32767, 32768, 32769, 30000),
            (65534, 65535, 65533, 65535),
            (1000, 2000, 3000, 65535),
            (4096, 16384, 32768, 257),
            (65535, 65535, 65535, 0),  # 完全透明白
            (12345, 54321, 23456, 43210),
        ],
        [
            ((i * 733 + 17) % 65536,
             (i * 1009 + 5) % 65536,
             (i * 2003 + 99) % 65536,
             (i * 8191) % 65535)
            for i in range(9)
        ],
    ]
    pixels: List[int] = []
    for row in rows:
        for r, g, b, a in row:
            pixels.extend((r, g, b, a))
    img = PNGImage(width=w, height=h, bit_depth=16, color_type=COLOR_TYPE_RGBA,
                   pixels=pixels, source=str(path))
    write_png(path, w, h, 16, COLOR_TYPE_RGBA, pixels)
    return img


def run_selftest(keep_dir: Optional[str] = None) -> int:
    rec = Recorder()
    if keep_dir:
        work = Path(keep_dir)
        work.mkdir(parents=True, exist_ok=True)
        cleanup = False
    else:
        work = Path(tempfile.mkdtemp(prefix="lutproof-selftest-"))
        cleanup = True
    print(f"lutproof selftest  (Python {sys.version.split()[0]}, 工作目录 {work})")

    try:
        # ------------------------------------------------------------------
        rec.section("0. 生成内置资产（与 CLI assets 同一工厂）")
        assets = write_assets(work / "assets")
        rec.check("写出 4 张内置 LUT", sum(1 for k in assets if k.startswith("lut:")) == 4)
        rec.check("写出 8/16 位边界色卡 + manifest",
                  all((work / "assets/cards" / f"boundary-card-{d}.png").exists()
                      and (work / "assets/cards" / f"boundary-card-{d}.manifest.json").exists()
                      for d in (8, 16)))
        rec.check("写出 16 位静帧与 8/16 位透明产品图",
                  all((work / "assets/samples" / n).exists() for n in
                      ("still-gradient-16.png", "product-transparent-8.png",
                       "product-transparent-16.png")))

        # ------------------------------------------------------------------
        rec.section("1. PNG 编解码：8/16 位 RGB/RGBA 逐码值往返")
        for depth, ctype, name in ((8, 2, "rgb8"), (16, 2, "rgb16"),
                                   (8, 6, "rgba8"), (16, 6, "rgba16")):
            ch = 3 if ctype == 2 else 4
            w, h = 5, 3
            maxc = 255 if depth == 8 else 65535
            pix = [(i * 977 + 13) % (maxc + 1) for i in range(w * h * ch)]
            blob = encode_png(w, h, depth, ctype, pix)
            back = decode_png(blob)
            rec.check(f"{name} 往返码值完全一致", back.pixels == pix,
                       f"len {len(back.pixels)} vs {len(pix)}")
            rec.check(f"{name} 位深/颜色类型正确",
                      back.bit_depth == depth and back.color_type == ctype)
        # 用系统 sips 做一次外部有效性交叉校验（macOS 自带；不存在则跳过）
        sips = shutil.which("sips")
        if sips:
            p8 = work / "assets/cards/boundary-card-8.png"
            proc = subprocess.run([sips, "-g", "pixelWidth", "-g", "pixelHeight",
                                   "-g", "bitsPerSample", str(p8)],
                                  capture_output=True, text=True)
            rec.check("sips 可解码我们写出的 8 位色卡",
                      proc.returncode == 0 and "pixelWidth: 760" in proc.stdout,
                      proc.stderr.strip()[:200])
            p16 = work / "assets/samples/still-gradient-16.png"
            proc16 = subprocess.run([sips, "-g", "pixelWidth", "-g", "bitsPerSample",
                                     str(p16)], capture_output=True, text=True)
            rec.check("sips 可解码我们写出的 16 位静帧",
                      proc16.returncode == 0 and "bitsPerSample: 16" in proc16.stdout,
                      proc16.stderr.strip()[:200])
        else:
            print("  SKIP  sips 不可用，跳过外部 PNG 校验")

        # ------------------------------------------------------------------
        rec.section("2. .cube 解析：格数、R 最快顺序、DOMAIN 输入范围")
        ident_path = work / "assets/luts/identity.cube"
        lut = load_lut(ident_path)
        rec.check("identity.cube 解析为 33³", lut.size == 33 and len(lut.r) == 33 ** 3)
        nv = lut.node_output(ir=5, ig=7, ib=11)
        rec.check("R 最快排列：节点 (5,7,11) = (5/32,7/32,11/32)",
                  all(abs(a - b) < 1e-15 for a, b in zip(nv, (5 / 32, 7 / 32, 11 / 32))),
                  f"got {nv}")
        cube_text = (
            '# 测试表\nTITLE "domain-test"\nLUT_3D_SIZE 2\n'
            "DOMAIN_MIN 0.1 0.2 0.3\nDOMAIN_MAX 0.9 1.0 1.1\n"
            "0.1 0.2 0.3\n0.9 0.2 0.3\n0.1 1.0 0.3\n0.9 1.0 0.3\n"
            "0.1 0.2 1.1\n0.9 0.2 1.1\n0.1 1.0 1.1\n0.9 1.0 1.1\n"
        )
        dlut = parse_cube_text(cube_text)
        rec.check("DOMAIN_MIN/MAX 被解析",
                  dlut.domain_min == (0.1, 0.2, 0.3) and dlut.domain_max == (0.9, 1.0, 1.1))
        tr0 = sample_pixel(0.1, 0.2, 0.3, dlut)
        rec.check("域下限颜色精确落在 (0,0,0) 格点并读到首行数据",
                  tr0.coords[0].lower == 0 and tr0.coords[0].frac == 0.0
                  and all(abs(a - b) < 1e-12 for a, b in zip(tr0.value_out, (0.1, 0.2, 0.3))),
                  str(tr0.value_out))
        tr_hi = sample_pixel(0.9, 1.0, 1.1, dlut)
        rec.check("域上限颜色走最外层角点（lower=N-2, frac=1）",
                  all(c.lower == 0 and c.frac == 1.0 for c in tr_hi.coords)
                  and all(abs(a - b) < 1e-12 for a, b in zip(tr_hi.value_out, (0.9, 1.0, 1.1))),
                  str([(c.lower, c.frac) for c in tr_hi.coords]))

        # ------------------------------------------------------------------
        rec.section("3. 任意颜色插值：恒等表精度 + 格点/格边/最外层一致")
        ident_mem = identity_lut(33)
        probe_colors = [0.0, 0.0039, 0.017, 0.123456789, 0.25, 0.37, 0.5,
                        0.6180339887, 0.75, 0.987654321, 1.0]
        max_err = 0.0
        for x in probe_colors:
            out = sample_pixel(x, x * 0.999 % 1.0, (x + 0.3) % 1.0, ident_mem).value_out
            max_err = max(max_err, abs(out[0] - x), abs(out[1] - (x * 0.999 % 1.0)),
                          abs(out[2] - ((x + 0.3) % 1.0)))
        rec.check("33³ 恒等表对任意颜色插值误差 < 1e-12", max_err < 1e-12, f"max_err={max_err}")

        def _identity_n6() -> LUT3D:
            return identity_lut(6)

        for builder, tol, label in (
            (_identity_n6, 1e-10, "identity N=6(/5 坐标)"),
            (build_warm_tint, 1e-9, "warm-tint-17 非线性表"),
            (build_rb_swap, 1e-12, "rb-swap-2 置换表"),
            (build_warm_bias, 1e-12, "warm-bias-2 仿射表"),
        ):
            lut = builder()
            bad = 0
            worst = 0.0
            for ib in range(lut.size):
                for ig in range(lut.size):
                    for ir in range(lut.size):
                        coord = lut.node_coord_norm(ir, ig, ib)
                        tr = sample_pixel(*coord, lut)
                        node = lut.node_output(ir, ig, ib)
                        err = max(abs(a - b) for a, b in zip(tr.value_out, node))
                        worst = max(worst, err)
                        if err > tol:
                            bad += 1
            rec.check(f"[{label}] 全部 {lut.size**3} 个格点采样 == 节点值 (tol={tol:g})",
                      bad == 0, f"mismatch={bad} worst={worst:.3g}")

        wb = build_warm_bias()
        em = sample_pixel(0.5, 0.0, 0.0, wb)
        exp = warm_bias_map(0.5, 0.0, 0.0)
        rec.check("格边中点 (0.5,0,0) 等价沿棱一维插值且符合仿射解析值",
                  all(abs(a - b) < 1e-12 for a, b in zip(em.value_out, exp)),
                  f"got {em.value_out} exp {exp}")
        sw = build_rb_swap()
        es = sample_pixel(0.3, 0.7, 0.1, sw)
        rec.check("R<->B 交换表任意点精确 (r,g,b)->(b,g,r)",
                  all(abs(a - b) < 1e-12 for a, b in zip(es.value_out, (0.1, 0.7, 0.3))),
                  str(es.value_out))
        e0 = sample_pixel(0.0, 0.0, 0.0, wb)
        e1 = sample_pixel(1.0, 1.0, 1.0, wb)
        rec.check("最外层 (0,0,0)/(1,1,1) 与角点一致",
                  all(abs(a - b) < 1e-12 for a, b in zip(e0.value_out, warm_bias_map(0, 0, 0)))
                  and all(abs(a - b) < 1e-12 for a, b in zip(e1.value_out, warm_bias_map(1, 1, 1))),
                  f"0={e0.value_out} 1={e1.value_out}")

        # ------------------------------------------------------------------
        rec.section("4. 越界处理：统计数量 + clamp/mirror/repeat 落点")
        id2 = identity_lut(2)  # N=2 时格坐标就是恒等映射，便于手算
        rgb = [
            0.5, 0.5, 0.5,   # p0 域内
            1.2, 0.5, 0.5,    # p1 R 高越界
            0.5, -0.2, 0.5,   # p2 G 低越界
            -0.1, -0.1, 1.3,  # p3 三通道越界
        ]
        out_c, st_c = apply_lut_rgb(rgb, id2, "clamp")
        oor = st_c["oor"]
        rec.check("clamp：越界像素=3、通道次数=5",
                  st_c["oor_pixels"] == 3 and st_c["oor_channel_hits"] == 5,
                  f"stats={st_c['oor_pixels']},{st_c['oor_channel_hits']}")
        rec.check("越界分通道统计 R低1/高1 G低2 B高1",
                  oor["R"] == {"low": 1, "high": 1}
                  and oor["G"] == {"low": 2, "high": 0}
                  and oor["B"] == {"low": 0, "high": 1}, str(oor))
        rec.check("clamp 输出夹到最外层（p1 R=1，p3 各通道夹到 0/1）",
                  abs(out_c[3] - 1.0) < 1e-12
                  and abs(out_c[9] - 0.0) < 1e-12 and abs(out_c[10] - 0.0) < 1e-12
                  and abs(out_c[11] - 1.0) < 1e-12, str(out_c))
        out_m, _ = apply_lut_rgb(rgb, id2, "mirror")
        out_r, _ = apply_lut_rgb(rgb, id2, "repeat")
        # 通道布局：p1R=索引3(1.2)；p2G=索引7(-0.2)；p3R=索引9(-0.1)；p3B=索引11(1.3)
        rec.check("mirror：1.2->0.8、-0.2->0.2、-0.1->0.1、1.3->0.7（三角反射）",
                  abs(out_m[3] - 0.8) < 1e-12 and abs(out_m[7] - 0.2) < 1e-12
                  and abs(out_m[9] - 0.1) < 1e-12 and abs(out_m[11] - 0.7) < 1e-12,
                  str([out_m[i] for i in (3, 7, 9, 11)]))
        rec.check("repeat：1.2->0.2、-0.2->0.8、-0.1->0.9、1.3->0.3（按域宽周期）",
                  abs(out_r[3] - 0.2) < 1e-12 and abs(out_r[7] - 0.8) < 1e-12
                  and abs(out_r[9] - 0.9) < 1e-12 and abs(out_r[11] - 0.3) < 1e-12,
                  str([out_r[i] for i in (3, 7, 9, 11)]))
        tr_oor = sample_pixel(1.05, -0.05, 0.5, wb, mode="clamp")
        tr_ref = sample_pixel(1.0, 0.0, 0.5, wb, mode="clamp")
        rec.check("探针轨迹标记越界侧且 clamp 与边界采样相同",
                  tr_oor.oor_pixel and tr_oor.coords[0].oor_side == "high"
                  and tr_oor.coords[1].oor_side == "low"
                  and all(abs(a - b) < 1e-12 for a, b in
                          zip(tr_oor.value_out, tr_ref.value_out)))

        # 单像素调用与大图内同像素结果一致（无邻居依赖）
        single, _ = apply_lut_rgb([0.37, 0.62, 0.81], wb)
        full, _ = apply_lut_rgb([0.1, 0.2, 0.3, 0.37, 0.62, 0.81, 0.9, 0.8, 0.7], wb)
        rec.check("逐像素处理：单像素结果与批量图中同坐标像素一致（不影响邻居）",
                  all(abs(a - b) < 1e-15 for a, b in zip(single, full[3:6])))

        # ------------------------------------------------------------------
        rec.section("5. 串接两张表：顺序、float 精度、交换后可看出不同")
        points = [(0.0, 0.0, 0.0), (1.0, 1.0, 1.0), (0.25, 0.5, 0.75),
                  (0.1, 0.2, 0.3), (0.9, 0.1, 0.8), (0.37, 0.62, 0.81)]
        flat = [v for p in points for v in p]
        ab, stats_ab = chain_apply(flat, [build_warm_bias(), build_rb_swap()])
        ba, stats_ba = chain_apply(flat, [build_rb_swap(), build_warm_bias()])

        def expected_ab(x):
            w = warm_bias_map(*x)
            return (w[2], w[1], w[0])

        def expected_ba(x):
            s = (x[2], x[1], x[0])
            return warm_bias_map(*s)

        ok_ab = ok_ba = True
        max_diff_order = 0.0
        for i, x in enumerate(points):
            eab = expected_ab(x)
            eba = expected_ba(x)
            ok_ab &= all(abs(ab[3 * i + c] - eab[c]) < 1e-12 for c in range(3))
            ok_ba &= all(abs(ba[3 * i + c] - eba[c]) < 1e-12 for c in range(3))
            max_diff_order = max(max_diff_order,
                                  max(abs(ab[3 * i + c] - ba[3 * i + c]) for c in range(3)))
        rec.check("串接 A(warm-bias)->B(rb-swap) 数值 == 解析复合（float64 中途不量化）", ok_ab)
        rec.check("串接 B(rb-swap)->A(warm-bias) 数值 == 解析复合", ok_ba)
        rec.check("两张不对易表交换顺序后结果明显不同（最大通道差 > 0.05）",
                  max_diff_order > 0.05, f"max_diff={max_diff_order:.6f}")
        rec.check("串接报告包含每阶段越界统计",
                  len(stats_ab) == 2 and all("oor_pixels" in s for s in stats_ab))

        # ------------------------------------------------------------------
        rec.section("6. CLI 端到端：恒等表 vs 16 位输入逐码值一致")
        id_in = _write_curated_16_rgba(work / "id16-in.png")
        proc = _run_cli([
            "apply", str(work / "id16-in.png"),
            "--lut", str(assets["lut:identity.cube"]),
            "--depth", "16", "-o", str(work / "id16-out.png"),
            "--report", str(work / "id16.json"),
        ], cwd=REPO_ROOT)
        rec.check("CLI identity 16bit apply 退出码 0", proc.returncode == 0,
                  proc.stderr[-500:] + proc.stdout[-500:])
        id_out = read_png(work / "id16-out.png")
        rec.check("输出为 16 位 RGBA PNG",
                  id_out.bit_depth == 16 and id_out.color_type == COLOR_TYPE_RGBA)
        rec.check("★ 恒等表 + 16 位输入：输出码值与输入逐码值完全一致（含 alpha=0 杂色像素）",
                  id_out.pixels == id_in.pixels,
                  f"差异像素数={sum(a != b for a, b in zip(id_out.pixels, id_in.pixels))}")
        rep = json.loads((work / "id16.json").read_text(encoding="utf-8"))
        rec.check("JSON 报告记录颜色空间约定与链顺序",
                  "sRGB" in rep["color_space_convention"] and len(rep["chain_order"]) == 1
                  and rep["output"]["bit_depth"] == 16)

        # 8 位恒等全码值往返（256 个 R 码 + 每像素 alpha）
        w8 = 256
        pix8: List[int] = []
        for i in range(256):
            pix8.extend((i, 255 - i, (i * 7) & 0xFF, i))
        p8in = work / "id8-in.png"
        write_png(p8in, w8, 1, 8, COLOR_TYPE_RGBA, pix8)
        proc8 = _run_cli(["apply", str(p8in), "--lut", str(assets["lut:identity.cube"]),
                          "-o", str(work / "id8-out.png")], cwd=REPO_ROOT)
        out8 = read_png(work / "id8-out.png")
        rec.check("恒等表 + 8 位 RGBA 全码值(0..255) 往返完全一致",
                  proc8.returncode == 0 and out8.pixels == pix8,
                  proc8.stderr[-300:])

        # 16 -> 8 末端量化公式核对
        proc_d = _run_cli(["apply", str(work / "id16-in.png"),
                           "--lut", str(assets["lut:identity.cube"]),
                           "--depth", "8", "-o", str(work / "id16to8.png")], cwd=REPO_ROOT)
        out_d = read_png(work / "id16to8.png")
        expected_8 = [norm_to_code(v / 65535.0, 8) for v in id_in.pixels]
        rec.check("16 位输入经恒等表后量化到 8 位符合 round-half-up 公式（含 alpha）",
                  proc_d.returncode == 0 and out_d.pixels == expected_8,
                  f"diff={sum(a != b for a,b in zip(out_d.pixels, expected_8))}")

        # ------------------------------------------------------------------
        rec.section("7. 串接 CLI 实例：AB/BA 数值与透明度逐码值核对 + 比较图")
        cw, ch = 4, 1
        chain_codes = [
            (0, 0, 0, 0),          # p0 全黑 + 完全透明
            (65535, 65535, 65535, 65535),  # p1 全白不透明
            (12345, 20000, 30000, 40000),  # p2 中间色半透明
            (100, 200, 300, 1),    # p3 极暗 + 近全透明
        ]
        cpix: List[int] = []
        for px in chain_codes:
            cpix.extend(px)
        cin = work / "chain-in.png"
        write_png(cin, cw, ch, 16, COLOR_TYPE_RGBA, cpix)
        wb_path = assets["lut:warm-bias-2.cube"]
        sw_path = assets["lut:rb-swap-2.cube"]

        def run_chain(order: Tuple[str, str], tag: str) -> Path:
            p = _run_cli([
                "apply", str(cin), "--lut", order[0], "--lut", order[1],
                "-o", str(work / f"chain-{tag}.png"),
                "--probe", "2,0", "--report", str(work / f"chain-{tag}.json"),
            ], cwd=REPO_ROOT)
            rec.check(f"CLI 串接 {tag} 退出码 0", p.returncode == 0, p.stderr[-400:])
            return work / f"chain-{tag}.png"

        ab_path = run_chain((wb_path, sw_path), "AB")
        ba_path = run_chain((sw_path, wb_path), "BA")
        ab_img = read_png(ab_path)
        ba_img = read_png(ba_path)

        def expected_chain_codes(codes: Tuple[int, int, int, int], order: str
                                 ) -> Tuple[int, int, int, int]:
            r, g, b, a = (v / 65535.0 for v in codes)
            if order == "AB":  # warm-bias  then rb-swap
                w = warm_bias_map(r, g, b)
                out = (w[2], w[1], w[0])
            else:              # rb-swap then warm-bias
                s = (b, g, r)
                out = warm_bias_map(*s)
            return (norm_to_code(out[0], 16), norm_to_code(out[1], 16),
                    norm_to_code(out[2], 16), codes[3])  # alpha 同深度原样

        ab_ok = ba_ok = True
        for i, codes in enumerate(chain_codes):
            exp_ab = expected_chain_codes(codes, "AB")
            exp_ba = expected_chain_codes(codes, "BA")
            got_ab = tuple(ab_img.pixels[i * 4 : i * 4 + 4])
            got_ba = tuple(ba_img.pixels[i * 4 : i * 4 + 4])
            ab_ok &= got_ab == exp_ab
            ba_ok &= got_ba == exp_ba
            if got_ab != exp_ab:
                print(f"    AB p{i} got {got_ab} exp {exp_ab}")
            if got_ba != exp_ba:
                print(f"    BA p{i} got {got_ba} exp {exp_ba}")
        rec.check("★ 串接 AB（warm-bias→rb-swap）4 个像素 RGBA 逐码值 == 解析期望，alpha 原样",
                  ab_ok)
        rec.check("★ 串接 BA（rb-swap→warm-bias）4 个像素 RGBA 逐码值 == 解析期望，alpha 原样",
                  ba_ok)
        diff_pixels = sum(
            1 for i in range(cw)
            if ab_img.pixels[i * 4 : i * 4 + 3] != ba_img.pixels[i * 4 : i * 4 + 3]
        )
        rec.check("交换顺序后 4 个测试像素中至少 3 个结果不同（对照可见非对易）",
                  diff_pixels >= 3, f"different={diff_pixels}")

        # compare 子命令出两张同坐标比较图（两种顺序），并带探针
        for tag, order in (("AB", (wb_path, sw_path)), ("BA", (sw_path, wb_path))):
            proc = _run_cli([
                "compare", str(cin), "--lut", order[0], "--lut", order[1],
                "--sheet", str(work / f"compare-chain-{tag}.png"),
                "-o", str(work / f"compare-chain-{tag}-graded.png"),
                "--at", "2,0", "--bg", "checker",
            ], cwd=REPO_ROOT)
            rec.check(f"compare CLI ({tag}) 退出码 0 且生成比较图",
                      proc.returncode == 0 and (work / f"compare-chain-{tag}.png").exists(),
                      proc.stderr[-400:])
            sheet = read_png(work / f"compare-chain-{tag}.png")
            rec.check(f"比较图 {tag} 是有效的 8 位 RGB PNG 且尺寸大于原图",
                      sheet.bit_depth == 8 and sheet.color_type == 2
                      and sheet.width > cw and sheet.height > ch)
        sheet_ab = (work / "compare-chain-AB.png").read_bytes()
        sheet_ba = (work / "compare-chain-BA.png").read_bytes()
        rec.check("两种顺序的比较图字节不同（美术可在对照中看出交换差异）",
                  sheet_ab != sheet_ba)

        # probe --json 轨迹完整
        proc_j = _run_cli([
            "probe", str(cin), "--lut", wb_path, "--lut", sw_path,
            "--at", "2,0", "--json",
        ], cwd=REPO_ROOT)
        rec.check("probe --json 退出码 0", proc_j.returncode == 0, proc_j.stderr[-300:])
        try:
            pj = json.loads(proc_j.stdout)
            p0 = pj["probes"][0]
            rec.check("probe JSON 含两阶段格位置/权重/浮点输出与最终码值",
                      len(p0["stages"]) == 2
                      and len(p0["stages"][0]["coordinates"]) == 3
                      and p0["output_rgb_codes"] == list(expected_chain_codes(chain_codes[2], "AB")[:3]))
        except (json.JSONDecodeError, KeyError, IndexError) as exc:
            rec.check("probe JSON 可解析且字段完整", False, f"{exc}; stdout={proc_j.stdout[:200]}")

        # ------------------------------------------------------------------
        rec.section("8. 完全透明像素：不参与预览颜色、合成不串色")
        jw, jh = 20, 16
        jpix: List[int] = []
        for y in range(jh):
            for x in range(jw):
                if (x, y) == (8, 0):
                    jpix.extend((255, 0, 255, 0))       # 透明 + 品红杂色，落在棋盘暗格
                elif (x, y) == (0, 0):
                    jpix.extend((0, 255, 0, 0))         # 透明 + 绿色杂色，棋盘亮格
                elif (x, y) == (10, 0):
                    jpix.extend((200, 100, 50, 128))    # 半透明边
                elif (x, y) == (5, 5):
                    jpix.extend((10, 20, 30, 255))      # 不透明
                else:
                    jpix.extend((123, 200, 77, 255))
        jin = work / "junk-alpha.png"
        write_png(jin, jw, jh, 8, COLOR_TYPE_RGBA, jpix)
        jimg = read_png(jin)

        # 先直接核对合成语义（不受比较图上的探针标注影响）
        jn = jw * jh
        src_rgb8 = [jimg.pixels[i * 4 + c] for i in range(jn) for c in range(3)]
        src_a8 = [jimg.pixels[i * 4 + 3] for i in range(jn)]
        panel = composite_panel(jw, jh, src_rgb8, src_a8, bg="checker")
        rec.check("alpha=0 杂色像素 (8,0) 合成后为棋盘暗格 (205,205,205)，无品红溢出",
                  panel.get_px(8, 0) == (205, 205, 205), str(panel.get_px(8, 0)))
        rec.check("alpha=0 杂色像素 (0,0) 合成后为棋盘亮格 (255,255,255)，无绿色溢出",
                  panel.get_px(0, 0) == (255, 255, 255), str(panel.get_px(0, 0)))
        rec.check("半透明像素 (10,0) 按 source-over 正确合成 (202,152,127)",
                  panel.get_px(10, 0) == (202, 152, 127), str(panel.get_px(10, 0)))

        jres = process_image(jimg, [identity_lut(33)], mode="clamp", out_depth=8,
                             probe_coords=[(8, 0), (10, 0)])
        canvas, layout = build_comparison_sheet(jres, bg="checker",
                                                marker_coords=[(8, 0), (10, 0)])
        po = layout.panels["original"]
        # 标注后的比较图里，探针中心像素仍应是合成结果（十字在中心留空）
        c_junk = canvas.get_px(po.x + 8, po.y + 0)
        rec.check("比较图探针 P0 中心 (8,0) 未被十字覆盖且保持棋盘色",
                  c_junk == (205, 205, 205), f"got {c_junk}")
        marker_pixels = sum(
            1 for y in range(canvas.height) for x in range(canvas.width)
            if canvas.get_px(x, y) == (255, 0, 200)
        )
        rec.check("比较图确实绘制了洋红探针标记", marker_pixels > 20,
                  f"magenta={marker_pixels}")
        # 结果 PNG 的 alpha 与输入逐码值一致（8 位恒等）
        rec.check("透明测试图经恒等表后 RGBA 码值不变",
                  jres.out_pixels == jpix)
        # 结果比较图可写盘回读
        sheet_path = work / "junk-compare.png"
        canvas.write_png(sheet_path)
        back_sheet = read_png(sheet_path)
        rec.check("含透明像素的比较图可写出并被回读为 8 位 RGB",
                  back_sheet.width == canvas.width and back_sheet.height == canvas.height)

        # 真实产品图（带浅色 AA 边）走 compare，确保整条视觉链路无异常
        prod16 = work / "assets/samples/product-transparent-16.png"
        proc_p = _run_cli([
            "compare", str(prod16),
            "--lut", assets["lut:warm-tint-17.cube"],
            "--lut", assets["lut:rb-swap-2.cube"],
            "--sheet", str(work / "product-compare.png"),
            "--at", "128,140", "--at", "97,140", "--at", "128,214",
            "--report", str(work / "product-report.json"),
        ], cwd=REPO_ROOT)
        rec.check("真实透明产品图 compare（暖调+交换串接、3 探针）退出码 0",
                  proc_p.returncode == 0 and (work / "product-compare.png").exists(),
                  proc_p.stderr[-500:])

        # ------------------------------------------------------------------
        rec.section("9. 可重建边界色卡：manifest 逐色块中心核对")
        for depth in (8, 16):
            card_png = work / f"assets/cards/boundary-card-{depth}.png"
            man_p = work / f"assets/cards/boundary-card-{depth}.manifest.json"
            card_img = read_png(card_png)
            man = json.loads(man_p.read_text(encoding="utf-8"))
            sws = man["swatches"]
            bad = []
            for sw in sws:
                cx, cy = sw["center"]
                got = card_img.pixel(cx, cy)[:3]
                if tuple(got) != tuple(sw["expected_codes"]):
                    bad.append((sw["id"], got, sw["expected_codes"]))
            rec.check(f"boundary-card-{depth}：{len(sws)} 个色块中心码值全部 == manifest 期望"
                       f"（格点/棱/外表面/角点）",
                       len(sws) == 98 and not bad,
                       f"count={len(sws)} bad={bad[:3]}")
        # 工厂直接重建也应一致（可重建性）
        card_direct, man_direct = boundary_card(8)
        rec.check("boundary_card(8) 可直接重建且尺寸/manifest 稳定",
                  card_direct.width == 760 and len(man_direct["swatches"]) == 98)

        # ------------------------------------------------------------------
        rec.section("10. CLI 冒烟：info / assets / --help")
        proc_info = _run_cli(["info", str(ident_path)], cwd=REPO_ROOT)
        rec.check("info identity 输出格尺寸 33³ 与范围",
                  proc_info.returncode == 0 and "33 x 33 x 33" in proc_info.stdout
                  and "DOMAIN_MIN" in proc_info.stdout, proc_info.stderr[-300:])
        proc_help = _run_cli(["--help"], cwd=REPO_ROOT)
        rec.check("--help 退出码 0 且列出子命令",
                  proc_help.returncode == 0 and "compare" in proc_help.stdout
                  and "probe" in proc_help.stdout)
        assets2 = work / "assets2"
        proc_assets = _run_cli(["assets", str(assets2)], cwd=REPO_ROOT)
        rec.check("assets 子命令在新目录重建全部资产",
                  proc_assets.returncode == 0
                  and (assets2 / "luts/identity.cube").exists()
                  and (assets2 / "cards/boundary-card-16.manifest.json").exists(),
                  proc_assets.stderr[-300:])
        proc_bad = _run_cli(["info", str(work / "does-not-exist.cube")], cwd=REPO_ROOT)
        rec.check("缺失 LUT 时 CLI 以非零码退出并给出中文错误",
                  proc_bad.returncode != 0 and "错误" in proc_bad.stderr)

    except Exception as exc:  # 自检套件本身不能因为意外异常而静默
        import traceback
        traceback.print_exc()
        rec.check("selftest 未发生未捕获异常", False, repr(exc))
    finally:
        print(f"\n{'#'*72}\nSELFTEST 汇总: 通过 {rec.passed}，失败 {rec.failed}")
        if rec.failures:
            print("失败项：")
            for name, detail in rec.failures:
                print(f"  - {name} {detail}")
            print(f"临时产物保留在: {work}")
        elif cleanup:
            shutil.rmtree(work, ignore_errors=True)
        print('#' * 72)
    return 1 if rec.failed else 0


if __name__ == "__main__":
    sys.exit(run_selftest())
