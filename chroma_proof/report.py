"""把 manifest 渲染成中文 Markdown 报告和可直接浏览器打开的 HTML 校样页。"""

from __future__ import annotations

import html
import os
from pathlib import Path
from typing import Any

SAMPLING_BADGE = {"4:4:4": "#1b7f3a", "4:2:2": "#b06a00", "4:2:0": "#b3261e"}


def _kb(n: int) -> str:
    return f"{n / 1024:.1f} KiB"


def _factors_short(fm: dict[str, list[int]]) -> str:
    parts = []
    for name in ("Y", "Cb", "Cr"):
        if name in fm:
            h, v = fm[name]
            parts.append(f"{name} {h}×{v}")
    return " / ".join(parts)


def _esc(s: Any) -> str:
    return html.escape(str(s if s is not None else ""))


# ---------------------------------------------------------------- Markdown

def build_markdown(m: dict[str, Any]) -> str:
    L: list[str] = []
    t = m["totals"]
    L.append(f"# Chroma Proof 校样报告 — {m.get('job') or 'job'}")
    L.append("")
    L.append(f"- 生成时间: {m['generated_at']}")
    L.append(f"- 统一质量参数: `quality={m['quality']}`(三个采样版本共用同一量化表)")
    L.append(f"- 差异图共享量程: ±{m['diff_range_used']} (设置 `{m['diff_range_setting']}`)")
    L.append(
        f"- 统计(只计实际输出): 图片 {t['images_ok']} 成功 / {t['images_failed']} 失败 "
        f"(共 {t['images_total']}); 选框 {t['boxes_analyzed']}; 像素线 {t['line_probes']}; "
        f"实际写出 JPEG {t['jpeg_files_written']} 个, 合计 {_kb(t['jpeg_total_bytes'])}"
    )
    if m.get("job_notes"):
        L.append("")
        L.append("> " + m["job_notes"].replace("\n", " "))
    L.append("")

    if m.get("chroma_legend"):
        L.append("## 合成图色度图例(等亮异色线条)")
        L.append("")
        L.append("| 色名 | RGB | 目标 Y/Cb/Cr | 回算 Y | 竖线 x | 横线 y |")
        L.append("|---|---|---|---|---|---|")
        for g in m["chroma_legend"]:
            rgb = g["rgb"]
            L.append(
                f"| {g['name']} | rgb({rgb[0]},{rgb[1]},{rgb[2]}) | "
                f"{g['target_ycbcr'][0]},{g['target_ycbcr'][1]},{g['target_ycbcr'][2]} | "
                f"{g['recomputed_Y']} | {g['vertical_line_x']} | {g['horizontal_line_y']} |"
            )
        L.append("")

    L.append("## 图片清单")
    L.append("")
    for im in m["images"]:
        if im["status"] != "ok":
            L.append(f"### ❌ [{im['index']}] {im['name']} — 输入失败, 不计入统计")
            L.append("")
            L.append(f"- 路径: `{im.get('input_path')}`")
            L.append(f"- 错误类型: `{im.get('error_type')}`")
            L.append(f"- 错误信息: {im.get('error')}")
            L.append("")
            continue
        meta = im.get("source_meta", {})
        L.append(f"### ✅ [{im['index']}] {im['name']}  (`{im['input_path']}`)")
        L.append("")
        L.append(f"- 尺寸: {im['width']}×{im['height']} (W×H); 源模式: {meta.get('mode')}; 格式: {meta.get('format')}")
        if meta.get("warning"):
            L.append(f"- ⚠️ {meta['warning']}")
        L.append("")
        L.append("**整图三版本(采样因子从写出的 JPEG 文件回读, 非请求参数)**")
        L.append("")
        L.append("| 版本 | 请求采样 | 文件 | 实际大小 | SOF | 文件读到的分量因子 | 判定 |")
        L.append("|---|---|---|---|---|---|---|")
        for e in im.get("encodings", []):
            L.append(
                f"| {e['chain_id']} | {e['subsampling_requested']} | `{e['file']}` | "
                f"{e['bytes']} B ({_kb(e['bytes'])}) | {e['sof_marker']} | "
                f"{_factors_short(e['factor_map_from_file'])} | **{e['sampling_label_from_file']}** |"
            )
        L.append("")

        for b in im.get("boxes", []):
            r = b["rect"]
            req = b["requested_rect"]
            flags = [k for k, v in b.get("edge_flags", {}).items() if v]
            L.append(f"#### 选区 `{b['name']}`")
            L.append("")
            L.append(
                f"- 请求框 x={req['x']}, y={req['y']}, w={req['w']}, h={req['h']}; "
                f"实际可见区域(原图坐标, 不含编码填充): x={r['x']}, y={r['y']}, "
                f"w={r['w']}, h={r['h']}"
                + (f"; 触及边: {','.join(flags)}" if flags else "")
                + ("; ⚠️ 框超出图像已裁剪" if b.get("clipped") else "")
            )
            art = b.get("artifacts", {})
            if art.get("zoom_sheet"):
                L.append(f"- 像素放大对照: [{art['zoom_sheet']}]({art['zoom_sheet']})")
            if art.get("diff_overview"):
                L.append(f"- Y/Cb/Cr 差异总览(共享 ±{m['diff_range_used']}): [{art['diff_overview']}]({art['diff_overview']})")
            L.append("")
            L.append("| 链 | 交付方式 | 采样(回读) | JPEG 大小 | 回读尺寸 | MAE Y | MAE Cb | MAE Cr | 最大误差 | 边缘色度MAE |")
            L.append("|---|---|---|---|---|---|---|---|---|---|")
            for c in b["chains"]:
                mt = c["metrics"]
                L.append(
                    f"| {c['chain_id']} | {c['method']} | {c['sampling_label_from_file']} | "
                    f"{c['bytes']} B | {c['output_size'][0]}×{c['output_size'][1]} | "
                    f"{mt['Y']['mae']:.3f} | {mt['Cb']['mae']:.3f} | {mt['Cr']['mae']:.3f} | "
                    f"{c['max_abs_all_channels']:.1f} | {c['edge_chroma_mae']:.3f} |"
                )
            L.append("")
            for ln in b.get("lines", []):
                fc = ln.get("first_coord")
                lc = ln.get("last_coord")
                L.append(
                    f"- 像素线 `{ln['name']}` ({ln['orient']}, {ln['pixel_count']} px, "
                    f"首点{fc} 末点{lc}): [CSV 原值/回读/误差]({ln['csv']}) · [曲线 SVG]({ln['svg']})"
                )
            if b.get("lines"):
                L.append("")

        for ln in im.get("lines", []):
            L.append(
                f"#### 整图像素线 `{ln['name']}` ({ln['orient']}, {ln['pixel_count']} px)\n"
                f"- 首点 {ln.get('first_coord')} 末点 {ln.get('last_coord')}\n"
                f"- [CSV]({ln['csv']}) · [SVG]({ln['svg']})"
            )
            L.append("")

    L.append("## 方法与口径")
    L.append("")
    L.append(
        "- 编码: Pillow 自带本地 libjpeg-turbo; 三个版本仅 `subsampling` 不同 "
        "(0=4:4:4, 1=4:2:2, 2=4:2:0), `quality` 相同, 量化表一致。\n"
        "- 采样因子直接解析 JPEG SOF 标记从文件读出, 并与 Pillow `layer` 交叉核对。\n"
        "- 颜色差在 JPEG 的 BT.601 全范围 YCbCr 空间计算; 差异图六条链(两种交付方式 × 三种采样) "
        "的 Y/Cb/Cr 共用同一对称量程。\n"
        "- `whole` = 整图编码后从解码结果按原坐标裁取; `crop` = 先从原图裁出同一区域再单独编码解码。\n"
        "- 所有放大图最近邻上采样并画像素边界网格, 一格对应一个解码像素; "
        "可见区域严格等于框在原图内的 w×h, 奇数尺寸的 MCU 填充不进入比较。\n"
        "- 边缘色度MAE 只统计参考图强边缘像素(任一通道相邻差≥28)上的平均 (|ΔCb|+|ΔCr|)/2。"
    )
    return "\n".join(L) + "\n"


# ---------------------------------------------------------------- HTML

_CSS = """
:root { --ink:#1c2330; --muted:#66707f; --line:#dfe3ea; --bg:#f5f6f8; --card:#fff; }
* { box-sizing: border-box; }
body { margin:0; font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif; color:var(--ink); background:var(--bg); }
header { background:#101826; color:#fff; padding:22px 30px; }
header h1 { margin:0 0 6px; font-size:22px; }
header .meta { color:#b9c4d6; font-size:13px; }
nav { position:sticky; top:0; z-index:10; background:#fff; border-bottom:1px solid var(--line); padding:8px 30px; display:flex; flex-wrap:wrap; gap:12px; font-size:13px; }
nav a { color:#2456c5; text-decoration:none; }
main { max-width:1500px; margin:0 auto; padding:24px 30px 80px; }
section.image { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:20px 22px; margin:18px 0; box-shadow:0 1px 3px rgba(16,24,38,.05); }
h2 { font-size:19px; margin:0 0 4px; }
h3 { font-size:16px; margin:26px 0 8px; border-left:4px solid #2456c5; padding-left:10px; }
h4 { font-size:15px; margin:18px 0 6px; }
.muted { color:var(--muted); font-size:13px; }
.bad { border-color:#e6b4ae; background:#fdf3f2; }
.bad h2 { color:#a0261c; }
.pill { display:inline-block; padding:1px 9px; border-radius:999px; color:#fff; font-size:12px; font-weight:600; }
.pill.ok { background:#1b7f3a; } .pill.fail { background:#b3261e; }
table { border-collapse:collapse; width:100%; margin:10px 0 14px; font-size:12.5px; }
th,td { border:1px solid var(--line); padding:5px 8px; text-align:right; white-space:nowrap; }
th { background:#eef2f8; text-align:center; }
td.l,th.l { text-align:left; }
tr:nth-child(even) td { background:#fafbfd; }
.art { margin:12px 0; }
.art a.img { display:block; margin:6px 0; }
.art img { max-width:100%; height:auto; border:1px solid var(--line); border-radius:6px; background:#fff; }
.linegrid { display:grid; grid-template-columns:repeat(auto-fit,minmax(520px,1fr)); gap:14px; }
.linecard { border:1px solid var(--line); border-radius:8px; padding:8px 10px; background:#fcfdff; }
.linecard img { width:100%; height:auto; }
.legend-swatch { display:inline-block; width:14px; height:14px; border:1px solid rgba(0,0,0,.25); border-radius:3px; vertical-align:-2px; margin-right:5px; }
.cards { display:flex; flex-wrap:wrap; gap:12px; margin:14px 0; }
.card { background:#fff; border:1px solid var(--line); border-radius:10px; padding:12px 18px; min-width:150px; }
.card .n { font-size:24px; font-weight:700; }
.card .k { color:var(--muted); font-size:12px; }
code { background:#eef1f6; padding:1px 5px; border-radius:4px; font-size:12px; }
a { color:#2456c5; }
.notes { background:#eef4ff; border:1px solid #cddcff; border-radius:8px; padding:10px 14px; margin:12px 0; }
footer { color:var(--muted); font-size:12px; max-width:1500px; margin:0 auto; padding:0 30px 40px; }
"""


def _badge(label: str) -> str:
    color = SAMPLING_BADGE.get(label, "#555")
    return f'<span class="pill" style="background:{color}">{_esc(label)}</span>'


def _metric_table(chains: list[dict[str, Any]]) -> str:
    rows = []
    for c in chains:
        mt = c["metrics"]
        rows.append(
            "<tr>"
            f'<td class="l"><code>{_esc(c["chain_id"])}</code></td>'
            f'<td>{_esc(c["method"])}</td>'
            f'<td>{_badge(c["sampling_label_from_file"])}</td>'
            f'<td>{c["bytes"]:,}</td>'
            f'<td>{c["output_size"][0]}×{c["output_size"][1]}</td>'
            f"<td>{mt['Y']['mae']:.3f}</td>"
            f"<td>{mt['Cb']['mae']:.3f}</td>"
            f"<td>{mt['Cr']['mae']:.3f}</td>"
            f"<td>{c['max_abs_all_channels']:.1f}</td>"
            f"<td>{c['edge_chroma_mae']:.3f}</td>"
            "</tr>"
        )
    return (
        "<table><thead><tr><th class='l'>链</th><th>交付</th><th>文件回读采样</th>"
        "<th>JPEG 字节</th><th>回读尺寸</th><th>MAE Y</th><th>MAE Cb</th><th>MAE Cr</th>"
        "<th>最大误差</th><th>边缘色度MAE</th></tr></thead><tbody>"
        + "".join(rows)
        + "</tbody></table>"
    )


def build_html(m: dict[str, Any], out_dir: Path) -> str:
    t = m["totals"]
    nav_items = []
    sections: list[str] = []

    for im in m["images"]:
        i = im["index"]
        anchor = f"img-{i}"
        nav_items.append(f'<a href="#{anchor}">{_esc(im["name"])}</a>')
        if im["status"] != "ok":
            sections.append(
                f'<section class="image bad" id="{anchor}">'
                f'<h2>❌ [{i}] {_esc(im["name"])} <span class="pill fail">失败</span></h2>'
                f'<p class="muted">输入路径: <code>{_esc(im.get("input_path"))}</code></p>'
                f'<p><b>{_esc(im.get("error_type"))}</b>: {_esc(im.get("error"))}</p>'
                f'<p class="muted">该输入未产生任何样图与指标, 不计入统计。</p></section>'
            )
            continue

        meta = im.get("source_meta", {})
        src_rel = ""
        if im.get("resolved_path"):
            try:
                src_rel = os.path.relpath(im["resolved_path"], out_dir)
            except ValueError:
                src_rel = ""
        head = [
            f'<section class="image" id="{anchor}">',
            f'<h2>✅ [{i}] {_esc(im["name"])} <span class="pill ok">成功</span></h2>',
            f'<p class="muted"><code>{_esc(im["input_path"])}</code> · '
            f'{im["width"]}×{im["height"]} · 源模式 {_esc(meta.get("mode"))} / {_esc(meta.get("format"))}'
            + (f' · <a href="{_esc(src_rel)}" target="_blank">查看原图 PNG</a>' if src_rel else "")
            + "</p>",
        ]
        if meta.get("warning"):
            head.append(f'<p style="color:#9a6a00">⚠️ {_esc(meta["warning"])}</p>')

        # 整图三版本表
        head.append("<h3>1. 整图三版本: 大小与文件回读采样因子</h3>")
        head.append(
            "<table><thead><tr><th class='l'>版本链</th><th>请求采样</th><th class='l'>文件</th>"
            "<th>字节</th><th>大小</th><th>SOF</th><th class='l'>读到的分量因子 (Y/Cb/Cr)</th><th>判定</th></tr></thead><tbody>"
        )
        for e in im.get("encodings", []):
            head.append(
                "<tr>"
                f'<td class="l"><code>{_esc(e["chain_id"])}</code></td>'
                f"<td>{_esc(e['subsampling_requested'])}</td>"
                f'<td class="l"><a href="{_esc(e["file"])}" target="_blank">{_esc(Path(e["file"]).name)}</a></td>'
                f"<td>{e['bytes']:,}</td><td>{_kb(e['bytes'])}</td>"
                f"<td>{_esc(e['sof_marker'])}</td>"
                f'<td class="l"><code>{_esc(_factors_short(e["factor_map_from_file"]))}</code></td>'
                f"<td>{_badge(e['sampling_label_from_file'])}</td>"
                "</tr>"
            )
        head.append("</tbody></table>")

        # 合成图图例
        if m.get("chroma_legend") and i == 0:
            leg = ['<h3>合成图色度图例(六条等亮异色线的实际 RGB)</h3><table><thead><tr>'
                   "<th class='l'>色名</th><th>色块</th><th>RGB</th><th>目标 YCbCr</th><th>回算 Y</th>"
                   "<th>竖线 x</th><th>横线 y</th></tr></thead><tbody>"]
            for g in m["chroma_legend"]:
                rgb = g["rgb"]
                leg.append(
                    "<tr>"
                    f'<td class="l">{_esc(g["name"])}</td>'
                    f'<td><span class="legend-swatch" style="background:rgb({rgb[0]},{rgb[1]},{rgb[2]})"></span></td>'
                    f"<td>rgb({rgb[0]},{rgb[1]},{rgb[2]})</td>"
                    f"<td>{g['target_ycbcr'][0]},{g['target_ycbcr'][1]},{g['target_ycbcr'][2]}</td>"
                    f"<td>{g['recomputed_Y']}</td><td>{g['vertical_line_x']}</td><td>{g['horizontal_line_y']}</td>"
                    "</tr>"
                )
            leg.append("</tbody></table>")
            head.append("".join(leg))

        # 选框
        for b in im.get("boxes", []):
            r = b["rect"]
            req = b["requested_rect"]
            bid = f"{anchor}-box-{abs(hash(b['name'])) % 100000}"
            head.append(f'<h3 id="{bid}">选区 <code>{_esc(b["name"])}</code></h3>')
            flags = [k for k, v in b.get("edge_flags", {}).items() if v]
            coord_txt = (
                f'请求 <code>x={req["x"]}, y={req["y"]}, w={req["w"]}, h={req["h"]}</code> → '
                f'可见区域(原图坐标) <code>x={r["x"]}, y={r["y"]}, w={r["w"]}, h={r["h"]}</code>'
            )
            if flags:
                coord_txt += f' · 触及图像边: {",".join(flags)}'
            if b.get("clipped"):
                coord_txt += " · ⚠️ 超出部分已裁剪"
            head.append(f'<p class="muted">{coord_txt}</p>')
            art = b.get("artifacts", {})
            if art.get("zoom_sheet"):
                head.append(
                    '<div class="art"><a class="img" href="' + _esc(art["zoom_sheet"]) + '" target="_blank">'
                    f'<img src="{_esc(art["zoom_sheet"])}" alt="zoom {_esc(b["name"])}" loading="lazy"></a>'
                    '<p class="muted">像素级放大对照(点击看原图): 每格一个解码像素, 上排=整张编码后局部读取, 下排=裁切后单独编码</p></div>'
                )
            if art.get("diff_overview"):
                head.append(
                    '<div class="art"><a class="img" href="' + _esc(art["diff_overview"]) + '" target="_blank">'
                    f'<img src="{_esc(art["diff_overview"])}" alt="diff {_esc(b["name"])}" loading="lazy"></a>'
                    f'<p class="muted">Y/Cb/Cr 差异图, 六条链共用 ±{m["diff_range_used"]} 量程(蓝负红正)</p></div>'
                )
            head.append(_metric_table(b["chains"]))

            if b.get("lines"):
                head.append('<div class="linegrid">')
                for ln in b["lines"]:
                    head.append(
                        f'<div class="linecard"><b>像素线 {_esc(ln["name"])}</b> '
                        f'<span class="muted">({_esc(ln["orient"])}, {ln["pixel_count"]} px, '
                        f'首 {ln.get("first_coord")} 末 {ln.get("last_coord")})</span><br>'
                        f'<img src="{_esc(ln["svg"])}" alt="line {_esc(ln["name"])}" loading="lazy">'
                        f'<p class="muted"><a href="{_esc(ln["csv"])}" target="_blank">下载 CSV '
                        f"(原值/回读/误差宽表)</a></p></div>"
                    )
                head.append("</div>")
        head.append("</section>")
        sections.append("".join(head))

    cards = (
        '<div class="cards">'
        f'<div class="card"><div class="n">{t["images_ok"]}/{t["images_total"]}</div><div class="k">成功/总图片</div></div>'
        f'<div class="card"><div class="n">{t["images_failed"]}</div><div class="k">失败输入(已标注)</div></div>'
        f'<div class="card"><div class="n">{t["boxes_analyzed"]}</div><div class="k">选框</div></div>'
        f'<div class="card"><div class="n">{t["line_probes"]}</div><div class="k">像素线探测</div></div>'
        f'<div class="card"><div class="n">{t["jpeg_files_written"]}</div><div class="k">实际写出 JPEG</div></div>'
        f'<div class="card"><div class="n">{_kb(t["jpeg_total_bytes"])}</div><div class="k">JPEG 合计</div></div>'
        "</div>"
    )
    notes = f'<div class="notes">{_esc(m.get("job_notes", ""))}</div>' if m.get("job_notes") else ""

    page = f"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Chroma Proof {_esc(m.get('job') or '')}</title>
<style>{_CSS}</style>
</head>
<body>
<header>
  <h1>JPEG 色度采样校样 · {_esc(m.get('job') or 'job')}</h1>
  <div class="meta">生成 {_esc(m['generated_at'])} · quality={m['quality']} · 差异共享量程 ±{m['diff_range_used']} (设置 {_esc(str(m['diff_range_setting']))}) · 工具 chroma_proof {_esc(m['tool_version'])}</div>
</header>
<nav><b style="margin-right:6px">跳转:</b>
<a href="#summary">总览</a>{''.join(nav_items)}<a href="#method">方法口径</a></nav>
<main id="top">
  <section class="image" id="summary">
    <h2>作业总览</h2>
    {cards}
    {notes}
    <p class="muted">报告文件: <code>manifest.json</code>(机器可读全量结果) · <code>report.md</code>(文字清单) · 本页 <code>index.html</code>。
    所有图片均为本地相对路径, 无外部网络资源。</p>
  </section>
  {''.join(sections)}
  <section class="image" id="method">
    <h2>方法与口径</h2>
    <ul>
      <li>编码: Pillow 自带本地 libjpeg-turbo; 三版本仅 <code>subsampling</code> 不同(0=4:4:4, 1=4:2:2, 2=4:2:0), quality 相同。</li>
      <li>采样因子直接解析 JPEG SOF 标记从文件回读, 并与 Pillow <code>layer</code> 交叉核对, 防止编码器静默切换默认配置。</li>
      <li>差异在 BT.601 全范围 YCbCr 空间计算; 六条链(whole/crop × 三种采样)的 dY/dCb/dCr 共用同一对称量程。</li>
      <li><code>whole</code>: 整图编码后从解码图按原图坐标裁局部; <code>crop</code>: 先从原图裁同一区域再单独编码。</li>
      <li>放大图最近邻 + 像素边界网格, 一格=一个解码像素; 可见区域严格等于框内 w×h, 奇数尺寸的 MCU 填充不计入。</li>
      <li>边缘色度MAE: 参考图强边缘像素(任一通道相邻差 ≥28)上的平均 (|ΔCb|+|ΔCr|)/2。</li>
    </ul>
  </section>
</main>
<footer>chroma_proof · 本地校样命令 · 统计只计实际成功输出</footer>
</body>
</html>"""
    return page


def write_reports(out_dir: str | Path, manifest: dict[str, Any]) -> tuple[Path, Path]:
    out_dir = Path(out_dir)
    md_path = out_dir / "report.md"
    html_path = out_dir / "index.html"
    md_path.write_text(build_markdown(manifest), encoding="utf-8")
    html_path.write_text(build_html(manifest, out_dir), encoding="utf-8")
    return md_path, html_path
