#!/usr/bin/env python3
"""遮盖导出工具: 本地 MP4 + 关键帧记录 -> 带遮盖的 MP4 + 实际帧号/矩形记录。

用法:
  python3 mask_tool.py 输入.mp4 关键帧.json -o 输出.mp4 --record 记录.json
"""
from __future__ import annotations

import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import maskcore


def main():
    ap = argparse.ArgumentParser(description="离线铭牌遮盖导出工具")
    ap.add_argument("video", help="固定帧率的本地 MP4")
    ap.add_argument("keys", help="关键帧记录 JSON (帧序号为 0 起始显示帧)")
    ap.add_argument("-o", "--output", required=True, help="导出的带遮盖 MP4")
    ap.add_argument("--record", required=True, help="实际帧号/矩形记录 JSON")
    ap.add_argument("--cut-threshold", type=float, default=0.1,
                    help="切镜检测阈值 (scene score, 默认 0.1)")
    ap.add_argument("--crf", type=int, default=12, help="x264 CRF (默认 12)")
    args = ap.parse_args()

    info = maskcore.probe_video(args.video)
    w, h, fps = info["width"], info["height"], info["fps"]
    print(f"源片: {w}x{h} @{fps}fps 音轨={'有' if info['has_audio'] else '无'}")

    spec = maskcore.load_spec(args.keys)
    cuts = maskcore.detect_cuts(args.video, fps, args.cut_threshold)
    print(f"切镜帧: {cuts}")

    plan, report = maskcore.build_plan(spec, cuts, w, h)
    n_masked = len(plan)
    print(f"需遮盖帧数: {n_masked}, 画面外矩形: {len(report['offscreen'])}")
    for ev in report["events"]:
        print(f"  事件: {ev}")

    os.makedirs(os.path.dirname(os.path.abspath(args.output)), exist_ok=True)
    writer = maskcore.VideoWriter(args.output, args.video, w, h, fps, args.crf)
    nframes = 0
    for n, buf in maskcore.decode_frames(args.video, w, h):
        if n in plan:
            maskcore.draw_rects(buf, w, plan[n])
        writer.write(buf)
        nframes += 1
    writer.close()

    beyond = [f for f in plan if f >= nframes]
    if beyond:
        print(f"警告: 关键帧超出片长 ({nframes} 帧), 未生效帧: {beyond}")

    out_frames = maskcore.count_frames(args.output)
    record = {
        "source": os.path.abspath(args.video),
        "output": os.path.abspath(args.output),
        "width": w, "height": h,
        "fps": str(fps),
        "frame_count_source": nframes,
        "frame_count_output": out_frames,
        "cuts": cuts,
        "frames": [
            {"frame": f,
             "rects": [{"object": oid, "color": color,
                        "rect": [x0, y0, x1, y1]}
                       for oid, color, (x0, y0, x1, y1) in plan[f]]}
            for f in sorted(plan)
        ],
        "offscreen": report["offscreen"],
        "events": report["events"],
    }
    os.makedirs(os.path.dirname(os.path.abspath(args.record)), exist_ok=True)
    with open(args.record, "w", encoding="utf-8") as fh:
        json.dump(record, fh, ensure_ascii=False, indent=2)

    status = "一致" if out_frames == nframes else "不一致!"
    print(f"帧数: 源 {nframes} / 导出 {out_frames} ({status})")
    print(f"记录已写入 {args.record}")
    return 0 if out_frames == nframes else 1


if __name__ == "__main__":
    sys.exit(main())
