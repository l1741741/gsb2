"""逐缺口报告的文本渲染与机器可读 JSON 构建。"""

from __future__ import annotations

import json

from .strategies import (
    ConcealResult,
    EdgeMetrics,
    STRATEGY_ALL_SILENT,
    STRATEGY_HEAD_RAMP,
    STRATEGY_LONG_DECAY,
    STRATEGY_SHORT_INTERP,
    STRATEGY_TAIL_RAMP,
    max_step,
    verify_preservation,
)

STRATEGY_LABELS = {
    STRATEGY_ALL_SILENT: "整段全丢-无邻域(静音)",
    STRATEGY_HEAD_RAMP: "首段缺口-右侧单斜坡",
    STRATEGY_TAIL_RAMP: "尾段缺口-左侧衰减斜坡",
    STRATEGY_SHORT_INTERP: "短缺口-线性插值",
    STRATEGY_LONG_DECAY: "长缺口-双侧衰减到静音",
}


def build_report_dict(
    result: ConcealResult,
    source: list[int],
    loss_table_path: str | None = None,
    source_path: str | None = None,
) -> dict:
    """汇总为可 JSON 序列化的报告字典。"""
    preservation_silence = verify_preservation(
        source, result.silence_samples, result.modified_ranges
    )
    preservation_cont = verify_preservation(
        source, result.continuity_samples, result.modified_ranges
    )

    return {
        "source": {
            "path": source_path,
            "frame_rate": result.frame_rate,
            "n_samples": result.n_samples,
            "max_step": max_step(source),
        },
        "loss_table": {"path": loss_table_path, "gap_count": len(result.gaps)},
        "parameters": {
            "transition_ms": result.transition_ms,
            "transition_samples_requested": result.transition_samples_requested,
            "short_gap_ms": result.short_gap_ms,
            "short_gap_samples": result.short_gap_samples,
            "decay_ms": result.decay_ms,
            "decay_samples": result.decay_samples,
        },
        "gaps": [_gap_dict(gap) for gap in result.gaps],
        "global": {
            "silence": {
                "max_step": max_step(result.silence_samples),
                "preservation": preservation_silence,
            },
            "continuity": {
                "max_step": max_step(result.continuity_samples),
                "preservation": preservation_cont,
            },
        },
    }


def _metrics_dict(metrics: EdgeMetrics) -> dict:
    return {
        "edge_delta_left": metrics.edge_delta_left,
        "edge_delta_right": metrics.edge_delta_right,
        "window_max_left": metrics.window_max_left,
        "window_max_right": metrics.window_max_right,
    }


def _gap_dict(gap) -> dict:
    return {
        "index": gap.index,
        "source_items": list(gap.source_items),
        "input_ranges": [
            {"start": start, "end": end} for start, end in gap.input_ranges
        ],
        "merged_range": {"start": gap.merged_start, "end": gap.merged_end},
        "strategy": gap.strategy,
        "strategy_label": STRATEGY_LABELS.get(gap.strategy, gap.strategy),
        "transition": {
            "left_samples": gap.transition_left,
            "right_samples": gap.transition_right,
        },
        "modified_range": {
            "start": gap.modified_start,
            "end": gap.modified_end,
        },
        "neighbors": {
            "left_sample": gap.left_neighbor,
            "right_sample": gap.right_neighbor,
        },
        "edge_metrics": {
            "silence": _metrics_dict(gap.silence_metrics),
            "continuity": _metrics_dict(gap.continuity_metrics),
            "original_reference": _metrics_dict(gap.reference_metrics),
        },
    }


def render_text_report(report: dict) -> str:
    """渲染人类可读的纯文本报告。"""
    lines: list[str] = []
    src = report["source"]
    lines.append("=" * 72)
    lines.append("丢包补齐逐缺口报告")
    lines.append("=" * 72)
    lines.append(
        f"采样率 {src['frame_rate']} Hz | 样本数 {src['n_samples']} | "
        f"缺口数 {report['loss_table']['gap_count']}"
    )
    params = report["parameters"]
    lines.append(
        f"过渡长度 {params['transition_ms']} ms"
        f"（请求 {params['transition_samples_requested']} 样本/侧）| "
        f"短缺口阈值 {params['short_gap_ms']} ms"
        f"（{params['short_gap_samples']} 样本）| "
        f"长缺口衰减 {params['decay_ms']} ms"
        f"（目标 {params['decay_samples']} 样本/侧）"
    )
    lines.append("")
    lines.append(
        "跳变量单位为 16 位 LSB；窗内最大跳变覆盖含边界在内的整个过渡窗。"
    )
    lines.append("")

    for gap in report["gaps"]:
        lines.append("-" * 72)
        merged = gap["merged_range"]
        before = gap["input_ranges"]
        lines.append(f"缺口 #{gap['index']}")
        before_text = ", ".join(
            f"[{r['start']}, {r['end']})" for r in before
        ) or "(无原始项信息)"
        lines.append(f"  合并前输入项 {gap['source_items']}: {before_text}")
        lines.append(
            f"  合并后范围: [{merged['start']}, {merged['end']}) "
            f"共 {merged['end'] - merged['start']} 样本"
        )
        lines.append(f"  采用策略: {gap['strategy_label']} ({gap['strategy']})")
        trans = gap["transition"]
        modified = gap["modified_range"]
        lines.append(
            f"  实际过渡: 左 {trans['left_samples']} / 右 "
            f"{trans['right_samples']} 样本"
        )
        lines.append(
            f"  实际改动区间: [{modified['start']}, {modified['end']}) "
            f"共 {modified['end'] - modified['start']} 样本"
            "（区间外有效采样逐个保持）"
        )
        neighbors = gap["neighbors"]
        lines.append(
            f"  邻域有效样本: 左={neighbors['left_sample']} "
            f"右={neighbors['right_sample']}（None 表示文件外，禁止假设）"
        )
        lines.append("  边缘跳变:")
        lines.append(
            "    版本         左边界差   右边界差   左窗最大   右窗最大"
        )
        for label, key in (
            ("静音补齐", "silence"),
            ("连续补齐", "continuity"),
            ("原始参考", "original_reference"),
        ):
            m = gap["edge_metrics"][key]
            lines.append(
                "    {:<8s}     {:>8s} {:>10s} {:>10s} {:>10s}".format(
                    label,
                    _fmt(m["edge_delta_left"]),
                    _fmt(m["edge_delta_right"]),
                    _fmt(m["window_max_left"]),
                    _fmt(m["window_max_right"]),
                )
            )
        lines.append("")

    lines.append("=" * 72)
    lines.append("全局检查")
    lines.append("=" * 72)
    lines.append(f"原始信号最大相邻跳变: {src['max_step']} LSB")
    for label, key in (("静音补齐", "silence"), ("连续补齐", "continuity")):
        block = report["global"][key]
        preservation = block["preservation"]
        lines.append(
            f"{label}: 最大相邻跳变 {block['max_step']} LSB | "
            f"长度一致={preservation['length_equal']} | "
            f"改动区间外被改采样数={preservation['unexpected_changes']}"
        )
    return "\n".join(lines)


def render_json_report(report: dict) -> str:
    return json.dumps(report, ensure_ascii=False, indent=2)


def _fmt(value) -> str:
    return "-" if value is None else str(value)
