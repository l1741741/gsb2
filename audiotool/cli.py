"""命令行入口：

  python -m audiotool fixture  --out DIR
  python -m audiotool analyze  INPUT.wav --out DIR [选项]
  python -m audiotool render   INPUT.wav --edits edits.json --out DIR [选项]
  python -m audiotool bundle   INPUT.wav --edits edits.json --out DIR [选项]

时间参数支持样本数（整数）或秒（带 s 后缀，如 0.25s）。
"""
from __future__ import annotations

import argparse
import json
import math
import os
import sys

from . import dsp, fixture as fixture_mod
from .report import build_report_data, render_html_report, render_text_report, write_excerpts
from .wavio import read_wav, write_wav


def _time_to_samples(value: str, rate: int) -> int:
    value = str(value).strip()
    if value.endswith(("ms", "MS")):
        return int(round(float(value[:-2]) * rate / 1000.0))
    if value.endswith(("s", "S")):
        return int(round(float(value[:-1]) * rate))
    return int(value)


def _parse_window(value: str, rate: int) -> int:
    value = str(value).strip()
    if value.endswith(("ms", "MS")):
        n = int(round(float(value[:-2]) * rate / 1000.0))
    elif value.endswith(("s", "S")):
        n = int(round(float(value[:-1]) * rate))
    else:
        n = int(value)
    if n <= 0:
        raise argparse.ArgumentTypeError("窗长必须为正")
    return n


def _load_edits(path: str, rate: int, nframes: int) -> list[dsp.WidthSegment]:
    with open(path, "r", encoding="utf-8") as f:
        raw = json.load(f)
    if not isinstance(raw, dict) or not isinstance(raw.get("segments"), list):
        raise ValueError("edits 文件需为 {{\"segments\": [...]}} 结构")
    segments = []
    for i, item in enumerate(raw["segments"]):
        try:
            seg = dsp.WidthSegment(
                start=_time_to_samples(item["start"], rate),
                end=_time_to_samples(item["end"], rate),
                width=float(item["width"]),
                fade_in=_time_to_samples(item.get("fade_in", 0), rate),
                fade_out=_time_to_samples(item.get("fade_out", 0), rate),
            )
        except KeyError as e:
            raise ValueError(f"第 {i} 段缺少字段 {e}") from e
        seg.validate(nframes)
        segments.append(seg)
    return segments


def _run_analysis(wav, args) -> tuple[list[dsp.WindowStat], dict]:
    window = _parse_window(args.window, wav.sample_rate)
    hop = _parse_window(args.hop, wav.sample_rate) if args.hop else max(1, window // 2)
    stats = dsp.analyze_windows(wav, window=window, hop=hop,
                                silence_dbfs=args.silence_dbfs)
    params = {"window": window, "hop": hop,
              "window_s": window / wav.sample_rate,
              "hop_s": hop / wav.sample_rate,
              "silence_dbfs": args.silence_dbfs}
    return stats, params


def _gain_args(parser):
    g = parser.add_argument_group("增益/削波")
    g.add_argument("--gain-db", type=float, default=0.0,
                   help="对左右声道施加同一增益（dB），默认 0")
    g.add_argument("--allow-clip", action="store_true",
                   help="处理后峰值超 1.0 且为整数 PCM 时仍强制写出（硬削波）")
    g.add_argument("--output-depth", choices=["8", "16", "24", "32", "float32", "float64"],
                   help="输出位深，默认与输入一致")
    g.add_argument("--listen16", action="store_true",
                   help="额外输出 16-bit 校听副本（浏览器 <audio> 兼容性最好）")


def _resolve_output_format(wav, args):
    depth = args.output_depth
    if depth is None:
        return wav.sample_width, wav.is_float
    if depth.startswith("float"):
        return (4 if depth == "float32" else 8), True
    return int(depth) // 8, False


def cmd_fixture(args) -> int:
    result = fixture_mod.write_fixture(args.out)
    print(f"已生成测试 WAV: {result['wav']}")
    print(f"侧车元数据  : {result['meta']}")
    m = result["meta_data"]
    for sec in m["sections"]:
        print(f"  {sec['name']:10s} [{sec['start']:6d},{sec['end']:6d}) "
              f"首样本 L={sec['first_sample']['left']:+.6f} "
              f"R={sec['first_sample']['right']:+.6f}  折叠={sec['fold_dbfs']} dBFS")
    return 0


def cmd_analyze(args) -> int:
    wav = read_wav(args.input)
    wav.require_stereo()
    stats, params = _run_analysis(wav, args)
    os.makedirs(args.out, exist_ok=True)
    data = build_report_data(os.path.basename(args.input), wav, stats, params)
    return _write_audit_outputs(args, wav, data, audio_files={
        "before": os.path.basename(_copy_source(wav, args.input, args.out))
    })


def _copy_source(wav, input_path, out_dir) -> str:
    path = os.path.join(out_dir, "before_stereo.wav")
    write_wav(path, wav)
    return path


def _write_audit_outputs(args, wav, data, audio_files) -> int:
    out = args.out
    json_path = os.path.join(out, "report.json")
    txt_path = os.path.join(out, "report.txt")
    html_path = os.path.join(out, "report.html")
    with open(json_path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2, allow_nan=False)
    with open(txt_path, "w", encoding="utf-8") as f:
        f.write(render_text_report(data) + "\n")
    render_html_report(data, audio_files, html_path)
    print(render_text_report(data))
    print(f"\nJSON 报告: {json_path}\n文本报告: {txt_path}\n校听页面: {html_path}")
    unfixable = data["ranges"]["fold_collapsed_unfixable_by_width"]
    if unfixable:
        print(f"⚠ {len(unfixable)} 个范围在折叠信号中已无声，仅调宽度无法解决（见报告）。")
        return 2 if args.strict else 0
    return 0


def cmd_render(args) -> int:
    wav = read_wav(args.input)
    wav.require_stereo()
    segments = _load_edits(args.edits, wav.sample_rate, wav.num_frames) if args.edits else []
    stats, params = _run_analysis(wav, args)

    processed = dsp.apply_width(wav, segments)
    peak_before = dsp.peak_amplitude(wav)
    peak_after_width = dsp.peak_amplitude(processed)

    gain_linear = dsp.gain_db_to_linear(args.gain_db)
    if args.gain_db != 0.0:
        processed = dsp.apply_gain(processed, gain_linear)
    peak_after = dsp.peak_amplitude(processed)
    out_width, out_float = _resolve_output_format(wav, args)

    # 削波风险提示（整数 PCM 超满刻度才会真削波；float 仅提示）
    headroom = dsp.clipping_headroom_db(processed)
    clip_warn = None
    if peak_after > 1.0:
        clip_warn = (f"处理后峰值 {peak_after:.6f}（超满刻度 {20*math.log10(peak_after):.2f} dB）")
        if not out_float and not args.allow_clip and not args.dry_run:
            print(f"✗ {clip_warn}，整数 PCM 写出会硬削波。\n"
                  f"  可选：--gain-db {headroom:.3f}（左右同值补偿）、--output-depth float32，"
                  f"或显式 --allow-clip。", file=sys.stderr)
            return 3
    if args.dry_run:
        print("[dry-run] 不写音频文件。")
        print(f"  宽度段数 {len(segments)}，增益 {args.gain_db:+.3f} dB，"
              f"峰值 {peak_before:.6f} -> {peak_after:.6f}，余量 {headroom:.2f} dB")
        if clip_warn:
            print(f"  ⚠ {clip_warn}")
        return 0

    os.makedirs(args.out, exist_ok=True)
    paths = {
        "before": "before_stereo.wav",
        "after": "after_stereo.wav",
        "mono": "folded_mono.wav",
    }
    write_wav(os.path.join(args.out, paths["before"]), wav)
    info_after = write_wav(os.path.join(args.out, paths["after"]), processed,
                           sample_width=out_width, is_float=out_float)
    mono = dsp.fold_mono(wav)  # 折叠与宽度无关，取处理前；与处理后折叠逐样本相同
    info_mono = write_wav(os.path.join(args.out, paths["mono"]), mono,
                          sample_width=out_width, is_float=out_float)

    if args.listen16 and (out_width != 2 or out_float):
        write_wav(os.path.join(args.out, "after_stereo.listen16.wav"), processed,
                  sample_width=2, is_float=False)
        write_wav(os.path.join(args.out, "folded_mono.listen16.wav"), mono,
                  sample_width=2, is_float=False)
        paths["after_listen16"] = "after_stereo.listen16.wav"
        paths["mono_listen16"] = "folded_mono.listen16.wav"

    seg_json = [{
        "start": s.start, "end": s.end, "width": s.width,
        "fade_in": s.fade_in, "fade_out": s.fade_out,
        "start_time_s": s.start / wav.sample_rate,
        "end_time_s": s.end / wav.sample_rate,
    } for s in segments]
    processing = {
        "gain_db": args.gain_db,
        "gain_linear": gain_linear,
        "peak_before": peak_before,
        "peak_after_width_only": peak_after_width,
        "peak_after": peak_after,
        # 完全静音时余量为无穷大，JSON 中以 null 表示
        "headroom_db": headroom if math.isfinite(headroom) else None,
        "clipped_samples": info_after["clipped_samples"],
        "mono_clipped_samples": info_mono["clipped_samples"],
        "output_sample_width": out_width,
        "output_is_float": out_float,
        "frames_unchanged": info_after["frames"] == wav.num_frames,
        "sample_rate_unchanged": info_after["sample_rate"] == wav.sample_rate,
    }
    data = build_report_data(os.path.basename(args.input), wav, stats, params,
                             processing=processing, segments=seg_json)
    json_path = os.path.join(args.out, "report.json")
    txt_path = os.path.join(args.out, "report.txt")
    html_path = os.path.join(args.out, "report.html")
    with open(json_path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2, allow_nan=False)
    with open(txt_path, "w", encoding="utf-8") as f:
        f.write(render_text_report(data) + "\n")
    render_html_report(data, paths, html_path)

    # 试听短段：反相/折叠丢失范围，文件名保留原片采样号
    write_excerpts(args.out, wav, processed,
                   data["ranges"]["fold_collapsed_unfixable_by_width"],
                   wav.sample_rate, tag="collapsed")
    write_excerpts(args.out, wav, processed,
                   data["ranges"]["near_inverse"], wav.sample_rate, tag="inverse")

    print(render_text_report(data))
    print(f"\n导出: {os.path.join(args.out, paths['after'])}")
    print(f"      {os.path.join(args.out, paths['mono'])}（单声道折叠）")
    print(f"报告: {txt_path} | {json_path} | {html_path}")
    print(f"试听短段目录: {os.path.join(args.out, 'excerpts')}（文件名含原片采样号）")
    if clip_warn:
        print(f"⚠ {clip_warn}；削波样本数 {info_after['clipped_samples']}")
    unfixable = data["ranges"]["fold_collapsed_unfixable_by_width"]
    if unfixable:
        print(f"⚠ {len(unfixable)} 个范围仅调宽度无法解决（见报告）。")
        return 2 if args.strict else 0
    return 0


def cmd_bundle(args) -> int:
    # bundle 与 render 输出相同，额外保证分析与试听齐全（render 已包含），仅语义别名
    return cmd_render(args)


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="python -m audiotool",
                                description="本地 WAV 立体声单声道兼容性校听与宽度渲染工具")
    sub = p.add_subparsers(dest="command", required=True)

    pf = sub.add_parser("fixture", help="生成自带测试 WAV")
    pf.add_argument("--out", required=True)
    pf.set_defaults(func=cmd_fixture)

    def add_analysis_opts(sp):
        sp.add_argument("--window", default="2048",
                        help="分析窗：样本数、秒(0.05s)或毫秒(50ms)，默认 2048")
        sp.add_argument("--hop", default=None, help="跳点，默认窗长一半")
        sp.add_argument("--silence-dbfs", type=float, default=-60.0,
                        help="静音阈值 dBFS，默认 -60")
        sp.add_argument("--strict", action="store_true",
                        help="存在宽度不可修复范围时以退出码 2 结束")

    pa = sub.add_parser("analyze", help="只分析并出报告/试听页")
    pa.add_argument("input")
    pa.add_argument("--out", required=True)
    add_analysis_opts(pa)
    pa.set_defaults(func=cmd_analyze)

    pr = sub.add_parser("render", help="按段调宽度并导出处理前/后/单声道")
    pr.add_argument("input")
    pr.add_argument("--out", required=True)
    pr.add_argument("--edits", help="宽度段 JSON，省略则只做增益/折叠与报告")
    pr.add_argument("--dry-run", action="store_true", help="只评估削波风险，不写文件")
    add_analysis_opts(pr)
    _gain_args(pr)
    pr.set_defaults(func=cmd_render)

    pb = sub.add_parser("bundle", help="render 的别名：一次出齐报告+三类音频+试听短段")
    pb.add_argument("input")
    pb.add_argument("--out", required=True)
    pb.add_argument("--edits")
    pb.add_argument("--dry-run", action="store_true")
    add_analysis_opts(pb)
    _gain_args(pb)
    pb.set_defaults(func=cmd_bundle)
    return p


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return args.func(args)
    except (ValueError, OSError) as e:
        print(f"错误: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
