"""校样渲染: 两色套印合成与并排对比预览。"""

from __future__ import annotations

from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

from .geometry import paper_gaps, shift_plate

PAPER_RGB = (255, 252, 246)      # 偏暖的纸色
GAP_RGB = (214, 0, 214)          # 露白标记: 品红
NEW_INK_RGB = (220, 0, 0)         # 新增着墨标记: 红色描边/网点
HEADER_H = 26
PANEL_GAP = 12
LEGEND_H = 56


def parse_hex_color(text: str) -> tuple[int, int, int]:
    """解析 #RRGGBB / RRGGBB 形式的预览颜色。"""
    t = text.strip().lstrip("#")
    if len(t) != 6:
        raise ValueError(f"颜色 {text!r} 不是 #RRGGBB 形式")
    try:
        r, g, b = (int(t[i : i + 2], 16) for i in (0, 2, 4))
    except ValueError as exc:
        raise ValueError(f"颜色 {text!r} 含非十六进制字符") from exc
    return r, g, b


def composite(
    plate_a: np.ndarray,
    plate_b: np.ndarray,
    color_a: tuple[int, int, int],
    color_b: tuple[int, int, int],
    order: str = "A-B",
) -> np.ndarray:
    """按套印次序把两张色版叠印到纸色背景上, 返回 RGB 数组。

    order="A-B" 表示 A 在下、B 在上; 重叠像素显示后印(上层)的颜色,
    与实际叠印的覆盖关系一致。
    """
    if order not in ("A-B", "B-A"):
        raise ValueError("套印次序只支持 'A-B' 或 'B-A'")
    lower, upper = (plate_a, plate_b) if order == "A-B" else (plate_b, plate_a)
    lower_c = color_a if order == "A-B" else color_b
    upper_c = color_b if order == "A-B" else color_a

    h, w = lower.shape
    rgb = np.empty((h, w, 3), dtype=np.uint8)
    rgb[:, :] = PAPER_RGB
    rgb[lower.astype(bool)] = lower_c
    rgb[upper.astype(bool)] = upper_c  # 上层覆盖下层重叠处
    return rgb


def _new_ink_contour(new_ink: np.ndarray) -> np.ndarray:
    """新增着墨的外轮廓(与纸面相邻的新增像素), 便于在彩图上勾边。"""
    ink = new_ink.astype(bool)
    if not ink.any():
        return np.zeros_like(ink)
    padded = np.pad(ink, 1, constant_values=False)
    neighbor_ink = (
        padded[:-2, 1:-1]
        | padded[2:, 1:-1]
        | padded[1:-1, :-2]
        | padded[1:-1, 2:]
    )
    return ink & ~neighbor_ink  # 新增区域中至少一侧是纸面的像素 = 外轮廓


def render_panel(
    plate_a: np.ndarray,
    plate_b: np.ndarray,
    color_a: tuple[int, int, int],
    color_b: tuple[int, int, int],
    order: str,
    shift_a: tuple[int, int],
    shift_b: tuple[int, int],
    reference_ink: np.ndarray,
    new_ink: np.ndarray | None = None,
    marker_shift: tuple[int, int] | None = None,
) -> tuple[np.ndarray, int]:
    """渲染单个校样面板并统计露白像素数。

    两版各自按 ``shift_a`` / ``shift_b`` (dx, dy) 独立平移后叠印;
    露白以同一 reference_ink(套准状态下的两版并集)为基准计算。
    new_ink 给定时用红色勾出新增着墨轮廓并加网点, 标记按
    ``marker_shift`` 平移(应与被补色版的偏移一致)。
    """
    dxa, dya = shift_a
    dxb, dyb = shift_b
    sa = shift_plate(plate_a, dxa, dya)
    sb = shift_plate(plate_b, dxb, dyb)
    rgb = composite(sa, sb, color_a, color_b, order)

    gaps = paper_gaps(reference_ink, sa | sb)
    rgb[gaps] = GAP_RGB

    if new_ink is not None and new_ink.any():
        mdx, mdy = marker_shift if marker_shift is not None else (0, 0)
        shifted_new = shift_plate(new_ink, mdx, mdy)
        contour = _new_ink_contour(shifted_new)
        rgb[contour] = NEW_INK_RGB
        # 轮廓内部的新增像素加红色网点(棋盘格), 保持可透出下层墨色
        interior = shifted_new & ~contour
        yy, xx = np.indices(interior.shape)
        dots = interior & (((yy + xx) & 1) == 0)
        rgb[dots] = NEW_INK_RGB

    return rgb, int(gaps.sum())


def _header(text: str, width: int) -> Image.Image:
    img = Image.new("RGB", (width, HEADER_H), (235, 235, 235))
    draw = ImageDraw.Draw(img)
    draw.text((8, 5), text, fill=(0, 0, 0))
    return img


def build_preview(
    orig_a: np.ndarray,
    orig_b: np.ndarray,
    trapped_a: np.ndarray,
    trapped_b: np.ndarray,
    new_ink: np.ndarray,
    color_a: tuple[int, int, int],
    color_b: tuple[int, int, int],
    order: str,
    shift_a: tuple[int, int],
    shift_b: tuple[int, int],
    target_role: str,
    width_px: int,
) -> Image.Image:
    """2x2 并排预览: 上行套准、下行按偏移平移; 左原色版、右补边后。

    shift_a / shift_b 是两版各自的 (dx, dy)。新增着墨标记跟随被补
    色版(target_role 指定 A 或 B)使用同一偏移。
    """
    h, w = orig_a.shape
    reference_ink = orig_a | orig_b  # 两套对比共用同一露白基准
    zero = (0, 0)

    aligned_orig, gap0_orig = render_panel(
        orig_a, orig_b, color_a, color_b, order, zero, zero, reference_ink
    )
    aligned_trap, gap0_trap = render_panel(
        trapped_a, trapped_b, color_a, color_b, order, zero, zero,
        reference_ink, new_ink, zero,
    )
    shifted_orig, gap_orig = render_panel(
        orig_a, orig_b, color_a, color_b, order, shift_a, shift_b, reference_ink
    )
    # 新增标记属于被补色版: 补 A 随 shift_a, 补 B 随 shift_b
    marker_shift = shift_a if target_role == "A" else shift_b
    shifted_trap, gap_trap = render_panel(
        trapped_a, trapped_b, color_a, color_b, order,
        shift_a, shift_b, reference_ink, new_ink, marker_shift,
    )

    offset_text = f"shift A={shift_a} B={shift_b}"
    titles = [
        f"1) ORIGINAL  aligned (gap px: {gap0_orig})",
        f"2) TRAPPED {target_role} +{width_px}px  aligned (gap px: {gap0_trap})",
        f"3) ORIGINAL  {offset_text} (gap px: {gap_orig})",
        f"4) TRAPPED   {offset_text} (gap px: {gap_trap})",
    ]
    panels = [aligned_orig, aligned_trap, shifted_orig, shifted_trap]

    canvas_w = 2 * w + PANEL_GAP
    canvas_h = 2 * (h + HEADER_H) + PANEL_GAP + LEGEND_H
    canvas = Image.new("RGB", (canvas_w, canvas_h), (255, 255, 255))

    for idx, (title, panel) in enumerate(zip(titles, panels)):
        col, row = idx % 2, idx // 2
        x = col * (w + PANEL_GAP)
        y = row * (h + HEADER_H + PANEL_GAP)
        canvas.paste(_header(title, w), (x, y))
        canvas.paste(Image.fromarray(panel, mode="RGB"), (x, y + HEADER_H))

    legend = ImageDraw.Draw(canvas)
    ly = canvas_h - LEGEND_H + 6
    legend.text((8, ly), f"order: {order}   color A: #{_hex(color_a)}   "
                         f"color B: #{_hex(color_b)}", fill=(0, 0, 0))
    legend.text((8, ly + 18), "magenta = paper gap (should have ink, now bare)",
                fill=GAP_RGB)
    legend.text((8, ly + 36), "red outline/dots = newly added trap ink",
                fill=NEW_INK_RGB)
    return canvas


def _hex(color: tuple[int, int, int]) -> str:
    return "".join(f"{c:02X}" for c in color)


def save_preview(image: Image.Image, path: str | Path) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    image.save(path, format="PNG")
