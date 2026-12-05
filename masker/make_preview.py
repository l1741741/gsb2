#!/usr/bin/env python3
"""汇总 out/ 下的产物, 生成本地预览页 out/preview.html。

用法: python3 make_preview.py --outdir ../out
"""
from __future__ import annotations

import argparse
import html
import json
import os
import sys

CLIPS = ("clip_a", "clip_b")


def load(path):
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)


def clip_section(outdir, name):
    rec = load(os.path.join(outdir, "records", f"{name}_record.json"))
    ver = load(os.path.join(outdir, "verify", f"{name}_verify.json"))
    keys = load(os.path.join(outdir, "clips", f"{name}_keys.json"))

    rows = []
    for e in rec["frames"]:
        rects = ", ".join(
            f"{r['object']}{tuple(r['rect'])}" for r in e["rects"])
        rows.append(f"<tr><td>{e['frame']}</td><td>{html.escape(rects)}</td></tr>")
    frames_table = (
        f"<table><tr><th>帧</th><th>实际矩形 (x0,y0,x1,y1)</th></tr>"
        f"{''.join(rows)}</table>")

    off = "".join(
        f"<li>帧 {o['frame']} 对象 {html.escape(o['object'])} "
        f"浮点矩形 {o['rect_float']}</li>" for o in rec["offscreen"])
    events = "".join(f"<li>{html.escape(e)}</li>" for e in rec["events"])
    objects = "".join(
        f"<li>{html.escape(o['id'])}: {len(o['segments'])} 段, "
        f"{sum(len(s['keys']) for s in o['segments'])} 个关键帧</li>"
        for o in keys["objects"])

    verdict = ("✅ 通过" if ver["passed"] else "❌ 未通过")
    cut_chk = "; ".join(
        f"帧 {c}: 框内错 {v['in_err']} / 框外错 {v['out_err']}"
        for c, v in ver["cut_frame_check"].items())

    return f"""
<section>
  <h2>{name}</h2>
  <div class="videos">
    <figure><video src="clips/{name}.mp4" controls muted></video>
      <figcaption>源片</figcaption></figure>
    <figure><video src="masked/{name}_masked.mp4" controls muted></video>
      <figcaption>遮盖导出</figcaption></figure>
  </div>
  <p>验证: <b>{verdict}</b> · 帧数 {ver['frames']['source']}→{ver['frames']['output']}
     · {html.escape(ver['audio'])}<br>
     切镜帧 {ver['cuts']} · 切镜后第一帧对照: {html.escape(cut_chk)}<br>
     最大偏差: 框内 {ver['max_in_diff']} / 框外 {ver['max_out_diff']}
     (容差 {ver['tolerance']})</p>
  <details><summary>标注对象</summary><ul>{objects}</ul></details>
  <details><summary>画面外矩形 ({len(rec['offscreen'])})</summary>
    <ul>{off}</ul></details>
  <details><summary>事件 ({len(rec['events'])})</summary>
    <ul>{events}</ul></details>
  <details><summary>逐帧实际矩形记录 ({len(rec['frames'])} 帧)</summary>
    {frames_table}</details>
  <p class="files">文件: <a href="clips/{name}_keys.json">关键帧 JSON</a> ·
    <a href="records/{name}_record.json">导出记录 JSON</a> ·
    <a href="verify/{name}_verify.json">验证 JSON</a></p>
</section>"""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--outdir", required=True)
    args = ap.parse_args()

    sections = "".join(clip_section(args.outdir, n) for n in CLIPS)
    page = f"""<!doctype html>
<html lang="zh"><head><meta charset="utf-8">
<title>铭牌遮盖 · 本地预览</title>
<style>
 body {{ font-family: -apple-system, "PingFang SC", sans-serif;
        margin: 2em auto; max-width: 1080px; color: #222; }}
 h1 {{ font-size: 1.4em; }}
 section {{ border-top: 2px solid #ccc; padding-top: 1em; margin-top: 2em; }}
 .videos {{ display: flex; gap: 1em; flex-wrap: wrap; }}
 video {{ width: 480px; background: #000; }}
 figcaption {{ text-align: center; color: #666; }}
 table {{ border-collapse: collapse; font-size: 12px; }}
 td, th {{ border: 1px solid #ccc; padding: 2px 8px; }}
 details {{ margin: .3em 0; }}
 .files a {{ color: #06c; }}
</style></head><body>
<h1>铭牌遮盖工具 · 本地预览</h1>
<p>每段: 左侧源片 / 右侧遮盖导出。遮盖帧之间的运动由关键帧自动插值补齐;
切镜与对象离场间隔保持断开; 画面外矩形与事件见各段明细。</p>
{sections}
</body></html>"""
    out = os.path.join(args.outdir, "preview.html")
    with open(out, "w", encoding="utf-8") as fh:
        fh.write(page)
    print(f"预览页: {out}")


if __name__ == "__main__":
    sys.exit(main())
