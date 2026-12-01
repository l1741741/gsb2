"""Static HTML / JSON reporting for lookup and frame export results."""

from __future__ import annotations

import html
import json
from pathlib import Path
from typing import Any


def render_find_html(result: dict[str, Any], out_path: str | Path,
                    image_map: dict[str, str] | None = None) -> Path:
    """Render a self-contained-ish report.

    ``image_map`` maps match key (camera_id/file_id/frame_index) to a relative
    image path next to the report.
    """
    image_map = image_map or {}
    q = result["query"]
    rows: list[str] = []
    for cam in result["cameras"]:
        if not cam["matches"]:
            rows.append(
                f"<tr class='missing'><td>{html.escape(cam['camera_id'])}</td>"
                f"<td>{html.escape(cam['camera_label'])}</td>"
                f"<td colspan='5'>该节目时刻无任何文件覆盖（缺段）</td></tr>")
        for m in cam["matches"]:
            key = f"{m['camera_id']}/{m['file_id']}/{m['frame_index']}"
            img = image_map.get(key)
            img_cell = (f"<img src='{html.escape(img)}' alt='{html.escape(key)}' "
                       f"style='max-width:320px;border:1px solid #444'>") if img else "—"
            cand = "候选" if len(cam["matches"]) > 1 else "唯一"
            rows.append(
                "<tr>"
                f"<td>{html.escape(cam['camera_id'])}<br><small>{html.escape(cam['camera_label'])}</small></td>"
                f"<td>{html.escape(m['file_id'])}<br><small>{html.escape(m['path'])}</small></td>"
                f"<td><span class='tag {'cand' if cand=='候选' else 'one'}'>{cand}</span></td>"
                f"<td>{html.escape(m['segment_start'])}<br>…<br>{html.escape(m['segment_end'])}</td>"
                f"<td>帧 {m['frame_index']}<br><small>pts {m['frame_pts_seconds']:.3f}s · "
                f"文件帧率 {html.escape(m['file_fps'])}</small><br>"
                f"<small>画面节目时码 {html.escape(m['frame_program_time'])}</small></td>"
                f"<td>{img_cell}</td>"
                "</tr>")
    doc = f"""<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>节目时钟查找报告 · {html.escape(q['text'])}</title>
<style>
body{{font-family:-apple-system,"PingFang SC","Helvetica Neue",sans-serif;margin:24px;color:#1a1f2b;background:#f5f6f8}}
h1{{font-size:20px}} .q{{background:#fff;border:1px solid #d8dce4;border-radius:8px;padding:12px 16px;margin:12px 0}}
table{{border-collapse:collapse;width:100%;background:#fff;border-radius:8px;overflow:hidden}}
th,td{{border:1px solid #e2e5ec;padding:8px 10px;vertical-align:top;text-align:left;font-size:13px}}
th{{background:#eef2f8}} tr.missing td{{background:#fff4e5}}
.tag{{padding:2px 8px;border-radius:10px;font-size:12px}} .tag.one{{background:#dcf5e3;color:#146c2e}}
.tag.cand{{background:#fdeccd;color:#8a5a00}} small{{color:#5a6478}}
</style></head><body>
<h1>同一节目时间 · 各机位文件定位</h1>
<div class="q"><b>查询时码：</b>{html.escape(q.get('full_label', q['text']))}
（坐标 {html.escape(str(q.get('coord_seconds', q.get('coord', '?'))))} 秒，节目钟规格 {html.escape(q.get('spec',''))}）</div>
<table><thead><tr><th>机位</th><th>文件</th><th>匹配</th><th>该文件覆盖的节目区间</th>
<th>实际画面定位</th><th>导出画面</th></tr></thead>
<tbody>{''.join(rows)}</tbody></table>
<p><small>说明：帧号按文件自身真实帧率与时间映射计算（解码序），未使用节目时码的标称帧号；
重叠时列出全部候选，由人工选择。</small></p>
</body></html>"""
    out = Path(out_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(doc, encoding="utf-8")
    return out


def dump_json(obj: Any, path: str | Path) -> Path:
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(obj, ensure_ascii=False, indent=2, default=str) + "\n", encoding="utf-8")
    return p
