"""报告与试听短段导出：文本/JSON/自包含 HTML（Canvas 2D，无外部依赖）。"""
from __future__ import annotations

import html
import json
import math
import os

from .dsp import WindowStat, fold_mono, merge_flagged_ranges
from .wavio import WavData, write_wav


def _fmt_time(sample: int, rate: int) -> str:
    return f"{sample / rate:.4f}s"


def _fmt_db(v):
    if v is None:
        return "  -inf"
    return f"{v:7.2f}"


def build_report_data(source: str, wav: WavData, stats: list[WindowStat],
                      params: dict, processing: dict | None = None,
                      segments: list | None = None) -> dict:
    """汇总分析结果为可 JSON 序列化的数据结构。"""
    silent_ranges = merge_flagged_ranges(stats, "silent")
    inverse_ranges = merge_flagged_ranges(stats, "near_inverse")
    collapsed_ranges = merge_flagged_ranges(stats, "fold_collapsed")
    onesided_ranges = merge_flagged_ranges(stats, "one_sided")

    def annotate(ranges, attr):
        out = []
        for r in ranges:
            members = [st for st in stats if st.index in r["windows"]]
            finite_losses = [s.fold_loss_db for s in members
                             if math.isfinite(s.fold_loss_db)]
            out.append({
                "start": r["start"], "end": r["end"],
                "start_time": r["start"] / wav.sample_rate,
                "end_time": r["end"] / wav.sample_rate,
                "window_count": len(r["windows"]),
                "min_corr": min(s.corr for s in members),
                # inf（折叠完全消失）序列化为 null，保证 JSON 严格合规
                "max_fold_loss_db": max(finite_losses) if finite_losses else None,
            })
        return out

    return {
        "source": source,
        "sample_rate": wav.sample_rate,
        "frames": wav.num_frames,
        "duration_s": wav.num_frames / wav.sample_rate,
        "channels": wav.num_channels,
        "analysis": params,
        "windows": _stats_jsonable(stats),
        "ranges": {
            "silence": [{"start": r["start"], "end": r["end"],
                         "start_time": r["start"] / wav.sample_rate,
                         "end_time": r["end"] / wav.sample_rate,
                         "window_count": len(r["windows"])} for r in silent_ranges],
            "near_inverse": annotate(inverse_ranges, "near_inverse"),
            "fold_collapsed_unfixable_by_width": annotate(collapsed_ranges, "fold_collapsed"),
            "one_sided": [{"start": r["start"], "end": r["end"],
                           "start_time": r["start"] / wav.sample_rate,
                           "end_time": r["end"] / wav.sample_rate,
                           "window_count": len(r["windows"])} for r in onesided_ranges],
        },
        "width_segments": segments or [],
        "processing": processing or None,
        "note": "宽度调节保持 m=(L+R)/2 不变，因此折叠信号与折叠能量在处理前后完全一致；"
                "fold_collapsed 段在原折叠信号中已无声，仅调宽度无法找回。",
    }


def _stats_jsonable(stats):
    import math
    out = []
    for st in stats:
        d = {
            "index": st.index, "start": st.start, "end": st.end,
            "rms_db": None if not math.isfinite(st.rms_db) else st.rms_db,
            "corr": st.corr, "side_ratio": st.side_ratio,
            "fold_db": None if not math.isfinite(st.fold_db) else st.fold_db,
            "fold_loss_db": None if not math.isfinite(st.fold_loss_db) else st.fold_loss_db,
            "silent": st.silent, "one_sided": st.one_sided,
            "near_inverse": st.near_inverse, "fold_collapsed": st.fold_collapsed,
        }
        out.append(d)
    return out


def render_text_report(data: dict) -> str:
    rate = data["sample_rate"]
    lines = [
        "=" * 72,
        f"立体声单声道兼容性报告  源文件: {data['source']}",
        f"采样率 {rate} Hz | 样本数 {data['frames']} | 时长 {data['duration_s']:.4f}s",
        f"分析窗 {data['analysis']['window']} 样本 ({data['analysis']['window_s']:.3f}s)"
        f" | 跳点 {data['analysis']['hop']} | 静音阈值 {data['analysis']['silence_dbfs']} dBFS",
        "-" * 72,
        f"{'窗起点':>10} {'RMS/dB':>8} {'相关':>7} {'边占比':>7} "
        f"{'折叠/dB':>8} {'折叠损失':>8}  标记",
    ]
    for w in data["windows"]:
        flags = []
        if w["silent"]:
            flags.append("静音")
        if w["near_inverse"]:
            flags.append("近全反相")
        if w["fold_collapsed"]:
            flags.append("折叠丢失(宽度不可修复)")
        if w["one_sided"]:
            flags.append("单侧声源")
        lines.append(
            f"{_fmt_time(w['start'], rate):>10} {_fmt_db(w['rms_db']):>8} "
            f"{w['corr']:7.3f} {w['side_ratio']:7.3f} {_fmt_db(w['fold_db']):>8} "
            f"{_fmt_db(w['fold_loss_db']):>8}  {','.join(flags)}"
        )

    lines.append("-" * 72)
    rng = data["ranges"]
    lines.append(f"静音段（不判为反相）: {_summarize_ranges(rng['silence'], rate)}")
    lines.append(f"近全反相段          : {_summarize_ranges(rng['near_inverse'], rate)}")
    lines.append("折叠后丢失、仅调宽度无法解决的段: "
                 + _summarize_ranges(rng["fold_collapsed_unfixable_by_width"], rate))
    lines.append(f"单侧声源段          : {_summarize_ranges(rng['one_sided'], rate)}")

    if data.get("width_segments"):
        lines.append("-" * 72)
        lines.append("宽度调节段:")
        for seg in data["width_segments"]:
            lines.append(
                f"  [{seg['start']},{seg['end']}) "
                f"({_fmt_time(seg['start'], rate)}~{_fmt_time(seg['end'], rate)}) "
                f"宽度={seg['width']} 淡入={seg['fade_in']} 淡出={seg['fade_out']}")
    if data.get("processing"):
        p = data["processing"]
        lines.append("-" * 72)
        lines.append("处理:")
        lines.append(f"  输出增益: {p['gain_db']:+.3f} dB（左右同值，线性 {p['gain_linear']:.5f}）")
        lines.append(f"  处理前峰值 {p['peak_before']:.6f}，处理后峰值 {p['peak_after']:.6f}")
        lines.append(f"  整数格式削波样本数: {p['clipped_samples']}")
    lines.append("-" * 72)
    lines.append(data["note"])
    lines.append("=" * 72)
    return "\n".join(lines)


def _summarize_ranges(ranges, rate: int) -> str:
    if not ranges:
        return "无"
    parts = []
    for r in ranges:
        tail = ""
        if "max_fold_loss_db" in r:
            # 仅反相/折叠丢失类范围带此键；None 表示折叠完全消失（inf）
            loss = r["max_fold_loss_db"]
            tail = ", 折叠损失 inf" if loss is None else f", 最大折叠损失 {loss:.1f}dB"
        parts.append(f"[{r['start']}~{r['end']} / {_fmt_time(r['start'], rate)}~"
                     f"{_fmt_time(r['end'], rate)}, {r['window_count']}窗{tail}]")
    return " ".join(parts)


def write_excerpts(out_dir: str, wav_before: WavData, wav_after: WavData,
                   ranges: list[dict], rate: int, tag: str) -> list[dict]:
    """按报告范围切试听短段。文件名与清单保留原片采样号。

    每个范围导出 3 个 WAV：处理前立体声 / 处理后立体声 / 单声道折叠（取自处理前，
    与处理后折叠逐样本相同），外加 manifest.json 记录原片起止样本与时间。
    """
    sub = os.path.join(out_dir, "excerpts")
    os.makedirs(sub, exist_ok=True)
    manifest = []
    for r in ranges:
        s, e = r["start"], r["end"]
        base = f"{tag}_{s:08d}_{e:08d}"
        before = _slice_stereo(wav_before, s, e)
        after = _slice_stereo(wav_after, s, e)
        mono = fold_mono(before)
        p1 = write_wav(os.path.join(sub, base + "_before.wav"), before)
        p2 = write_wav(os.path.join(sub, base + "_after.wav"), after)
        p3 = write_wav(os.path.join(sub, base + "_mono.wav"), mono)
        entry = {
            "tag": tag, "source_start_sample": s, "source_end_sample": e,
            "source_start_time_s": s / rate, "source_end_time_s": e / rate,
            "frames": e - s,
            "files": {"before": os.path.basename(p1["path"]),
                      "after": os.path.basename(p2["path"]),
                      "mono": os.path.basename(p3["path"])},
            "range_detail": r,
        }
        manifest.append(entry)
    with open(os.path.join(sub, f"manifest_{tag}.json"), "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)
    return manifest


def _slice_stereo(wav: WavData, start: int, end: int) -> WavData:
    from array import array
    l = array("d", wav.channels[0][start:end])
    r = array("d", wav.channels[1][start:end])
    return WavData(channels=[l, r], sample_rate=wav.sample_rate,
                   sample_width=wav.sample_width, is_float=wav.is_float)


def render_html_report(data: dict, audio_files: dict, out_path: str) -> None:
    """生成单文件 HTML 校听页：Canvas 2D 画相关度/折叠能量，<audio> 本地试听。"""
    payload = json.dumps(data, ensure_ascii=False)
    files = json.dumps(audio_files, ensure_ascii=False)
    title = "立体声单声道兼容性校听"
    doc = f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>{html.escape(title)}</title>
<style>
  body {{ font-family: -apple-system, "PingFang SC", sans-serif; margin: 24px; color: #222; }}
  canvas {{ border: 1px solid #bbb; background: #fff; width: 100%; max-width: 1100px; }}
  table {{ border-collapse: collapse; font-size: 12px; margin-top: 12px; }}
  th, td {{ border: 1px solid #ccc; padding: 3px 7px; text-align: right; }}
  td.label, th.label {{ text-align: left; }}
  tr.silent td {{ background: #eee; }}
  tr.inverse td {{ background: #fde2e2; }}
  tr.collapsed td {{ background: #fbd3b8; }}
  .players div {{ margin: 6px 0; }}
  .legend span {{ display: inline-block; margin-right: 16px; font-size: 13px; }}
  .sw {{ display: inline-block; width: 12px; height: 12px; margin-right: 4px; vertical-align: middle; }}
  code {{ background: #f2f2f2; padding: 1px 4px; }}
</style>
</head>
<body>
<h2>{html.escape(title)}</h2>
<p>源文件 <code>{html.escape(data['source'])}</code> ｜ {data['sample_rate']} Hz ｜
{data['frames']} 样本 ｜ {data['duration_s']:.4f}s ｜
窗 {data['analysis']['window']} 样本，跳点 {data['analysis']['hop']}，
静音阈值 {data['analysis']['silence_dbfs']} dBFS</p>
<div class="legend">
  <span><i class="sw" style="background:#2b6cb0"></i>左右相关系数</span>
  <span><i class="sw" style="background:#d69e2e"></i>折叠损失 dB</span>
  <span><i class="sw" style="background:#999"></i>静音窗</span>
  <span><i class="sw" style="background:#c53030"></i>近全反相</span>
  <span><i class="sw" style="background:#dd6b20"></i>折叠丢失(宽度不可修复)</span>
</div>
<canvas id="chart" height="300"></canvas>
<div class="players" id="players"></div>
<p>{html.escape(data['note'])}</p>
<div id="tables"></div>
<script>
const REPORT = {payload};
const AUDIO = {files};
(function () {{
  const W = REPORT.windows, rate = REPORT.sample_rate;
  const players = document.getElementById('players');
  for (const [key, label] of [['before','处理前 立体声'],['after','处理后 立体声'],['mono','单声道折叠']]) {{
    if (!AUDIO[key]) continue;
    const div = document.createElement('div');
    div.innerHTML = '<strong>' + label + '</strong> <code>' + AUDIO[key] + '</code>'
      + ' <audio controls preload="none" src="' + AUDIO[key] + '"></audio>';
    players.appendChild(div);
  }}

  // ---- Canvas 2D 绘图（无第三方库）----
  const cv = document.getElementById('chart');
  const dpr = window.devicePixelRatio || 1;
  const cssW = Math.min(1100, document.body.clientWidth - 48);
  cv.style.width = cssW + 'px';
  cv.width = cssW * dpr; cv.height = 300 * dpr;
  const ctx = cv.getContext('2d'); ctx.scale(dpr, dpr);
  const cw = cssW, ch = 300, padL = 48, padR = 48, padT = 14, padB = 26;
  const plotW = cw - padL - padR, plotH = ch - padT - padB;
  const xOf = i => padL + (W.length <= 1 ? 0 : i * plotW / (W.length - 1));
  const yCorr = v => padT + (1 - (v + 1) / 2) * plotH;       // 相关 -1..1
  const yLoss = v => padT + plotH - Math.min(v, 30) / 30 * plotH; // 损失 0..30dB

  ctx.strokeStyle = '#e2e2e2'; ctx.fillStyle = '#888'; ctx.font = '11px sans-serif';
  for (const v of [-1, -0.5, 0, 0.5, 1]) {{
    const y = yCorr(v);
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(cw - padR, y); ctx.stroke();
    ctx.fillText(v.toFixed(1), 8, y + 4);
  }}
  // 背景标记：静音/反相/折叠丢失
  W.forEach((w, i) => {{
    let color = null;
    if (w.fold_collapsed) color = 'rgba(221,107,32,0.28)';
    else if (w.near_inverse) color = 'rgba(197,48,48,0.22)';
    else if (w.silent) color = 'rgba(150,150,150,0.18)';
    if (color) {{
      ctx.fillStyle = color;
      const x0 = xOf(i) - (plotW / Math.max(W.length, 1)) / 2;
      ctx.fillRect(x0, padT, plotW / Math.max(W.length, 1) + 1, plotH);
    }}
  }});
  // 折叠损失柱
  ctx.fillStyle = 'rgba(214,158,46,0.55)';
  W.forEach((w, i) => {{
    const loss = w.fold_loss_db === null ? (w.silent ? 0 : 30) : Math.min(w.fold_loss_db, 30);
    const y = yLoss(loss);
    ctx.fillRect(xOf(i) - 2, y, 4, padT + plotH - y);
  }});
  // 相关系数折线
  ctx.strokeStyle = '#2b6cb0'; ctx.lineWidth = 1.6; ctx.beginPath();
  W.forEach((w, i) => {{ const x = xOf(i), y = yCorr(w.corr); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }});
  ctx.stroke();
  ctx.fillStyle = '#555';
  ctx.fillText('时间 →  (' + (W[0] ? (W[0].start / rate).toFixed(3) : 0) + 's ~ '
    + (W[W.length-1] ? (W[W.length-1].end / rate).toFixed(3) : 0) + 's)', padL, ch - 8);

  // ---- 数据表 ----
  const tables = document.getElementById('tables');
  const groups = [
    ['silence', '静音段（不判为反相）'],
    ['near_inverse', '近全反相段'],
    ['fold_collapsed_unfixable_by_width', '折叠后丢失：仅调宽度无法解决的范围'],
    ['one_sided', '单侧声源段'],
  ];
  for (const [key, label] of groups) {{
    const ranges = REPORT.ranges[key] || [];
    const h = document.createElement('h3');
    h.textContent = label + ' (' + ranges.length + ')';
    tables.appendChild(h);
    if (!ranges.length) {{ tables.appendChild(document.createTextNode('无')); continue; }}
    const t = document.createElement('table');
    t.innerHTML = '<tr><th>起始样本</th><th>结束样本</th><th>起始时间</th><th>结束时间</th><th>窗数</th></tr>';
    for (const r of ranges) {{
      const tr = document.createElement('tr');
      tr.className = key === 'near_inverse' ? 'inverse'
        : key === 'fold_collapsed_unfixable_by_width' ? 'collapsed'
        : key === 'silence' ? 'silent' : '';
      tr.innerHTML = '<td>' + r.start + '</td><td>' + r.end + '</td>'
        + '<td>' + r.start_time.toFixed(4) + 's</td><td>' + r.end_time.toFixed(4) + 's</td>'
        + '<td>' + r.window_count + '</td>';
      t.appendChild(tr);
    }}
    tables.appendChild(t);
  }}
}})();
</script>
</body>
</html>
"""
    with open(out_path, "w", encoding="utf-8") as f:
        f.write(doc)
