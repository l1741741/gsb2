"""导出处理结果：全长 WAV、选段三元组、report.json/report.md、Canvas 试听页。"""

from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path
from typing import Any

from . import __version__, dsp
from .wavio import write_wav


def _ms(sample: int, sr: int) -> float:
    return sample / sr * 1000.0


def _candidate_report(c: dict[str, Any], sr: int) -> dict[str, Any]:
    m = c.get("measurements", {})
    return {
        "cid": c["cid"],
        "start_sample": c["start_sample"],
        "end_sample": c["end_sample"],
        "start_ms": round(_ms(c["start_sample"], sr), 2),
        "end_ms": round(_ms(c["end_sample"], sr), 2),
        "duration_ms": round(c["duration_ms"], 2),
        "merged_from_raw_events": c["merged_from"],
        "merged_count": len(c["merged_from"]),
        "peak_score_db": round(c["peak_score_db"], 2),
        "loc_db": round(c["loc_db"], 2),
        "peak_target_excursion_db": round(c["peak_exc_sib_db"], 2),
        "strength": c["strength"],
        "wanted_reduction_db": c["wanted_reduction_db"],
        "applied_peak_reduction_db": c["applied_peak_reduction_db"],
        "max_reduction_db": c["max_reduction_db"],
        "at_cap": c["at_cap"],
        "attack_samples": c.get("_attack_samples"),
        "release_samples": c.get("_release_samples"),
        "measured_low_change_db": round(m.get("low_change_db", 0.0), 3),
        "low_band_active": bool(m.get("low_band_active", 1.0)),
        "measured_low_change_raw_db": round(m.get("low_change_db_raw", 0.0), 3),
        "measured_high_change_db": round(m.get("high_change_db", 0.0), 3),
        "measured_high_audio_change_db": round(m.get("high_audio_change_db", 0.0), 3),
        "low_rms_orig": m.get("low_rms_orig"),
        "low_rms_processed": m.get("low_rms_processed"),
        "high_branch_rms_orig": m.get("high_branch_rms_orig"),
        "high_branch_rms_processed": m.get("high_branch_rms_processed"),
        "decision": "processed",
    }


def build_report(
    outdir: Path,
    input_path: str | Path,
    input_info: dict[str, Any],
    cfg,
    result: dict[str, Any],
) -> dict[str, Any]:
    sr = input_info["sample_rate"]
    det = result["detection"]

    rejected = []
    for e in det.raw_events:
        if e.decision != "rejected":
            continue
        d = e.to_dict()
        d["start_ms"] = round(_ms(e.start_sample, sr), 2)
        d["end_ms"] = round(_ms(e.end_sample, sr), 2)
        d["reason_zh"] = _reason_zh(e.reason)
        rejected.append(d)

    persistent = [p.to_dict() for p in det.persistent_regions]

    clip_manifests = []
    for cl in result["clips"]:
        clip_manifests.append(
            {
                "clip_id": cl.clip_id,
                "label": cl.label,
                "source": cl.source,
                "related_cid": cl.related_cid,
                "start_sample": cl.start_sample,
                "end_sample": cl.end_sample,
                "start_ms": round(_ms(cl.start_sample, sr), 2),
                "end_ms": round(_ms(cl.end_sample, sr), 2),
                "duration_ms": round(_ms(cl.end_sample - cl.start_sample, sr), 2),
                "crop_alignment": "三份短样均按同一 [start_sample, end_sample) 裁切",
                "files": {
                    "orig": f"clips/{cl.clip_id}_orig.wav",
                    "processed": f"clips/{cl.clip_id}_processed.wav",
                    "diff": f"clips/{cl.clip_id}_diff.wav",
                },
            }
        )

    candidates = [_candidate_report(c, sr) for c in result["candidates"]]

    report = {
        "schema": "deess-report/1",
        "tool": "deess",
        "tool_version": __version__,
        "generated_at": datetime.now().astimezone().isoformat(timespec="seconds"),
        "input": {
            "path": str(input_path),
            "name": Path(str(input_path)).name,
            "sample_rate": sr,
            "channels": input_info.get("channels", 1),
            "sampwidth": input_info.get("sampwidth", 2),
            "samples": input_info.get("frames", det.n_samples),
            "duration_s": round(det.n_samples / sr, 4),
        },
        "bands_hz": {k: [round(v[0], 1), round(v[1], 1)] for k, v in cfg.bands(sr).items()},
        "config": cfg.to_dict(),
        "summary": {
            "candidate_count": len(candidates),
            "processed_count": len(candidates),
            "rejected_event_count": len(rejected),
            "persistent_region_count": len(persistent),
            "warning_count": len(result["warnings"]),
            "cap_reached_count": sum(1 for w in result["warnings"] if w["code"] == "max_reduction_reached"),
            "clip_count": len(clip_manifests),
        },
        "candidates": candidates,
        "rejected_events": rejected,
        "persistent_regions": persistent,
        "warnings": result["warnings"],
        "clips": clip_manifests,
        "files": {
            "original_full": "original_full.wav",
            "processed_full": "processed_full.wav",
            "diff_full": "diff_full.wav",
            "report_json": "report.json",
            "report_md": "report.md",
            "audition_html": "audition.html",
            "audition_data_js": "audition-data.js",
        },
    }
    return report


def _reason_zh(code: str) -> str:
    from .detect import REASON_ZH

    return REASON_ZH.get(code, code)


def write_markdown(report: dict[str, Any], path: Path) -> None:
    cfg = report["config"]
    inp = report["input"]
    lines: list[str] = []
    a = lines.append

    a("# 压齿音处理报告（deess）\n")
    a(f"- 生成时间：{report['generated_at']}")
    a(f"- 输入文件：`{inp['name']}`（{inp['sample_rate']} Hz，{inp['sampwidth']*8}-bit，"
      f"{inp['channels']} 声道，时长 {inp['duration_s']:.3f} s，{inp['samples']} 样本）")
    b = report["bands_hz"]
    a(f"- 频带划分：低频监控 {b['low'][0]:.0f}–{b['low'][1]:.0f} Hz；"
      f"下相邻 {b['adj_low'][0]:.0f}–{b['adj_low'][1]:.0f} Hz；"
      f"**目标齿声带 {b['sib'][0]:.0f}–{b['sib'][1]:.0f} Hz**；"
      f"上相邻 {b['adj_high'][0]:.0f}–{b['adj_high'][1]:.0f} Hz")
    a(f"- 检测灵敏度阈值：{cfg['sensitivity_db']:.1f} dB（越小越灵敏）；"
      f"定位优势门限 {cfg['loc_min_db']:.1f} dB；慢基线窗 {cfg['baseline_ms']:.0f} ms")
    a(f"- 候选时长 {cfg['min_candidate_ms']:.0f}–{cfg['max_candidate_ms']:.0f} ms；"
      f"合并间隔 ≤ {cfg['merge_gap_ms']:.0f} ms；启动 {cfg['attack_ms']:.0f} ms / "
      f"释放 {cfg['release_ms']:.0f} ms")
    a(f"- 名义衰减 {cfg['reduction_db']:.1f} dB；最大允许衰减（硬上限）"
      f"{cfg['max_reduction_db']:.1f} dB\n")

    s = report["summary"]
    a("## 结论摘要\n")
    a(f"- 疑似齿声候选并处理：**{s['processed_count']}** 段")
    a(f"- 盘点后未处理事件：{s['rejected_event_count']} 段（均附理由）")
    a(f"- 识别到持续高频底声区域：{s['persistent_region_count']} 处")
    a(f"- 选段三元组：{s['clip_count']} 组；告警：{s['warning_count']} 条"
      f"（其中达到最大衰减上限 {s['cap_reached_count']} 条）\n")

    if report["warnings"]:
        a("## ⚠️ 衰减上限告警\n")
        for w in report["warnings"]:
            a(f"- **[{w['code']}] {w['cid']}**：{w['message']}")
        a("")

    a("## 处理候选（保留区间边界与实际减了多少）\n")
    if report["candidates"]:
        a("| ID | 区间 (ms) | 时长 | 合并自 | 峰评分 | 强度 | 计划衰减 | 实际峰衰减 | 封顶 | 实测高频变化 | 实测低频变化 |")
        a("|---|---:|---:|---:|---:|---:|---:|---:|:--:|---:|---:|")
        for c in report["candidates"]:
            cap = "**是**" if c["at_cap"] else "否"
            low_txt = (f"{c['measured_low_change_db']:.2f} dB"
                       if c.get("low_band_active", True)
                       else "窗口无明显低频（不适用）")
            a(
                f"| {c['cid']} | {c['start_ms']:.1f}–{c['end_ms']:.1f} "
                f"({c['start_sample']}–{c['end_sample']} 样本) | {c['duration_ms']:.1f} | "
                f"{c['merged_count']} ({', '.join(c['merged_from_raw_events'])}) | "
                f"{c['peak_score_db']:.1f} dB | {c['strength']:.2f} | "
                f"{c['wanted_reduction_db']:.1f} dB | **{c['applied_peak_reduction_db']:.1f} dB** | "
                f"{cap} | {c['measured_high_change_db']:.2f} dB（成品音频 STFT "
                f"{c['measured_high_audio_change_db']:.2f}） | {low_txt} |"
            )
        a("")
        a("> “实测高频变化”为零相位目标带分量 B 施加包络增益后的能量比（含启动/释放加权，"
          "即实际减了多少）；括号内为对导出成品做 STFT 目标带功率比的交叉验证，两者都应为负。"
          "“实测低频变化”来自成品音频的低频监控带 RMS 对比，有低频有声内容时应接近 0；"
          "窗口内本就没有低频时会标注“窗口无明显低频（不适用）”。\n")
    else:
        a("（没有候选通过检测。）\n")

    a("## 未处理事件与理由\n")
    if report["rejected_events"]:
        a("| 事件 | 区间 (ms) | 时长 | 分类 | 理由细节 |")
        a("|---|---:|---:|---|---|")
        for e in report["rejected_events"]:
            a(f"| {e['eid']} | {e['start_ms']:.1f}–{e['end_ms']:.1f} | {e['duration_ms']:.1f} ms "
              f"| `{e['reason']}`<br>{e['reason_zh']} | {e['reason_detail']} |")
        a("")
    else:
        a("（无被拒绝的事件段。）\n")

    if report["persistent_regions"]:
        a("## 持续高频底声（慢基线已吸收，不处理）\n")
        for p in report["persistent_regions"]:
            a(f"- 区间 {p['start_ms']:.1f}–{p['end_ms']:.1f} ms"
              f"（样本 {p['start_sample']}–{p['end_sample']}）："
              f"目标带中位电平 {p['median_target_dbfs']:.1f} dBFS，"
              f"中位相对变化 {p['median_abs_exc_db']:.2f} dB —— {p['reason_zh']}")
        a("")

    a("## 选段试听样本（原声 / 处理后 / 差值，同一采样位置裁切）\n")
    if report["clips"]:
        a("| 选段 | 位置 (ms) | 时长 | 原声 | 处理后 | 差值 |")
        a("|---|---:|---:|---|---|---|")
        for cl in report["clips"]:
            f = cl["files"]
            a(f"| {cl['clip_id']} {cl['label']} | {cl['start_ms']:.1f}–{cl['end_ms']:.1f} | "
              f"{cl['duration_ms']:.1f} ms | [{f['orig']}]({f['orig']}) | "
              f"[{f['processed']}]({f['processed']}) | [{f['diff']}]({f['diff']}) |")
        a("")
    else:
        a("（未导出选段。可用 `--clip 1.5-2.0` 或 `--clip cand:C01` 指定。）\n")

    a("## 导出文件与试听\n")
    a("- `processed_full.wav`：全长处理结果（单声道 16-bit PCM，采样率与输入一致）")
    a("- `original_full.wav`：输入的同内容副本，便于在试听页比较")
    a("- `diff_full.wav`：全长差值 = 原声 − 处理后，即实际被压掉的高频成分")
    a("- `clips/`：每组选段三个短样，按同一 `[start_sample, end_sample)` 裁切")
    a("- `audition.html`：浏览器打开即可用 Canvas 波形圈选区间，分别试听原声/处理后/差值；"
      "若浏览器限制 file:// 脚本，可在本目录运行 `python3 -m http.server 8000` 后访问 "
      "`http://localhost:8000/audition.html`")
    a("- `report.json`：机器可读完整报告，供 `python3 -m deess verify` 核对\n")

    path.write_text("\n".join(lines), encoding="utf-8")


def _viewer_data(report: dict[str, Any], x: list[float], y: list[float], diff: list[float], sr: int) -> dict:
    buckets = 1500
    return {
        "sr": sr,
        "duration_s": report["input"]["duration_s"],
        "peaks": {
            "orig": [[round(a, 5), round(b, 5)] for a, b in dsp.peak_buckets(x, buckets)],
            "processed": [[round(a, 5), round(b, 5)] for a, b in dsp.peak_buckets(y, buckets)],
            "diff": [[round(a, 5), round(b, 5)] for a, b in dsp.peak_buckets(diff, buckets)],
        },
        "candidates": [
            {
                "cid": c["cid"],
                "start_s": c["start_sample"] / sr,
                "end_s": c["end_sample"] / sr,
                "label": f"{c['cid']} 压 {c['applied_peak_reduction_db']:.1f}dB"
                         + ("（封顶）" if c["at_cap"] else ""),
                "at_cap": c["at_cap"],
            }
            for c in report["candidates"]
        ],
        "rejected": [
            {
                "eid": e["eid"],
                "start_s": e["start_sample"] / sr,
                "end_s": e["end_sample"] / sr,
                "label": f"{e['eid']} {e['reason']}",
            }
            for e in report["rejected_events"]
        ],
        "persistent": [
            {
                "start_s": p["start_sample"] / sr,
                "end_s": p["end_sample"] / sr,
                "label": "持续高频底声",
            }
            for p in report["persistent_regions"]
        ],
    }


_VIEWER_HTML = r"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>压齿音试听对比 · deess</title>
<style>
  :root { color-scheme: light; }
  body { font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
         margin: 0; background: #f5f6f8; color: #1f2430; }
  header { padding: 18px 24px 6px; }
  h1 { font-size: 20px; margin: 0 0 6px; }
  .sub { color: #5b6472; font-size: 13px; line-height: 1.7; }
  main { padding: 8px 24px 40px; max-width: 1280px; margin: 0 auto; }
  .card { background: #fff; border: 1px solid #e3e6ec; border-radius: 12px;
          padding: 16px 18px; margin: 14px 0; box-shadow: 0 1px 2px rgba(20,30,60,.04); }
  canvas#wave { width: 100%; height: auto; display: block; cursor: crosshair;
                border-radius: 8px; background: #fbfcfe; }
  .selbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 12px; }
  .selinfo { font-variant-numeric: tabular-nums; font-size: 13px; color: #33405c;
             background: #eef2ff; border: 1px solid #d6defa; border-radius: 8px;
             padding: 6px 10px; min-width: 230px; }
  button { font: inherit; font-size: 13px; border: 1px solid #c9d2e6; background: #fff;
           color: #24304d; border-radius: 8px; padding: 7px 14px; cursor: pointer; }
  button.primary { background: #3366ff; border-color: #3366ff; color: #fff; }
  button.diff { background: #fff0f1; border-color: #f0b8be; color: #b33540; }
  button:disabled { opacity: .45; cursor: not-allowed; }
  .audio-row { display: grid; grid-template-columns: 130px 1fr; gap: 12px; align-items: center;
               margin: 10px 0; font-size: 13px; }
  .audio-row audio { width: 100%; }
  .tag { display: inline-block; font-size: 11px; border-radius: 5px; padding: 1px 7px; margin-left: 6px; }
  .tag.orig { background: #eceff3; color: #5b6472; }
  .tag.proc { background: #e3edff; color: #2456d6; }
  .tag.diff { background: #fde8ea; color: #b33540; }
  table { border-collapse: collapse; width: 100%; font-size: 13px; }
  th, td { text-align: left; padding: 7px 8px; border-bottom: 1px solid #eef0f4; vertical-align: middle; }
  th { color: #5b6472; font-weight: 600; background: #fafbfe; }
  td audio { height: 32px; width: 220px; max-width: 100%; }
  a { color: #2456d6; }
  .legend { font-size: 12px; color: #5b6472; margin: 8px 2px 0; }
  .sw { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin: 0 4px 0 12px; vertical-align: -1px; }
  code { background: #f0f2f6; padding: 1px 5px; border-radius: 4px; }
</style>
</head>
<body>
<header>
  <h1>压齿音试听对比 <span style="font-size:13px;color:#8a93a5">deess 离线工具生成</span></h1>
  <div class="sub">
    在下方波形上 <b>按住拖拽圈定一段</b>，然后用三个按钮分别试听选区的
    <b>原声 / 处理后 / 差值（被压掉的成分）</b>。三色波形自上而下为原声（灰）、处理后（蓝）、差值（红）；
    绿色底纹是已处理候选区间，橙色框是被拒绝事件，紫色底纹是持续高频底声。
    下方另有全长播放器和每组选段的三个短样。
  </div>
</header>
<main>
  <section class="card">
    <canvas id="wave" width="1240" height="430"></canvas>
    <div class="legend">
      <span class="sw" style="background:rgba(52,199,89,.22)"></span>已处理候选
      <span class="sw" style="background:rgba(245,166,35,.25)"></span>未处理事件
      <span class="sw" style="background:rgba(150,110,220,.18)"></span>持续底声
      <span class="sw" style="background:rgba(51,102,255,.16);border:1px solid #3366ff"></span>当前圈选
    </div>
    <div class="selbar">
      <div class="selinfo" id="selinfo">尚未圈选：在波形上拖拽选择一段</div>
      <button class="primary" id="playOrig" disabled>▶ 试听选区·原声</button>
      <button id="playProc" disabled>▶ 试听选区·处理后</button>
      <button class="diff" id="playDiff" disabled>▶ 试听选区·差值</button>
      <button id="stopBtn">■ 停止</button>
    </div>
  </section>

  <section class="card">
    <h2 style="font-size:16px;margin:2px 0 10px">全长对比</h2>
    <div class="audio-row"><div>原声<span class="tag orig">original_full</span></div>
      <audio id="au-orig" controls preload="none" src="original_full.wav"></audio></div>
    <div class="audio-row"><div>处理后<span class="tag proc">processed_full</span></div>
      <audio id="au-proc" controls preload="none" src="processed_full.wav"></audio></div>
    <div class="audio-row"><div>差值<span class="tag diff">diff_full = 原声−处理后</span></div>
      <audio id="au-diff" controls preload="none" src="diff_full.wav"></audio></div>
  </section>

  <section class="card">
    <h2 style="font-size:16px;margin:2px 0 10px">导出的选段短样（同位置裁切）</h2>
    <table>
      <thead><tr><th>选段</th><th>位置</th><th>原声</th><th>处理后</th><th>差值</th><th>文件</th></tr></thead>
      <tbody id="clipRows">
__CLIP_ROWS_HTML__
      </tbody>
    </table>
  </section>
</main>

<script src="audition-data.js"></script>
<script>
(function () {
  const D = window.DEESS_DATA;
  if (!D) { document.getElementById('selinfo').textContent = 'audition-data.js 加载失败'; return; }
  const W = 1240, TOP = 26, LANE_H = 108, GAP = 16;
  const H = TOP + 3 * LANE_H + 2 * GAP + 26;
  const canvas = document.getElementById('wave');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');
  const lanes = [
    { key: 'orig', name: '原声', peaks: D.peaks.orig, color: '#8b95a7', fill: 'rgba(139,149,167,.35)' },
    { key: 'proc', name: '处理后', peaks: D.peaks.processed, color: '#2f6bff', fill: 'rgba(47,107,255,.4)' },
    { key: 'diff', name: '差值（压掉的高频）', peaks: D.peaks.diff, color: '#d94854', fill: 'rgba(217,72,84,.45)' },
  ];
  let sel = null;           // {t0, t1, x0, x1}
  let dragging = false;

  const xOf = t => (t / D.duration_s) * W;
  const tOfX = x => Math.max(0, Math.min(D.duration_s, x / W * D.duration_s));

  function laneTop(i) { return TOP + i * (LANE_H + GAP); }

  function drawBand(startS, endS, color, edge) {
    const x0 = xOf(startS), x1 = xOf(endS);
    ctx.fillStyle = color;
    ctx.fillRect(x0, 0, Math.max(1, x1 - x0), H - 26);
    if (edge) { ctx.strokeStyle = edge; ctx.lineWidth = 1; ctx.strokeRect(x0, 0, Math.max(1, x1 - x0), H - 26); }
  }

  function draw() {
    ctx.clearRect(0, 0, W, H);
    // 时间网格
    ctx.strokeStyle = '#e6e9f0'; ctx.lineWidth = 1; ctx.fillStyle = '#8a93a5';
    ctx.font = '11px -apple-system, sans-serif'; ctx.textAlign = 'center';
    const step = D.duration_s > 8 ? 1 : 0.5;
    for (let t = 0; t <= D.duration_s + 1e-9; t += step) {
      const x = xOf(t);
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H - 26); ctx.stroke();
      ctx.fillText(t.toFixed(1) + 's', x, H - 10);
    }
    // 区域底纹
    (D.persistent || []).forEach(r => drawBand(r.start_s, r.end_s, 'rgba(150,110,220,.13)'));
    (D.rejected || []).forEach(r => drawBand(r.start_s, r.end_s, 'rgba(245,166,35,.16)', 'rgba(214,137,16,.55)'));
    (D.candidates || []).forEach(c => drawBand(c.start_s, c.end_s,
      c.at_cap ? 'rgba(224,90,60,.25)' : 'rgba(52,199,89,.20)',
      c.at_cap ? 'rgba(200,60,40,.8)' : 'rgba(34,160,70,.7)'));

    // 三条波形泳道
    lanes.forEach((lane, li) => {
      const top = laneTop(li), mid = top + LANE_H / 2;
      ctx.fillStyle = 'rgba(255,255,255,.55)';
      ctx.fillRect(0, top, W, LANE_H);
      ctx.strokeStyle = '#e9ecf3'; ctx.strokeRect(0.5, top + 0.5, W - 1, LANE_H - 1);
      ctx.fillStyle = '#33405c'; ctx.font = '12px -apple-system, sans-serif'; ctx.textAlign = 'left';
      ctx.fillText(lane.name, 8, top + 16);
      ctx.strokeStyle = '#dfe4ee'; ctx.beginPath(); ctx.moveTo(0, mid); ctx.lineTo(W, mid); ctx.stroke();
      const peaks = lane.peaks;
      const amp = LANE_H / 2 - 8;
      ctx.strokeStyle = lane.color; ctx.lineWidth = 1;
      ctx.beginPath();
      const nb = peaks.length;
      for (let b = 0; b < nb; b++) {
        const x = (b / Math.max(1, nb - 1)) * W;
        const mn = peaks[b][0], mx = peaks[b][1];
        ctx.moveTo(x, mid - mx * amp);
        ctx.lineTo(x, mid - mn * amp);
      }
      ctx.stroke();
    });

    // 候选标签
    ctx.font = '11px -apple-system, sans-serif'; ctx.textAlign = 'left';
    (D.candidates || []).forEach(c => {
      const x = Math.min(xOf(c.start_s) + 4, W - 150);
      ctx.fillStyle = c.at_cap ? '#b33540' : '#1d7a3c';
      ctx.fillText(c.label, x, 14);
    });

    // 圈选
    if (sel) {
      const x0 = Math.min(sel.x0, sel.x1), x1 = Math.max(sel.x0, sel.x1);
      ctx.fillStyle = 'rgba(51,102,255,.14)';
      ctx.fillRect(x0, 0, x1 - x0, H - 26);
      ctx.strokeStyle = '#3366ff'; ctx.lineWidth = 1.5;
      ctx.strokeRect(x0 + 0.5, 0.5, x1 - x0 - 1, H - 27);
    }
  }

  function eventX(e) {
    const r = canvas.getBoundingClientRect();
    return (e.clientX - r.left) / r.width * W;
  }
  canvas.addEventListener('pointerdown', e => {
    dragging = true;
    canvas.setPointerCapture(e.pointerId);
    const x = eventX(e);
    sel = { x0: x, x1: x, t0: tOfX(x), t1: tOfX(x) };
    updateSelUI(); draw();
  });
  canvas.addEventListener('pointermove', e => {
    if (!dragging || !sel) return;
    const x = eventX(e);
    sel.x1 = x;
    sel.t0 = tOfX(Math.min(sel.x0, x));
    sel.t1 = tOfX(Math.max(sel.x0, x));
    updateSelUI(); draw();
  });
  canvas.addEventListener('pointerup', () => { dragging = false; });

  const info = document.getElementById('selinfo');
  const btns = ['playOrig', 'playProc', 'playDiff'].map(id => document.getElementById(id));
  function updateSelUI() {
    if (!sel) return;
    const t0 = Math.min(sel.t0, sel.t1), t1 = Math.max(sel.t0, sel.t1);
    info.textContent = '选区 ' + t0.toFixed(3) + 's – ' + t1.toFixed(3) +
      's（' + ((t1 - t0) * 1000).toFixed(0) + ' ms）';
    btns.forEach(b => b.disabled = (t1 - t0) < 0.01);
  }

  const audios = {
    orig: document.getElementById('au-orig'),
    processed: document.getElementById('au-proc'),
    diff: document.getElementById('au-diff'),
  };
  let rafId = 0;
  function stopRegion() {
    cancelAnimationFrame(rafId);
    Object.values(audios).forEach(a => { a.pause(); });
  }
  function playRegion(key) {
    if (!sel) return;
    const t0 = Math.min(sel.t0, sel.t1), t1 = Math.max(sel.t0, sel.t1);
    stopRegion();
    Object.entries(audios).forEach(([k, a]) => { if (k !== key) a.pause(); });
    const a = audios[key];
    a.currentTime = t0;
    const p = a.play();
    if (p && p.catch) p.catch(() => {});
    const tick = () => {
      if (a.currentTime >= t1 - 0.005) { a.pause(); cancelAnimationFrame(rafId); return; }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
  }
  document.getElementById('playOrig').addEventListener('click', () => playRegion('orig'));
  document.getElementById('playProc').addEventListener('click', () => playRegion('processed'));
  document.getElementById('playDiff').addEventListener('click', () => playRegion('diff'));
  document.getElementById('stopBtn').addEventListener('click', stopRegion);

  draw();
})();
</script>
</body>
</html>
"""


def _clip_rows_html(report: dict[str, Any]) -> str:
    rows = []
    for cl in report["clips"]:
        f = cl["files"]
        rows.append(
            "<tr>"
            f"<td><b>{cl['clip_id']}</b><br><span class='sub'>{cl['label']}</span></td>"
            f"<td>{cl['start_ms']:.1f}–{cl['end_ms']:.1f} ms<br><span class='sub'>"
            f"样本 {cl['start_sample']}–{cl['end_sample']}</span></td>"
            f"<td><audio controls preload='none' src='{f['orig']}'></audio></td>"
            f"<td><audio controls preload='none' src='{f['processed']}'></audio></td>"
            f"<td><audio controls preload='none' src='{f['diff']}'></audio></td>"
            f"<td><a href='{f['orig']}'>原声</a><br>"
            f"<a href='{f['processed']}'>处理</a><br><a href='{f['diff']}'>差值</a></td>"
            "</tr>"
        )
    return "\n".join(rows)


def write_viewer(outdir: Path, report: dict[str, Any], x: list[float],
                 y: list[float], diff: list[float], sr: int) -> Path:
    data = _viewer_data(report, x, y, diff, sr)
    js_path = outdir / "audition-data.js"
    js_path.write_text(
        "// 由 deess 自动生成：Canvas 波形与区间标记数据\n"
        "window.DEESS_DATA = " + json.dumps(data, ensure_ascii=False) + ";\n",
        encoding="utf-8",
    )
    html = _VIEWER_HTML.replace("__CLIP_ROWS_HTML__", _clip_rows_html(report))
    html_path = outdir / "audition.html"
    html_path.write_text(html, encoding="utf-8")
    return html_path


def export_all(
    outdir: str | Path,
    input_path: str | Path,
    input_info: dict[str, Any],
    cfg,
    result: dict[str, Any],
    x: list[float],
) -> dict[str, Any]:
    outdir = Path(outdir)
    clips_dir = outdir / "clips"
    clips_dir.mkdir(parents=True, exist_ok=True)
    sr = input_info["sample_rate"]

    # 全长三件套：输入副本、处理后、差值
    write_wav(outdir / "original_full.wav", x, sr)
    write_wav(outdir / "processed_full.wav", result["processed"], sr)
    write_wav(outdir / "diff_full.wav", result["diff"], sr)

    # 选段三元组：同一采样位置裁切
    for cl in result["clips"]:
        a, b = cl.start_sample, cl.end_sample
        write_wav(clips_dir / f"{cl.clip_id}_orig.wav", x[a:b], sr)
        write_wav(clips_dir / f"{cl.clip_id}_processed.wav", result["processed"][a:b], sr)
        write_wav(clips_dir / f"{cl.clip_id}_diff.wav", result["diff"][a:b], sr)

    report = build_report(outdir, input_path, input_info, cfg, result)
    (outdir / "report.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    write_markdown(report, outdir / "report.md")
    write_viewer(outdir, report, x, result["processed"], result["diff"], sr)
    return report
