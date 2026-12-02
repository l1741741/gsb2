# -*- coding: utf-8 -*-
"""命令行入口：``analyze``（分析两路现场 WAV）与 ``synthesize``（测试夹具）。

用法见 ``python -m ircheck --help``。全部计算本地完成，不发起网络请求。
"""

from __future__ import annotations

import argparse
import json
import math
import os
import random
from typing import List, Sequence

from . import analysis, dsp, report, sweep, wavio


# --------------------------------------------------------------------------- #
# analyze
# --------------------------------------------------------------------------- #
def _cmd_analyze(args: argparse.Namespace) -> int:
    ref_wf = wavio.read_wav(args.reference)
    a_wf = wavio.read_wav(args.field_a)
    b_wf = wavio.read_wav(args.field_b)

    for wf, name in ((a_wf, "现场 A"), (b_wf, "现场 B")):
        if wf.sample_rate != ref_wf.sample_rate:
            raise SystemExit(
                f"{name} 采样率 {wf.sample_rate} 与参考 {ref_wf.sample_rate} 不一致"
            )

    sr = ref_wf.sample_rate
    ref_start, ref_end = wavio.split_time_range(args.ref_range, ref_wf.duration)
    ref_lo, ref_hi = int(ref_start * sr), int(ref_end * sr)
    # 参考取声道 0（校准扫频通常为单声道；多声道时逐声道一致，取第一声道）
    ref_sweep_full = ref_wf.channels[0][ref_lo:ref_hi]
    if len(ref_sweep_full) < 16:
        raise SystemExit("参考扫频段过短或时间范围无效")

    ref_filter = sweep.inverse_filter(ref_sweep_full, reg=args.regularization)
    ref_onset_idx = analysis.find_onset(ref_sweep_full, sr)

    a_start, a_end = wavio.split_time_range(args.range, a_wf.duration)
    b_start, b_end = wavio.split_time_range(args.range_b or args.range, b_wf.duration)

    os.makedirs(args.outdir, exist_ok=True)
    results: List[analysis.ChannelResult] = []
    ir_artifacts: List[tuple[str, str]] = []

    for wf, seg_start, seg_end, tag in (
        (a_wf, a_start, a_end, "A"),
        (b_wf, b_start, b_end, "B"),
    ):
        lo, hi = int(seg_start * sr), int(seg_end * sr)
        for ch_idx, ch in enumerate(wf.channels):
            segment = ch[lo:hi]
            r = analysis.analyze_channel(
                samples=segment,
                sample_rate=sr,
                ref_sweep=ref_sweep_full,
                ref_filter=ref_filter,
                ref_onset_samples=ref_onset_idx,
                segment_start_s=seg_start,
                source_path=os.path.basename(wf.path),
                channel_index=ch_idx,
                is_float=wf.is_float,
                full_scale=wf.full_scale,
                sweep_f0=args.f0,
                sweep_f1=args.f1 or sr / 2.0 * 0.95,
                ir_duration_s=args.ir_duration,
            )
            results.append(r)

            base = f"ir_{tag}_ch{ch_idx}"
            ir_path = os.path.join(args.outdir, base + ".wav")
            gain = report.export_ir_wav(ir_path, r)
            ir_artifacts.append((
                os.path.basename(ir_path),
                f"{tag} 路声道 {ch_idx} 对齐后短 IR（float32，"
                f"导出增益 {gain:.2f}，时长 {args.ir_duration}s）",
            ))
            report.plot_waveform(
                os.path.join(args.outdir, base + "_segment.svg"),
                segment, sr, seg_start, r.onset_index,
                f"{os.path.basename(wf.path)} ch{ch_idx} 扫频段波形",
            )

    # 按声道配对做对比
    by_key = {(r.source_path, r.channel_index): r for r in results}
    comparisons: List[analysis.ChannelComparison] = []
    ch_count = min(len(a_wf.channels), len(b_wf.channels))
    a_name, b_name = os.path.basename(a_wf.path), os.path.basename(b_wf.path)
    for ch in range(ch_count):
        ra = by_key[(a_name, ch)]
        rb = by_key[(b_name, ch)]
        comparisons.append(analysis.compare_channels(ra, rb))

        pair = [x for x in results if x.channel_index == ch]
        report.plot_ir_overview(
            os.path.join(args.outdir, f"compare_ch{ch}_ir.svg"),
            pair,
            f"声道 {ch} 双路 IR 包络对比：{a_name} vs {b_name}",
            window_s=args.plot_window,
        )
        report.plot_bands(
            os.path.join(args.outdir, f"compare_ch{ch}_bands.svg"),
            pair,
            f"声道 {ch} 倍频程能量对比",
        )

    # CSV
    csv_artifacts = [
        ("summary.csv", "逐声道汇总（含可信性与时间基准）"),
        ("reflections.csv", "直达声与反射峰明细（时间可回原文件）"),
        ("bands.csv", "倍频程频段能量（带外显式标注）"),
        ("comparison.csv", "双路差值与可信性结论"),
    ]
    report.write_summary_csv(
        os.path.join(args.outdir, "summary.csv"), results)
    report.write_reflections_csv(
        os.path.join(args.outdir, "reflections.csv"), results)
    report.write_bands_csv(
        os.path.join(args.outdir, "bands.csv"), results)
    report.write_comparison_csv(
        os.path.join(args.outdir, "comparison.csv"), comparisons)

    params = {
        "reference": os.path.basename(ref_wf.path),
        "reference_range_s": f"{ref_start:.6f}-{ref_end:.6f}",
        "field_a": a_name,
        "field_a_range_s": f"{a_start:.6f}-{a_end:.6f}",
        "field_b": b_name,
        "field_b_range_s": f"{b_start:.6f}-{b_end:.6f}",
        "sample_rate_hz": sr,
        "sweep_f0_hz": args.f0,
        "sweep_f1_hz": args.f1 or round(sr / 2.0 * 0.95, 2),
        "regularization": args.regularization,
        "ir_duration_s": args.ir_duration,
        "reflection_window_ms": int(analysis.REFLECTION_WINDOW_S * 1000),
    }
    with open(os.path.join(args.outdir, "parameters.json"), "w",
              encoding="utf-8") as fh:
        json.dump(params, fh, ensure_ascii=False, indent=2)

    artifacts = csv_artifacts + ir_artifacts + [
        ("compare_chN_ir.svg", "各声道双路 IR 包络与反射峰标记"),
        ("compare_chN_bands.svg", "各声道倍频程能量柱状对比"),
        ("ir_*_segment.svg", "扫频段波形与前置静音/起始点"),
        ("parameters.json", "本次分析全部输入参数"),
        ("report.md", "本报告"),
    ]
    report.write_markdown_report(
        os.path.join(args.outdir, "report.md"),
        results, comparisons, artifacts, params,
    )

    # 控制台摘要：不可信项必须显眼
    n_bad = sum(1 for r in results if not r.trustworthy)
    print(f"分析完成：{len(results)} 个声道，产物目录 {args.outdir}")
    for r in results:
        mark = "OK " if r.trustworthy else "!! "
        print(
            f"  {mark}{r.source_path} ch{r.channel_index} "
            f"直达={r.direct_file_s:.4f}s "
            f"前置静音={r.leading_silence_s:.4f}s "
            f"SNR={r.ir_snr_db:.1f}dB "
            f"flags=[{','.join(f.code for f in r.all_flags if f.code != 'pass') or 'pass'}]"
        )
    if n_bad:
        print(f"警告：{n_bad} 个声道存在不可信区间，"
              "report.md 中对应结论已抑制，请勿当作确定结果使用。")
    return 0


# --------------------------------------------------------------------------- #
# synthesize（测试夹具）
# --------------------------------------------------------------------------- #
def _make_ir(sr: int, reflections: List[tuple[float, float]],
             tail_s: float = 1.0) -> List[float]:
    """按 (延迟秒, 线性增益) 反射表合成简易房间 IR。

    每个到达声（含直达声）带独立指数衰减包络，包络只向到达时刻之后
    延伸，不会把能量泄漏到直达之前——保证合成文件的前置静音是真静音，
    可用于验证“前置静音 vs 直达延迟分别计量”。
    """
    n = int(tail_s * sr)
    ir = [0.0] * n
    arrivals = [(0.0, 1.0)] + reflections
    # 每个到达声带 30 ms 衰减到约 -40 dB 的紧凑指数包络，
    # 避免长衰减填满整个分析窗而把 SNR 统计压低
    decay_per_sample = math.exp(-4.6 / (0.03 * sr))
    for delay, gain in arrivals:
        idx = int(round(delay * sr))
        if not (0 <= idx < n):
            continue
        env = 1.0
        for k in range(idx, n):
            ir[k] += gain * env
            env *= decay_per_sample
    return ir


def _apply_ir(sig: Sequence[float], ir: Sequence[float]) -> List[float]:
    return dsp.fft_convolve(sig, ir)


def _normalize(x: List[float], peak: float) -> List[float]:
    p = max((abs(v) for v in x), default=1.0) or 1.0
    g = peak / p
    return [v * g for v in x]


def _add_noise(x: List[float], rms_dbfs: float, seed: int) -> None:
    """原地加高斯白噪声（Box–Muller），峰值因子比均匀噪声更接近现场。"""
    rng = random.Random(seed)
    target = 10.0 ** (rms_dbfs / 20.0)
    have_spare = False
    spare = 0.0
    for i in range(len(x)):
        if have_spare:
            z = spare
            have_spare = False
        else:
            u = max(rng.random(), 1.0e-12)
            v = rng.random()
            mag = math.sqrt(-2.0 * math.log(u))
            z = mag * math.cos(2.0 * math.pi * v)
            spare = mag * math.sin(2.0 * math.pi * v)
            have_spare = True
        x[i] += target * z


def _cmd_synthesize(args: argparse.Namespace) -> int:
    sr = args.sample_rate
    out = args.outdir
    os.makedirs(out, exist_ok=True)

    sweep_sig = sweep.make_log_sweep(
        sr, args.sweep_duration, f0=args.f0,
        f1=args.f1 or sr / 2.0 * 0.95, amplitude=0.7,
    )

    # 参考：前置静音 + 干净扫频
    lead_ref = int(args.ref_lead_ms * sr / 1000)
    ref_wave = [0.0] * lead_ref + sweep_sig
    wavio.write_wav(
        os.path.join(out, "reference_sweep.wav"),
        [ref_wave], sr, fmt="float32",
    )

    variants = [
        # 名称, 前置静音ms, 额外延迟ms, 反射表, 噪声dBFS, 峰值目标, 削波, 注释
        (
            "fieldA",
            args.a_lead_ms, args.a_delay_ms,
            [(0.012, 0.55), (0.031, 0.38), (0.067, 0.22)],
            -50.0, 0.8, False,
            "早峰 12/31 ms，晚峰 67 ms",
        ),
        (
            "fieldB",
            args.b_lead_ms, args.b_delay_ms,
            [(0.015, 0.5), (0.034, 0.34), (0.071, 0.2)],
            -52.0, 0.8, False,
            "反射位置与 A 略有差异，用于双路对比",
        ),
        (
            "weak",
            args.weak_lead_ms, args.weak_delay_ms,
            [(0.02, 0.4)],
            -40.0, 0.004, False,
            "弱信号夹具：峰值约 -48 dBFS",
        ),
        (
            "clipped",
            args.clip_lead_ms, 0.0,
            [(0.018, 0.6)],
            -55.0, 1.6, True,
            "削波夹具：归一化后硬削顶",
        ),
    ]

    truth = {"sample_rate": sr, "sweep_duration_s": args.sweep_duration,
             "f0_hz": args.f0,
             "f1_hz": args.f1 or round(sr / 2.0 * 0.95, 2),
             "reference_lead_ms": args.ref_lead_ms, "files": {}}

    for name, lead_ms, delay_ms, refl, noise_db, target_peak, clip, note in variants:
        ir = _make_ir(sr, refl, tail_s=1.0)
        wet = _apply_ir(sweep_sig, ir)
        lead = int(lead_ms * sr / 1000)
        delay = int(delay_ms * sr / 1000)
        wave = [0.0] * (lead + delay) + wet
        _add_noise(wave, noise_db, seed=hash(name) & 0xFFFF)
        wave = _normalize(wave, target_peak)
        if clip:
            wave = [max(-1.0, min(1.0, v)) for v in wave]
        # 双声道：声道 0 为该夹具，声道 1 复制后加微噪声，验证逐声道保留
        ch1 = [v + 1.0e-5 * math.sin(0.07 * i) for i, v in enumerate(wave)]
        path = os.path.join(out, f"field_{name}.wav")
        wavio.write_wav(path, [wave, ch1], sr, fmt="float32")

        truth["files"][os.path.basename(path)] = {
            "note": note,
            "lead_silence_ms": lead_ms,
            "extra_delay_ms": delay_ms,
            "reflections_ms": [
                {"delay_ms": d * 1000, "gain": g} for d, g in refl
            ],
            "noise_rms_dbfs": noise_db,
            "clipped": clip,
            "sweep_range_suggested": f"{lead_ms / 1000:.3f}-"
                                     f"{(lead_ms + args.sweep_duration * 1000) / 1000:.3f}",
        }

    with open(os.path.join(out, "ground_truth.json"), "w",
              encoding="utf-8") as fh:
        json.dump(truth, fh, ensure_ascii=False, indent=2)

    print(f"测试夹具已生成于 {out}：")
    for name in sorted(os.listdir(out)):
        print("  " + name)
    print("ground_truth.json 记录了真实前置静音、延迟与反射位置，"
          "可与分析结果对照。")
    return 0


# --------------------------------------------------------------------------- #
# 参数解析
# --------------------------------------------------------------------------- #
def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="ircheck",
        description="本地对数扫频脉冲响应检查工具（标准库实现，无第三方依赖）",
    )
    sub = p.add_subparsers(dest="command", required=True)

    a = sub.add_parser("analyze", help="反卷积并对比两路现场 WAV")
    a.add_argument("--reference", required=True, help="参考扫频 WAV")
    a.add_argument("--field-a", required=True, help="现场录音 WAV（A 路）")
    a.add_argument("--field-b", required=True, help="现场录音 WAV（B 路）")
    a.add_argument(
        "--range", required=True,
        help="A 路扫频时间范围，秒，如 2.0-6.5 或 00:02.0-00:06.5",
    )
    a.add_argument(
        "--range-b", default=None,
        help="B 路扫频时间范围（默认同 --range）",
    )
    a.add_argument(
        "--ref-range", default=None,
        help="参考文件内扫频范围（默认整文件）",
    )
    a.add_argument("--f0", type=float, default=20.0, help="扫频起始频率 Hz")
    a.add_argument("--f1", type=float, default=None, help="扫频终止频率 Hz")
    a.add_argument(
        "--regularization", type=float, default=1.0e-6,
        help="反滤波正则地板（相对扫频谱峰值）",
    )
    a.add_argument("--ir-duration", type=float, default=1.0,
                   help="导出短 IR 与分析窗时长（秒）")
    a.add_argument("--plot-window", type=float, default=0.15,
                   help="IR 对比图显示窗（直达后秒数）")
    a.add_argument("--outdir", required=True, help="产物输出目录")
    a.set_defaults(func=_cmd_analyze)

    s = sub.add_parser("synthesize", help="生成短扫频与带反射的测试夹具")
    s.add_argument("--outdir", required=True)
    s.add_argument("--sample-rate", type=int, default=16000)
    s.add_argument("--sweep-duration", type=float, default=1.0)
    s.add_argument("--f0", type=float, default=40.0)
    s.add_argument("--f1", type=float, default=7000.0)
    s.add_argument("--ref-lead-ms", type=float, default=200.0)
    s.add_argument("--a-lead-ms", type=float, default=150.0)
    s.add_argument("--a-delay-ms", type=float, default=5.0)
    s.add_argument("--b-lead-ms", type=float, default=300.0)
    s.add_argument("--b-delay-ms", type=float, default=8.0)
    s.add_argument("--weak-lead-ms", type=float, default=100.0)
    s.add_argument("--weak-delay-ms", type=float, default=2.0)
    s.add_argument("--clip-lead-ms", type=float, default=100.0)
    s.set_defaults(func=_cmd_synthesize)
    return p


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    return args.func(args)
