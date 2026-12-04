#!/usr/bin/env python3
"""生成胶片校正工具的小型示例数据集，并端到端核对校正效果。

运行（推荐用仓库 .venv 里的 Python）::

    .venv/bin/python examples/make_demo.py

脚本会：
1. 在 ``examples/demo/inputs/`` 生成一组合成数据：
   - 320x240 的 8 位灰度 PNG；
   - 两个校准组 g_a / g_b，每组多张暗场、亮场；
   - g_a 的某张亮场含**偶然尘点**，另一张含**饱和块**；
   - 所有亮场共有一条**缺边黑条**和右下角**过暗角落**（亮度梯度左上亮、右下灰）；
   - 两张 g_a 底片含相同的已知密度平坦块、1px 细线尺和若干**坏点**；
   - 用 CSV 清单指定每张底片使用哪个校准组。
2. 调用 ``python -m filmcorrect`` 跑三次：
   - outputs/            ：反相正片 + 8 位预览（整组统一黑白点，keep 问题像素）；
   - outputs_negative/   ：保持底片方向的校正 PNG（用于平坦区/细线对比）；
   - outputs_inpaint/    ：问题像素邻域补齐 + 反相。
3. 定量核对平坦区 CV、细线对比度均匀性与位置、尘点无印记、问题图位标志、
   整组黑白点下相同密度输出一致、补齐生效，并生成对比拼图。
4. 写出 ``examples/demo/demo_check.json``；任一关键核对失败则退出码 1。

脚本只使用 numpy；对比拼图可选使用 Pillow（环境里有就生成）。
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
VENV_PY = REPO_ROOT / ".venv" / "bin" / "python"

# 若当前解释器没有 numpy，而仓库里建过 .venv，就自动换过去运行
if os.environ.get("FILMCORRECT_DEMO_REEXEC") != "1":
    try:
        import numpy  # noqa: F401
    except ImportError:
        if VENV_PY.exists():
            env = dict(os.environ, FILMCORRECT_DEMO_REEXEC="1")
            script = str(Path(__file__).resolve())
            os.execve(
                str(VENV_PY),
                [str(VENV_PY), script, *sys.argv[1:]],
                env,
            )
        print("缺少 numpy，请先运行: .venv/bin/python -m pip install -r requirements.txt",
              file=sys.stderr)
        raise SystemExit(2)

sys.path.insert(0, str(REPO_ROOT))

import numpy as np  # noqa: E402

from filmcorrect.flags import (  # noqa: E402
    FLAG_EDGE_MISSING,
    FLAG_LIGHT_SAT,
    FLAG_SOURCE_CLIP,
)
from filmcorrect.pngcodec import read_gray_png, write_gray_png  # noqa: E402

DEMO_DIR = REPO_ROOT / "examples" / "demo"
IN_DIR = DEMO_DIR / "inputs"
OUT_POS = DEMO_DIR / "outputs"            # 反相正片 + 预览（keep）
OUT_NEG = DEMO_DIR / "outputs_negative"   # 底片方向校正
OUT_IP = DEMO_DIR / "outputs_inpaint"     # 邻域补齐 + 反相
MANIFEST = IN_DIR / "manifest.csv"

W, H = 320, 240
SEED = 20261205

# ---- 已知真值坐标（核对脚本与生成器共用） ----
PATCHES = [  # (name, x0,x1,y0,y1, 透射率 T)
    ("P1_light", 20, 71, 28, 67, 0.90),
    ("P2_mid", 20, 71, 88, 127, 0.55),
    ("P3_dark", 20, 71, 148, 187, 0.30),
]
RULER_X = [110, 140, 170, 200, 230, 260, 290]   # 1px 细线 x 坐标
RULER_Y0, RULER_Y1 = 40, 201
LINE_T = 0.22
BG_T = 0.72
DUST_X, DUST_Y, DUST_R = 250, 60, 3
SAT_RECT = (76, 93, 204, 219)  # x0,x1,y0,y1（半开区间）
STRIP_X0 = W - 6               # 右侧 6px 缺边黑条
CORNER_XY = (W - 1, H - 1)
NEG1_DEAD = [  # (x, y, 强制 DN)
    (15, 15, 255), (300, 30, 255), (100, 222, 255),
    (200, 232, 0), (60, 222, 0), (310, 150, 0),
]
NEG2_DEAD = [(12, 200, 255), (280, 225, 0), (160, 15, 255), (90, 235, 0)]


def illumination_field(phase: float = 0.0) -> tuple[np.ndarray, np.ndarray]:
    """返回 (D0 相机暗偏置空间图, G 灯箱照明场)，均为归一化 float。"""
    yy, xx = np.mgrid[0:H, 0:W].astype(np.float64)
    nx = xx / (W - 1)
    ny = yy / (H - 1)
    d0 = (0.010 + 0.004 * ny
          + 0.002 * np.sin(xx / 37.0 + phase)
          + 0.001 * np.cos(yy / 29.0 + phase))
    # 左上角亮、右下灰的整体梯度（基准 0.82 给暗偏置/噪声留余量，
    # 保证正常亮场不撞到 255，只有刻意注入的饱和块削顶）
    grad = 1.10 - 0.22 * nx - 0.10 * ny
    # 右下角过暗角落（高斯衰减）
    cx, cy = CORNER_XY
    corner = np.exp(-(((xx - cx) ** 2 + (yy - cy) ** 2) / (2 * 42.0 ** 2)))
    vig = 1.0 - 0.85 * corner
    g = 0.82 * grad * vig
    # 校准图缺边：最右 6 列灯箱几乎无覆盖
    g[:, STRIP_X0:] = 0.004
    return d0, g


def transmission_chart(kind: int) -> np.ndarray:
    """构造底片的真实透射率图 T（校正后期望恢复 T*R）。"""
    t = np.full((H, W), BG_T, dtype=np.float64)
    for _name, x0, x1, y0, y1, tv in PATCHES:
        t[y0:y1, x0:x1] = tv
    if kind == 1:
        for x in RULER_X:
            t[RULER_Y0:RULER_Y1, x] = LINE_T
        # 一组更密的 1px 线对
        for x in range(150, 167, 2):
            t[150:190, x] = LINE_T
    elif kind == 2:
        for x in (115, 145, 175, 205, 235, 265, 295):
            t[50:200, x] = LINE_T
        t[100, 100:300] = LINE_T  # 横向 1px 细线
    else:
        t[40:80, 30:90] = 0.80
        t[120:160, 30:90] = 0.40
        for x in (150, 180, 210, 240):
            t[50:190, x] = LINE_T
    return t


def quantize8(v: np.ndarray, rng: np.random.Generator | None = None,
              noise: float = 0.0) -> np.ndarray:
    if noise and rng is not None:
        v = v + rng.normal(0.0, noise, size=v.shape)
    return np.clip(np.rint(v * 255.0), 0, 255).astype(np.uint8)


def write8(path: Path, arr: np.ndarray) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    write_gray_png(path, arr)


def generate_dataset() -> None:
    import shutil
    if DEMO_DIR.exists():
        shutil.rmtree(DEMO_DIR)
    IN_DIR.mkdir(parents=True)
    rng = np.random.default_rng(SEED)

    d0_a, g_a = illumination_field(phase=0.0)

    # ---- g_a 暗场 ×4 ----
    for k in range(4):
        d = d0_a + rng.normal(0.0, 0.0012, size=(H, W))
        write8(IN_DIR / "group_a" / f"dark_a_{k+1}.png", quantize8(d))

    # ---- g_a 亮场 ×4（第 2 张尘点，第 3 张饱和块） ----
    for k in range(4):
        l = d0_a + g_a + rng.normal(0.0, 0.0020, size=(H, W))
        if k == 1:  # 偶然尘点：局部暗斑，只出现在这一张
            yy, xx = np.mgrid[0:H, 0:W]
            r2 = (xx - DUST_X) ** 2 + (yy - DUST_Y) ** 2
            l -= 0.35 * np.exp(-r2 / (2 * 1.2 ** 2))
        if k == 2:  # 局部过曝饱和块
            x0, x1, y0, y1 = SAT_RECT
            l[y0:y1, x0:x1] = 1.0
        write8(IN_DIR / "group_a" / f"light_a_{k+1}.png", quantize8(l))

    # ---- g_a 底片 ×2（相同密度块，不同细线/坏点） ----
    for kind, name, dead in ((1, "neg_01", NEG1_DEAD), (2, "neg_02", NEG2_DEAD)):
        t = transmission_chart(kind)
        i = d0_a + t * g_a + rng.normal(0.0, 0.0025, size=(H, W))
        img = quantize8(i)
        for x, y, dn in dead:
            img[y, x] = dn
        write8(IN_DIR / "group_a" / f"{name}.png", img)

    # ---- g_b：另一组干净校准（带轻微曝光差）+ 1 张底片 ----
    d0_b, g_b_base = illumination_field(phase=1.7)
    # g_b 没有缺边条、暗角更轻：重建一个更温和的照明场
    yy, xx = np.mgrid[0:H, 0:W].astype(np.float64)
    nx, ny = xx / (W - 1), yy / (H - 1)
    grad_b = 1.06 - 0.18 * nx - 0.08 * ny
    corner_b = np.exp(-(((xx - (W - 1)) ** 2 + (yy - (H - 1)) ** 2)
                        / (2 * 60.0 ** 2)))
    g_b = 0.90 * grad_b * (1.0 - 0.30 * corner_b)
    for k in range(2):
        d = d0_b + rng.normal(0.0, 0.0012, size=(H, W))
        write8(IN_DIR / "group_b" / f"dark_b_{k+1}.png", quantize8(d))
    for k, gain in enumerate((1.0, 0.96)):
        l = (d0_b + g_b) * gain + rng.normal(0.0, 0.0020, size=(H, W))
        write8(IN_DIR / "group_b" / f"light_b_{k+1}.png", quantize8(l))
    t3 = transmission_chart(3)
    i3 = d0_b + t3 * g_b + rng.normal(0.0, 0.0025, size=(H, W))
    img3 = quantize8(i3)
    img3[10, 10] = 255
    img3[230, 300] = 0
    write8(IN_DIR / "group_b" / "neg_03.png", img3)

    # ---- CSV 清单：底片按组指定校准图 ----
    lines = ["path,role,group"]
    for k in range(1, 5):
        lines.append(f"group_a/dark_a_{k}.png,dark,g_a")
    for k in range(1, 5):
        lines.append(f"group_a/light_a_{k}.png,light,g_a")
    lines += ["group_a/neg_01.png,negative,g_a",
              "group_a/neg_02.png,negative,g_a"]
    for k in range(1, 3):
        lines.append(f"group_b/dark_b_{k}.png,dark,g_b")
        lines.append(f"group_b/light_b_{k}.png,light,g_b")
    lines.append("group_b/neg_03.png,negative,g_b")
    MANIFEST.write_text("\n".join(lines) + "\n", encoding="utf-8")


def run_cli(*args: str) -> str:
    cmd = [sys.executable, "-m", "filmcorrect", *args]
    env = dict(os.environ, PYTHONPATH=str(REPO_ROOT))
    r = subprocess.run(cmd, cwd=str(REPO_ROOT), capture_output=True,
                       text=True, env=env)
    if r.returncode != 0:
        print("CLI 失败:", " ".join(args))
        print(r.stdout)
        print(r.stderr, file=sys.stderr)
        raise SystemExit(1)
    return r.stdout


def cv(region: np.ndarray) -> float:
    a = region.astype(np.float64)
    m = a.mean()
    return float(a.std() / m) if m > 0 else 0.0


def _load_cjk_font(size: int = 16):
    """尽量加载 macOS/Linux 上的中文字体；找不到就退回 PIL 默认字体。"""
    try:
        from PIL import ImageFont
    except ImportError:
        return None
    candidates = [
        "/System/Library/Fonts/PingFang.ttc",
        "/System/Library/Fonts/Hiragino Sans GB.ttc",
        "/System/Library/Fonts/STHeiti Light.ttc",
        "/System/Library/Fonts/Supplemental/Songti.ttc",
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
        "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
    ]
    for path in candidates:
        if Path(path).exists():
            try:
                return ImageFont.truetype(path, size)
            except Exception:
                continue
    return ImageFont.load_default()


def make_sheets(checks: dict) -> None:
    """生成对比拼图（Pillow 可选）。"""
    try:
        from PIL import Image, ImageDraw
    except ImportError:
        checks["comparison_sheet"] = {"generated": False, "reason": "no Pillow"}
        return

    font = _load_cjk_font(16)
    font_small = _load_cjk_font(14)

    raw, _ = read_gray_png(IN_DIR / "group_a" / "neg_01.png")
    corr_neg, _ = read_gray_png(OUT_NEG / "neg_01_corrected.png")
    pos, _ = read_gray_png(OUT_POS / "neg_01_corrected.png")
    prob = Image.open(OUT_POS / "neg_01_problems.png").convert("RGB")

    labels = ["① 原图（含梯度/坏点）", "② 校正后·底片方向",
              "③ 校正+整组黑白点反相·正片", "④ 问题区域图（坐标对齐）"]
    panels = [
        Image.fromarray(raw, mode="L").convert("RGB"),
        Image.fromarray(corr_neg, mode="L").convert("RGB"),
        Image.fromarray(pos, mode="L").convert("RGB"),
        prob,
    ]
    gap, bar = 10, 24
    sheet = Image.new("RGB", (4 * W + 5 * gap, H + bar + 2 * gap), "white")
    draw = ImageDraw.Draw(sheet)
    for i, (panel, label) in enumerate(zip(panels, labels)):
        x = gap + i * (W + gap)
        draw.text((x + 2, 5), label, fill="black", font=font)
        sheet.paste(panel, (x, bar + gap))
    sheet.save(DEMO_DIR / "comparison.png")

    # 细线放大裁剪：尺规区域 x100..300, y40..200，放大 2 倍最近邻
    cx0, cx1, cy0, cy1 = 100, 300, 40, 200
    crops = [
        Image.fromarray(raw[cy0:cy1, cx0:cx1], mode="L"),
        Image.fromarray(corr_neg[cy0:cy1, cx0:cx1], mode="L"),
        Image.fromarray(pos[cy0:cy1, cx0:cx1], mode="L"),
    ]
    scale = 2
    crops = [c.resize(((cx1 - cx0) * scale, (cy1 - cy0) * scale),
                      Image.NEAREST).convert("RGB") for c in crops]
    cw, ch = crops[0].size
    csheet = Image.new("RGB", (3 * cw + 4 * gap, ch + bar + 2 * gap), "white")
    d2 = ImageDraw.Draw(csheet)
    for i, (c, lab) in enumerate(zip(
            crops, ["细线区·原图（右侧线变暗）", "细线区·校正后（线宽位置不变）",
                    "细线区·反相正片"])):
        x = gap + i * (cw + gap)
        d2.text((x + 2, 5), lab, fill="black", font=font)
        csheet.paste(c, (x, bar + gap))
    csheet.save(DEMO_DIR / "comparison_crops.png")

    # 行剖面曲线：y=120 穿过细线尺，红=原图，蓝=校正后底片方向
    pw, ph = 960, 320
    prof = Image.new("RGB", (pw, ph), "white")
    d3 = ImageDraw.Draw(prof)
    x0, x1, y0, y1 = 60, pw - 20, 30, ph - 50
    d3.line([(x0, y1), (x1, y1)], fill="black")
    d3.line([(x0, y0), (x0, y1)], fill="black")
    d3.text((x0 + 4, ph - 30), "x 像素（沿 y=120 剖面）", fill="black", font=font)
    d3.text((4, y0 - 18), "DN", fill="black", font=font)

    def plot_row(row: np.ndarray, color):
        pts = []
        for x in range(W):
            px = x0 + int(x / (W - 1) * (x1 - x0))
            py = y1 - int(np.clip(row[x] / 255.0, 0, 1) * (y1 - y0))
            pts.append((px, py))
        d3.line(pts, fill=color, width=2)

    plot_row(raw[120, :], (220, 40, 40))
    plot_row(corr_neg[120, :], (30, 70, 220))
    d3.text((x0 + 10, y0 + 6), "红：原图剖面（线深随梯度变化）",
            fill=(220, 40, 40), font=font)
    d3.text((x0 + 10, y0 + 22), "蓝：校正后剖面（各线对比度一致）",
            fill=(30, 70, 220), font=font)
    prof.save(DEMO_DIR / "profiles.png")
    checks["comparison_sheet"] = {"generated": True,
                                  "files": ["comparison.png",
                                            "comparison_crops.png",
                                            "profiles.png"]}


def verify() -> dict:
    checks: dict = {"checks": [], "metrics": {}}

    def check(name: str, ok: bool, detail: str = "") -> bool:
        checks["checks"].append({"name": name, "passed": bool(ok),
                                 "detail": detail})
        print(f"  [{'PASS' if ok else 'FAIL'}] {name} {detail}")
        return bool(ok)

    manifest = json.loads((OUT_POS / "correction_manifest.json").read_text(
        encoding="utf-8"))
    R = float(manifest["groups"]["g_a"]["calibration"]["reference_flat_R"])
    checks["metrics"]["reference_R_g_a"] = R

    raw1, _ = read_gray_png(IN_DIR / "group_a" / "neg_01.png")
    corr_neg1, _ = read_gray_png(OUT_NEG / "neg_01_corrected.png")
    pos1, _ = read_gray_png(OUT_POS / "neg_01_corrected.png")
    pos2, _ = read_gray_png(OUT_POS / "neg_02_corrected.png")
    mask1, _ = read_gray_png(OUT_POS / "neg_01_mask.png")
    prob_img = None
    if _pil_ok():
        from PIL import Image
        prob_img = np.array(Image.open(OUT_POS / "neg_01_problems.png").convert("RGB"))

    all_ok = True

    # ---- 1. 平坦区域：梯度斜坡被消除、CV 处于噪声底、均值恢复到 T*R*255 ----
    def ramp_dn(region: np.ndarray) -> float:
        """上下/左右半区均值差的最大值（衡量平滑梯度残留，抗像素噪声）。"""
        h, w = region.shape
        vertical = abs(float(region[: h // 2, :].mean()
                            - region[h // 2:, :].mean()))
        horizontal = abs(float(region[:, : w // 2].mean()
                               - region[:, w // 2:].mean()))
        return max(vertical, horizontal)

    patch_metrics = []
    for name, x0, x1, y0, y1, t in PATCHES:
        raw_region = raw1[y0:y1, x0:x1]
        cor_region = corr_neg1[y0:y1, x0:x1]
        raw_cv = cv(raw_region)
        cor_cv = cv(cor_region)
        raw_ramp = ramp_dn(raw_region)
        cor_ramp = ramp_dn(cor_region)
        expect_mean = t * R * 255.0
        got_mean = float(cor_region.mean())
        patch_metrics.append({
            "patch": name, "T": t, "cv_raw": round(raw_cv, 5),
            "cv_corrected": round(cor_cv, 5),
            "ramp_raw_dn": round(raw_ramp, 2),
            "ramp_corrected_dn": round(cor_ramp, 2),
            "expected_mean_dn": round(expect_mean, 2),
            "actual_mean_dn": round(got_mean, 2),
        })
        all_ok &= check(
            f"平坦块 {name} 均匀化",
            cor_cv < 0.015
            and cor_ramp < max(1.0, raw_ramp * 0.25)
            and abs(got_mean - expect_mean) < 6.0,
            f"CV {raw_cv:.4f}→{cor_cv:.4f}；半区斜坡 {raw_ramp:.1f}→"
            f"{cor_ramp:.1f} DN；均值 {got_mean:.1f} vs 期望 {expect_mean:.1f}",
        )
    checks["metrics"]["flat_patches"] = patch_metrics

    # ---- 2. 细线：位置不变、对比度均匀 ----
    row_y = 120
    amps_raw, amps_cor, positions_ok = [], [], True
    for x in RULER_X:
        lo, hi = x - 2, x + 3
        base_idx = list(range(x - 4, x - 1)) + list(range(x + 2, x + 5))
        base_raw = float(np.median(raw1[row_y, base_idx]))
        line_raw = float(raw1[row_y, x])
        base_cor = float(np.median(corr_neg1[row_y, base_idx]))
        line_cor = float(corr_neg1[row_y, x])
        amps_raw.append(base_raw - line_raw)
        amps_cor.append(base_cor - line_cor)
        # 位置核对：±2px 内最小值就在真值位置附近
        win = corr_neg1[row_y, max(0, x - 2):x + 3]
        if int(np.argmin(win)) != 2:
            positions_ok = False
    cv_amp_raw = float(np.std(amps_raw) / max(1e-9, np.mean(amps_raw)))
    cv_amp_cor = float(np.std(amps_cor) / max(1e-9, np.mean(amps_cor)))
    checks["metrics"]["line_profile"] = {
        "x_positions": RULER_X,
        "contrast_raw_dn": [round(a, 1) for a in amps_raw],
        "contrast_corrected_dn": [round(a, 1) for a in amps_cor],
        "contrast_cv_raw": round(cv_amp_raw, 4),
        "contrast_cv_corrected": round(cv_amp_cor, 4),
        "positions_preserved": positions_ok,
    }
    all_ok &= check("细线位置保持（1px 线不漂移）", positions_ok)
    all_ok &= check(
        "细线对比度均匀化（梯度被校正）",
        cv_amp_cor < 0.12 and cv_amp_cor < cv_amp_raw * 0.6
        and cv_amp_raw > 0.03 and min(amps_cor) > 50,
        f"对比度CV {cv_amp_raw:.4f}→{cv_amp_cor:.4f}；"
        f"校正后线深 {[round(a) for a in amps_cor]}",
    )

    # ---- 3. 尘点只污染一张校准帧，但不进入主图、不在底片留印 ----
    from filmcorrect.calibration import robust_master, read_normalized_stack
    g_a = IN_DIR / "group_a"
    light_paths = sorted(g_a.glob("light_a_*.png"))
    stack, _bits = read_normalized_stack(light_paths, (H, W))
    l_master, _counts = robust_master(stack)
    _d0_model, g_model = illumination_field(phase=0.0)
    clean_l_expected = float(_d0_model[DUST_Y, DUST_X] + g_model[DUST_Y, DUST_X])
    dust_master_v = float(l_master[DUST_Y, DUST_X])
    dusty_raw_v = float(stack[1, DUST_Y, DUST_X])
    win = corr_neg1[DUST_Y - 8:DUST_Y + 9, DUST_X - 8:DUST_X + 9]
    win_median = float(np.median(win))
    center_v = float(corr_neg1[DUST_Y, DUST_X])
    dust_expected_corr = BG_T * R * 255.0
    checks["metrics"]["dust"] = {
        "dust_coord": [DUST_X, DUST_Y],
        "dusty_frame_raw_norm": round(dusty_raw_v, 4),
        "robust_master_norm": round(dust_master_v, 4),
        "clean_expected_norm": clean_l_expected,
        "corrected_window_median_dn": round(win_median, 2),
        "corrected_center_dn": center_v,
        "expected_background_dn": round(dust_expected_corr, 2),
        "mask_at_dust": int(mask1[DUST_Y, DUST_X]),
    }
    all_ok &= check(
        "单张亮场尘点被稳健合成剔除",
        dusty_raw_v < 0.6 and abs(dust_master_v - clean_l_expected) < 0.03,
        f"脏帧值 {dusty_raw_v:.3f}，主图 {dust_master_v:.3f}（期望 ~{clean_l_expected}）",
    )
    all_ok &= check(
        "尘点未在底片同一位置留下印记",
        abs(center_v - win_median) <= 4
        and abs(win_median - dust_expected_corr) < 6
        and int(mask1[DUST_Y, DUST_X]) == 0,
        f"尘点处校正值 {center_v:.1f} vs 邻域中位 {win_median:.1f} "
        f"vs 期望 {dust_expected_corr:.1f}；掩码值 {int(mask1[DUST_Y, DUST_X])}",
    )

    # ---- 4. 问题图与真值缺陷坐标对得上 ----
    bit_checks = [
        ("缺边黑条 → EDGE_MISSING", 120, 318, FLAG_EDGE_MISSING),
        ("右下过暗角 → EDGE_MISSING", 236, 316, FLAG_EDGE_MISSING),
        ("亮场饱和块 → LIGHT_SAT", 211, 84, FLAG_LIGHT_SAT),
    ]
    for name, y, x, flag in bit_checks:
        ok = bool(mask1[y, x] & flag)
        all_ok &= check(name, ok, f"mask[{y},{x}]={int(mask1[y, x])}")
    for x, y, dn in NEG1_DEAD:
        ok = bool(mask1[y, x] & FLAG_SOURCE_CLIP)
        all_ok &= check(f"neg_01 坏点 ({x},{y},DN={dn}) → SOURCE_CLIP", ok,
                        f"mask={int(mask1[y, x])}")
    align_ok = mask1.shape == (H, W) and (prob_img is None or prob_img.shape == (H, W, 3))
    all_ok &= check("问题图/掩码与原图同尺寸、坐标对齐", align_ok,
                    f"mask={mask1.shape}, rgb={None if prob_img is None else prob_img.shape}")

    # ---- 5. 整组黑白点：清单记录且相同密度输出一致 ----
    pts_a = manifest["black_white_points"].get("g_a")
    rec1 = manifest["negatives"][0]
    rec2 = manifest["negatives"][1]
    points_ok = (
        pts_a is not None
        and rec1["points"] is not None and rec2["points"] is not None
        and rec1["points"]["black_point_norm"] == pts_a["black_point_norm"]
        and rec2["points"]["white_point_norm"] == pts_a["white_point_norm"]
    )
    mapping_ok = True
    for gname in ("g_a", "g_b"):
        g = manifest["groups"][gname]
        for frame in g["dark_frames"] + g["light_frames"]:
            mapping_ok &= bool(frame.get("sha256")) and Path(frame["resolved_path"]).is_file()
    # 本次核对的清单来自 outputs/ 那次（全部 --invert --preview），产物都在 OUT_POS
    for rec in manifest["negatives"]:
        if not Path(rec["source_resolved"]).is_file():
            mapping_ok = False
        for fname in rec["outputs"].values():
            if not (OUT_POS / fname).is_file():
                mapping_ok = False
    all_ok &= check("清单记录整组黑白点且校准图/原件对应关系完整",
                    points_ok and mapping_ok,
                    f"points={pts_a and pts_a['source']}, "
                    f"黑={pts_a and round(pts_a['black_point_norm'], 4)} "
                    f"白={pts_a and round(pts_a['white_point_norm'], 4)}")

    density_diffs = []
    for name, x0, x1, y0, y1, _t in PATCHES:
        m1 = float(pos1[y0:y1, x0:x1].mean())
        m2 = float(pos2[y0:y1, x0:x1].mean())
        density_diffs.append({"patch": name, "neg01_pos_mean": round(m1, 2),
                              "neg02_pos_mean": round(m2, 2),
                              "diff": round(abs(m1 - m2), 2)})
    checks["metrics"]["group_density_consistency"] = density_diffs
    density_ok = all(d["diff"] <= 5.0 for d in density_diffs)
    all_ok &= check("整组同一黑白点：相同密度块在两张底片上正片输出一致",
                    density_ok,
                    "; ".join(f"{d['patch']} Δ={d['diff']}DN" for d in density_diffs))

    # ---- 6. inpaint 策略确实用邻域补齐了坏点 ----
    ip1, _ = read_gray_png(OUT_IP / "neg_01_corrected.png")
    x, y = 15, 15
    keep_dead_pos = int(pos1[y, x])          # keep 策略下死高点被反相压成黑
    ip_center = int(ip1[y, x])
    ip_med = float(np.median(ip1[y - 6:y + 7, x - 6:x + 7]))
    inpaint_ok = keep_dead_pos == 0 and 60 < ip_center < 220 and abs(ip_center - ip_med) < 10
    checks["metrics"]["inpaint_dead_pixel"] = {
        "coord": [x, y], "keep_positive_dn": keep_dead_pos,
        "inpaint_dn": ip_center, "local_median": round(ip_med, 2)}
    all_ok &= check("inpaint 策略用邻域补齐坏点（不再保留死点值）", inpaint_ok,
                    f"keep 输出={keep_dead_pos}，补齐后={ip_center}，邻域中位={ip_med:.1f}")

    # ---- 7. g_b 分组确实使用了自己的校准组 ----
    rec3 = manifest["negatives"][2]
    gb_pts = manifest["black_white_points"].get("g_b")
    gb_ok = rec3["group"] == "g_b" and gb_pts is not None
    all_ok &= check("清单分组生效：neg_03 使用 g_b 校准与黑白点", gb_ok,
                    f"group={rec3['group']}, points_source={gb_pts and gb_pts['source']}")

    checks["all_passed"] = bool(all_ok)
    (DEMO_DIR / "demo_check.json").write_text(
        json.dumps(checks, ensure_ascii=False, indent=2), encoding="utf-8")
    return checks


def _pil_ok() -> bool:
    try:
        import PIL  # noqa: F401
        return True
    except ImportError:
        return False


def main() -> int:
    print("== 1/4 生成示例数据 ==")
    generate_dataset()
    print(f"   输入目录: {IN_DIR}")
    print("== 2/4 运行校正（反相正片 + 预览，keep 问题像素） ==")
    print(run_cli("--manifest", str(MANIFEST), "-o", str(OUT_POS),
                  "--invert", "--preview"))
    print("== 3/4 运行底片方向校正 与 inpaint 补齐 ==")
    print(run_cli("--manifest", str(MANIFEST), "-o", str(OUT_NEG),
                  "--keep-negative-orientation"))
    print(run_cli("--manifest", str(MANIFEST), "-o", str(OUT_IP),
                  "--invert", "--problem-policy", "inpaint"))
    print("== 4/4 定量核对与对比图 ==")
    checks = verify()
    make_sheets(checks)
    (DEMO_DIR / "demo_check.json").write_text(
        json.dumps(checks, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\n核对结果: {'全部通过 ✅' if checks['all_passed'] else '存在失败 ❌'}")
    print(f"  详细指标: {DEMO_DIR / 'demo_check.json'}")
    print(f"  对比拼图: {DEMO_DIR / 'comparison.png'}")
    print(f"  细线放大: {DEMO_DIR / 'comparison_crops.png'}")
    print(f"  剖面曲线: {DEMO_DIR / 'profiles.png'}")
    print(f"  问题图目录: {OUT_POS}")
    return 0 if checks["all_passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
