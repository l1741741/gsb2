"""可视化输出：套色方向叠图与逐标记局部裁图。"""
import os

from . import imutil, pngio


def _ink_color(name, colors):
    """黑色箭头在深色底上看不清，提亮处理；其余用墨色本身。"""
    rgb = colors.get(name, (255, 0, 0))
    if sum(rgb) < 200:
        return (255, 120, 40)  # 黑墨用醒目橙代替
    return rgb


def render_overlay(smp_rows, w, h, colors_result, colors, factor, mag, out_path):
    """在抽样图（降采样副本）上画每个标记的偏移箭头。

    箭头起点 = 公共变换后的期望位置，终点 = 起点 + 实测偏差 * mag。
    """
    canvas = [bytearray(r) for r in smp_rows]
    for name, res in colors_result.items():
        color = _ink_color(name, colors)
        for m in res["marks"]:
            ex, ey = m["expected"][0] / factor, m["expected"][1] / factor
            mx, my = m["measured"][0] / factor, m["measured"][1] / factor
            dx, dy = (mx - ex) * mag, (my - ey) * mag
            imutil.draw_circle_outline(canvas, w, h, ex, ey, 4, color)
            if abs(dx) + abs(dy) < 1.5:
                imutil.draw_disc(canvas, w, h, ex, ey, 2, color)
            else:
                imutil.draw_arrow(canvas, w, h, ex, ey, ex + dx, ey + dy, color)
    pngio.write_png(out_path, w, h, canvas)


def render_crops(ref_rows, smp_rows, colors_result, colors, factor,
                 crop_half, out_dir, upscale=6):
    """每个标记一张对照裁图：左=参考（以参考位置为中心），
    右=抽样（以公共变换后的期望位置为中心）。红十字=期望位置，
    绿十字=实测质心。坐标均为降采样图坐标。"""
    os.makedirs(out_dir, exist_ok=True)
    rw, rh = len(ref_rows[0]) // 3, len(ref_rows)
    sw, sh = len(smp_rows[0]) // 3, len(smp_rows)
    size = 2 * crop_half + 1
    gap = 2
    for name, res in colors_result.items():
        for m in res["marks"]:
            rx, ry = m["ref"][0] / factor, m["ref"][1] / factor
            ex, ey = m["expected"][0] / factor, m["expected"][1] / factor
            mx, my = m["measured"][0] / factor, m["measured"][1] / factor
            left, _, _ = imutil.crop(ref_rows, rw, rh, rx, ry, crop_half)
            right, _, _ = imutil.crop(smp_rows, sw, sh, ex, ey, crop_half)
            # 参考图中心即参考位置；抽样图中心即期望位置
            imutil.draw_cross_marker(left, size, size, crop_half, crop_half,
                                     (220, 0, 0), size=4)
            imutil.draw_cross_marker(right, size, size, crop_half, crop_half,
                                     (220, 0, 0), size=4)
            # 实测质心相对期望位置的偏移画在抽样裁图上
            ox = crop_half + (mx - ex)
            oy = crop_half + (my - ey)
            imutil.draw_cross_marker(right, size, size, ox, oy,
                                     (0, 160, 0), size=4)
            left, lw, lh = imutil.upscale_nearest(left, size, size, upscale)
            right, _, _ = imutil.upscale_nearest(right, size, size, upscale)
            w2 = lw * 2 + gap
            canvas = [bytearray((160, 160, 160) * w2) for _ in range(lh)]
            imutil.paste(canvas, w2, lh, left, lw, lh, 0, 0)
            imutil.paste(canvas, w2, lh, right, lw, lh, lw + gap, 0)
            pngio.write_png(os.path.join(out_dir, f"{m['id']}.png"), w2, lh, canvas)
