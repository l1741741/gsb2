"""自带资产的确定性生成器。

产出（``python -m lutproof.cli assets`` 或 ``scripts/make_fixtures.py`` 重建）：

* ``luts/identity.cube``       —— 33³ 恒等表（N-1=32 为 2 的幂，格坐标精确）；
* ``luts/warm-tint-17.cube``   —— 17³ 暖调偏色表（非线性通道曲线，美术向）；
* ``luts/rb-swap-2.cube``      —— 2³ R<->B 交换表（仿射置换，插值精确）；
* ``luts/warm-bias-2.cube``    —— 2³ 暖偏仿射表（数值核对用）；
* ``cards/boundary-card-8.png`` / ``boundary-card-16.png``
  及同名 ``.manifest.json`` —— 边界色卡：12 条棱、两个外表面、8 个角点，
  色值就是格坐标 K/5（N=6，步长对 255 与 65535 都整除，中心像素可逐码核对）；
* ``samples/still-gradient-16.png`` —— 16 位 RGB 程序静帧（全量程渐变+色块）；
* ``samples/product-transparent-8.png`` / ``-16.png`` —— 带柔和浅色边缘与
  阴影的透明产品图（8/16 位同场景）。

所有内容由代码确定性生成，没有随机数，可随时重建并与 manifest 核对。
"""
from __future__ import annotations

import json
import math
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

from .colorconv import MAX_CODE, norm_to_code
from .font5x7 import draw_text_on
from .lut import LUT3D, affine_lut, channel_swap_lut, identity_lut, write_cube
from .pngcodec import COLOR_TYPE_RGB, COLOR_TYPE_RGBA, PNGImage, write_png

CARD_N = 6  # 边界色卡的格数：N-1=5 同时整除 255 与 65535


# ---------------------------------------------------------------------------
# 内置 LUT
# ---------------------------------------------------------------------------

def build_identity() -> LUT3D:
    return identity_lut(33, title="Identity 33x33x33 (lutproof bundled)")


def build_warm_tint() -> LUT3D:
    """暖调胶片偏色：暗部抬红、压蓝，带幂曲线对比。节点值为通道函数采样。"""
    n = 17
    r = [0.0] * n ** 3
    g = [0.0] * n ** 3
    b = [0.0] * n ** 3

    def clamp01(v: float) -> float:
        return 0.0 if v < 0.0 else (1.0 if v > 1.0 else v)

    def fr(x: float) -> float:  # 暖：提红、提暗部
        return clamp01(x ** 0.92 + 0.015)

    def fg(x: float) -> float:
        return clamp01(x ** 0.99 + 0.004)

    def fb(x: float) -> float:  # 压蓝、略降高光
        return clamp01((x ** 1.06) * 0.97 - 0.008)

    for ib in range(n):
        zb = ib / (n - 1)
        for ig in range(n):
            yg = ig / (n - 1)
            for ir in range(n):
                xr = ir / (n - 1)
                i = (ib * n + ig) * n + ir
                r[i] = fr(xr)
                g[i] = fg(yg)
                b[i] = fb(zb)
    return LUT3D(size=n, r=r, g=g, b=b, title="Warm tint 17 (lutproof bundled)")


def build_rb_swap() -> LUT3D:
    return channel_swap_lut(2, title="R-B swap 2 (lutproof bundled)")


def build_warm_bias() -> LUT3D:
    """精确仿射暖偏：R=0.90r+0.05, G=0.95g, B=0.85b+0.02。"""
    return affine_lut(
        2,
        fr=(0.90, 0.05),
        fg=(0.95, 0.00),
        fb=(0.85, 0.02),
        title="Warm bias affine 2 (lutproof bundled)",
    )


def warm_bias_map(r: float, g: float, b: float) -> Tuple[float, float, float]:
    """与 :func:`build_warm_bias` 完全一致的解析映射，供核对脚本使用。"""
    return (0.90 * r + 0.05, 0.95 * g, 0.85 * b + 0.02)


BUNDLED_LUTS = {
    "identity.cube": build_identity,
    "warm-tint-17.cube": build_warm_tint,
    "rb-swap-2.cube": build_rb_swap,
    "warm-bias-2.cube": build_warm_bias,
}


# ---------------------------------------------------------------------------
# 边界色卡（带 manifest）
# ---------------------------------------------------------------------------

@dataclass
class _CodeCanvas:
    width: int
    height: int
    depth: int
    pixels: List[int]

    def __init__(self, width: int, height: int, depth: int, bg_norm=(0.965, 0.965, 0.965)):
        self.width = width
        self.height = height
        self.depth = depth
        br = norm_to_code(bg_norm[0], depth)
        bg = norm_to_code(bg_norm[1], depth)
        bb = norm_to_code(bg_norm[2], depth)
        self.pixels = [0] * (width * height * 3)
        for i in range(0, len(self.pixels), 3):
            self.pixels[i] = br
            self.pixels[i + 1] = bg
            self.pixels[i + 2] = bb

    def set_codes(self, x: int, y: int, c: Tuple[int, int, int]) -> None:
        if 0 <= x < self.width and 0 <= y < self.height:
            i = (y * self.width + x) * 3
            self.pixels[i], self.pixels[i + 1], self.pixels[i + 2] = c

    def fill_rect(self, x0: int, y0: int, x1: int, y1: int,
                  c: Tuple[int, int, int]) -> None:
        x0 = max(0, x0)
        y0 = max(0, y0)
        x1 = min(self.width, x1)
        y1 = min(self.height, y1)
        for y in range(y0, y1):
            base = (y * self.width + x0) * 3
            for _x in range(x0, x1):
                self.pixels[base] = c[0]
                self.pixels[base + 1] = c[1]
                self.pixels[base + 2] = c[2]
                base += 3

    def outline(self, x0: int, y0: int, x1: int, y1: int,
                c: Tuple[int, int, int], t: int = 1) -> None:
        for k in range(t):
            self.fill_rect(x0, y0 + k, x1, y0 + k + 1, c)
            self.fill_rect(x0, y1 - 1 - k, x1, y1 - k, c)
            self.fill_rect(x0 + k, y0, x0 + k + 1, y1, c)
            self.fill_rect(x1 - 1 - k, y0, x1 - k, y1, c)

    def put8(self, x: int, y: int, c8: Tuple[int, int, int]) -> None:
        m = MAX_CODE[self.depth]
        self.set_codes(
            x, y,
            (norm_to_code(c8[0] / 255.0, self.depth),
             norm_to_code(c8[1] / 255.0, self.depth),
             norm_to_code(c8[2] / 255.0, self.depth)),
        )

    def text(self, x: int, y: int, text: str, c8: Tuple[int, int, int],
             scale: int = 1) -> None:
        draw_text_on(self.put8, x, y, text, c8, scale=scale)


def boundary_card(depth: int = 8) -> Tuple[PNGImage, Dict[str, Any]]:
    """生成边界色卡 PNG 与 manifest。

    每个色块中心像素的 RGB 码值严格等于其格坐标（在该位深下整除）。
    """
    if depth not in (8, 16):
        raise ValueError("色卡位深只能是 8 或 16")
    m = MAX_CODE[depth]
    step = m // (CARD_N - 1)
    assert step * (CARD_N - 1) == m

    M = 28
    W = 760
    canvas = _CodeCanvas(W, 900, depth)  # 高度随后按游标收紧
    swatches: List[Dict[str, Any]] = []
    dark8 = (45, 45, 45)
    mid8 = (90, 90, 90)
    border_codes = (norm_to_code(0.25, depth),) * 3

    def coord_codes(ir: int, ig: int, ib: int) -> Tuple[int, int, int]:
        return (ir * step, ig * step, ib * step)

    def add_swatch(sid: str, section: str, lattice: Tuple[int, int, int],
                   x: int, y: int, size: int) -> None:
        ir, ig, ib = lattice
        codes = coord_codes(ir, ig, ib)
        canvas.fill_rect(x, y, x + size, y + size, codes)
        canvas.outline(x, y, x + size, y + size, border_codes, 1)
        cx, cy = x + size // 2, y + size // 2
        swatches.append({
            "id": sid,
            "section": section,
            "lattice_index": [ir, ig, ib],
            "coord_norm": [ir / (CARD_N - 1), ig / (CARD_N - 1), ib / (CARD_N - 1)],
            "rect": [x, y, size, size],
            "center": [cx, cy],
            "expected_codes": list(codes),
        })

    y = M
    canvas.text(M, y, "LUT BOUNDARY CARD", dark8, scale=2)
    canvas.text(M + 2, y + 22,
                f"SWATCH RGB = GRID COORD K/{CARD_N-1}  N={CARD_N}  DEPTH={depth}BIT  "
                f"STEP={step}", mid8, scale=1)
    y += 44

    # ---- 1) 三条过原点的棱 ----
    canvas.text(M, y, "1) CUBE EDGES THROUGH ORIGIN (GRID POINTS + EDGE SAMPLES)",
                dark8, scale=1)
    y += 16
    edge_size = 46
    edge_gap = 10
    label_w = 210
    axes = [
        ("R-EDGE  G=0 B=0", lambda k: (k, 0, 0)),
        ("G-EDGE  R=0 B=0", lambda k: (0, k, 0)),
        ("B-EDGE  R=0 G=0", lambda k: (0, 0, k)),
    ]
    for label, fn in axes:
        canvas.text(M, y + edge_size // 2 - 3, label, dark8, scale=1)
        sx0 = M + label_w
        for k in range(CARD_N):
            x = sx0 + k * (edge_size + edge_gap)
            add_swatch(f"edge-{label[:1]}-k{k}", "edge", fn(k), x, y, edge_size)
            # 序号画在色块左上角，避开中心核对点
            canvas.text(x + 3, y + 2, str(k), (255, 255, 255)
                        if sum(coord_codes(*fn(k))) / 3 < m * 0.55 else (0, 0, 0),
                        scale=1)
        y += edge_size + 14
    y += 10

    # ---- 2) 两个最外层表面 B=0 / B=1 ----
    canvas.text(M, y, "2) OUTER FACES  B=0 AND B=1  (COL=R INDEX, ROW=G INDEX)",
                dark8, scale=1)
    y += 18
    face_sw = 40
    face_gap = 4
    grid_px = CARD_N * face_sw + (CARD_N - 1) * face_gap
    gutter_x = 16
    gutter_y = 14
    face_origins = [
        (M + 10, y + gutter_y + 12, 0, "FACE B=0 (IB=0)"),
        (M + 10 + gutter_x + grid_px + 78, y + gutter_y + 12, CARD_N - 1,
         f"FACE B=1 (IB={CARD_N-1})"),
    ]
    for fx, fy, ib, caption in face_origins:
        canvas.text(fx, y, caption, dark8, scale=1)
        # 列坐标（R 索引）
        for ir in range(CARD_N):
            cx = fx + ir * (face_sw + face_gap) + face_sw // 2 - 3
            canvas.text(cx, fy - 12, str(ir), mid8, scale=1)
        # 行坐标（G 索引；视觉从上到下 G 递减，与图像坐标一致）
        for row in range(CARD_N):
            ig = CARD_N - 1 - row
            cy = fy + row * (face_sw + face_gap) + face_sw // 2 - 3
            canvas.text(fx - 14, cy, str(ig), mid8, scale=1)
            for ir in range(CARD_N):
                x = fx + ir * (face_sw + face_gap)
                yy = fy + row * (face_sw + face_gap)
                add_swatch(f"face-B{ib}-r{ir}-g{ig}", "outer_face",
                           (ir, ig, ib), x, yy, face_sw)
    y = face_origins[0][1] + grid_px + 26

    # ---- 3) 八个角点 ----
    canvas.text(M, y, "3) EIGHT OUTER CORNER NODES  (R,G,B) EACH 0 OR 1",
                dark8, scale=1)
    y += 18
    corner_size = 44
    corner_gap = 14
    corners = [(ir, ig, ib) for ib in (0, 1) for ig in (0, 1) for ir in (0, 1)]
    for idx, lat in enumerate(corners):
        x = M + idx * (corner_size + corner_gap)
        add_swatch(f"corner-{''.join(str(v) for v in lat)}", "corner",
                   lat, x, y, corner_size)
        label = "(" + ",".join(str(v) for v in lat) + ")"
        tw = len(label) * 6 - 1
        canvas.text(x + corner_size // 2 - tw // 2, y + corner_size + 5,
                   label, dark8, scale=1)
    y += corner_size + 26 + M

    # 收紧画布高度（裁剪掉未用尾部）
    H = y
    pixels = canvas.pixels[: W * H * 3]
    img = PNGImage(width=W, height=H, bit_depth=depth, color_type=COLOR_TYPE_RGB,
                   pixels=pixels, source=f"boundary-card-{depth}.png")
    manifest = {
        "card": f"boundary-card-{depth}.png",
        "depth": depth,
        "width": W,
        "height": H,
        "grid_size": CARD_N,
        "step_code": step,
        "convention": "swatch center RGB code = lattice_index * step_code; "
                      "coordinate = index/(N-1); card is regenerated by lutproof.fixtures",
        "swatches": swatches,
    }
    return img, manifest


# ---------------------------------------------------------------------------
# 程序试样图
# ---------------------------------------------------------------------------

def build_still_16(width: int = 384, height: int = 256) -> PNGImage:
    """16 位 RGB 静帧：全量程 R/G/B 斜坡 + 暗部块、高光圆、中间灰块、肤色圆。"""
    pix: List[int] = [0] * (width * height * 3)
    for y in range(height):
        yn = y / (height - 1)
        for x in range(width):
            xn = x / (width - 1)
            r = xn
            g = yn
            b = (xn + yn) / 2.0
            # 暗部块（左下）
            if 24 <= x <= 120 and 150 <= y <= 232:
                r, g, b = 0.05, 0.06, 0.08
            # 中间灰块
            if 150 <= x <= 210 and 40 <= y <= 110:
                r = g = b = 0.5
            # 肤色圆（左上）
            if (x - 90) ** 2 + (y - 80) ** 2 <= 34 ** 2:
                r, g, b = 0.72, 0.52, 0.42
            # 高光圆（右上）
            if (x - 300) ** 2 + (y - 70) ** 2 <= 46 ** 2:
                r, g, b = 1.0, 0.98, 0.94
            # 中性参考线
            if y == 128:
                r = g = b = 0.5
            i = (y * width + x) * 3
            pix[i] = norm_to_code(r, 16)
            pix[i + 1] = norm_to_code(g, 16)
            pix[i + 2] = norm_to_code(b, 16)
    return PNGImage(width=width, height=height, bit_depth=16,
                    color_type=COLOR_TYPE_RGB, pixels=pix,
                    source="still-gradient-16.png")


def _sd_round_box(x: float, y: float, cx: float, cy: float,
                  hx: float, hy: float, rad: float) -> float:
    qx = abs(x - cx) - hx + rad
    qy = abs(y - cy) - hy + rad
    ax = max(qx, 0.0)
    ay = max(qy, 0.0)
    return math.hypot(ax, ay) + min(max(qx, qy), 0.0) - rad


def build_product(depth: int = 8, width: int = 256, height: int = 256) -> PNGImage:
    """透明产品图：浅色瓶身 + 抗锯齿浅色边 + 柔和阴影 + 瓶盖/标签。

    返回 RGBA；alpha=0 的背景像素 RGB 为 0（写实导出习惯），半透明边缘
    携带浅色 RGB，正是校样要核对的“浅色边”场景。
    """
    if depth not in (8, 16):
        raise ValueError("产品图位深只能是 8 或 16")
    n = width * height
    rgb = [[0.0, 0.0, 0.0] for _ in range(n)]  # 直通 alpha 颜色
    alpha = [0.0] * n

    def composite(idx: int, color: Tuple[float, float, float], a: float) -> None:
        a = 0.0 if a < 0 else (1.0 if a > 1 else a)
        if a <= 0.0:
            return
        A = alpha[idx]
        na = a + A * (1.0 - a)
        if na <= 0:
            return
        old = rgb[idx]
        rgb[idx][0] = (color[0] * a + old[0] * A * (1 - a)) / na
        rgb[idx][1] = (color[1] * a + old[1] * A * (1 - a)) / na
        rgb[idx][2] = (color[2] * a + old[2] * A * (1 - a)) / na
        alpha[idx] = na

    for y in range(height):
        for x in range(width):
            idx = y * width + x
            # 1) 柔和投影（椭圆，低 alpha 深色）
            dx = (x - 128) / 72.0
            dy = (y - 214) / 13.0
            d = dx * dx + dy * dy
            if d < 1.0:
                composite(idx, (0.02, 0.02, 0.03), 0.38 * (1.0 - d) ** 1.5)

            # 2) 瓶身（圆角矩形 + 纵向明暗 + 浅色 rim + 高光条）
            sd = _sd_round_box(x + 0.5, y + 0.5, 128, 140, 34, 62, 16)
            cov = 0.5 - sd
            if cov > 0.0:
                cov = min(1.0, cov)
                t = (y - (140 - 62)) / (2 * 62)
                base = (
                    0.86 + (0.62 - 0.86) * t,
                    0.84 + (0.60 - 0.84) * t,
                    0.79 + (0.56 - 0.79) * t,
                )
                rim = max(0.0, min(1.0, 1.0 - abs(sd) / 7.0))
                col = (
                    base[0] + (0.99 - base[0]) * rim * 0.85,
                    base[1] + (0.98 - base[1]) * rim * 0.85,
                    base[2] + (0.95 - base[2]) * rim * 0.85,
                )
                hl = math.exp(-(((x - 112) / 6.0) ** 2)) * 0.22
                col = (min(1.0, col[0] + hl), min(1.0, col[1] + hl),
                       min(1.0, col[2] + hl))
                composite(idx, col, cov)

            # 3) 瓶盖
            sd_cap = _sd_round_box(x + 0.5, y + 0.5, 128, 64, 16, 12, 5)
            cov_cap = min(1.0, max(0.0, 0.5 - sd_cap))
            if cov_cap > 0:
                tcap = (y - 52) / 24.0
                composite(idx, (0.24 + 0.05 * tcap, 0.25 + 0.05 * tcap,
                                0.28 + 0.05 * tcap), cov_cap)

            # 4) 标签
            sd_lab = _sd_round_box(x + 0.5, y + 0.5, 128, 140, 24, 20, 4)
            cov_lab = min(1.0, max(0.0, 0.5 - sd_lab))
            if cov_lab > 0:
                composite(idx, (0.94, 0.91, 0.83), cov_lab)
            # 标签上的两条刻线（硬边）
            if 112 <= x <= 144 and (132 <= y <= 133 or 140 <= y <= 141):
                composite(idx, (0.55, 0.50, 0.42), 1.0)

    pixels: List[int] = [0] * (n * 4)
    for i in range(n):
        pixels[i * 4] = norm_to_code(rgb[i][0], depth)
        pixels[i * 4 + 1] = norm_to_code(rgb[i][1], depth)
        pixels[i * 4 + 2] = norm_to_code(rgb[i][2], depth)
        pixels[i * 4 + 3] = norm_to_code(alpha[i], depth)
    return PNGImage(width=width, height=height, bit_depth=depth,
                    color_type=COLOR_TYPE_RGBA, pixels=pixels,
                    source=f"product-transparent-{depth}.png")


# ---------------------------------------------------------------------------
# 一次性写出全部资产
# ---------------------------------------------------------------------------

def write_assets(root: str | Path) -> Dict[str, Path]:
    root = Path(root)
    luts_dir = root / "luts"
    cards_dir = root / "cards"
    samples_dir = root / "samples"
    for d in (luts_dir, cards_dir, samples_dir):
        d.mkdir(parents=True, exist_ok=True)

    paths: Dict[str, Path] = {}
    for filename, builder in BUNDLED_LUTS.items():
        p = write_cube(builder(), luts_dir / filename)
        paths[f"lut:{filename}"] = p

    for depth in (8, 16):
        card, manifest = boundary_card(depth)
        cp = write_png(cards_dir / f"boundary-card-{depth}.png",
                       card.width, card.height, card.bit_depth,
                       card.color_type, card.pixels)
        mp = cards_dir / f"boundary-card-{depth}.manifest.json"
        mp.write_text(json.dumps(manifest, ensure_ascii=False, indent=2),
                      encoding="utf-8")
        paths[f"card:{depth}"] = cp
        paths[f"manifest:{depth}"] = mp

    still = build_still_16()
    paths["sample:still-16"] = write_png(
        samples_dir / "still-gradient-16.png", still.width, still.height,
        still.bit_depth, still.color_type, still.pixels)

    for depth in (8, 16):
        prod = build_product(depth)
        paths[f"sample:product-{depth}"] = write_png(
            samples_dir / f"product-transparent-{depth}.png", prod.width,
            prod.height, prod.bit_depth, prod.color_type, prod.pixels)

    return paths
