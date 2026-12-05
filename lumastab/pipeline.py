"""端到端流水线：探流 -> 取样 -> 估计 -> 报告 -> 修正编码。"""

from __future__ import annotations

from pathlib import Path

from .analyze import Analysis, AnalysisParams, estimate, measure_frame
from .apply import apply_correction
from .config import Box, RangeSpec, load_boxes, load_ranges
from .ffutil import probe, RawReader
from .report import (
    write_adjustments_csv,
    write_box_samples_csv,
    write_curve_svg,
    write_report,
)


def run_pipeline(
    input_path: str | Path,
    boxes_path: str | Path,
    ranges_path: str | Path | None,
    out_dir: str | Path,
    params: AnalysisParams,
    crf: int = 10,
) -> dict:
    input_path = Path(input_path)
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    info = probe(input_path)
    if not info["constant_fps"]:
        raise ValueError(
            "输入不是固定帧率（r_frame_rate 与 avg_frame_rate 不一致），"
            "本工具只接受固定帧率 MP4"
        )
    width, height, fps, n = (
        info["width"], info["height"], info["fps"], info["nb_frames"]
    )
    if n is None:
        raise ValueError("ffprobe 未给出帧数，请先将素材封装为可寻址的 MP4")

    boxes: list[Box] = load_boxes(boxes_path, width, height)
    specs: list[RangeSpec] = (
        load_ranges(ranges_path, n) if ranges_path else []
    )

    # 第一遍：逐帧取样（只保留框级统计，不缓存整帧像素）
    stats = []
    with RawReader(input_path, width, height) as reader:
        f = 0
        while True:
            buf = reader.read_frame()
            if buf is None:
                break
            stats.append(measure_frame(buf, width, boxes))
            f += 1
        reader.drain()
    if f != n:
        raise ValueError(f"实际解码 {f} 帧，与 ffprobe 报告的 {n} 帧不一致")

    analysis: Analysis = estimate(stats, boxes, specs, params)

    output_path = out_dir / f"{input_path.stem}_corrected.mp4"
    mask_path = out_dir / f"{input_path.stem}_clipmask.mkv"
    compare_path = out_dir / f"{input_path.stem}_compare.mp4"
    adj_csv = out_dir / "adjustments.csv"
    box_csv = out_dir / "box_samples.csv"
    curve_svg = out_dir / "curve.svg"
    report_md = out_dir / "report.md"

    # 第二遍：修正 + 蒙版 + 对比片
    clip_counts = apply_correction(
        input_path, output_path, mask_path, compare_path,
        width, height, fps, boxes, analysis, crf=crf,
    )

    write_adjustments_csv(adj_csv, analysis, clip_counts)
    write_box_samples_csv(box_csv, analysis)
    write_curve_svg(curve_svg, analysis, specs,
                    f"{input_path.name} 稳亮曲线")
    write_report(
        report_md,
        input_path=str(input_path),
        output_path=output_path.name,
        mask_path=mask_path.name,
        compare_path=compare_path.name,
        curve_svg=curve_svg.name,
        width=width, height=height, fps=str(fps), n_frames=n,
        analysis=analysis, clip_counts=clip_counts, params=params,
    )

    return {
        "output": str(output_path),
        "mask": str(mask_path),
        "compare": str(compare_path),
        "adjustments": str(adj_csv),
        "box_samples": str(box_csv),
        "curve": str(curve_svg),
        "report": str(report_md),
        "analysis": analysis,
        "clip_counts": clip_counts,
        "info": info,
    }
