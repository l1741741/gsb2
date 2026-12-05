#!/usr/bin/env python3
"""逐帧验证: 对照源片与导出片, 检查框内已遮盖、框外未改动、
切镜后第一帧正确, 并核对记录 JSON、帧数与音轨。

用法:
  python3 verify.py 源片.mp4 关键帧.json 导出.mp4 记录.json --report 验证.json
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from array import array

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import maskcore


def diff_px(buf, off, color):
    return max(abs(buf[off] - color[0]),
               abs(buf[off + 1] - color[1]),
               abs(buf[off + 2] - color[2]))


def check_frame(src, out, w, h, rects, tol, tol_max):
    """rects: [(oid, color, (x0,y0,x1,y1))] 已按合成顺序排序。

    两级判定:
      框内: 内缩 2 像素后, 所有像素须在 tol 之内 (实心遮盖, 内部应稳定);
      框外: 外扩 2 像素的稀释区不参与; 允许极少数像素 (<=0.1%) 因
            重编码边缘振铃超出 tol, 但任何像素不得超过 tol_max。
    返回 dict。"""
    # 期望合成结果: 逐像素记录最上层框的颜色索引
    fmap = array("i", [-1]) * (w * h)
    for idx, (_oid, _color, (x0, y0, x1, y1)) in enumerate(rects):
        stamp = array("i", [idx]) * (x1 - x0)
        for y in range(y0, y1):
            fmap[y * w + x0: y * w + x1] = stamp
    palette = [color for _oid, color, _box in rects]

    in_err = in_max = 0
    # 框内判定只取"内部像素": 5x5 邻域内标号一致, 避开矩形边缘与
    # 不同颜色框交界处的编码过渡带
    for idx, (_oid, _color, (x0, y0, x1, y1)) in enumerate(rects):
        for y in range(y0 + 2, y1 - 2):
            base = y * w
            for x in range(x0 + 2, x1 - 2):
                p = base + x
                cur = fmap[p]
                interior = True
                for dy in (-2, -1, 0, 1, 2):
                    row = p + dy * w
                    for dx in (-2, -1, 0, 1, 2):
                        if fmap[row + dx] != cur:
                            interior = False
                            break
                    if not interior:
                        break
                if not interior:
                    continue
                d = diff_px(out, p * 3, palette[cur])
                if d > tol:
                    in_err += 1
                if d > in_max:
                    in_max = d

    # 外扩 2 像素的稀释区不参与框外判定
    dilated = bytearray(w * h)
    for _oid, _color, (x0, y0, x1, y1) in rects:
        for y in range(max(0, y0 - 2), min(h, y1 + 2)):
            row = y * w
            lo, hi = max(0, x0 - 2), min(w, x1 + 2)
            dilated[row + lo: row + hi] = b"\x01" * (hi - lo)

    out_err = out_max = checked = 0
    for y in range(0, h, 2):
        row = y * w
        for x in range(0, w, 2):
            if dilated[row + x]:
                continue
            checked += 1
            off = (row + x) * 3
            d = max(abs(out[off] - src[off]),
                    abs(out[off + 1] - src[off + 1]),
                    abs(out[off + 2] - src[off + 2]))
            if d > tol:
                out_err += 1
            if d > out_max:
                out_max = d
    # 容许的重编码噪声比例; 任何像素不得硬超 tol_max
    allowed = max(1, checked // 1000)
    bad = in_err > 0 or out_err > allowed or out_max > tol_max
    return {"in_err": in_err, "out_err": out_err, "out_allowed": allowed,
            "in_max": in_max, "out_max": out_max, "bad": bad}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("source")
    ap.add_argument("keys")
    ap.add_argument("masked")
    ap.add_argument("record")
    ap.add_argument("--tol", type=int, default=14, help="逐通道容差 (默认 14)")
    ap.add_argument("--tol-max", type=int, default=80,
                    help="框外单像素硬上限 (默认 80)")
    ap.add_argument("--report", help="验证结果 JSON 输出路径")
    args = ap.parse_args()

    info = maskcore.probe_video(args.source)
    w, h, fps = info["width"], info["height"], info["fps"]
    spec = maskcore.load_spec(args.keys)
    cuts = maskcore.detect_cuts(args.source, fps)
    plan, _report = maskcore.build_plan(spec, cuts, w, h)

    problems = []

    # 1) 记录 JSON 与重算计划一致 (实际帧号、实际矩形)
    with open(args.record, encoding="utf-8") as fh:
        record = json.load(fh)
    rec_frames = {e["frame"]: e["rects"] for e in record["frames"]}
    if set(rec_frames) != set(plan):
        problems.append("记录帧集合与重算计划不一致")
    for f, entries in rec_frames.items():
        if f not in plan:
            break
        want = [(r["object"], r["color"], tuple(r["rect"])) for r in entries]
        got = [(oid, color, box) for oid, color, box in plan[f]]
        if want != got:
            problems.append(f"帧 {f} 记录矩形与重算不一致")
            break

    # 2) 帧数
    n_src = maskcore.count_frames(args.source)
    n_out = maskcore.count_frames(args.masked)
    if n_src != n_out:
        problems.append(f"帧数不一致: 源 {n_src} / 导出 {n_out}")

    # 3) 音轨: 源有音轨时导出必须保留, 时长相对一致
    src_info = maskcore.stream_info(args.source)
    out_info = maskcore.stream_info(args.masked)
    src_audio = [s for s in src_info["streams"] if s["codec_type"] == "audio"]
    out_audio = [s for s in out_info["streams"] if s["codec_type"] == "audio"]
    audio_note = "源片无音轨"
    if src_audio:
        if not out_audio:
            problems.append("源片有音轨但导出丢失")
        else:
            d_src = float(src_info["format"]["duration"])
            d_out = float(out_info["format"]["duration"])
            audio_note = (f"音轨保留 ({src_audio[0]['codec_name']}->"
                          f"{out_audio[0]['codec_name']}), "
                          f"时长 {d_src:.3f}s -> {d_out:.3f}s")
            if abs(d_src - d_out) > 0.15:
                problems.append(f"音画时长偏差过大: {d_src} vs {d_out}")

    # 4) 逐帧像素对照
    per_frame = {}
    src_gen = maskcore.decode_frames(args.source, w, h)
    out_gen = maskcore.decode_frames(args.masked, w, h)
    for (n, sbuf), (_m, obuf) in zip(src_gen, out_gen):
        rects = plan.get(n, [])
        res = check_frame(sbuf, obuf, w, h, rects, args.tol, args.tol_max)
        per_frame[n] = res
        if res["bad"]:
            problems.append(
                f"帧 {n}: 框内错误 {res['in_err']} (max {res['in_max']}), "
                f"框外错误 {res['out_err']}/{res['out_allowed']} "
                f"(max {res['out_max']})")

    cut_frames = {c: per_frame.get(c) for c in cuts if c in per_frame}

    summary = {
        "source": os.path.abspath(args.source),
        "masked": os.path.abspath(args.masked),
        "frames": {"source": n_src, "output": n_out},
        "audio": audio_note,
        "cuts": cuts,
        "cut_frame_check": cut_frames,
        "offscreen_entries": len(record.get("offscreen", [])),
        "frames_with_masks": len(plan),
        "max_in_diff": max((v["in_max"] for v in per_frame.values()), default=0),
        "max_out_diff": max((v["out_max"] for v in per_frame.values()), default=0),
        "tolerance": args.tol,
        "problems": problems,
        "passed": not problems,
    }
    if args.report:
        os.makedirs(os.path.dirname(os.path.abspath(args.report)), exist_ok=True)
        with open(args.report, "w", encoding="utf-8") as fh:
            json.dump(summary, fh, ensure_ascii=False, indent=2)

    print(f"帧数: {n_src} / {n_out}; {audio_note}")
    print(f"切镜帧 {cuts} 逐帧对照: "
          + json.dumps(cut_frames, ensure_ascii=False))
    print(f"最大偏差: 框内 {summary['max_in_diff']}, 框外 {summary['max_out_diff']} "
          f"(容差 {args.tol})")
    if problems:
        print(f"未通过 ({len(problems)} 项):")
        for p in problems[:20]:
            print(f"  - {p}")
        return 1
    print("全部通过")
    return 0


if __name__ == "__main__":
    sys.exit(main())
