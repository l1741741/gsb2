"""报告可视化：无依赖频谱热力 PNG、带绝对采样位置/频率刻度的 SVG、峰轨迹 CSV。"""

from __future__ import annotations

import base64
import csv
import math
from pathlib import Path
from typing import Any

from .controls import Spec
from .fft import db, fft_inplace, hann_window
from .png import heatmap_rgb, write_png_rgb
from .spectrum import boundary_crossings, find_peaks


def spectral_columns(
    samples: list[float],
    fs: int,
    cols: int = 320,
    frame: int = 2048,
) -> list[dict[str, Any]]:
    """在均匀时间网格上取 STFT 列，返回每列中心绝对采样与单边幅度谱。"""
    n = len(samples)
    f = 1
    while f * 2 <= min(frame, n):
        f *= 2
    frame = f
    win = hann_window(frame, periodic=True)
    wsum = sum(win)
    columns: list[dict[str, Any]] = []
    for c in range(cols):
        center = int((c + 0.5) * n / cols)
        start = max(0, min(center - frame // 2, n - frame))
        re = [samples[start + i] * win[i] for i in range(frame)]
        im = [0.0] * frame
        fft_inplace(re, im)
        half = frame // 2 + 1
        freqs = [i * fs / frame for i in range(half)]
        amps = [0.0] * half
        for i in range(half):
            mag = math.hypot(re[i], im[i])
            amps[i] = mag * (2.0 / wsum) if 0 < i < frame // 2 else mag / wsum
        columns.append({"center": center, "start": start, "freqs": freqs, "amps": amps})
    return columns


def _pool_matrix(columns: list[dict[str, Any]], fs: int, rows: int = 420) -> list[list[float]]:
    """把频率 bin 按线性频率带 max-pool 成 rows 行（行 0 = 最低频）。"""
    nyq = fs / 2.0
    matrix: list[list[float]] = []
    for r in range(rows):
        f_lo = r * nyq / rows
        f_hi = (r + 1) * nyq / rows
        row_vals: list[float] = []
        for col in columns:
            freqs = col["freqs"]
            amps = col["amps"]
            lo_b = int(math.floor(f_lo / (freqs[1] - freqs[0])))
            hi_b = max(lo_b + 1, int(math.ceil(f_hi / (freqs[1] - freqs[0]))))
            hi_b = min(hi_b, len(amps))
            row_vals.append(max(amps[lo_b:hi_b]))
        matrix.append(row_vals)
    return matrix


def write_spectrogram_png(
    samples: list[float], fs: int, path: Path, cols: int = 320, rows: int = 420
) -> bytes:
    columns = spectral_columns(samples, fs, cols=cols)
    matrix = _pool_matrix(columns, fs, rows=rows)
    w, h, rgb = heatmap_rgb(matrix)
    png = write_png_rgb(w, h, rgb)
    path.write_bytes(png)
    return png


def _xml_escape(s: str) -> str:
    return (
        s.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
    )


def _fmt_hz(f: float) -> str:
    if f >= 1000:
        v = f / 1000.0
        return f"{v:g}k"
    return f"{f:g}"


def build_preset_svg(
    spec: Spec,
    naive_png: bytes,
    blep_png: bytes,
    naive_cols: list[dict[str, Any]],
    blep_cols: list[dict[str, Any]],
) -> str:
    """两块面板（普通 / BLEP）的 SVG：热力图 + 坐标刻度 + 预期轨迹 + 边界线。"""
    W = 1180
    ML, MR = 80, 24
    PLOT_W = W - ML - MR
    PLOT_H = 236
    BLOCK = 322
    H = 40 + 2 * BLOCK
    n = spec.n
    nyq = spec.fs / 2.0

    def X(k: float) -> float:
        return ML + PLOT_W * k / n

    panels = [
        ("① 普通波形 naive.wav（高次谐波按采样率折叠）", naive_png, naive_cols, 24),
        ("② 较少混叠 blep.wav（BLEP 限带阶跃校正）", blep_png, blep_cols, 24 + BLOCK),
    ]

    parts: list[str] = []
    parts.append(
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" '
        f'font-family="-apple-system,PingFang SC,Helvetica,Arial,sans-serif">'
    )
    parts.append(
        f'<rect width="{W}" height="{H}" fill="#0d1117"/>'
    )
    parts.append(
        '<text x="%d" y="18" fill="#e6edf3" font-size="15" font-weight="700">%s</text>'
        % (ML, _xml_escape(f"{spec.name} · {spec.waveform} · {spec.fs} Hz · {n} 采样 ({n / spec.fs:.3f} s)"))
    )

    boundaries = boundary_crossings(spec, max_h=12)

    for title, png, cols, top in panels:
        yt = top + 30
        yb = yt + PLOT_H
        b64 = base64.b64encode(png).decode("ascii")
        # 面板标题
        parts.append(
            f'<text x="{ML}" y="{top + 16}" fill="#e6edf3" font-size="14" font-weight="600">{_xml_escape(title)}</text>'
        )
        parts.append(
            f'<text x="{W - MR}" y="{top + 16}" fill="#8b949e" font-size="11" text-anchor="end">'
            "横轴=绝对采样位置（下方附秒）；纵轴=频率 Hz；亮度=对数幅度</text>"
        )
        # 热力图
        parts.append(
            f'<image x="{ML}" y="{yt}" width="{PLOT_W}" height="{PLOT_H}" '
            f'preserveAspectRatio="none" href="data:image/png;base64,{b64}"/>'
        )
        parts.append(
            f'<rect x="{ML}" y="{yt}" width="{PLOT_W}" height="{PLOT_H}" fill="none" stroke="#30363d" stroke-width="1"/>'
        )
        # y 轴刻度（频率）
        for i in range(5):
            f = nyq * i / 4.0
            y = yt + PLOT_H * (1 - f / nyq)
            parts.append(
                f'<line x1="{ML - 5}" y1="{y:.1f}" x2="{ML}" y2="{y:.1f}" stroke="#8b949e" stroke-width="1"/>'
            )
            parts.append(
                f'<text x="{ML - 8}" y="{y + 3.5:.1f}" fill="#8b949e" font-size="10" text-anchor="end">{_fmt_hz(f)}</text>'
            )
            parts.append(
                f'<line x1="{ML}" y1="{y:.1f}" x2="{ML + PLOT_W}" y2="{y:.1f}" stroke="#ffffff" stroke-opacity="0.07" stroke-width="1"/>'
            )
        # x 轴刻度（绝对采样 + 秒）
        for i in range(9):
            k = int(round(i * n / 8))
            x = X(k)
            parts.append(
                f'<line x1="{x:.1f}" y1="{yb}" x2="{x:.1f}" y2="{yb + 5}" stroke="#8b949e" stroke-width="1"/>'
            )
            parts.append(
                f'<text x="{x:.1f}" y="{yb + 18}" fill="#8b949e" font-size="10" text-anchor="middle">k={k}</text>'
            )
            parts.append(
                f'<text x="{x:.1f}" y="{yb + 32}" fill="#6e7681" font-size="9" text-anchor="middle">{k / spec.fs:.3f}s</text>'
            )
        # 谐波 Nyquist 边界竖线
        for b in boundaries:
            x = X(b["cross_sample"])
            parts.append(
                f'<line x1="{x:.1f}" y1="{yt}" x2="{x:.1f}" y2="{yb}" stroke="#ffd166" '
                f'stroke-width="1.2" stroke-dasharray="5 4" stroke-opacity="0.85"/>'
            )
            label = f'h={b["h"]} 边界 f0={b["boundary_f0_hz"]:g}Hz @k={b["cross_sample"]}'
            parts.append(
                f'<text x="{x + 4:.1f}" y="{yt + 12}" fill="#ffd166" font-size="9.5">{_xml_escape(label)}</text>'
            )
        # 预期基频与前 6 条在带内谐波轨迹
        grid = [int(round(i * (n - 1) / 399)) for i in range(400)]
        fvals = [spec.frequency.value_at(k) for k in grid]

        def polyline(points: list[tuple[float, float]], stroke: str, width: float, opacity: float) -> None:
            if len(points) < 2:
                return
            d = "M " + " L ".join(f"{x:.1f},{y:.1f}" for x, y in points)
            parts.append(
                f'<path d="{d}" fill="none" stroke="{stroke}" stroke-width="{width}" '
                f'stroke-opacity="{opacity}" stroke-linejoin="round"/>'
            )

        # h=1 基频（黄）
        polyline([(X(k), yt + PLOT_H * (1 - fv / nyq)) for k, fv in zip(grid, fvals)],
                  "#ffe066", 2.0, 0.95)
        # h=2..6 真谐波（青），越过 Nyquist 的段断开
        for h in range(2, 7):
            run: list[tuple[float, float]] = []
            for k, fv in zip(grid, fvals):
                fh = h * fv
                if fh <= nyq + 1e-9:
                    run.append((X(k), yt + PLOT_H * (1 - fh / nyq)))
                else:
                    polyline(run, "#6ef3ff", 1.1, 0.55)
                    run = []
            polyline(run, "#6ef3ff", 1.1, 0.55)

        # 图例
        lx = ML + 8
        ly = yb - 10
        parts.append(
            f'<rect x="{lx - 6}" y="{ly - 16}" width="330" height="20" rx="4" fill="#0d1117" fill-opacity="0.65"/>'
        )
        parts.append(f'<line x1="{lx}" y1="{ly - 4}" x2="{lx + 18}" y2="{ly - 4}" stroke="#ffe066" stroke-width="2"/>')
        parts.append(f'<text x="{lx + 24}" y="{ly}" fill="#c9d1d9" font-size="10">基频 f0(t)</text>')
        parts.append(f'<line x1="{lx + 104}" y1="{ly - 4}" x2="{lx + 122}" y2="{ly - 4}" stroke="#6ef3ff" stroke-width="1.1"/>')
        parts.append(f'<text x="{lx + 128}" y="{ly}" fill="#c9d1d9" font-size="10">h=2..6 预期真谐波</text>')
        if boundaries:
            parts.append(f'<line x1="{lx + 248}" y1="{ly - 4}" x2="{lx + 266}" y2="{ly - 4}" stroke="#ffd166" stroke-width="1.2" stroke-dasharray="5 4"/>')
            parts.append(f'<text x="{lx + 272}" y="{ly}" fill="#c9d1d9" font-size="10">Nyquist 边界</text>')

    parts.append("</svg>")
    return "\n".join(parts)


def write_peak_tracks_csv(
    path: Path, spec: Spec,
    naive_cols: list[dict[str, Any]], blep_cols: list[dict[str, Any]],
) -> None:
    with path.open("w", encoding="utf-8", newline="") as f:
        w = csv.writer(f)
        w.writerow(["path", "column", "center_sample", "time_s", "rank", "freq_hz", "amplitude_db"])
        for label, cols in (("naive", naive_cols), ("blep", blep_cols)):
            for c, col in enumerate(cols):
                peaks = find_peaks(col["freqs"], col["amps"], min_db=-72.0, max_peaks=12)
                peaks = sorted(peaks, key=lambda p: -p.amplitude)[:5]
                for rank, pk in enumerate(peaks, start=1):
                    w.writerow([
                        label, c, col["center"], round(col["center"] / spec.fs, 6),
                        rank, round(pk.freq_hz, 2), round(pk.dbfs, 2),
                    ])
