#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
exposure_fuse.py — 同机位双曝光 PNG 融合工具

用途
----
同一固定机位拍摄的快/慢曝光两张 sRGB PNG，融合成一张明暗细节都保留的展示图，
并输出供修图师核对的区域图（region map）与文字报告。

算法概述
--------
1. sRGB 解码到线性光，分别除以各自曝光时间，得到可互相比较的"辐射亮度"尺度。
2. 每个像素按 sRGB 三通道中最不可靠的通道计算权重（接近 0 或接近饱和的通道
   权重为 0），静态区域按权重加权平均 —— 一张图里被裁剪的通道不会把另一张
   图里有效的颜色冲掉。
3. 曝光补偿后仍明显不一致的连续区域判定为移动物体，该区域整体采用参考图，
   边缘做羽化过渡，避免同一物体两个位置的轮廓同时出现。
4. 两张图都不可靠（双高光溢出 / 双暗部缺失）的区域在区域图中单独标色，
   与移动区域可区分；报告中逐区域列出位置与使用的源图。
5. 输出曝光时间固定为两曝光的几何平均值，与参考图选择无关 —— 换参考图
   重新生成时，静态色块的相对亮度次序保持一致。

用法
----
    python3 exposure_fuse.py 快曝光.png 慢曝光.png \
        --time-a 0.125 --time-b 1.0 --ref b \
        --out fused.png --map regions.png --report report.txt

曝光时间单位任意（秒/毫秒均可），只要两个参数单位一致。
"""

import argparse
import os
import sys
from collections import deque

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont


# ---------------------------------------------------------------- sRGB <-> 线性

def srgb_to_linear(v):
    v = np.asarray(v, dtype=np.float32)
    return np.where(v <= 0.04045, v / 12.92,
                    ((v + 0.055) / 1.055) ** 2.4)


def linear_to_srgb(v):
    v = np.clip(v, 0.0, 1.0)
    return np.where(v <= 0.0031308, v * 12.92,
                    1.055 * np.power(np.maximum(v, 1e-12), 1.0 / 2.4) - 0.055)


# ---------------------------------------------------------------- 可靠性权重

def channel_weight(v):
    """sRGB 值 -> 通道可靠性（梯形：近 0 与近饱和处为 0，中段为 1）。"""
    lo0, lo1, hi1, hi0 = 0.004, 0.06, 0.93, 0.995
    up = np.clip((v - lo0) / (lo1 - lo0), 0.0, 1.0)
    down = np.clip((hi0 - v) / (hi0 - hi1), 0.0, 1.0)
    return up * down


def pixel_weight(srgb):
    """任一通道不可靠则整像素不可靠（颜色已被裁剪通道污染）。"""
    return channel_weight(srgb).min(axis=2)


# ---------------------------------------------------------------- 形态学 / 标记

def _filter_mask(mask, filt, size):
    img = Image.fromarray((mask * 255).astype(np.uint8))
    return np.asarray(img.filter(filt(size))) > 127


def dilate(mask, size):
    return _filter_mask(mask, ImageFilter.MaxFilter, size)


def erode(mask, size):
    return _filter_mask(mask, ImageFilter.MinFilter, size)


def close(mask, size):
    return erode(dilate(mask, size), size)


def open_(mask, size):
    return dilate(erode(mask, size), size)


def blur_mask(mask, radius):
    img = Image.fromarray((mask * 255).astype(np.uint8))
    return np.asarray(img.filter(ImageFilter.GaussianBlur(radius)),
                      dtype=np.float32) / 255.0


def label_components(mask, min_area):
    """4-连通标记，返回 (labels, [组件像素列表])，小于 min_area 的丢弃。"""
    h, w = mask.shape
    visited = np.zeros((h, w), dtype=bool)
    labels = np.zeros((h, w), dtype=np.int32)
    comps = []
    ys, xs = np.nonzero(mask)
    for y0, x0 in zip(ys.tolist(), xs.tolist()):
        if visited[y0, x0]:
            continue
        q = deque([(y0, x0)])
        visited[y0, x0] = True
        pts = []
        while q:
            y, x = q.popleft()
            pts.append((y, x))
            for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                ny, nx = y + dy, x + dx
                if 0 <= ny < h and 0 <= nx < w and mask[ny, nx] \
                        and not visited[ny, nx]:
                    visited[ny, nx] = True
                    q.append((ny, nx))
        if len(pts) >= min_area:
            comps.append(pts)
            for (y, x) in pts:
                labels[y, x] = len(comps)
    return labels, comps


# ---------------------------------------------------------------- 区域图

# 类别 -> (颜色, 中文图例, 英文图例)
CAT_STATIC_BOTH = 0
CAT_ONLY_A = 1
CAT_ONLY_B = 2
CAT_MOVING = 3
CAT_MOVING_UNREL = 4
CAT_BLOWN = 5
CAT_CRUSHED = 6

CAT_STYLE = {
    CAT_STATIC_BOTH:  ((110, 110, 110), "静态·双源融合",
                       "static: both exposures fused"),
    CAT_ONLY_A:       ((80, 170, 90),   "静态·仅A可靠(取A)",
                       "static: only A reliable (used A)"),
    CAT_ONLY_B:       ((230, 150, 50),  "静态·仅B可靠(取B)",
                       "static: only B reliable (used B)"),
    CAT_MOVING:       ((220, 60, 60),   "移动区域(以参考图为准)",
                       "moving object (reference image)"),
    CAT_MOVING_UNREL: ((200, 60, 200),  "移动且曝光不可靠",
                       "moving + unreliable exposure"),
    CAT_BLOWN:        ((240, 220, 60),  "双图高光溢出",
                       "both clipped (highlight)"),
    CAT_CRUSHED:      ((60, 90, 220),   "双图暗部缺失",
                       "both clipped (shadow)"),
}

_CJK_FONT_CANDIDATES = [
    "/System/Library/Fonts/PingFang.ttc",
    "/System/Library/Fonts/STHeiti Light.ttc",
    "/System/Library/Fonts/Hiragino Sans GB.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
]


def _load_font(size):
    """返回 (font, 是否支持中文)。"""
    for path in _CJK_FONT_CANDIDATES:
        if os.path.exists(path):
            try:
                return ImageFont.truetype(path, size), True
            except OSError:
                continue
    return ImageFont.load_default(), False


def render_region_map(category, path):
    h, w = category.shape
    img = np.zeros((h, w, 3), dtype=np.uint8)
    for cat, style in CAT_STYLE.items():
        img[category == cat] = style[0]
    map_img = Image.fromarray(img)

    # 底部图例条
    font, has_cjk = _load_font(16)
    strip_h = 8 + len(CAT_STYLE) * 24 + 8
    canvas = Image.new("RGB", (max(w, 560), h + strip_h), (30, 30, 30))
    canvas.paste(map_img, (0, 0))
    draw = ImageDraw.Draw(canvas)
    y = h + 8
    for cat in sorted(CAT_STYLE):
        color, zh, en = CAT_STYLE[cat]
        draw.rectangle([8, y + 3, 24, y + 19], fill=color)
        draw.text((32, y + 2), zh if has_cjk else en,
                  fill=(230, 230, 230), font=font)
        y += 24
    canvas.save(path)


# ---------------------------------------------------------------- 主流程

def load_png(path, tag):
    if not os.path.isfile(path):
        raise SystemExit(f"错误：找不到{tag}文件：{path}")
    try:
        img = Image.open(path)
        img.load()
    except Exception as exc:
        raise SystemExit(f"错误：{tag}无法作为图像打开：{path}（{exc}）")
    if img.format != "PNG":
        raise SystemExit(f"错误：{tag}不是 PNG 文件：{path}（实际格式 {img.format}）")
    return np.asarray(img.convert("RGB"), dtype=np.float32) / 255.0


def fuse(img_a, img_b, t_a, t_b, ref, diff_thresh, abs_thresh, feather):
    """返回 (输出sRGB图, 类别图, 各掩码 dict, 输出曝光时间)。"""
    lin_a = srgb_to_linear(img_a) / t_a   # 曝光补偿后的辐射亮度
    lin_b = srgb_to_linear(img_b) / t_b

    w_a = pixel_weight(img_a)
    w_b = pixel_weight(img_b)

    # ---- 静态区域加权融合 ----
    w_sum = w_a + w_b
    eps = 1e-6
    fused = (w_a[..., None] * lin_a + w_b[..., None] * lin_b) \
        / np.maximum(w_sum, eps)[..., None]
    both_bad = (w_a < 0.03) & (w_b < 0.03)
    fused[both_bad] = 0.5 * (lin_a[both_bad] + lin_b[both_bad])

    # ---- 移动区域检测（只在两张都可靠处比较，避免把裁剪误判为移动）----
    # 相对差异 + 绝对差异双重阈值：暗部曝光噪声相对值大但绝对值小，
    # 仅靠相对阈值会把整张暗背景误判为移动。
    denom = 0.5 * (lin_a + lin_b) + 2e-3
    abs_diff = np.abs(lin_a - lin_b).max(axis=2)
    rel_diff = abs_diff / denom.max(axis=2)
    reliable = (w_a > 0.15) & (w_b > 0.15)
    moving = (rel_diff > diff_thresh) & (abs_diff > abs_thresh) & reliable
    diff_raw = moving.copy()
    moving = open_(close(moving, 9), 3)

    h, w = moving.shape
    min_area = max(150, int(0.0002 * h * w))
    move_labels, move_comps = label_components(moving, min_area)
    moving_core = move_labels > 0
    # 外扩 + 羽化，边缘平滑过渡，避免同一物体两个位置的轮廓同时出现。
    # PIL 高斯过渡带很宽，需先充分外扩再做对比度拉伸，保证区域内部
    # （含边缘）alpha 饱和为 1，软过渡只落在外围的静态背景上。
    moving_grown = dilate(moving_core, 15) if moving_core.any() else moving_core
    region_alpha = blur_mask(moving_grown, feather)
    region_alpha = np.clip((region_alpha - 0.2) / 0.6, 0.0, 1.0)
    # 区域内与另一张图一致的像素是静态背景，仍用双源融合结果（数值与参考图
    # 相同，但噪声更低）；只有真正不一致的像素才强制取参考图。
    if moving_core.any():
        # 膨胀 15（±7px）再羽化；PIL 高斯过渡带很宽，块边缘处模糊值只有
        # ~0.75，直接当 alpha 会让含"另一位置"的底图漏出。做对比度拉伸，
        # 保证进入不一致区 2~3px 内 alpha 即饱和为 1。
        diff_in = dilate(diff_raw & (move_labels > 0), 15)
        diff_alpha = blur_mask(diff_in, 3.0)
        diff_alpha = np.clip((diff_alpha - 0.25) / 0.5, 0.0, 1.0)
        alpha = (region_alpha * diff_alpha)[..., None]
    else:
        alpha = region_alpha[..., None]

    ref_lin = lin_a if ref == "a" else lin_b
    out_lin = alpha * ref_lin + (1.0 - alpha) * fused[..., :]

    # ---- 双图都不可靠的区域 ----
    both_bad = close(open_(both_bad, 3), 5)
    bad_labels, bad_comps = label_components(both_bad, min_area)
    both_bad = bad_labels > 0
    mean_srgb = 0.5 * (img_a.mean(axis=2) + img_b.mean(axis=2))
    blown = both_bad & (mean_srgb >= 0.5)
    crushed = both_bad & ~blown.astype(bool) if both_bad.any() else both_bad

    # ---- 类别图（分类用平滑后的权重，避免噪声造成逐像素抖动）----
    category = np.full((h, w), CAT_STATIC_BOTH, dtype=np.int32)
    w_a_s = blur_mask((w_a > 0.05), 2.0) > 0.5
    w_b_s = blur_mask((w_b > 0.05), 2.0) > 0.5
    only_a = w_a_s & ~w_b_s
    only_b = w_b_s & ~w_a_s
    category[only_a] = CAT_ONLY_A
    category[only_b] = CAT_ONLY_B
    category[crushed] = CAT_CRUSHED
    category[blown] = CAT_BLOWN
    category[moving_core] = CAT_MOVING
    category[moving_core & both_bad] = CAT_MOVING_UNREL

    t_out = (t_a * t_b) ** 0.5  # 与参考图选择无关，保证静态亮度次序一致
    out_srgb = linear_to_srgb(out_lin * t_out)

    masks = {
        "moving_core": moving_core, "move_comps": move_comps,
        "blown": blown, "crushed": crushed,
        "bad_labels": bad_labels, "bad_comps": bad_comps,
        "only_a": only_a, "only_b": only_b,
    }
    return out_srgb, category, masks, t_out


def _region_info(pts):
    ys = [p[0] for p in pts]
    xs = [p[1] for p in pts]
    return {
        "bbox": (min(xs), min(ys), max(xs), max(ys)),
        "area": len(pts),
        "center": (sum(xs) / len(xs), sum(ys) / len(ys)),
    }


def write_report(path, args, masks, category, t_out):
    h, w = category.shape
    total = h * w
    ref_name = "A" if args.ref == "a" else "B"
    lines = []
    add = lines.append
    add("曝光融合报告")
    add("=" * 60)
    add(f"图像 A：{args.image_a}（曝光时间 {args.time_a}）")
    add(f"图像 B：{args.image_b}（曝光时间 {args.time_b}）")
    add(f"参考图：{ref_name}（移动物体区域以此图为准）")
    add(f"输出曝光时间：{t_out:.6g}（两曝光的几何平均，与参考图选择无关）")
    add(f"图像尺寸：{w} x {h}")
    add("")
    add("一、整图分类统计")
    add("-" * 60)
    names = {
        CAT_STATIC_BOTH: "静态·双源加权融合",
        CAT_ONLY_A: "静态·仅 A 可靠（取 A）",
        CAT_ONLY_B: "静态·仅 B 可靠（取 B）",
        CAT_MOVING: "移动区域（取参考图）",
        CAT_MOVING_UNREL: "移动且曝光不可靠（取参考图）",
        CAT_BLOWN: "双图高光溢出（无可靠曝光）",
        CAT_CRUSHED: "双图暗部缺失（无可靠曝光）",
    }
    for cat in sorted(names):
        n = int((category == cat).sum())
        add(f"  {names[cat]:<28} {n:>10} px  ({100.0 * n / total:6.2f}%)")
    add("")
    add("二、移动区域明细（源图：参考图 %s）" % ref_name)
    add("-" * 60)
    if not masks["move_comps"]:
        add("  （未检测到移动区域）")
    for i, pts in enumerate(masks["move_comps"], 1):
        info = _region_info(pts)
        x0, y0, x1, y1 = info["bbox"]
        cx, cy = info["center"]
        add(f"  移动区 #{i}: 位置 bbox=({x0},{y0})-({x1},{y1}), "
            f"中心=({cx:.0f},{cy:.0f}), 面积={info['area']} px, 源图={ref_name}")
    add("")
    add("三、双图均无可靠曝光的区域明细（源图：两图加权平均，仅供参考）")
    add("-" * 60)
    if not masks["bad_comps"]:
        add("  （未检测到此类区域）")
    for i, pts in enumerate(masks["bad_comps"], 1):
        info = _region_info(pts)
        x0, y0, x1, y1 = info["bbox"]
        cx, cy = info["center"]
        kind = "高光溢出" if masks["blown"][pts[0][0], pts[0][1]] else "暗部缺失"
        add(f"  失效区 #{i} [{kind}]: bbox=({x0},{y0})-({x1},{y1}), "
            f"中心=({cx:.0f},{cy:.0f}), 面积={info['area']} px")
    add("")
    add("说明：区域图（region map）中颜色含义见图上 legend；")
    add("移动区域边缘已羽化，与静态融合底图平滑过渡。")
    text = "\n".join(lines) + "\n"
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)
    return text


def main(argv=None):
    p = argparse.ArgumentParser(
        description="同机位双曝光 PNG 融合：保留亮暗部细节，移动物体以参考图为准，"
                    "并输出供核对的区域图与报告。",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter)
    p.add_argument("image_a", help="第一张 PNG（图像 A）")
    p.add_argument("image_b", help="第二张 PNG（图像 B）")
    p.add_argument("--time-a", type=float, required=True,
                   help="图像 A 的曝光时间（与 --time-b 单位一致即可）")
    p.add_argument("--time-b", type=float, required=True,
                   help="图像 B 的曝光时间")
    p.add_argument("--ref", choices=["a", "b"], required=True,
                   help="参考图：移动区域以哪张为准（a 或 b）")
    p.add_argument("--out", default="fused.png", help="融合结果输出路径")
    p.add_argument("--map", default="regions.png", help="区域图输出路径")
    p.add_argument("--report", default="report.txt", help="文字报告输出路径")
    p.add_argument("--diff-thresh", type=float, default=0.12,
                   help="移动检测的相对差异阈值")
    p.add_argument("--abs-thresh", type=float, default=0.02,
                   help="移动检测的绝对差异阈值（曝光补偿后的辐射亮度）")
    p.add_argument("--feather", type=float, default=5.0,
                   help="移动区域边缘羽化半径（像素）")
    args = p.parse_args(argv)

    if args.time_a is None or args.time_b is None or args.ref is None:
        p.error("必须提供 --time-a、--time-b 与 --ref")
    if args.time_a <= 0 or args.time_b <= 0:
        p.error(f"曝光时间必须为正数（收到 time-a={args.time_a}, "
                f"time-b={args.time_b}）")

    img_a = load_png(args.image_a, "图像 A")
    img_b = load_png(args.image_b, "图像 B")
    if img_a.shape != img_b.shape:
        raise SystemExit(
            f"错误：两张图像尺寸不同，无法融合："
            f"A 为 {img_a.shape[1]}x{img_a.shape[0]}，"
            f"B 为 {img_b.shape[1]}x{img_b.shape[0]}。"
            f"本工具只处理相机位置不变、等尺寸的连拍照片。")

    out_srgb, category, masks, t_out = fuse(
        img_a, img_b, args.time_a, args.time_b, args.ref,
        args.diff_thresh, args.abs_thresh, args.feather)

    Image.fromarray((out_srgb * 255.0 + 0.5).astype(np.uint8)).save(args.out)
    render_region_map(category, args.map)
    report = write_report(args.report, args, masks, category, t_out)

    sys.stdout.write(report)
    print(f"已保存：融合结果 {args.out}，区域图 {args.map}，报告 {args.report}")
    print("原始输入文件未做修改。")


if __name__ == "__main__":
    main()
