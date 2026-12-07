"""deess 命令行：synth / analyze / process / verify 四个子命令。"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Sequence

from . import __version__
from .config import Config
from .detect import analyze, merge_candidates
from .process import run_pipeline
from .report import export_all
from .synth import render as synth_render
from .verify import format_verify, run_verify
from .wavio import read_wav

# (CLI 旗标, Config 字段, 类型, 帮助)
CONFIG_ARGS: list[tuple[str, str, type, str]] = [
    ("--sib-lo", "sib_lo", float, "目标齿声带下限 Hz（同时是分频点，默认 5200）"),
    ("--sib-hi", "sib_hi", float, "目标齿声带上限 Hz（默认 9000）"),
    ("--low-lo", "low_lo", float, "低频有声监控带下限 Hz（默认 120）"),
    ("--low-hi", "low_hi", float, "低频有声监控带上限 Hz（默认 1800）"),
    ("--adj-low-ratio", "adj_low_ratio", float, "下相邻带下限 = sib_lo × 该比例（默认 0.46）"),
    ("--adj-high-ratio", "adj_high_ratio", float, "上相邻带上限 = sib_hi × 该比例（默认 1.5）"),
    ("--adj-high-max", "adj_high_max", float, "上相邻带上限硬顶 Hz（默认 14000）"),
    ("--sensitivity", "sensitivity_db", float, "检测灵敏度阈值 dB：目标带相对相邻带慢基线的突出量，越小越灵敏（默认 5.0）"),
    ("--min-excursion", "min_excursion_db", float, "目标带自身相对慢基线的最小升高 dB（默认 4.0）"),
    ("--event-gate", "event_gate_db", float, "事件盘点门限 dB：目标带升高超过它才形成事件段（默认 6.0）"),
    ("--loc-min", "loc_min_db", float, "目标带相对最强相邻带的最小定位优势 dB（默认 3.0）"),
    ("--frame-ms", "frame_ms", float, "分析窗目标时长 ms（据此选 FFT 长度，默认 20）"),
    ("--fft-size", "fft_size", int, "STFT FFT 长度（2 的幂，默认 1024）"),
    ("--hop-ms", "hop_ms", float, "帧移 ms（默认 5）"),
    ("--smooth-frames", "smooth_frames", int, "dB 包络居中平滑帧数（默认 3）"),
    ("--baseline-ms", "baseline_ms", float, "慢基线滚动中位窗长 ms，用于吸收持续底声（默认 600）"),
    ("--persist-bridge-ms", "persist_bridge_ms", float, "持续底声区域被事件打断时桥接的最大间隙 ms（默认 300）"),
    ("--min-candidate-ms", "min_candidate_ms", float, "候选最短时长 ms，短于此记 too_short（默认 25）"),
    ("--max-candidate-ms", "max_candidate_ms", float, "候选最长时长 ms，长于此记 too_long（默认 400）"),
    ("--merge-gap-ms", "merge_gap_ms", float, "两个候选间隔不超过该值则合并 ms（默认 80）"),
    ("--attack-ms", "attack_ms", float, "衰减启动时间 ms（默认 8）"),
    ("--release-ms", "release_ms", float, "衰减释放时间 ms（默认 70）"),
    ("--reduction-db", "reduction_db", float, "强候选峰点名义衰减量 dB（默认 6）"),
    ("--max-reduction-db", "max_reduction_db", float, "最大允许衰减硬上限 dB，达到即告警（默认 12）"),
    ("--strong-margin-db", "strong_margin_db", float, "评分超过阈值多少 dB 视为强候选并拿满衰减（默认 4）"),
    ("--min-strength", "min_strength", float, "弱候选最小衰减比例 0–1（默认 0.35）"),
    ("--clip-pad-ms", "clip_pad_ms", float, "自动选段在候选两侧追加的余量 ms（默认 120）"),
]


def _add_config_args(p: argparse.ArgumentParser) -> None:
    dflt = Config()
    for flag, field, typ, help_text in CONFIG_ARGS:
        p.add_argument(flag, dest=field, type=typ, default=getattr(dflt, field), help=help_text)


def _config_from_args(args: argparse.Namespace) -> Config:
    fields = {f for f in Config.__dataclass_fields__}  # type: ignore[attr-defined]
    return Config(**{k: v for k, v in vars(args).items() if k in fields})


def _cmd_synth(args: argparse.Namespace) -> int:
    wav_path, gt_path, gt = synth_render(
        args.outdir, profile=args.profile, seed=args.seed, sr=args.sr, name=args.name
    )
    print(f"[synth] 已生成合成录音：{wav_path}")
    print(f"[synth] 地面真值（可重建参数）：{gt_path}")
    for c in gt["components"]:
        print(f"        - {c['id']:<10} {c['kind']:<24} "
              f"{c['start_sample']}..{c['end_sample']} 样本 "
              f"({c['start_sample'] / gt['sample_rate']:.3f}–{c['end_sample'] / gt['sample_rate']:.3f}s)")
    return 0


def _print_analysis(det, cfg: Config) -> None:
    print(f"[analyze] 采样率 {det.sr} Hz，{det.n_samples} 样本，"
          f"{len(det.centers)} 帧（win={det.win} hop={det.hop} 样本）")
    print(f"[analyze] 频带：" + "  ".join(f"{k}={v[0]:.0f}-{v[1]:.0f}" for k, v in det.bands.items()))
    print("[analyze] 事件盘点：")
    if not det.raw_events:
        print("  （没有事件段超过门限）")
    for e in det.raw_events:
        t0 = e.start_sample / det.sr * 1000
        t1 = e.end_sample / det.sr * 1000
        if e.decision == "candidate":
            print(f"  {e.eid} 候选  {t0:7.1f}-{t1:7.1f}ms  时长 {e.duration_ms:6.1f}ms  "
                  f"评分 {e.peak_score_db:5.1f}dB  定位 {e.loc_db:5.1f}dB  "
                  f"目标升高 {e.peak_exc_sib_db:5.1f}dB")
        else:
            print(f"  {e.eid} 拒绝  {t0:7.1f}-{t1:7.1f}ms  时长 {e.duration_ms:6.1f}ms  "
                  f"原因 {e.reason:<24} 评分 {e.peak_score_db:5.1f}dB  定位 {e.loc_db:5.1f}dB")
            print(f"         └ {e.reason_detail}")
    for p in det.persistent_regions:
        print(f"[analyze] 持续底声区域 {p.start_ms:7.1f}-{p.end_ms:7.1f}ms  "
              f"中位目标电平 {p.median_target_dbfs:.1f} dBFS，中位变化 {p.median_abs_exc_db:.2f} dB")
    merged = merge_candidates(det.raw_events, det.sr, cfg)
    print(f"[analyze] 合并后候选 {len(merged)} 段：" +
          ", ".join(f"{m['cid']}<-{'+'.join(m['merged_from'])}" for m in merged) or "（无）")


def _cmd_analyze(args: argparse.Namespace) -> int:
    x, sr, info = read_wav(args.input)
    cfg = _config_from_args(args)
    det = analyze(x, sr, cfg)
    _print_analysis(det, cfg)
    if args.outdir:
        outdir = Path(args.outdir)
        outdir.mkdir(parents=True, exist_ok=True)
        payload = {
            "input": str(args.input),
            "sample_rate": sr,
            "config": cfg.to_dict(),
            "bands_hz": {k: list(v) for k, v in cfg.bands(sr).items()},
            "frame_times_ms": [round(c / sr * 1000, 2) for c in det.centers],
            "frame_score_db": [round(v, 3) for v in det.score],
            "band_db_smoothed": {k: [round(v, 3) for v in vals] for k, vals in det.db.items()},
            "events": [e.to_dict() for e in det.raw_events],
            "persistent_regions": [p.to_dict() for p in det.persistent_regions],
            "merged_candidates": merge_candidates(det.raw_events, sr, cfg),
        }
        p = outdir / "analysis.json"
        p.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"[analyze] 详细帧数据已写入 {p}")
    return 0


def _cmd_process(args: argparse.Namespace) -> int:
    in_path = Path(args.input)
    x, sr, info = read_wav(in_path)
    cfg = _config_from_args(args)
    if cfg.max_reduction_db < cfg.reduction_db:
        print(f"[process] 提示：max-reduction-db={cfg.max_reduction_db} 小于 "
              f"reduction-db={cfg.reduction_db}，强候选将触发封顶告警。", file=sys.stderr)
    result = run_pipeline(x, sr, cfg, clip_specs=args.clip or [])
    report = export_all(args.outdir, in_path, info, cfg, result, x)

    print(f"[process] 输入 {in_path.name}：{sr}Hz / {len(x)} 样本 / {len(x) / sr:.2f}s")
    print(f"[process] 候选 {report['summary']['candidate_count']} 段，"
          f"拒绝事件 {report['summary']['rejected_event_count']} 段，"
          f"持续底声区域 {report['summary']['persistent_region_count']} 处，"
          f"选段 {report['summary']['clip_count']} 组")
    for c in report["candidates"]:
        cap = " ⚠️达到最大衰减上限" if c["at_cap"] else ""
        print(f"  {c['cid']} {c['start_ms']:7.1f}-{c['end_ms']:7.1f}ms "
              f"峰衰减 {c['applied_peak_reduction_db']:5.1f}dB "
              f"实测高频 {c['measured_high_change_db']:6.2f}dB / "
              f"低频 {c['measured_low_change_db']:6.2f}dB{cap}")
    for w in report["warnings"]:
        print(f"[process] ⚠️ {w['message']}", file=sys.stderr)
    outdir = Path(args.outdir)
    print(f"[process] 全长处理：{outdir / 'processed_full.wav'}")
    print(f"[process] 报告：{outdir / 'report.md'} （机器可读 report.json）")
    print(f"[process] 圈选试听页：{outdir / 'audition.html'}")
    for cl in report["clips"]:
        print(f"[process] 选段 {cl['clip_id']} [{cl['start_ms']:.1f}-{cl['end_ms']:.1f}ms]："
              f"clips/{cl['clip_id']}_orig.wav / _processed.wav / _diff.wav")
    return 0


def _cmd_verify(args: argparse.Namespace) -> int:
    result = run_verify(args.outdir, gt_path=args.ground_truth, require_cap=args.require_cap)
    print(format_verify(result))
    return 0 if result["ok"] else 1


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="python3 -m deess",
        description="离线压齿音工具：相邻频带相对变化检测 + 仅目标高频带动态衰减 + 选段对比与核对",
    )
    p.add_argument("--version", action="version", version=f"deess {__version__}")
    sub = p.add_subparsers(dest="command", required=True)

    p_synth = sub.add_parser("synth", help="生成可重建的合成测试录音与 ground_truth.json")
    p_synth.add_argument("--outdir", required=True, help="输出目录")
    p_synth.add_argument("--profile", choices=["basic", "merge"], default="basic",
                        help="basic=底声+宽带脉冲+高频叠低音；merge=两个近距高频斑+孤立斑")
    p_synth.add_argument("--seed", type=int, default=48971, help="随机种子（固定即可逐样本重建）")
    p_synth.add_argument("--sr", type=int, default=44100, help="采样率（默认 44100）")
    p_synth.add_argument("--name", default=None, help="WAV 文件名（不含扩展名）")
    p_synth.set_defaults(func=_cmd_synth)

    p_an = sub.add_parser("analyze", help="只检测并打印候选/拒绝理由（可调灵敏度）")
    p_an.add_argument("input", help="单声道 16-bit PCM WAV")
    p_an.add_argument("--outdir", default=None, help="若给出则额外写 analysis.json 帧数据")
    _add_config_args(p_an)
    p_an.set_defaults(func=_cmd_analyze)

    p_pr = sub.add_parser("process", help="检测 + 处理 + 导出全长 WAV、选段三元组、报告与试听页")
    p_pr.add_argument("input", help="单声道 16-bit PCM WAV")
    p_pr.add_argument("--outdir", required=True, help="输出目录")
    p_pr.add_argument("--clip", action="append", default=[],
                      help="选段，可重复：秒区间如 1.55-2.15 或 cand:C01 / cand:auto；"
                           "不给则默认每个候选导出一组（带余量）")
    _add_config_args(p_pr)
    p_pr.set_defaults(func=_cmd_process)

    p_vf = sub.add_parser("verify", help="对照 ground truth 与导出音频逐项核对")
    p_vf.add_argument("--outdir", required=True, help="process 的输出目录（含 report.json）")
    p_vf.add_argument("--ground-truth", default=None, help="synth 生成的 ground_truth.json")
    p_vf.add_argument("--require-cap", action="store_true",
                       help="要求报告中存在最大衰减封顶告警（用于上限提示验证）")
    p_vf.set_defaults(func=_cmd_verify)
    return p


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return args.func(args)
    except (ValueError, FileNotFoundError) as exc:
        print(f"错误：{exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
