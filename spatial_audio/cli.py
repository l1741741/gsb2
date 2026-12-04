"""命令行入口。

用法::

    python3 -m spatial_audio demo <输出目录>
        生成四路可复现样例并完成一次离线混音。

    python3 -m spatial_audio render <scene.json> <输出目录>
        按场景文件混音，导出立体声 WAV、摘要 JSON 与每路 CSV。
"""

import argparse
import json
import os
import sys

from .config import load_scene
from .generate_samples import generate_sample_pack
from .render import render_scene
from .wavio import write_stereo_wav


def _build_summary(result, scene_path, output_wav, wav_stats, report_stride):
    return {
        "scene_file": os.path.abspath(scene_path),
        "output_wav": os.path.abspath(output_wav),
        "sample_rate": result.sample_rate,
        "output_samples": result.output_samples,
        "output_seconds": result.output_samples / result.sample_rate,
        "pre_master_peak_amplitude": result.pre_master_peak,
        "pre_master_clipped_samples": result.pre_master_clipped_samples,
        "would_clip_pcm": result.pre_master_peak > 1.0,
        "applied_master_gain": result.applied_master_gain,
        "normalized": result.normalized,
        "quantization": wav_stats,
        "csv_stride_samples": report_stride,
        "sources": [
            {
                "name": report.name,
                "wav_path": report.wav_path,
                "azimuth_deg": report.azimuth_deg,
                "distance_m": report.distance_m,
                "gain_db": report.gain_db,
                "offset_seconds": report.offset_seconds,
                "audible_range_samples": [
                    report.audible_start_sample,
                    report.audible_end_sample,
                ],
                "relative_angle_range_deg": [
                    report.relative_angle_min_deg,
                    report.relative_angle_max_deg,
                ],
                "itd_range_seconds": [
                    report.itd_min_seconds,
                    report.itd_max_seconds,
                ],
                "ear_gain_range": [
                    report.ear_gain_min,
                    report.ear_gain_max,
                ],
                "csv_path": report.csv_path,
            }
            for report in result.source_reports
        ],
    }


def run_render(scene_path, output_dir, report_stride=None, bit_depth=16):
    """场景渲染的可调用入口（测试与 CLI 共用）。"""
    os.makedirs(output_dir, exist_ok=True)
    config = load_scene(scene_path)
    effective_stride = report_stride or max(1, config.sample_rate // 100)

    result = render_scene(
        config, report_dir=output_dir, report_stride=effective_stride
    )
    output_wav = os.path.join(output_dir, "mix_stereo.wav")
    wav_stats = write_stereo_wav(
        output_wav,
        result.left,
        result.right,
        result.sample_rate,
        sample_width=bit_depth // 8,
    )
    summary = _build_summary(
        result, scene_path, output_wav, wav_stats, effective_stride
    )
    summary_path = os.path.join(output_dir, "mix_summary.json")
    with open(summary_path, "w", encoding="utf-8") as handle:
        json.dump(summary, handle, ensure_ascii=False, indent=2)
        handle.write("\n")
    return summary_path, summary


def main(argv=None):
    parser = argparse.ArgumentParser(
        prog="python3 -m spatial_audio",
        description="离线把四路定位单声道 WAV 混成双耳立体声 WAV",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_render = sub.add_parser("render", help="按场景 JSON 混音")
    p_render.add_argument("scene", help="场景配置 JSON")
    p_render.add_argument("output_dir", help="输出目录")
    p_render.add_argument(
        "--stride", type=int, default=None,
        help="每路 CSV 摘要的采样步长（默认约每 10ms 一行）",
    )
    p_render.add_argument(
        "--bit-depth", type=int, choices=(16, 24), default=16,
        help="输出 PCM 位深（默认 16）",
    )

    p_demo = sub.add_parser("demo", help="生成可复现样例并混音")
    p_demo.add_argument("output_dir", help="样例与输出目录")
    p_demo.add_argument(
        "--bit-depth", type=int, choices=(16, 24), default=16,
        help="输出 PCM 位深（默认 16）",
    )

    args = parser.parse_args(argv)

    if args.command == "demo":
        scene_path = generate_sample_pack(args.output_dir)
        print(f"已生成样例与场景：{scene_path}")
    else:
        scene_path = args.scene

    stride = getattr(args, "stride", None)
    summary_path, summary = run_render(
        scene_path, args.output_dir,
        report_stride=stride, bit_depth=args.bit_depth,
    )

    print(f"立体声 WAV：{summary['output_wav']}")
    print(f"摘要 JSON：{summary_path}")
    if summary["would_clip_pcm"]:
        print(
            f"警告：叠加后峰值 {summary['pre_master_peak_amplitude']:.4f} "
            f"超过 PCM 满刻度，{summary['pre_master_clipped_samples']} "
            "个采样会削顶；可在场景中设置 master_gain_db 或 normalize。",
            file=sys.stderr,
        )
    else:
        print(
            f"叠加后峰值 {summary['pre_master_peak_amplitude']:.4f}，"
            "未超过 PCM 满刻度。"
        )
    for source in summary["sources"]:
        start, end = source["audible_range_samples"]
        print(
            f"- {source['name']}: 发声采样区间 [{start}, {end})，"
            f"相对角 {source['relative_angle_range_deg'][0]:.1f}°.."
            f"{source['relative_angle_range_deg'][1]:.1f}°，"
            f"ITD {source['itd_range_seconds'][0] * 1000:.3f}.."
            f"{source['itd_range_seconds'][1] * 1000:.3f} ms"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
