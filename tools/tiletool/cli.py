"""命令行入口。

  python3 -m tiletool synth --out synth.png
  python3 -m tiletool run --src in.png --crop x,y,w,h [--crop ...]
        [--band 24] [--protect x,y,w,h[,weight]] [--tolerance 4]
        [--passes 5] --out outdir/
  python3 -m tiletool demo --out outdir/     # 合成织纹 + 全流程验证
"""
import argparse
import json
import os
import sys

from . import core, pngio, synth


# ---------------------------------------------------------------- 单候选处理

def run_candidate(src_px, src_w, src_h, crop_rect, band, protect_rects_src,
                  tolerance, passes, outdir, prefix):
    """处理一个候选裁切矩形，写出全部产物，返回报告 dict。"""
    tw, th, tile = core.crop(src_px, src_w, src_h, crop_rect)
    tile_rects = core.rects_to_tile(protect_rects_src, crop_rect)
    mask = core.build_mask(tw, th, tile_rects)
    locked = sum(1 for v in mask if v > 0)

    err_before = core.seam_error(tile, tw, th, mask)
    fixed, changed = core.repair(tile, tw, th, band, mask, passes=passes)
    err_after = core.seam_error(fixed, tw, th, mask)
    n_changed = sum(1 for v in changed if v)

    worst = core.worst_weighted(err_after)
    ok = worst <= tolerance
    if ok:
        status, reason = "ok", ""
    else:
        status = "no_acceptable_fix"
        parts = []
        if err_after["x_weighted"] > tolerance:
            parts.append("竖直接缝(左右边)残差 %.2f" % err_after["x_weighted"])
        if err_after["y_weighted"] > tolerance:
            parts.append("水平接缝(上下边)残差 %.2f" % err_after["y_weighted"])
        if err_after["corner_weighted"] > tolerance:
            parts.append("四角残差 %.2f" % err_after["corner_weighted"])
        reason = ("；".join(parts)
                  + " 超过容差 %.2f。误差集中在保护区内或边缘带宽度不足，"
                    "在当前约束下无可接受改法，请调整裁切矩形、"
                    "放宽保护区或加大 --band。" % tolerance)

    # 产物
    os.makedirs(outdir, exist_ok=True)
    pngio.write_png(os.path.join(outdir, prefix + "_tile.png"), tw, th, fixed)
    pw, ph, prev_b = core.tile_preview(tile, tw, th, tile_rects)
    pngio.write_png(os.path.join(outdir, prefix + "_preview_before.png"),
                    pw, ph, prev_b)
    _, _, prev_a = core.tile_preview(fixed, tw, th, tile_rects)
    pngio.write_png(os.path.join(outdir, prefix + "_preview_after.png"),
                    pw, ph, prev_a)
    cw, ch, cov = core.changes_overlay(tile, tw, th, changed, tile_rects)
    pngio.write_png(os.path.join(outdir, prefix + "_changes.png"), cw, ch, cov)
    sw, sh, cmp_img = core.stack_vertical([(pw, ph, prev_b), (pw, ph, prev_a)])
    pngio.write_png(os.path.join(outdir, prefix + "_compare.png"), sw, sh, cmp_img)

    return {
        "crop": list(crop_rect), "band": band, "passes": passes,
        "protected_pixels_locked": locked, "changed_pixels": n_changed,
        "seam_before": _round(err_before), "seam_after": _round(err_after),
        "tolerance": tolerance, "status": status, "reason": reason,
        "outputs": {
            "tile": prefix + "_tile.png",
            "preview_before": prefix + "_preview_before.png",
            "preview_after": prefix + "_preview_after.png",
            "changes": prefix + "_changes.png",
            "compare": prefix + "_compare.png",
        },
    }


def _round(err):
    return {k: round(v, 3) for k, v in err.items()}


# ---------------------------------------------------------------- 参数解析

def parse_rect4(s):
    parts = [float(v) for v in s.split(",")]
    if len(parts) not in (4, 5):
        raise argparse.ArgumentTypeError(
            "矩形格式 x,y,w,h[,weight]: %r" % s)
    x, y, w, h = (int(round(v)) for v in parts[:4])
    wt = parts[4] if len(parts) == 5 else 1.0
    return (x, y, w, h, wt)


def parse_crop(s):
    x, y, w, h, _ = parse_rect4(s)
    return (x, y, w, h)


# ---------------------------------------------------------------- 子命令

def cmd_synth(args):
    w, h, px = synth.weave(args.w, args.h, args.seed)
    pngio.write_png(args.out, w, h, px)
    print("已生成合成织纹小样: %s (%dx%d)" % (args.out, w, h))


def cmd_run(args):
    src_w, src_h, src_px = pngio.read_png(args.src)
    reports = []
    for i, crop_rect in enumerate(args.crop):
        rep = run_candidate(src_px, src_w, src_h, crop_rect, args.band,
                            args.protect or [], args.tolerance, args.passes,
                            args.out, "cand%d" % i)
        reports.append(rep)
        tag = "✓ 可接受" if rep["status"] == "ok" else "✗ 无可接受改法"
        worst = max(rep["seam_after"]["x_weighted"],
                    rep["seam_after"]["y_weighted"],
                    rep["seam_after"]["corner_weighted"])
        print("候选%d crop=%s: %s (改动 %d 像素, 修复后最差加权接缝 %.2f)"
              % (i, crop_rect, tag, rep["changed_pixels"], worst))
        if rep["reason"]:
            print("  原因: " + rep["reason"])
    report_path = os.path.join(args.out, "report.json")
    with open(report_path, "w", encoding="utf-8") as f:
        json.dump({"source": args.src, "candidates": reports}, f,
                  ensure_ascii=False, indent=2)
    print("报告已写入 %s" % report_path)
    return 0 if all(r["status"] == "ok" for r in reports) else 1


def cmd_demo(args):
    """合成织纹 + 三项场景验证 + 角部不双重加深的单元验证。"""
    out = args.out
    os.makedirs(out, exist_ok=True)
    failures = []

    def check(name, cond, detail=""):
        print(("  PASS " if cond else "  FAIL ") + name
              + (" — " + detail if detail else ""))
        if not cond:
            failures.append(name)

    # 0) PNG 编解码往返
    w, h, px = synth.weave(seed=args.seed)
    synth_path = os.path.join(out, "synth_fabric.png")
    pngio.write_png(synth_path, w, h, px)
    rw, rh, rpx = pngio.read_png(synth_path)
    check("PNG 写读往返一致", (rw, rh, rpx) == (w, h, px))

    band, tol = 24, 4.0

    # 1) 全图候选：横竖同时接缝 + alpha + 四角
    print("场景1: 全图裁切，横竖同时修缝")
    r1 = run_candidate(px, w, h, (0, 0, w, h), band, [], tol, 5, out, "c1")
    check("状态可接受", r1["status"] == "ok", r1["reason"])
    check("竖直接缝显著改善",
          r1["seam_after"]["x"] < r1["seam_before"]["x"] * 0.5,
          "%.2f -> %.2f" % (r1["seam_before"]["x"], r1["seam_after"]["x"]))
    check("水平接缝显著改善",
          r1["seam_after"]["y"] < r1["seam_before"]["y"] * 0.5,
          "%.2f -> %.2f" % (r1["seam_before"]["y"], r1["seam_after"]["y"]))
    check("alpha 接缝纳入处理",
          r1["seam_after"]["alpha_x"] < r1["seam_before"]["alpha_x"] * 0.5,
          "%.2f -> %.2f" % (r1["seam_before"]["alpha_x"],
                            r1["seam_after"]["alpha_x"]))
    check("四角收敛到容差内", r1["seam_after"]["corner"] <= tol,
          "%.2f -> %.2f" % (r1["seam_before"]["corner"],
                            r1["seam_after"]["corner"]))
    # 边缘带之外不得改动
    tw, th, tile1 = core.crop(px, w, h, (0, 0, w, h))
    fixed1, _ = core.repair(tile1, w, h, band, None, passes=5)
    outside_ok = True
    for y in range(band, h - band):
        row = y * w * 4
        if fixed1[row + band * 4: row + (w - band) * 4] \
                != tile1[row + band * 4: row + (w - band) * 4]:
            outside_ok = False
            break
    check("边缘带之外像素零改动", outside_ok)

    # 2) 保护区强制保持（保护区压住左侧边缘带）
    print("场景2: 保护区压住边缘带，强制保持")
    protect = [(0, 60, 30, 80, 1.0), (100, 150, 60, 36, 0.6)]
    r2 = run_candidate(px, w, h, (0, 0, w, h), band, protect, tol, 5, out, "c2")
    mask2 = core.build_mask(w, h, core.rects_to_tile(protect, (0, 0, w, h)))
    fixed2, _ = core.repair(tile1, w, h, band, mask2, passes=5)
    prot_ok = all(fixed2[i * 4:i * 4 + 4] == tile1[i * 4:i * 4 + 4]
                  for i in range(w * h) if mask2[i] > 0)
    check("保护区内像素逐位未动", prot_ok,
          "锁定像素 %d 个" % r2["protected_pixels_locked"])

    # 3) 整条左边被锁死 -> 必须报告无可接受改法
    print("场景3: 左侧边缘带整体保护，应报告失败")
    protect3 = [(0, 0, band, h, 1.0)]
    r3 = run_candidate(px, w, h, (0, 0, w, h), band, protect3, tol, 5,
                       out, "c3")
    check("报告 no_acceptable_fix", r3["status"] == "no_acceptable_fix",
          r3["reason"])

    # 4) 角部不双重加深（单元级）
    print("场景4: 角部叠加归一化")
    n = 8
    tiny = bytearray(n * n * 4)
    for y in range(n):
        for x in range(n):
            v = 200 - 80 * max(x, y) / 7.0  # 左/上边缘均为 200，对边 120
            i = (y * n + x) * 4
            tiny[i:i + 4] = bytes((_c(v), _c(v), _c(v), 255))
    fixed_t, _ = core.repair(tiny, n, n, 3, None, passes=1)
    corner = fixed_t[0]
    check("角部取加权平均而非叠加", abs(corner - 160) <= 1,
          "角部=%d（叠加会得到 120，归一化应为 160）" % corner)

    print()
    if failures:
        print("验证失败 %d 项: %s" % (len(failures), ", ".join(failures)))
        return 1
    print("全部验证通过，产物目录: %s" % out)
    return 0


def _c(v):
    return 0 if v < 0 else (255 if v > 255 else int(v + 0.5))


# ---------------------------------------------------------------- main

def main(argv=None):
    ap = argparse.ArgumentParser(
        prog="tiletool", description="布料小样可平铺化 PNG 工具（纯标准库）")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("synth", help="生成合成织纹小样")
    p.add_argument("--out", required=True)
    p.add_argument("--w", type=int, default=320)
    p.add_argument("--h", type=int, default=240)
    p.add_argument("--seed", type=int, default=7)
    p.set_defaults(fn=cmd_synth)

    p = sub.add_parser("run", help="评估候选裁切并修复接缝")
    p.add_argument("--src", required=True)
    p.add_argument("--crop", action="append", type=parse_crop, required=True,
                   help="候选裁切矩形 x,y,w,h，可多次给出")
    p.add_argument("--band", type=int, default=24, help="允许修改的边缘带宽度")
    p.add_argument("--protect", action="append", type=parse_rect4, default=[],
                   help="保护区 x,y,w,h[,weight 0..1]，源图坐标，可多次")
    p.add_argument("--tolerance", type=float, default=4.0,
                   help="加权接缝误差容差（0..255）")
    p.add_argument("--passes", type=int, default=5, help="修复迭代轮数")
    p.add_argument("--out", required=True)
    p.set_defaults(fn=cmd_run)

    p = sub.add_parser("demo", help="合成织纹全流程验证")
    p.add_argument("--out", required=True)
    p.add_argument("--seed", type=int, default=7)
    p.set_defaults(fn=cmd_demo)

    args = ap.parse_args(argv)
    return args.fn(args)


if __name__ == "__main__":
    sys.exit(main())
