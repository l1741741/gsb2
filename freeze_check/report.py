"""报告输出：自包含 HTML 与 CSV。

HTML 把核对图以相对路径引用（与报告同目录树，整个目录拷走即可看），
失败文件、缺省邻帧、末帧估算、忽略切断均有显式标记。
"""

from __future__ import annotations

import csv
import html
import os

from .detector import ScanResult


def write_csv_report(results: list[ScanResult], out_path: str) -> None:
    # utf-8-sig 让 Windows 值班机上的 Excel 直接打开不乱码
    with open(out_path, "w", encoding="utf-8-sig", newline="") as fh:
        writer = csv.writer(fh)
        writer.writerow([
            "文件", "起点(秒)", "终点(秒)", "时长(秒)", "涉及帧数",
            "锚点帧号", "变化帧号", "文件开头", "文件结尾",
            "末帧时长为估算", "忽略时段切断",
            "锚点→变化帧MAD", "变化最大区域(源像素x0,y0,x1,y1)",
            "核对图", "文件错误",
        ])
        for result in results:
            if result.error:
                writer.writerow([
                    result.path, "", "", "", "", "", "", "", "", "", "",
                    "", "", "", result.error,
                ])
                continue
            for cand in result.candidates:
                loc = cand.max_change_location or {}
                rect = loc.get("rect_source")
                writer.writerow([
                    result.path,
                    f"{cand.start_time:.3f}",
                    f"{cand.end_time:.3f}",
                    f"{cand.duration:.3f}",
                    cand.frame_count,
                    cand.anchor_index,
                    cand.break_index if cand.break_index is not None else "无（到文件结尾）",
                    "是" if cand.at_file_start else "",
                    "是" if cand.at_file_end else "",
                    "是" if cand.end_duration_estimated else "",
                    "是" if cand.ignore_split else "",
                    f"{cand.anchor_to_break_mad:.3f}"
                    if cand.anchor_to_break_mad is not None else "",
                    ",".join(str(v) for v in rect) if rect else "",
                    cand.contact_sheet or "",
                    "",
                ])


_CSS = """
body { font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
       margin: 24px; color: #222; background: #fafafa; }
h1 { font-size: 22px; } h2 { font-size: 17px; margin-top: 32px; }
table { border-collapse: collapse; width: 100%; background: #fff; }
th, td { border: 1px solid #ccc; padding: 6px 9px; font-size: 13px; text-align: left; }
th { background: #eef2f7; }
.badge { display: inline-block; padding: 1px 7px; border-radius: 10px;
         font-size: 12px; margin-right: 4px; }
.bad { background: #fde2e1; color: #a12622; }
.warn { background: #fff3d6; color: #8a6116; }
.ok { background: #e3f4e5; color: #1f6b32; }
.info { background: #e6eefc; color: #274690; }
.sheet { width: 100%; max-width: 1100px; border: 1px solid #bbb;
         background: #fff; margin: 8px 0 18px; }
.fail { background: #fff5f5; border-left: 4px solid #d33; padding: 10px 14px; }
.muted { color: #777; }
code { background: #f0f0f0; padding: 1px 5px; border-radius: 4px; }
"""


def _badge(text: str, cls: str) -> str:
    return f'<span class="badge {cls}">{html.escape(text)}</span>'


def write_html_report(results: list[ScanResult], cfg, generated_at: str,
                      out_path: str) -> None:
    parts = [
        "<!DOCTYPE html><html lang='zh-CN'><head><meta charset='utf-8'>",
        "<meta name='viewport' content='width=device-width, initial-scale=1'>",
        "<title>展播片静止段核查报告</title>",
        f"<style>{_CSS}</style></head><body>",
        "<h1>展播片静止段核查报告</h1>",
        f"<p class='muted'>生成时间：{html.escape(generated_at)}　"
        f"容忍值 MAD ≤ {cfg.tolerance}　最短可疑时长 {cfg.min_duration}s　"
        f"分析宽 {cfg.analysis_width}px</p>",
    ]

    total = len(results)
    failed = [r for r in results if r.error]
    cands = sum(len(r.candidates) for r in results)
    parts.append("<p>")
    parts.append(_badge(f"视频 {total} 个", "info"))
    parts.append(_badge(f"候选静止段 {cands} 段", "warn" if cands else "ok"))
    parts.append(_badge(f"解析失败 {len(failed)} 个", "bad" if failed else "ok"))
    parts.append(_badge(
        f"VFR {sum(1 for r in results if r.is_vfr)} 个", "info"))
    parts.append("</p>")

    # 失败文件集中区，值班同事先看这里
    if failed:
        parts.append("<h2>解析失败的文件（已跳过，不影响其他视频）</h2><ul>")
        for r in failed:
            parts.append(
                f"<li><div class='fail'><code>{html.escape(r.path)}</code><br>"
                f"原因：{html.escape(r.error or '未知错误')}</div></li>"
            )
        parts.append("</ul>")

    for result in results:
        parts.append(f"<h2>{html.escape(os.path.basename(result.path))}</h2>")
        parts.append(
            f"<p class='muted'><code>{html.escape(result.path)}</code><br>"
            f"{result.width}×{result.height}　"
            f"{'可变帧率 VFR' if result.is_vfr else '固定帧率 CFR'}　"
            f"帧数 {result.frame_count}　"
            f"时长 {f'{result.duration:.3f}s' if result.duration is not None else '未知'}"
            "</p>"
        )
        if result.error:
            parts.append(
                f"<div class='fail'>该文件未能完成分析：{html.escape(result.error)}</div>"
            )
            continue
        for w in result.warnings:
            parts.append(f"<p>{_badge('提示', 'warn')}{html.escape(w)}</p>")
        if not result.candidates:
            parts.append("<p>" + _badge("未发现达到阈值的静止段", "ok") + "</p>")
            continue

        parts.append("<table><tr><th>#</th><th>起-止 (s)</th><th>时长</th>"
                     "<th>帧数</th><th>标记</th><th>变化最大位置</th></tr>")
        for i, cand in enumerate(result.candidates, 1):
            marks = []
            if cand.at_file_start:
                marks.append(_badge("始于文件第一帧", "info"))
            if cand.at_file_end:
                marks.append(_badge("止于文件最后一帧", "info"))
            if cand.end_duration_estimated:
                marks.append(_badge("末帧时长为估算值", "warn"))
            if cand.ignore_split:
                marks.append(_badge("被忽略时段切断", "warn"))
            loc = cand.max_change_location
            if loc:
                rect = loc["rect_source"]
                loc_txt = (
                    f"源像素 ({rect[0]},{rect[1]})-({rect[2]},{rect[3]})　"
                    f"MAD {loc['mad']:.2f}"
                )
            else:
                loc_txt = '<span class="muted">无变化帧（静到文件结尾）</span>'
            parts.append(
                "<tr>"
                f"<td>{i}</td>"
                f"<td>{cand.start_time:.3f} – {cand.end_time:.3f}</td>"
                f"<td>{cand.duration:.3f}s</td>"
                f"<td>{cand.frame_count}</td>"
                f"<td>{''.join(marks) or '—'}</td>"
                f"<td>{loc_txt}</td>"
                "</tr>"
            )
        parts.append("</table>")

        for cand in result.candidates:
            if cand.contact_sheet and os.path.exists(
                os.path.join(os.path.dirname(out_path), cand.contact_sheet)
            ):
                parts.append(
                    f"<img class='sheet' src='{html.escape(cand.contact_sheet)}' "
                    f"alt='核对图 {cand.start_time:.2f}s'>"
                )
    parts.append("</body></html>")
    with open(out_path, "w", encoding="utf-8") as fh:
        fh.write("".join(parts))
