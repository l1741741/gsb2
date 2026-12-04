"""生成自包含的 ``review.html``：在浏览器里试听两条输出并核对压低位置。

页面不依赖任何外部资源：报告与波形峰值以 JSON 内联，音频用相对路径引用
同目录下导出的 WAV。Canvas 2D 绘制底声/对白波形、免压低区间、触发区间
和增益曲线，播放头与 ``<audio>`` 同步，点击/拖动可跳转。
"""

from __future__ import annotations

import json
from typing import Any, Dict, List


_HTML_TEMPLATE = r"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>duckmix 试听核对 — __TITLE__</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; background: #0f1218; color: #d7dde8;
         font: 14px/1.55 -apple-system, "PingFang SC", "Microsoft YaHei", Segoe UI, sans-serif; }
  header { padding: 18px 22px 10px; border-bottom: 1px solid #232a38; }
  h1 { margin: 0 0 6px; font-size: 19px; font-weight: 650; }
  .meta { color: #8b96ab; font-size: 12.5px; word-break: break-all; }
  .chips { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
  .chip { background: #1a2130; border: 1px solid #2a3346; border-radius: 999px;
          padding: 3px 12px; font-size: 12.5px; color: #c6d0e2; }
  .chip b { color: #fff; }
  .chip.warn { border-color: #6b3a3a; background: #2a1a1d; }
  .players { display: flex; flex-wrap: wrap; gap: 14px; padding: 14px 22px 4px; }
  .player-card { background: #171d29; border: 1px solid #273044; border-radius: 10px;
                 padding: 10px 12px; min-width: 300px; flex: 1; max-width: 560px; }
  .player-card .label { font-size: 12.5px; color: #9fb0cc; margin-bottom: 6px; }
  audio { width: 100%; }
  .canvas-wrap { padding: 10px 14px 0; }
  canvas#timeline { width: 100%; height: 320px; display: block;
                    background: #12161f; border: 1px solid #232c3e; border-radius: 10px;
                    cursor: crosshair; touch-action: none; }
  .legend { display: flex; flex-wrap: wrap; gap: 16px; padding: 8px 24px;
            font-size: 12.5px; color: #9aa6bd; }
  .legend i { display: inline-block; width: 12px; height: 12px; border-radius: 3px;
              margin-right: 6px; vertical-align: -1px; }
  .tables { display: grid; grid-template-columns: repeat(auto-fit, minmax(380px, 1fr));
            gap: 14px; padding: 6px 22px 28px; }
  .card { background: #171d29; border: 1px solid #273044; border-radius: 10px;
          padding: 12px 14px; }
  .card h2 { font-size: 14px; margin: 0 0 8px; color: #e6ecf7; }
  .table-scroll { max-height: 260px; overflow: auto; }
  table { border-collapse: collapse; width: 100%; font-size: 12.5px; }
  th, td { text-align: left; padding: 4px 8px; border-bottom: 1px solid #222a3b;
           white-space: nowrap; font-variant-numeric: tabular-nums; }
  th { color: #8b96ab; position: sticky; top: 0; background: #171d29; }
  td.kind-duck-ramp { color: #ff9d9d; }
  td.kind-release-ramp { color: #8fd0ff; }
  td.kind-hold-duck { color: #ff7b7b; }
  td.kind-hold-normal { color: #aeb9cf; }
  td.kind-protected { color: #7ee2a8; font-weight: 600; }
  .note { padding: 0 22px 22px; color: #7e8aa1; font-size: 12.5px; }
  code { background: #1b2230; padding: 1px 5px; border-radius: 4px; }
</style>
</head>
<body>
<header>
  <h1>duckmix 试听与压低核对</h1>
  <div class="meta" id="meta"></div>
  <div class="chips" id="chips"></div>
</header>

<div class="players" id="players"></div>

<div class="canvas-wrap">
  <canvas id="timeline"></canvas>
</div>
<div class="legend">
  <span><i style="background:rgba(255,170,60,.55)"></i>对白触发区间</span>
  <span><i style="background:rgba(74,214,140,.45)"></i>免压低区间（合并后）</span>
  <span><i style="background:#7aa2f7"></i>底声波形</span>
  <span><i style="background:#56d9b5"></i>对白波形（输出坐标）</span>
  <span><i style="background:#ff6b6b"></i>底声增益曲线</span>
  <span>点击/拖动画布可跳转当前播放器</span>
</div>

<div class="tables">
  <div class="card">
    <h2>实际触发的对白区间（输出文件坐标）</h2>
    <div class="table-scroll">
      <table id="trigger-table">
        <thead><tr><th>#</th><th>开始 s</th><th>结束 s</th><th>时长 s</th><th>达标起点 s</th></tr></thead>
        <tbody></tbody>
      </table>
    </div>
  </div>
  <div class="card">
    <h2>底声音量变化事件（同一条增益曲线）</h2>
    <div class="table-scroll">
      <table id="gain-table">
        <thead><tr><th>#</th><th>类型</th><th>开始 s</th><th>结束 s</th><th>起增益</th><th>止增益</th></tr></thead>
        <tbody></tbody>
      </table>
    </div>
  </div>
</div>

<div class="note">
  时间统一为输出文件坐标（0 = 底声起点）。对白按 <code>dialogue_offset</code> 放置：
  对白第 j 样本位于输出第 <code>j + offset·sr</code> 样本；负偏移裁掉对白头部，超出底声长度的部分裁掉。
  本页由 <code>duckmix</code> 离线生成，无外部依赖。
</div>

<script id="review-data" type="application/json">__REVIEW_DATA_JSON__</script>
<script>
(function () {
  "use strict";
  var DATA = JSON.parse(document.getElementById("review-data").textContent);
  var R = DATA.report, C = DATA.chart || {};
  var dur = R.output.duration_sec;
  var sr = R.output.sr;
  var canvas = document.getElementById("timeline");
  var ctx = canvas.getContext("2d");
  var B = (C.ambient_peaks || []).length || 1;

  // ---- 头部信息与 chips ----
  document.getElementById("meta").textContent =
    "对白: " + R.inputs.dialogue.path + "  (" + R.inputs.dialogue.sr + " Hz, " +
    R.inputs.dialogue.nchannels + " ch)  ×  底声: " + R.inputs.ambient.path +
    "  (" + R.inputs.ambient.sr + " Hz, " + R.inputs.ambient.nchannels + " ch)" +
    "  →  输出 " + R.output.sr + " Hz / " + R.output.nchannels + " ch / " +
    dur.toFixed(3) + " s";

  var clip = R.clipping || {};
  var chips = [
    ["触发区间", R.trigger_intervals.length + " 段"],
    ["免压低(合并)", (R.options.protect_merged_sec || []).length + " 段"],
    ["压低幅度", R.options.duck_db + " dB (g=" + Number(R.options.duck_gain).toFixed(3) + ")"],
    ["过渡", "下 " + R.options.duck_time_sec + "s / 上 " + R.options.release_time_sec + "s"],
    ["阈值", "进 " + R.options.enter_db + " dB / 出 " + R.options.exit_db + " dB"]
  ];
  if (clip && clip.affected_channel_samples) {
    chips.push(["混音超限采样", clip.affected_channel_samples + "（已饱和，无回绕）", true]);
  } else {
    chips.push(["混音超限采样", "0", false]);
  }
  document.getElementById("chips").innerHTML = chips.map(function (c) {
    return '<span class="chip' + (c[2] ? " warn" : "") + '">' + c[0] + ' <b>' + c[1] + "</b></span>";
  }).join("");

  // ---- 播放器 ----
  var players = document.getElementById("players");
  var audioEls = [];
  function addPlayer(key, title, src) {
    if (!src) return;
    var card = document.createElement("div");
    card.className = "player-card";
    card.innerHTML = '<div class="label">' + title + '</div>' +
      '<audio controls preload="metadata" src="' + src + '"></audio>';
    players.appendChild(card);
    var a = card.querySelector("audio");
    audioEls.push(a);
    a.addEventListener("play", function () { activeAudio = a; });
  }
  var out = R.outputs || {};
  addPlayer("mix", "混入对白的成品（" + (out.mix || "") + "）", out.mix ? out.mix.split("/").pop() : null);
  addPlayer("ambient", "仅底声试听（同一条压低增益，" + (out.ambient || "") + "）",
            out.ambient ? out.ambient.split("/").pop() : null);
  var activeAudio = audioEls[0] || null;

  // ---- 表格 ----
  function fmt(x, n) { return Number(x).toFixed(n == null ? 3 : n); }
  var tb = document.querySelector("#trigger-table tbody");
  tb.innerHTML = R.trigger_intervals.map(function (t) {
    return "<tr><td>" + t.index + "</td><td>" + fmt(t.start_sec) + "</td><td>" +
      fmt(t.end_sec) + "</td><td>" + fmt(t.end_sec - t.start_sec) + "</td><td>" +
      (t.speech_onset_sec != null ? fmt(t.speech_onset_sec) : "—") + "</td></tr>";
  }).join("") || '<tr><td colspan="5">无触发区间</td></tr>';

  var gb = document.querySelector("#gain-table tbody");
  gb.innerHTML = (R.gain_events || []).map(function (e) {
    return '<tr><td>' + e.index + '</td><td class="kind-' + e.kind + '">' + e.kind +
      '</td><td>' + fmt(e.start_sec) + '</td><td>' + fmt(e.end_sec) + '</td><td>' +
      fmt(e.start_gain, 4) + '</td><td>' + fmt(e.end_gain, 4) + '</td></tr>';
  }).join("") || '<tr><td colspan="6">无增益事件</td></tr>';

  // ---- 画布布局与绘制 ----
  var PAD = { l: 62, r: 16, t: 12, b: 28 };
  var LANE_DEFS = [
    { key: "ambient", label: "底声波形", h: 92 },
    { key: "dialogue", label: "对白", h: 60 },
    { key: "gain", label: "增益", h: 70 }
  ];
  var hoverX = null, dragging = false;

  function resizeCanvas() {
    var dpr = window.devicePixelRatio || 1;
    var w = canvas.clientWidth, h = canvas.clientHeight;
    canvas.width = Math.max(1, Math.round(w * dpr));
    canvas.height = Math.max(1, Math.round(h * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function lanes() {
    var W = canvas.clientWidth, y = PAD.t, out = [];
    LANE_DEFS.forEach(function (d) {
      out.push({ key: d.key, label: d.label, x0: PAD.l, x1: W - PAD.r,
                 y0: y, y1: y + d.h, cy: y + d.h / 2 });
      y += d.h + 12;
    });
    return { W: W, H: canvas.clientHeight, list: out, axisY: canvas.clientHeight - PAD.b };
  }
  function xOf(t, L) { return L.x0 + (t / dur) * (L.x1 - L.x0); }
  function tOfX(x, L) { return ((x - L.x0) / (L.x1 - L.x0)) * dur; }

  function niceStep() {
    var target = dur / 10;
    var steps = [0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 30, 60];
    for (var i = 0; i < steps.length; i++) if (steps[i] >= target) return steps[i];
    return 60;
  }

  function drawBands(Ls) {
    var top = Ls[0].y0 - 2, bottom = Ls[Ls.length - 1].y1 + 2;
    (R.options.protect_merged_sec || []).forEach(function (iv) {
      var x0 = xOf(iv[0], Ls[0]), x1 = xOf(iv[1], Ls[0]);
      ctx.fillStyle = "rgba(74,214,140,0.16)";
      ctx.fillRect(x0, top, Math.max(1, x1 - x0), bottom - top);
      ctx.strokeStyle = "rgba(74,214,140,0.75)";
      ctx.lineWidth = 1;
      ctx.strokeRect(x0 + 0.5, top + 0.5, Math.max(1, x1 - x0 - 1), bottom - top - 1);
      if (x1 - x0 > 46) {
        ctx.fillStyle = "#7ee2a8";
        ctx.font = "11px sans-serif";
        ctx.fillText("免压低 " + iv[0].toFixed(2) + "–" + iv[1].toFixed(2), x0 + 4, top + 12);
      }
    });
    R.trigger_intervals.forEach(function (t) {
      var x0 = xOf(t.start_sec, Ls[0]), x1 = xOf(t.end_sec, Ls[0]);
      ctx.fillStyle = "rgba(255,170,60,0.10)";
      ctx.fillRect(x0, top, Math.max(1, x1 - x0), bottom - top);
      ctx.strokeStyle = "rgba(255,170,60,0.55)";
      ctx.setLineDash([4, 3]);
      ctx.lineWidth = 1;
      ctx.strokeRect(x0 + 0.5, top + 0.5, Math.max(1, x1 - x0 - 1), bottom - top - 1);
      ctx.setLineDash([]);
    });
  }

  function drawPeaks(L, peaks, color) {
    if (!peaks || !peaks.length) return;
    var plotW = L.x1 - L.x0;
    var bw = Math.max(1, plotW / peaks.length);
    ctx.fillStyle = color;
    for (var b = 0; b < peaks.length; b++) {
      var p = Math.max(0, Math.min(1, peaks[b] || 0));
      var h = p * (L.y1 - L.y0) * 0.94;
      var x = L.x0 + b * plotW / peaks.length;
      ctx.fillRect(x, L.cy - h / 2, bw + 0.4, Math.max(1, h));
    }
  }

  function drawGain(L) {
    var g = C.gain || [];
    if (!g.length) return;
    var plotW = L.x1 - L.x0, H = L.y1 - L.y0;
    function yOf(v) { return L.y1 - Math.max(0, Math.min(1, v)) * H; }
    // 压低目标虚线
    var D = Number(R.options.duck_gain);
    ctx.strokeStyle = "rgba(255,123,123,0.5)";
    ctx.setLineDash([5, 4]);
    ctx.beginPath(); ctx.moveTo(L.x0, yOf(D)); ctx.lineTo(L.x1, yOf(D)); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = "rgba(255,123,123,0.75)";
    ctx.font = "10.5px sans-serif";
    ctx.fillText("压低目标 g=" + D.toFixed(3), L.x1 - 96, yOf(D) - 3);
    // 面积+线
    ctx.beginPath();
    ctx.moveTo(L.x0, L.y1);
    for (var b = 0; b < g.length; b++) {
      var x = L.x0 + b * plotW / (g.length - 1);
      ctx.lineTo(x, yOf(g[b]));
    }
    ctx.lineTo(L.x1, L.y1);
    ctx.closePath();
    ctx.fillStyle = "rgba(255,107,107,0.16)";
    ctx.fill();
    ctx.beginPath();
    for (var b2 = 0; b2 < g.length; b2++) {
      var x2 = L.x0 + b2 * plotW / (g.length - 1);
      var y2 = yOf(g[b2]);
      if (b2 === 0) ctx.moveTo(x2, y2); else ctx.lineTo(x2, y2);
    }
    ctx.strokeStyle = "#ff6b6b";
    ctx.lineWidth = 1.6;
    ctx.stroke();
    // 刻度
    ctx.fillStyle = "#7e8aa1";
    ctx.font = "10px sans-serif";
    ctx.fillText("1", L.x0 - 14, L.y0 + 4);
    ctx.fillText("0", L.x0 - 14, L.y1 + 3);
  }

  function drawAxis(Ls) {
    var axisY = Ls[Ls.length - 1].y1 + 16;
    var step = niceStep();
    ctx.strokeStyle = "#2a3346";
    ctx.lineWidth = 1;
    ctx.fillStyle = "#8b96ab";
    ctx.font = "11px sans-serif";
    for (var t = 0; t <= dur + 1e-9; t += step) {
      var x = xOf(Math.min(t, dur), Ls[0]);
      ctx.beginPath(); ctx.moveTo(x, PAD.t - 4); ctx.lineTo(x, axisY); ctx.stroke();
      ctx.textAlign = "center";
      ctx.fillText(t.toFixed(step < 1 ? 2 : 0) + "s", x, axisY + 16);
    }
    ctx.textAlign = "left";
  }

  function drawPlayhead(Ls) {
    var t = activeAudio ? activeAudio.currentTime : 0;
    t = Math.max(0, Math.min(dur, t || 0));
    var x = xOf(t, Ls[0]);
    var top = Ls[0].y0 - 2, bottom = Ls[Ls.length - 1].y1 + 2;
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 1.4;
    ctx.beginPath(); ctx.moveTo(x, top); ctx.lineTo(x, bottom); ctx.stroke();
    var label = t.toFixed(3) + "s";
    ctx.font = "11px sans-serif";
    var tw = ctx.measureText(label).width + 10;
    var lx = Math.min(Math.max(x - tw / 2, PAD.l), canvas.clientWidth - PAD.r - tw);
    ctx.fillStyle = "rgba(255,255,255,0.92)";
    ctx.fillRect(lx, top - 16, tw, 16);
    ctx.fillStyle = "#10131a";
    ctx.textAlign = "left";
    ctx.fillText(label, lx + 5, top - 4);
    // hover
    if (hoverX != null) {
      ctx.strokeStyle = "rgba(255,255,255,0.35)";
      ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.moveTo(hoverX, top); ctx.lineTo(hoverX, bottom); ctx.stroke();
      ctx.setLineDash([]);
      var ht = tOfX(hoverX, Ls[0]);
      ctx.fillStyle = "#c6d0e2";
      ctx.fillText(ht.toFixed(3) + "s", hoverX + 6, bottom + 12);
    }
  }

  function draw() {
    if (!canvas.clientWidth) return;
    ctx.clearRect(0, 0, canvas.clientWidth, canvas.clientHeight);
    var Ls = lanes();
    // lane 底板
    Ls.list.forEach(function (L) {
      ctx.fillStyle = "#10141d";
      ctx.fillRect(L.x0, L.y0, L.x1 - L.x0, L.y1 - L.y0);
      ctx.strokeStyle = "#232c3e";
      ctx.strokeRect(L.x0 + 0.5, L.y0 + 0.5, L.x1 - L.x0 - 1, L.y1 - L.y0 - 1);
      ctx.fillStyle = "#9fb0cc";
      ctx.font = "12px sans-serif";
      ctx.textAlign = "right";
      ctx.fillText(L.label, L.x0 - 8, L.cy + 4);
      ctx.textAlign = "left";
    });
    drawBands(Ls.list);
    drawPeaks(Ls.list[0], C.ambient_peaks, "rgba(122,162,247,0.85)");
    drawPeaks(Ls.list[1], C.dialogue_peaks, "rgba(86,217,181,0.9)");
    drawGain(Ls.list[2]);
    drawAxis(Ls.list);
    drawPlayhead(Ls.list);
  }

  function eventTime(ev) {
    var rect = canvas.getBoundingClientRect();
    var x = ev.clientX - rect.left;
    var L = lanes().list[0];
    return { x: x, t: Math.max(0, Math.min(dur, tOfX(x, L))) };
  }
  canvas.addEventListener("pointermove", function (ev) {
    hoverX = eventTime(ev).x;
  });
  canvas.addEventListener("pointerleave", function () { hoverX = null; });
  canvas.addEventListener("pointerdown", function (ev) {
    dragging = true;
    canvas.setPointerCapture(ev.pointerId);
    var p = eventTime(ev);
    if (activeAudio) { activeAudio.currentTime = p.t; }
  });
  canvas.addEventListener("pointermove", function (ev) {
    if (dragging && activeAudio) { activeAudio.currentTime = eventTime(ev).t; }
  });
  canvas.addEventListener("pointerup", function () { dragging = false; });
  canvas.addEventListener("pointercancel", function () { dragging = false; });

  window.addEventListener("resize", resizeCanvas);
  resizeCanvas();
  (function loop() { draw(); requestAnimationFrame(loop); })();
})();
</script>
</body>
</html>
"""


def build_review_html(report: Dict[str, Any], chart: Dict[str, Any], *, title: str = "") -> str:
    """把报告与图表数据填入模板，返回完整 HTML 字符串。"""
    payload = {"report": report, "chart": chart}
    data_json = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    # 防止数据中的 </script> 提前闭合脚本标签
    data_json = data_json.replace("</", "<\\/")
    page_title = title or report.get("name", "duckmix")
    return _HTML_TEMPLATE.replace("__TITLE__", str(page_title)).replace(
        "__REVIEW_DATA_JSON__", data_json
    )


def write_review_html(path: str, report: Dict[str, Any], chart: Dict[str, Any], *, title: str = "") -> None:
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(build_review_html(report, chart, title=title))
