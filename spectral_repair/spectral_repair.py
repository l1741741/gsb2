#!/usr/bin/env python3
"""spectral_repair — WAV 离线频域修补工具.

用途: 乐器素材里的短促噪声(如拖椅子声)已在频谱上圈好时频矩形,
本工具只压低矩形内的能量, 同一时刻矩形外的琴音保留, 未选中的声道逐样本不动.

原理: STFT(hann, 75% 重叠, COLA) -> 每个选区生成 时间包络x频率包络 的增益
(核心区内为 10^(-atten_db/20), 边缘升余弦渐变) -> 各选区增益逐点相乘(与次序无关)
-> ISTFT 重建 -> 受影响时间区间之外的样本直接拷回原数据.

选区文件格式(纯文本, 可从分析窗口复用; # 开头为注释):

    # t0 t1 f_lo f_hi atten_db t_ramp f_ramp channels [label...]
    1.180 1.420 1500 3200 24 0.03 150 both 椅子刮擦

  t0/t1     : 选区起止时间(秒), 从素材开头算起, 可为 0 或文件末端
  f_lo/f_hi : 频率范围(Hz)
  atten_db  : 核心区内减弱量(dB, 正数)
  t_ramp    : 时间方向渐变宽度(秒), 向核心区间外延伸
  f_ramp    : 频率方向渐变宽度(Hz), 向核心区间外延伸
  channels  : L / R / both, 或 0 / 1 / 0,1
  label     : 可选备注

命令行:

    python spectral_repair.py repair in.wav out.wav --selections sel.txt \
        --spectrogram before_after.png --excerpt 1.0 1.6

依赖: numpy, scipy, matplotlib(仅画频谱图时需要).
"""
from __future__ import annotations

import argparse
import math
import sys
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
from scipy import signal
from scipy.io import wavfile


# ---------------------------------------------------------------- 选区定义

@dataclass
class Region:
    t0: float          # 核心区间起点(秒, 从素材开头算)
    t1: float          # 核心区间终点(秒)
    f0: float          # 核心频率下限(Hz)
    f1: float          # 核心频率上限(Hz)
    atten_db: float    # 核心区减弱量(dB, 正数)
    t_ramp: float      # 时间渐变宽度(秒), 向核心区外延伸
    f_ramp: float      # 频率渐变宽度(Hz), 向核心区外延伸
    channels: tuple    # 作用的声道序号
    label: str = ""

    @property
    def gain(self) -> float:
        """核心区线性增益."""
        return 10.0 ** (-self.atten_db / 20.0)


def _parse_channels(tok: str, n_channels: int) -> tuple:
    tok = tok.strip().lower()
    if tok == "both":
        if n_channels < 2:
            raise ValueError("选区写了 both, 但输入不是立体声")
        return tuple(range(n_channels))
    if tok == "l":
        return (0,)
    if tok == "r":
        if n_channels < 2:
            raise ValueError("选区写了 R, 但输入是单声道")
        return (1,)
    chs = tuple(int(t) for t in tok.split(","))
    for c in chs:
        if not 0 <= c < n_channels:
            raise ValueError(f"声道号 {c} 超出范围(共 {n_channels} 声道)")
    return chs


def parse_selections(path: str | Path, n_channels: int) -> list[Region]:
    """从文本文件读入选区, 空行与 # 注释忽略."""
    regions: list[Region] = []
    for lineno, raw in enumerate(Path(path).read_text(encoding="utf-8").splitlines(), 1):
        line = raw.split("#", 1)[0].strip()
        if not line:
            continue
        parts = line.split()
        if len(parts) < 8:
            raise ValueError(f"{path}:{lineno}: 至少需要 8 个字段, 实际 {len(parts)} 个")
        t0, t1, f0, f1, atten_db, t_ramp, f_ramp = (float(v) for v in parts[:7])
        channels = _parse_channels(parts[7], n_channels)
        label = " ".join(parts[8:])
        if t1 < t0 or f1 < f0:
            raise ValueError(f"{path}:{lineno}: 终点小于起点")
        if atten_db < 0 or t_ramp < 0 or f_ramp < 0:
            raise ValueError(f"{path}:{lineno}: 衰减量与渐变宽度不能为负")
        regions.append(Region(t0, t1, f0, f1, atten_db, t_ramp, f_ramp, channels, label))
    if not regions:
        raise ValueError(f"{path}: 没有读到任何选区")
    return regions


# ---------------------------------------------------------------- 增益计算

def _smooth_weight(x: np.ndarray, lo: float, hi: float, ramp: float) -> np.ndarray:
    """升余弦权重: 核心 [lo,hi] 内为 1, 向外各延伸 ramp 宽度渐变为 0.

    lo<=0 或 hi 超出坐标范围时自然截断, 因此触及文件起点/末端的选区无需特判.
    """
    w = np.zeros_like(x, dtype=np.float64)
    if ramp <= 0:
        w[(x >= lo) & (x <= hi)] = 1.0
        return w
    core = (x >= lo) & (x <= hi)
    rise = (x > lo - ramp) & (x < lo)
    fall = (x > hi) & (x < hi + ramp)
    w[core] = 1.0
    u = (x[rise] - (lo - ramp)) / ramp
    w[rise] = 0.5 - 0.5 * np.cos(np.pi * u)
    v = (x[fall] - hi) / ramp
    w[fall] = 0.5 + 0.5 * np.cos(np.pi * v)
    return w


def region_gain_map(region: Region, times: np.ndarray, freqs: np.ndarray) -> np.ndarray:
    """单个选区在 (帧, 频点) 网格上的增益, 形状 (len(times), len(freqs))."""
    wt = _smooth_weight(times, region.t0, region.t1, region.t_ramp)
    wf = _smooth_weight(freqs, region.f0, region.f1, region.f_ramp)
    return 1.0 - (1.0 - region.gain) * np.outer(wt, wf)


def combined_gain_map(regions: list[Region], times: np.ndarray, freqs: np.ndarray) -> np.ndarray:
    """多个选区增益逐点相乘 —— 乘法可交换, 调换选区次序结果不变."""
    g = np.ones((len(times), len(freqs)), dtype=np.float64)
    for r in regions:
        g *= region_gain_map(r, times, freqs)
    return g


# ---------------------------------------------------------------- 核心处理

def _stft_params(nfft: int) -> dict:
    return dict(window="hann", nperseg=nfft, noverlap=nfft - nfft // 4, nfft=nfft)


def repair_channel(x: np.ndarray, sr: int, regions: list[Region], nfft: int) -> np.ndarray:
    """处理单个声道(float64), 返回与输入等长的数组.

    受影响区间(所有选区的时间范围+渐变+一帧窗长)之外的样本原样保留.
    """
    n = len(x)
    params = _stft_params(nfft)
    freqs, times, z = signal.stft(x, fs=sr, boundary="zeros", padded=True, **params)
    gain = combined_gain_map(regions, times, freqs)
    # scipy 的 STFT 结果形状为 (频率, 时间), 增益图转置对齐
    _, xr = signal.istft(z * gain.T, fs=sr, boundary=True, **params)
    xr = xr[:n] if len(xr) >= n else np.pad(xr, (0, n - len(xr)))

    pad = nfft / sr  # 一帧窗长, 保证渐变区外的样本完全不受 STFT 拼接影响
    t_lo = min(r.t0 - r.t_ramp for r in regions) - pad
    t_hi = max(r.t1 + r.t_ramp for r in regions) + pad
    i0 = max(0, int(math.floor(t_lo * sr)))
    i1 = min(n, int(math.ceil(t_hi * sr)))
    y = x.copy()
    y[i0:i1] = xr[i0:i1]
    return y


def repair(data: np.ndarray, sr: int, regions: list[Region], nfft: int = 4096) -> np.ndarray:
    """对整段音频应用选区. 输入 (n,) 或 (n, ch), 返回 float64 同形数组.

    未被任何选区选中的声道逐样本保持原值.
    """
    mono = data.ndim == 1
    x = data.reshape(-1, 1) if mono else data
    n_ch = x.shape[1]
    out = x.astype(np.float64)
    for ch in range(n_ch):
        regs = [r for r in regions if ch in r.channels]
        if regs:
            out[:, ch] = repair_channel(out[:, ch], sr, regs, nfft)
    return out[:, 0] if mono else out


def to_original_dtype(y: np.ndarray, dtype: np.dtype) -> np.ndarray:
    """把 float64 结果量化回原始采样格式."""
    kind = np.dtype(dtype)
    if kind == np.int16:
        return np.clip(np.rint(y), -32768, 32767).astype(np.int16)
    if kind == np.int32:
        return np.clip(np.rint(y), -2**31, 2**31 - 1).astype(np.int32)
    if kind in (np.float32, np.float64):
        return y.astype(kind)
    raise ValueError(f"不支持的采样格式: {dtype}(支持 PCM int16/int32 与 float32/float64)")


# ---------------------------------------------------------------- 重叠报告

def report_regions(regions: list[Region], n_channels: int) -> str:
    lines = ["选区清单:"]
    for i, r in enumerate(regions):
        ch = ",".join(str(c) for c in r.channels)
        tag = f"  [{r.label}]" if r.label else ""
        lines.append(
            f"  #{i}: t={r.t0:.3f}-{r.t1:.3f}s  f={r.f0:.0f}-{r.f1:.0f}Hz  "
            f"减弱 {r.atten_db:.1f}dB  渐变 t±{r.t_ramp:.3f}s f±{r.f_ramp:.0f}Hz  "
            f"声道 {ch}{tag}"
        )
    lines.append("重叠处实际衰减(增益逐点相乘, 与选区次序无关):")
    any_overlap = False
    for i in range(len(regions)):
        for j in range(i + 1, len(regions)):
            a, b = regions[i], regions[j]
            common = sorted(set(a.channels) & set(b.channels))
            # 核心区间(含渐变延伸)在时间/频率上都相交才算重叠
            t_lo = max(a.t0 - a.t_ramp, b.t0 - b.t_ramp)
            t_hi = min(a.t1 + a.t_ramp, b.t1 + b.t_ramp)
            f_lo = max(a.f0 - a.f_ramp, b.f0 - b.f_ramp)
            f_hi = min(a.f1 + a.f_ramp, b.f1 + b.f_ramp)
            if not common or t_lo >= t_hi or f_lo >= f_hi:
                continue
            any_overlap = True
            # 在相交区上网格采样, 取实际最大总衰减
            ts = np.linspace(t_lo, t_hi, 41)
            fs = np.linspace(f_lo, f_hi, 41)
            g = np.ones((len(ts), len(fs)))
            for r in (a, b):
                g *= region_gain_map(r, ts, fs)
            max_db = -20.0 * math.log10(max(g.min(), 1e-12))
            lines.append(
                f"  #{i}+#{j} 声道 {','.join(map(str, common))}: "
                f"相交 t={t_lo:.3f}-{t_hi:.3f}s f={f_lo:.0f}-{f_hi:.0f}Hz, "
                f"实际最大总衰减 {max_db:.1f}dB"
            )
    if not any_overlap:
        lines.append("  (无重叠)")
    return "\n".join(lines)


# ---------------------------------------------------------------- 频谱图

def plot_spectrograms(before: np.ndarray, after: np.ndarray, sr: int,
                      regions: list[Region], path: str | Path,
                      duration: float) -> None:
    """画修补前后频谱图, 并把选区(实线=核心区, 虚线=含渐变)叠在对应声道."""
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    from matplotlib import font_manager

    installed = {f.name for f in font_manager.fontManager.ttflist}
    cjk = [f for f in ("PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC",
                       "Microsoft YaHei") if f in installed]
    if cjk:
        plt.rcParams["font.family"] = cjk + ["DejaVu Sans"]
    before_txt, after_txt = ("修补前", "修补后") if cjk else ("before", "after")

    mono = before.ndim == 1
    b = before.reshape(-1, 1) if mono else before
    a = after.reshape(-1, 1) if mono else after
    n_ch = b.shape[1]
    names = ["L", "R"] if n_ch == 2 else [str(i) for i in range(n_ch)]

    fig, axes = plt.subplots(2, n_ch, figsize=(7 * n_ch, 8), sharex=True, squeeze=False)
    seg = 2048
    # 纵轴聚焦到选区附近(最高框顶的 1.5 倍), 不超过奈奎斯特频率
    f_top = max(r.f1 + r.f_ramp for r in regions) * 1.5
    y_max = max(1000.0, min(sr / 2, f_top))
    for ch in range(n_ch):
        for row, sig in enumerate((b, a)):
            ax = axes[row][ch]
            f, t, s = signal.spectrogram(sig[:, ch].astype(np.float64), fs=sr,
                                         window="hann", nperseg=seg,
                                         noverlap=seg - seg // 4)
            db = 20.0 * np.log10(s + 1e-12)
            ax.pcolormesh(t, f, db, shading="auto", cmap="magma",
                          vmin=db.max() - 90, vmax=db.max())
            ax.set_ylim(0, y_max)
            ax.set_ylabel("Hz")
            ax.set_title(f"{before_txt if row == 0 else after_txt} · 声道 {names[ch]}")
            if row == 1:
                ax.set_xlabel("s")
            for r in regions:
                if ch not in r.channels:
                    continue
                for (x0, x1, y0, y1, ls) in (
                    (r.t0, r.t1, r.f0, r.f1, "-"),
                    (r.t0 - r.t_ramp, r.t1 + r.t_ramp,
                     r.f0 - r.f_ramp, r.f1 + r.f_ramp, "--"),
                ):
                    ax.add_patch(plt.Rectangle(
                        (max(0.0, x0), y0), min(duration, x1) - max(0.0, x0), y1 - y0,
                        fill=False, edgecolor="cyan", linestyle=ls, linewidth=1.2))
    fig.tight_layout()
    fig.savefig(path, dpi=110)
    plt.close(fig)


# ---------------------------------------------------------------- 试听片段

def export_excerpt(data: np.ndarray, sr: int, dtype: np.dtype,
                   t0: float, t1: float, out_path: str | Path) -> str:
    """从成品里剪 [t0,t1) 另存试听, 文件名与返回信息把首尾标回原时间."""
    n = len(data)
    i0 = max(0, int(round(t0 * sr)))
    i1 = min(n, int(round(t1 * sr)))
    if i0 >= i1:
        raise ValueError(f"试听区间 {t0}-{t1}s 超出素材范围")
    real_t0, real_t1 = i0 / sr, i1 / sr
    p = Path(out_path)
    named = p.with_name(f"{p.stem}_{real_t0:.3f}s-{real_t1:.3f}s{p.suffix}")
    wavfile.write(named, sr, to_original_dtype(data[i0:i1], dtype))
    return (f"试听片段 {named} : 片段 0.000s-{real_t1 - real_t0:.3f}s "
            f"对应原片 {real_t0:.3f}s-{real_t1:.3f}s")


# ---------------------------------------------------------------- 命令行

def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="spectral_repair",
                                 description="WAV 离线频域修补: 只压低圈定的时频矩形")
    sub = ap.add_subparsers(dest="cmd", required=True)
    rp = sub.add_parser("repair", help="按选区文件修补")
    rp.add_argument("input")
    rp.add_argument("output")
    rp.add_argument("--selections", required=True, help="选区文本文件")
    rp.add_argument("--nfft", type=int, default=4096, help="STFT 窗长(默认 4096)")
    rp.add_argument("--spectrogram", help="修补前后频谱对比图输出路径(png)")
    rp.add_argument("--excerpt", nargs=2, type=float, metavar=("T0", "T1"),
                    action="append", default=[], help="另存试听片段(秒), 可重复")
    rp.add_argument("--excerpt-dir", default=None, help="试听片段输出目录(默认与输出同目录)")
    args = ap.parse_args(argv)

    sr, data = wavfile.read(args.input)
    n_ch = 1 if data.ndim == 1 else data.shape[1]
    n = len(data)
    duration = n / sr
    regions = parse_selections(args.selections, n_ch)

    print(f"输入 {args.input}: {sr}Hz, {n_ch} 声道, {n} 样本 ({duration:.3f}s), {data.dtype}")
    print(report_regions(regions, n_ch))

    out = repair(data, sr, regions, nfft=args.nfft)
    wavfile.write(args.output, sr, to_original_dtype(out, data.dtype))
    print(f"已写出 {args.output}: 采样率/声道数/样本数与输入一致")

    if args.spectrogram:
        plot_spectrograms(data, to_original_dtype(out, data.dtype), sr,
                          regions, args.spectrogram, duration)
        print(f"频谱对比图 {args.spectrogram}")

    for t0, t1 in args.excerpt:
        base_dir = Path(args.excerpt_dir) if args.excerpt_dir else Path(args.output).parent
        base_dir.mkdir(parents=True, exist_ok=True)
        print(export_excerpt(out, sr, data.dtype, t0, t1,
                             base_dir / f"{Path(args.output).stem}_excerpt.wav"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
