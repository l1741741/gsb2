"""生成离线 HTML 逐场预览、双候选逐步对照页，以及汇总 Markdown 报告。

所有页面均为纯静态文件：图片用相对路径，对照数据以内联 JSON 注入，
不请求任何网络资源，可直接用浏览器 file:// 打开。
"""

from __future__ import annotations

import html
import json
import os
from typing import Any

from .metrics import CATEGORY_LABELS_ZH


def write_json(path: str, obj: Any) -> None:
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(obj, fh, ensure_ascii=False, indent=2)


def _esc(s: Any) -> str:
    return html.escape(str(s), quote=True)


def _json_script(obj: Any, var: str = "__DATA__") -> str:
    text = json.dumps(obj, ensure_ascii=False)
    text = text.replace("</", "<\\/").replace("<!--", "<\\!--")
    return f'<script id="{var}" type="application/json">{text}</script>'


_CSS = """
:root { --bg:#0e1116; --panel:#171c24; --line:#2a3240; --fg:#e6eaf0;
        --muted:#9aa7b8; --accent:#4da3ff; --good:#3fb950; --warn:#d29922;
        --bad:#f85149; --tff:#58a6ff; --bff:#bc8cff; }
* { box-sizing:border-box; }
body { margin:0; background:var(--bg); color:var(--fg);
       font:14px/1.6 -apple-system,"PingFang SC","Microsoft YaHei",Segoe UI,sans-serif; }
a { color:var(--accent); text-decoration:none; }
a:hover { text-decoration:underline; }
.wrap { max-width:1280px; margin:0 auto; padding:24px 20px 64px; }
h1 { font-size:22px; margin:0 0 4px; }
h2 { font-size:17px; margin:28px 0 10px; border-left:4px solid var(--accent); padding-left:10px; }
.sub { color:var(--muted); margin:0 0 18px; }
.banner { border-radius:10px; padding:14px 18px; margin:16px 0; border:1px solid var(--line);
          background:var(--panel); }
.banner .verdict { font-size:18px; font-weight:700; }
.banner.tff { border-color:var(--tff); box-shadow:inset 4px 0 0 var(--tff); }
.banner.bff { border-color:var(--bff); box-shadow:inset 4px 0 0 var(--bff); }
.banner.static { border-color:var(--muted); box-shadow:inset 4px 0 0 var(--muted); }
.banner.cut { border-color:var(--warn); box-shadow:inset 4px 0 0 var(--warn); }
.banner.ambiguous { border-color:var(--bad); box-shadow:inset 4px 0 0 var(--bad); }
.reasons { margin:8px 0 0; padding-left:20px; }
.reasons li { margin:3px 0; }
table { border-collapse:collapse; width:100%; margin:10px 0; font-size:13px; }
th,td { border:1px solid var(--line); padding:6px 9px; text-align:left; vertical-align:top; }
th { background:#1d2430; color:var(--muted); font-weight:600; }
code { background:#0b0e13; border:1px solid var(--line); border-radius:4px; padding:1px 5px;
       font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:12px; }
.grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(220px,1fr)); gap:12px; }
.card { background:var(--panel); border:1px solid var(--line); border-radius:8px; overflow:hidden; }
.card img { width:100%; display:block; background:#000; image-rendering:pixelated; }
.card .cap { padding:7px 10px; font-size:12px; color:var(--muted); }
.card .cap b { color:var(--fg); }
.tag { display:inline-block; font-size:11px; padding:1px 7px; border-radius:999px; margin-right:6px; }
.tag.top { background:#123; color:#7fd0ff; border:1px solid #245; }
.tag.bottom { background:#2a1a3a; color:#d3a6ff; border:1px solid #432a5e; }
.nav { display:flex; gap:10px; flex-wrap:wrap; align-items:center; margin:14px 0; }
button { background:#1f2733; color:var(--fg); border:1px solid var(--line); border-radius:7px;
         padding:8px 14px; font-size:14px; cursor:pointer; }
button:hover { border-color:var(--accent); }
button:disabled { opacity:.4; cursor:default; }
input[type=range] { flex:1; min-width:200px; accent-color:var(--accent); }
.dual { display:grid; grid-template-columns:1fr 1fr; gap:16px; }
@media (max-width:900px){ .dual { grid-template-columns:1fr; } }
.stage { background:#000; border:1px solid var(--line); border-radius:10px; overflow:hidden; }
.stage img { width:100%; display:block; image-rendering:pixelated; }
.stage .head { padding:10px 14px; background:var(--panel); display:flex; justify-content:space-between;
               gap:8px; flex-wrap:wrap; font-size:13px; }
.stage.tff .head { border-bottom:3px solid var(--tff); }
.stage.bff .head { border-bottom:3px solid var(--bff); }
.metric { margin-top:8px; }
.bar { height:8px; background:#0b0e13; border-radius:4px; overflow:hidden; margin-top:3px; }
.bar > i { display:block; height:100%; background:var(--accent); }
.srcstage { max-width:560px; margin:18px auto 0; }
.mono { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; }
.notice { background:#221d10; border:1px solid #4a3c15; color:#f0d98c; border-radius:8px;
          padding:10px 14px; margin:12px 0; }
"""


def _page_shell(title: str, body: str, extra_script: str = "") -> str:
    return (
        "<!doctype html>\n<html lang='zh-CN'><head><meta charset='utf-8'>"
        "<meta name='viewport' content='width=device-width,initial-scale=1'>"
        f"<title>{_esc(title)}</title><style>{_CSS}</style></head>"
        f"<body><div class='wrap'>{body}{extra_script}</div></body></html>\n"
    )


def verdict_banner(analysis: dict[str, Any]) -> str:
    cat = analysis.get("category", "ambiguous")
    order = analysis.get("recommended_order")
    conf = analysis.get("confidence")
    label = analysis.get("category_label_zh") or CATEGORY_LABELS_ZH.get(cat, cat)
    order_txt = ""
    if order == "tff":
        order_txt = "候选 <b style='color:var(--tff)'>TFF（顶场在先）</b>"
    elif order == "bff":
        order_txt = "候选 <b style='color:var(--bff)'>BFF（底场在先）</b>"
    conf_txt = f" · 置信度 {_esc(conf)}" if conf else ""
    lis = "".join(f"<li>{_esc(r)}</li>" for r in analysis.get("reasons", []))
    return (
        f"<div class='banner {_esc(cat.replace('recommend_', ''))}'>"
        f"<div class='verdict'>{_esc(label)} {order_txt}{conf_txt}</div>"
        f"<ul class='reasons'>{lis}</ul></div>"
    )


def write_candidate_gallery(path: str, *, candidate: str, file_name: str,
                            interval_id: str, interval_spec: str,
                            analysis: dict[str, Any],
                            entries: list[dict[str, Any]]) -> None:
    """entries: [{pos, gi, parity, time, img(相对本页目录)}]，按候选顺序排列。"""
    cand_zh = "TFF 候选（顶场→底场）" if candidate == "tff" else "BFF 候选（底场→顶场）"
    color_cls = "tff" if candidate == "tff" else "bff"
    cards = []
    for e in entries:
        parity_cls = "top" if e["parity"] == "top" else "bottom"
        parity_zh = "上场/Top（偶数行）" if e["parity"] == "top" else "下场/Bottom（奇数行）"
        cards.append(
            f"<div class='card'><img loading='lazy' src='{_esc(e['img'])}' alt='{_esc(e['img'])}'>"
            f"<div class='cap'>"
            f"<span class='tag {parity_cls}'>{_esc(parity_zh)}</span>"
            f"候选序 <b>#{e['pos']:03d}</b> · 源帧 <b class='mono'>#{e['gi']:06d}</b><br>"
            f"源时间 <span class='mono'>{e['time']:.3f}s</span></div></div>"
        )
    body = f"""
<h1>逐场预览 · 候选 {candidate.upper()}</h1>
<p class='sub'>文件 <code>{_esc(file_name)}</code> · 区间 <code>{_esc(interval_id)} {_esc(interval_spec)}</code>
· {len(entries)} 个可见场时刻（每个源帧两个时刻）· 图片已烧录源帧号与奇偶场标签</p>
<p><a href='../compare.html'>⇄ 打开两种候选逐步对照页</a> ·
<a href='../analysis.json'>analysis.json</a> · <a href='../manifest.json'>manifest.json</a></p>
{verdict_banner(analysis)}
<h2>{_esc(cand_zh)} 的逐场画面（按显示时间顺序）</h2>
<div class='grid'>{''.join(cards)}</div>
"""
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(_page_shell(f"fieldcheck {candidate.upper()} 预览 {interval_id}", body))


_COMPARE_JS = r"""
const DATA = JSON.parse(document.getElementById('__DATA__').textContent);
const moments = DATA.moments;
let idx = 0, timer = null, speed = 260;
const $ = id => document.getElementById(id);
function fmtMad(v){ return (v===null||v===undefined)?'—':Number(v).toFixed(2); }
function bar(v, max){ const pct = v==null?0:Math.min(100, (v/(max||6))*100);
  return `<div class='bar'><i style='width:${pct}%'></i></div>`; }
function render(){
  const m = moments[idx];
  $('pos').textContent = `${idx+1} / ${moments.length}`;
  $('slider').value = idx;
  $('cap-tff').innerHTML = `<span class='tag top'>${m.tff.parity==='top'?'上场 TOP 偶数行':'下场 BOTTOM 奇数行'}</span>
     候选序 #${String(m.tff.pos).padStart(3,'0')} · 源帧 <b class='mono'>#${String(m.gi).padStart(6,'0')}</b> · t=${m.t.toFixed(3)}s`;
  $('cap-bff').innerHTML = `<span class='tag bottom'>${m.bff.parity==='top'?'上场 TOP 偶数行':'下场 BOTTOM 奇数行'}</span>
     候选序 #${String(m.bff.pos).padStart(3,'0')} · 源帧 <b class='mono'>#${String(m.gi).padStart(6,'0')}</b> · t=${m.t.toFixed(3)}s`;
  $('img-tff').src = m.tff.img; $('img-bff').src = m.bff.img; $('img-src').src = m.source;
  $('mad-tff').innerHTML = `进入本时刻的逐步场差 MAD：<b class='mono'>${fmtMad(m.tff.mad_in)}</b>${bar(m.tff.mad_in, DATA.mad_max)}`;
  $('mad-bff').innerHTML = `进入本时刻的逐步场差 MAD：<b class='mono'>${fmtMad(m.bff.mad_in)}</b>${bar(m.bff.mad_in, DATA.mad_max)}`;
  $('src-cap').textContent = `完整源帧 #${String(m.gi).padStart(6,'0')}（解码所得，含两场隔行内容）· t=${m.t.toFixed(3)}s`;
  $('btn-prev').disabled = idx===0; $('btn-next').disabled = idx===moments.length-1;
}
function go(d){ idx = Math.max(0, Math.min(moments.length-1, idx+d)); render(); }
function play(){ if(timer){clearInterval(timer);timer=null;$('btn-play').textContent='▶ 播放';}
  else { $('btn-play').textContent='⏸ 暂停';
    timer=setInterval(()=>{ if(idx>=moments.length-1){play();return;} go(1); }, speed); } }
$('btn-prev').onclick=()=>go(-1); $('btn-next').onclick=()=>go(1); $('btn-play').onclick=play;
$('slider').oninput=e=>{idx=+e.target.value;render();};
$('speed').onchange=e=>{speed=+e.target.value; if(timer){play();play();}};
document.addEventListener('keydown',e=>{
  if(e.target.tagName==='INPUT')return;
  if(e.key==='ArrowLeft')go(-1); else if(e.key==='ArrowRight')go(1);
  else if(e.key===' '){e.preventDefault();play();}
});
render();
"""


def write_compare(path: str, payload: dict[str, Any]) -> None:
    analysis = payload.get("analysis", {})
    body = f"""
<h1>两种场序候选 · 逐步对照</h1>
<p class='sub'>文件 <code>{_esc(payload.get('file_name'))}</code> · 区间
<code>{_esc(payload.get('interval_id'))} {_esc(payload.get('interval_spec'))}</code> ·
每个步号是“候选序列里的第 j 个可见时刻”；左右两列在同一步号放置各自候选的场，
可直接看到同一源帧的上/下场在两种顺序下被排到的先后位置。</p>
<p><a href='candidate_tff/index.html'>TFF 逐场预览</a> ·
<a href='candidate_bff/index.html'>BFF 逐场预览</a> ·
<a href='analysis.json'>analysis.json</a></p>
{verdict_banner(analysis)}
<div class='notice'>判读要点：运动连贯的候选，相邻时刻的方块位移方向一致、场差稳定；
错误候选会把同一源帧的两场反向相邻，出现方块“前进一下又退回来”，
进入时刻的场差 MAD 也会大小交替。静止/切换/差异过小的片段请看报告中的单列分类。</div>
<div class='nav'>
  <button id='btn-prev'>⏮ 上一步</button>
  <button id='btn-play'>▶ 播放</button>
  <button id='btn-next'>下一步 ⏭</button>
  <input id='slider' type='range' min='0' max='{max(0, len(payload.get("moments", [])) - 1)}' value='0'>
  <label>速度
    <select id='speed'><option value='400'>慢 (0.4s/步)</option>
      <option value='260' selected>中 (0.26s/步)</option>
      <option value='120'>快 (0.12s/步)</option></select>
  </label>
  <span id='pos' class='mono'></span>
</div>
<div class='dual'>
  <div class='stage tff'>
    <div class='head'><b>候选 TFF：顶场(偶数行)在先</b><span>序列 T₀,B₀,T₁,B₁…</span></div>
    <img id='img-tff' alt='tff field'>
    <div class='head' id='cap-tff'></div>
    <div style='padding:0 14px 12px'><div class='metric' id='mad-tff'></div></div>
  </div>
  <div class='stage bff'>
    <div class='head'><b>候选 BFF：底场(奇数行)在先</b><span>序列 B₀,T₀,B₁,T₁…</span></div>
    <img id='img-bff' alt='bff field'>
    <div class='head' id='cap-bff'></div>
    <div style='padding:0 14px 12px'><div class='metric' id='mad-bff'></div></div>
  </div>
</div>
<div class='srcstage stage'>
  <div class='head'><b>完整源帧（实际解码）</b><span id='src-cap'></span></div>
  <img id='img-src' alt='source frame'>
</div>
"""
    shell = _page_shell(f"fieldcheck 对照 {payload.get('interval_id', '')}", body,
                        _json_script(payload) + f"<script>{_COMPARE_JS}</script>")
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(shell)


# ---------------------------------------------------------------------------
# Markdown 汇总报告
# ---------------------------------------------------------------------------
def _md_table(headers: list[str], rows: list[list[Any]]) -> str:
    out = ["| " + " | ".join(headers) + " |",
           "| " + " | ".join(["---"] * len(headers)) + " |"]
    for row in rows:
        out.append("| " + " | ".join(_md_cell(c) for c in row) + " |")
    return "\n".join(out)


def _md_cell(v: Any) -> str:
    if v is None:
        return "—"
    if isinstance(v, float):
        return f"{v:.3g}"
    s = str(v).replace("|", "\\|").replace("\n", " ")
    return s if len(s) <= 120 else s[:117] + "..."


def render_report_markdown(report: dict[str, Any]) -> str:
    info = report.get("probe", {})
    lines: list[str] = []
    lines.append("# fieldcheck 场序取样检查报告")
    lines.append("")
    lines.append(f"- 生成时间：{report.get('generated_at', '')}")
    lines.append(f"- 输入文件：`{report.get('file', '')}`")
    lines.append(f"- 工具版本：fieldcheck {report.get('tool_version', '')}（Python 标准库 + 本机 ffmpeg）")
    lines.append("")
    lines.append("## 1. 文件与帧率")
    lines.append("")
    lines.append(_md_table(
        ["项目", "值"],
        [
            ["分辨率", f"{info.get('width')}x{info.get('height')}"],
            ["标称帧率 r_frame_rate", f"{info.get('rate_num')}/{info.get('rate_den')} = {info.get('fps'):.6f} fps" if info.get('fps') else "未知"],
            ["平均帧率", f"{info.get('avg_fps'):.6f}" if info.get('avg_fps') else "—"],
            ["时长(秒)", info.get("duration")],
            ["声明帧数", info.get("nb_frames")],
            ["编码/像素格式", f"{info.get('codec')} / {info.get('pix_fmt')}"],
            ["ffprobe 场序标记（仅记录，未参与判定）", info.get("field_order_hint")],
            ["ffmpeg", info.get("ffmpeg_version")],
        ]))
    warn = report.get("rate_warning")
    if warn:
        lines.append("")
        lines.append(f"> ⚠️ {warn}")
    lines.append("")
    lines.append("> 注意：`field_order` 只是码流/容器标记（片头标签可能与之相关）。"
                 "本报告对每个区间独立按画面运动判定，**不会**依据该标记给整片强行指定同一场序。")
    lines.append("")

    intervals = report.get("intervals", [])
    lines.append("## 2. 区间结论总览")
    lines.append("")
    rows = []
    for it in intervals:
        ri = it.get("resolved", {})
        an = it.get("analysis") or {}
        if ri.get("start_time_effective") is not None and ri.get("end_time_effective") is not None:
            eff_range = f"{ri.get('start_time_effective')}–{ri.get('end_time_effective')}"
        elif ri.get("status") == "out_of_range":
            eff_range = f"起点已达片尾 {ri.get('start_time_effective')}s"
        else:
            eff_range = "—"
        rows.append([
            it.get("id"),
            ri.get("spec", ""),
            eff_range,
            f"#{ri.get('start_frame')}–#{ri.get('end_frame_exclusive')}" if ri.get("start_frame") is not None else "—",
            it.get("actual_frames", ri.get("expected_frames")),
            ri.get("status"),
            an.get("category_label_zh", "—") if an else f"（未分析：{ri.get('reason','')}）",
            an.get("recommended_order") or "—",
            an.get("confidence") or "—",
        ])
    lines.append(_md_table(
        ["区间ID", "请求区间(s)", "有效边界(s)", "源帧范围", "实际帧数", "边界状态", "分类", "推荐", "置信"],
        rows))
    lines.append("")

    summary = report.get("summary", {})
    lines.append("## 3. 不一致与需人工处理的区间")
    lines.append("")
    disagreements = summary.get("disagreements", [])
    if disagreements:
        lines.append("### ⚠️ 推荐场序不一致（不能给整片挑同一场序）")
        lines.append("")
        for d in disagreements:
            lines.append(f"- 区间 `{d.get('interval_a')}` 推荐 **{d.get('order_a')}**，"
                         f"区间 `{d.get('interval_b')}` 推荐 **{d.get('order_b')}**：{d.get('detail','')}")
        lines.append("")
    else:
        lines.append("未发现不同区间之间的推荐冲突。")
        lines.append("")

    bucket_titles = [
        ("bucket_tff", "推荐 TFF（顶场在先）"),
        ("bucket_bff", "推荐 BFF（底场在先）"),
        ("bucket_static", "静止片段（单列）"),
        ("bucket_cut", "含画面切换（单列）"),
        ("bucket_ambiguous", "无法判定 / 候选差异过小（单列）"),
        ("bucket_out_of_range", "超出片尾"),
        ("bucket_empty", "空区间 / 不足一帧"),
    ]
    for key, title in bucket_titles:
        ids = summary.get(key, [])
        if ids:
            lines.append(f"### {title}")
            lines.append("")
            for item in ids:
                if isinstance(item, dict):
                    lines.append(f"- `{item.get('id')}` ({item.get('spec','')})：{item.get('note','')}")
                else:
                    lines.append(f"- `{item}`")
            lines.append("")

    lines.append("## 4. 各区间判定依据")
    lines.append("")
    for it in intervals:
        an = it.get("analysis")
        if not an:
            continue
        ri = it.get("resolved", {})
        lines.append(f"### 区间 `{it.get('id')}` · 请求 {ri.get('spec','')}")
        lines.append("")
        lines.append(f"- 分类：**{an.get('category_label_zh')}**；"
                     f"推荐：`{an.get('recommended_order') or '无'}`；置信：`{an.get('confidence') or '—'}`")
        for r in an.get("reasons", []):
            lines.append(f"- {r}")
        cuts = an.get("cuts", [])
        if cuts:
            lines.append("- 检测到的切换：")
            for c in cuts:
                lines.append(f"  - 源帧 #{c['new_source_frame']}（约 {c['time_sec']}s），"
                             f"MAD={c['mad']:.1f}，强差异占比 {c['changed_fraction']:.0%}")
        for run in an.get("runs", []):
            if run.get("category") == an.get("category") and an.get("category") != "scene_cut":
                continue
            sc = run.get("scores", {})
            lines.append(
                f"- 干净段 源帧 #{sc.get('global_start_frame')}–#{sc.get('global_end_frame_exclusive')} "
                f"（{run.get('frame_count')} 帧）：**{run.get('category_label_zh') or run.get('category')}** "
                f"推荐 `{run.get('recommended_order') or '无'}` / {run.get('confidence') or '—'}"
            )
        sc = an.get("scores", {})
        if "mad_a_within_frame_median" in sc:
            lines.append(
                "- 关键分数：同帧场差 MAD A="
                f"{sc.get('mad_a_within_frame_median')}；TFF 跨场 C={sc.get('mad_c_b_to_next_top_median_tff_cross')}；"
                f"BFF 跨场 D={sc.get('mad_d_t_to_next_bottom_median_bff_cross')}；"
                f"相对差 margin={sc.get('sad_margin_tff_favor_positive')}；"
                f"反向率 TFF={sc.get('reversal_rate_tff_candidate')} / BFF={sc.get('reversal_rate_bff_candidate')}"
            )
        lines.append("")

    lines.append("## 5. 下一步：人工确认与导出")
    lines.append("")
    lines.append("对每个区间打开 `intervals/<id>/compare.html` 逐步核对；确认后导出逐行检查片：")
    lines.append("")
    lines.append("```sh")
    lines.append("python3 -m fieldcheck export <文件> --interval '0.5-3.5' --order tff")
    lines.append("python3 -m fieldcheck export <文件> --interval '0.5-3.5' --order bff")
    lines.append("```")
    lines.append("")
    lines.append("导出片为 2× 源帧率的逐场序列（每个源帧保留两个先后可见时刻，"
                 "时间轴长度等于源段长度），并在同名 `.fieldcheck.json` 中记录取样边界、"
                 "实际可用帧数与编码参数。")
    lines.append("")
    return "\n".join(lines)
