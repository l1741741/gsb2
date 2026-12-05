#!/usr/bin/env python3
"""seam_carve.py — 内容感知缩小（seam carving）本地命令。

用途：宽幅插画改成较窄横版（或纵向/双向缩小）时，优先裁掉变化不明显的
区域和「优先移除」遮罩范围，「保护」遮罩内的像素一个也不删。

输入：RGB/RGBA PNG + 目标宽高 + 保护/优先移除二值遮罩。
输出：缩小结果、在原图上标出实际移除路径的对照图、JSON 报告（各自独立
保存，绝不覆盖源文件）。

示例：
    python seam_carve.py art.png --target 320x300 \
        --protect protect.png --remove remove.png \
        --out out/art_small.png --overlay out/art_paths.png \
        --report out/art_report.json
"""

from __future__ import annotations

import argparse
import json
import os
import sys

import numpy as np
from PIL import Image

# 保护像素的代价：足够大，任何自然能量与移除奖励都压不过它。
PROTECT_COST = 1e12
# 优先移除遮罩的奖励（每像素），远大于单像素自然能量上限（约 6*255）。
REMOVE_BONUS = 1e6


# ---------------------------------------------------------------- 能量与路径

def compute_energy(img: np.ndarray) -> np.ndarray:
    """alpha 预乘后的梯度能量。

    透明像素的隐藏颜色先被 alpha 归零，因此：
    - 全透明区域能量为 0，路径天然优先经过（透明边可移除）；
    - 透明区域里残留的旧颜色不会制造假梯度，不影响选路。
    """
    rgb = img[..., :3].astype(np.float64)
    alpha = img[..., 3:4].astype(np.float64) / 255.0
    premul = rgb * alpha
    energy = np.zeros(img.shape[:2], dtype=np.float64)
    for c in range(3):
        ch = premul[..., c]
        gx = np.zeros_like(ch)
        gx[:, 1:-1] = np.abs(ch[:, 2:] - ch[:, :-2])
        gx[:, 0] = np.abs(ch[:, 1] - ch[:, 0])
        gx[:, -1] = np.abs(ch[:, -1] - ch[:, -2])
        gy = np.zeros_like(ch)
        gy[1:-1, :] = np.abs(ch[2:, :] - ch[:-2, :])
        gy[0, :] = np.abs(ch[1, :] - ch[0, :])
        gy[-1, :] = np.abs(ch[-1, :] - ch[-2, :])
        energy += gx + gy
    return energy


def find_seam(cost: np.ndarray) -> tuple[np.ndarray, float]:
    """经典动态规划找一条自上而下的最小代价竖直路径。"""
    h, w = cost.shape
    m = cost.copy()
    for i in range(1, h):
        left = np.empty(w)
        left[0] = np.inf
        left[1:] = m[i - 1, :-1]
        right = np.empty(w)
        right[-1] = np.inf
        right[:-1] = m[i - 1, 1:]
        m[i] += np.minimum(np.minimum(left, m[i - 1]), right)
    seam = np.empty(h, dtype=np.int64)
    seam[-1] = int(np.argmin(m[-1]))
    for i in range(h - 2, -1, -1):
        j = seam[i + 1]
        lo = max(0, j - 1)
        hi = min(w, j + 2)
        seam[i] = lo + int(np.argmin(m[i, lo:hi]))
    return seam, float(m[-1].min())


def remove_seam(arr: np.ndarray, seam: np.ndarray) -> np.ndarray:
    """按竖直路径从任意 HxW(xC) 数组中删掉每行一个像素。"""
    h, w = arr.shape[:2]
    keep = np.ones((h, w), dtype=bool)
    keep[np.arange(h), seam] = False
    return arr[keep].reshape(h, w - 1, *arr.shape[2:])


# ---------------------------------------------------------------- 主流程

class Blocked(Exception):
    """某一轴上已不存在不碰保护像素的路径。"""


def carve(img: np.ndarray, protect: np.ndarray, remove: np.ndarray,
          target_w: int, target_h: int, order: str = "auto"):
    """返回 (结果图, 原图坐标移除掩码, 报告 dict)。"""
    h0, w0 = img.shape[:2]
    # 每个当前像素对应原图的坐标，随每次删路同步更新。
    orig_x = np.broadcast_to(np.arange(w0, dtype=np.int32), (h0, w0)).copy()
    orig_y = np.broadcast_to(np.arange(h0, dtype=np.int32)[:, None], (h0, w0)).copy()
    removed_orig = np.zeros((h0, w0), dtype=bool)  # 原图坐标系

    cur = img
    prot = protect.copy()
    rem = remove.copy()
    sequence: list[str] = []
    blocked: dict[str, str] = {}

    def need_w() -> int:
        return cur.shape[1] - target_w

    def need_h() -> int:
        return cur.shape[0] - target_h

    def pick_axis() -> str | None:
        cand = []
        if need_w() > 0 and "w" not in blocked:
            cand.append("w")
        if need_h() > 0 and "h" not in blocked:
            cand.append("h")
        if not cand:
            return None
        if len(cand) == 1:
            return cand[0]
        if order == "width-first":
            return "w"
        if order == "height-first":
            return "h"
        # auto：哪一轴相对剩余量更大先缩哪轴，两轴交替推进、变形更均匀。
        rw = need_w() / max(target_w, 1)
        rh = need_h() / max(target_h, 1)
        return "w" if rw >= rh else "h"

    while True:
        axis = pick_axis()
        if axis is None:
            break
        # 横轴缩小 = 删竖直路径；纵轴缩小 = 转置后删竖直路径。
        if axis == "h":
            cur, prot, rem = (a.transpose(1, 0, *range(2, a.ndim)).copy()
                              for a in (cur, prot, rem))
            orig_x, orig_y = orig_x.T.copy(), orig_y.T.copy()
        energy = compute_energy(cur)
        cost = energy - REMOVE_BONUS * rem
        cost[prot] = PROTECT_COST
        seam, best = find_seam(cost)
        if best >= PROTECT_COST:
            # 所有路径都穿过保护带，此轴到此为止。
            dim = "宽度" if axis == "w" else "高度"
            blocked[axis] = (
                f"{dim}方向被横贯画面的保护带挡住：任何一条路径都必须穿过"
                f"保护像素，按保护要求停止该轴缩小"
            )
            if axis == "h":  # 转置回去
                cur, prot, rem = (a.transpose(1, 0, *range(2, a.ndim)).copy()
                                  for a in (cur, prot, rem))
                orig_x, orig_y = orig_x.T.copy(), orig_y.T.copy()
            continue
        rows = np.arange(cur.shape[0])
        removed_orig[orig_y[rows, seam], orig_x[rows, seam]] = True
        cur = remove_seam(cur, seam)
        prot = remove_seam(prot, seam)
        rem = remove_seam(rem, seam)
        orig_x = remove_seam(orig_x, seam)
        orig_y = remove_seam(orig_y, seam)
        sequence.append(axis)
        if axis == "h":
            cur, prot, rem = (a.transpose(1, 0, *range(2, a.ndim)).copy()
                              for a in (cur, prot, rem))
            orig_x, orig_y = orig_x.T.copy(), orig_y.T.copy()

    final_h, final_w = cur.shape[:2]
    gap_w = final_w - target_w
    gap_h = final_h - target_h
    reached = gap_w == 0 and gap_h == 0

    # 把路径序列压缩成 宽xN/高xN 段，便于人读；交替太密时截断。
    runs = []
    for a in sequence:
        if runs and runs[-1][0] == a:
            runs[-1][1] += 1
        else:
            runs.append([a, 1])
    parts = [f"{'宽' if a == 'w' else '高'}-{n}" for a, n in runs]
    if len(parts) > 12:
        parts = parts[:12] + [f"…共 {len(sequence)} 条"]
    seq_text = " → ".join(parts) or "（无需缩小）"

    reasons = list(blocked.values())
    if target_w > w0:
        reasons.append(f"目标宽度 {target_w} 大于原图宽度 {w0}，本工具只缩小不放大，宽度保持原样")
    if target_h > h0:
        reasons.append(f"目标高度 {target_h} 大于原图高度 {h0}，本工具只缩小不放大，高度保持原样")

    report = {
        "original_size": [w0, h0],
        "target_size": [target_w, target_h],
        "final_size": [final_w, final_h],
        "reached": reached,
        "order": order,
        "sequence": seq_text,
        "seams_removed": {"width": sequence.count("w"),
                          "height": sequence.count("h")},
        "remaining_gap": {"width": max(gap_w, 0), "height": max(gap_h, 0)},
        "blocked": bool(blocked),
        "reasons": reasons,
        # 供测试/复核：最终图每个像素在原图中的坐标。
        "_orig_x": orig_x,
        "_orig_y": orig_y,
    }
    return cur, removed_orig, report


# ---------------------------------------------------------------- 遮罩与输出

def load_mask(path: str, w: int, h: int, name: str) -> np.ndarray:
    m = Image.open(path).convert("L")
    if m.size != (w, h):
        raise SystemExit(f"{name} 遮罩尺寸 {m.size} 与图像 {(w, h)} 不一致")
    return np.asarray(m) >= 128


def make_overlay(orig: np.ndarray, removed_orig: np.ndarray) -> np.ndarray:
    """在原图上把实际移除的像素标红（半透明），其余保持原样。"""
    out = orig.copy()
    if out.shape[2] == 3:
        out = np.concatenate([out, np.full(out.shape[:2] + (1,), 255,
                                           dtype=out.dtype)], axis=2)
    red = np.array([255, 32, 32, 255], dtype=np.float64)
    blend = 0.55
    sel = removed_orig
    out_f = out.astype(np.float64)
    out_f[sel] = out_f[sel] * (1 - blend) + red * blend
    return out_f.astype(np.uint8)


def check_out_path(path: str, src: str, kind: str) -> None:
    if os.path.abspath(path) == os.path.abspath(src):
        raise SystemExit(f"{kind} 输出路径与源文件相同，已拒绝：不覆盖源文件")


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description="内容感知缩小（保护/优先移除遮罩）")
    p.add_argument("input", help="RGB/RGBA PNG 源图")
    p.add_argument("--target", required=True, help="目标尺寸，如 320x300")
    p.add_argument("--protect", help="保护遮罩（白=必须保住）")
    p.add_argument("--remove", help="优先移除遮罩（白=优先裁掉）")
    p.add_argument("--out", required=True, help="缩小结果输出路径")
    p.add_argument("--overlay", required=True, help="原图标注移除路径的输出路径")
    p.add_argument("--report", required=True, help="JSON 报告输出路径")
    p.add_argument("--dump-map", help="可选：把结果每个像素对应的原图坐标"
                   "（y,x）存为 .npy，供复核坐标映射")
    p.add_argument("--order", choices=["auto", "width-first", "height-first"],
                   default="auto", help="双向缩小时的横纵顺序策略")
    args = p.parse_args(argv)

    try:
        tw_s, th_s = args.target.lower().split("x")
        target_w, target_h = int(tw_s), int(th_s)
    except ValueError:
        raise SystemExit("--target 格式应为 宽x高，如 320x300")
    if target_w < 1 or target_h < 1:
        raise SystemExit("目标宽高必须为正整数")

    im = Image.open(args.input)
    if im.mode not in ("RGB", "RGBA"):
        im = im.convert("RGBA" if "A" in im.mode or "transparency" in im.info
                        else "RGB")
    had_alpha = im.mode == "RGBA"
    img = np.asarray(im).copy()
    h0, w0 = img.shape[:2]
    if img.shape[2] == 3:  # 内部统一 RGBA，输出时还原
        img = np.concatenate([img, np.full((h0, w0, 1), 255, np.uint8)], axis=2)

    protect = (load_mask(args.protect, w0, h0, "保护")
               if args.protect else np.zeros((h0, w0), bool))
    remove = (load_mask(args.remove, w0, h0, "优先移除")
              if args.remove else np.zeros((h0, w0), bool))

    conflict = protect & remove
    n_conflict = int(conflict.sum())
    if n_conflict:
        remove &= ~protect  # 重叠按保护处理
        print(f"警告：保护与优先移除遮罩有 {n_conflict} 个像素重叠，"
              f"已按保护处理（从优先移除中剔除）", file=sys.stderr)

    for path, kind in ((args.out, "结果"), (args.overlay, "对照图"),
                       (args.report, "报告")):
        check_out_path(path, args.input, kind)

    result, removed_orig, report = carve(img, protect, remove,
                                         target_w, target_h, args.order)
    report["mask_conflict_pixels"] = n_conflict
    orig_x = report.pop("_orig_x")
    orig_y = report.pop("_orig_y")

    out_img = result if had_alpha else result[..., :3]
    Image.fromarray(out_img).save(args.out)
    overlay_src = img if had_alpha else img[..., :3]
    Image.fromarray(make_overlay(overlay_src, removed_orig)).save(args.overlay)
    with open(args.report, "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
    if args.dump_map:
        check_out_path(args.dump_map, args.input, "坐标映射")
        np.save(args.dump_map, np.stack([orig_y, orig_x], axis=-1))

    status = "达到目标" if report["reached"] else "未达到目标"
    print(f"{status}：{w0}x{h0} → {report['final_size'][0]}x{report['final_size'][1]}"
          f"（目标 {target_w}x{target_h}，顺序 {report['sequence']}）")
    for r in report["reasons"]:
        print(f"原因：{r}", file=sys.stderr)
    # 自检：结果图像素必须与原图映射坐标处的像素一致。
    assert np.array_equal(result, img[orig_y, orig_x]), "坐标映射自检失败"
    return 0 if report["reached"] else 2


if __name__ == "__main__":
    raise SystemExit(main())
