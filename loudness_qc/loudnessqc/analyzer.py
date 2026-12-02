"""响度测量、切点分析与增益决策。"""

from __future__ import annotations

import math
from array import array

from . import dsp
from .dsp import FS
from .mediaio import MediaError, decode_float, ffmpeg_reference, probe

# 判定阈值
SILENCE_DBFS = -70.0          # 全片样本峰值低于此值视为无声素材
MIN_MEASURE_S = 0.4           # 不足一个 400ms 瞬态块则无法测量响度
PEAK_TOLERANCE_DB = 0.1       # 验收容差
LOUDNESS_TOLERANCE_LU = 0.5


def _rms_dbfs(channel: array) -> float:
    total = 0.0
    for x in channel:
        total += x * x
    if total <= 0.0 or len(channel) == 0:
        return float("-inf")
    return 20.0 * math.log10(math.sqrt(total / len(channel)))


def classify(channels: list[array], frames: int) -> str:
    """normal / silent / unmeasurable。"""
    if frames <= 0 or not channels:
        return "unmeasurable"
    if frames < int(FS * MIN_MEASURE_S):
        # 仍检查是否为纯静音
        if all(_rms_dbfs(ch) < SILENCE_DBFS for ch in channels):
            return "silent"
        return "unmeasurable"
    # 无声素材：每个声道 RMS 都低于 -70 dBFS（等效于 BS.1770 绝对门限之下）
    if all(_rms_dbfs(ch) < SILENCE_DBFS for ch in channels):
        return "silent"
    return "normal"


def measure_channels(channels: list[array], frames: int) -> dict:
    """对已解码的浮点声道做完整测量。"""
    weights = dsp.channel_weights(len(channels))
    weighted = [dsp.k_weight(ch) for ch in channels]

    momentary = dsp.block_mean_squares(
        weighted, weights, dsp.MOMENTARY_S, dsp.HOP_S)
    short_term = dsp.block_mean_squares(
        weighted, weights, dsp.SHORT_TERM_S, dsp.HOP_S)

    integrated = dsp.integrated_loudness(momentary)
    lra = dsp.loudness_range(short_term) if short_term else float("-inf")

    momentary_lufs = [(t, dsp.lufs_from_ms(ms)) for t, ms in momentary]
    max_momentary = max((v for _, v in momentary_lufs
                         if math.isfinite(v)), default=float("-inf"))

    per_channel = []
    for idx, ch in enumerate(channels):
        per_channel.append({
            "channel": idx + 1,
            "sample_peak_dbfs": round(dsp.sample_peak_dbfs(ch), 2),
            "true_peak_dbfs": round(dsp.true_peak_dbfs(ch), 2),
            "rms_dbfs": round(_rms_dbfs(ch), 2),
        })
    true_peak = max(c["true_peak_dbfs"] for c in per_channel)
    sample_peak = max(c["sample_peak_dbfs"] for c in per_channel)

    events = dsp.detect_events(momentary) if momentary else []

    finite_momentary = [(t, v) for t, v in momentary_lufs if math.isfinite(v)]
    head_lufs = finite_momentary[0][1] if finite_momentary else None
    tail_lufs = finite_momentary[-1][1] if finite_momentary else None

    return {
        "n_channels": len(channels),
        "frames": frames,
        "duration_s": round(frames / FS, 3),
        "integrated_lufs": round(integrated, 2)
        if math.isfinite(integrated) else None,
        "lra_lu": round(lra, 2) if math.isfinite(lra) else None,
        "max_momentary_lufs": round(max_momentary, 2)
        if math.isfinite(max_momentary) else None,
        "head_loudness_lufs": round(head_lufs, 2) if head_lufs is not None else None,
        "tail_loudness_lufs": round(tail_lufs, 2) if tail_lufs is not None else None,
        "true_peak_dbfs": round(true_peak, 2)
        if math.isfinite(true_peak) else None,
        "sample_peak_dbfs": round(sample_peak, 2)
        if math.isfinite(sample_peak) else None,
        "per_channel": per_channel,
        "events": events,
        "_momentary": momentary_lufs,  # 内部复用，序列化前删除
    }


def measure_file(path: str, cross_check: bool = True) -> dict:
    """测量单个文件，包含状态分类与 ffmpeg 交叉验证。"""
    try:
        info = probe(path)
    except MediaError as exc:
        return {
            "path": path,
            "status": "unmeasurable",
            "reason": str(exc),
            "duration_s": None,
            "n_channels": 0,
        }
    try:
        channels, frames = decode_float(path)
    except MediaError as exc:
        return {
            "path": path,
            "status": "unmeasurable",
            "reason": str(exc),
            "duration_s": info["duration_s"],
            "n_channels": info["channels"],
            "has_video": info["has_video"],
        }

    status = classify(channels, frames)
    result = {
        "path": path,
        "status": status,
        "duration_s": info["duration_s"],
        "n_channels": info["channels"],
        "has_video": info["has_video"],
        "source_codec": info["codec"],
    }
    if status == "normal":
        result.update(measure_channels(channels, frames))
        result.pop("_momentary", None)
        if cross_check:
            result["ffmpeg_reference"] = ffmpeg_reference(path)
    elif status == "silent":
        result.update(measure_channels(channels, frames))
        result.pop("_momentary", None)
        result["reason"] = "全部声道 RMS 低于 -70 dBFS，按无声素材处理"
        if cross_check:
            result["ffmpeg_reference"] = ffmpeg_reference(path)
    else:
        result["reason"] = (
            f"有效样本 {frames} 帧（{frames / FS:.3f}s），"
            f"短于 {MIN_MEASURE_S}s 的最小测量窗口，积分响度不可信"
        )
    return result


def cut_analysis(first: dict, second: dict,
                 play_index: int, timeline_in_s: float,
                 window_s: float = 0.4) -> dict:
    """两片相邻切点处的短时响度与峰值对比。

    timeline_in_s：切点在整条循环时间线上的绝对位置（前片结束时刻）。
    首尾窗均为 400ms 瞬态窗，时间均可定位回各自的原视频。
    """
    entry = {
        "cut_index": play_index,
        "timeline_s": round(timeline_in_s, 3),
        "from_clip": first["path"],
        "to_clip": second["path"],
        "from_status": first["status"],
        "to_status": second["status"],
    }
    if first["status"] not in ("normal", "silent") or \
            second["status"] not in ("normal", "silent"):
        entry["note"] = "相邻片段含无法测量素材，切点变化不计算"
        entry["loudness_delta_lu"] = None
        return entry
    if first["status"] == "silent" or second["status"] == "silent":
        entry["loudness_delta_lu"] = None
        entry["note"] = "相邻片段含无声素材，按静音边界处理"
        return entry

    tail = first.get("tail_loudness_lufs")
    head = second.get("head_loudness_lufs")
    if tail is None or head is None:
        entry["note"] = "缺少端点瞬态响度"
        entry["loudness_delta_lu"] = None
        return entry
    delta = head - tail
    entry.update({
        "from_window_end_s": first["duration_s"],
        "to_window_end_s": round(window_s, 3),
        "tail_loudness_lufs": round(tail, 2),
        "head_loudness_lufs": round(head, 2),
        "loudness_delta_lu": round(delta, 2),
    })
    # 逐声道真峰值对比，暴露单侧先削波
    fp = {c["channel"]: c["true_peak_dbfs"] for c in first["per_channel"]}
    sp = {c["channel"]: c["true_peak_dbfs"] for c in second["per_channel"]}
    entry["per_channel_true_peak"] = [
        {
            "channel": ch,
            "from_true_peak_dbfs": fp.get(ch),
            "to_true_peak_dbfs": sp.get(ch),
        }
        for ch in sorted(set(fp) | set(sp))
    ]
    return entry


def plan_gain(measurement: dict, target_lufs: float,
              max_true_peak_dbfs: float) -> dict:
    """静态增益决策：不做动态压缩、不改时长。

    返回增益 dB 与达标判定；峰值预算不够时如实标注差距。
    """
    status = measurement.get("status", "normal")
    if status == "silent":
        return {
            "gain_db": 0.0,
            "decision": "no-change",
            "note": "无声素材不施加增益",
            "expected_integrated_lufs": None,
        }
    if status == "unmeasurable":
        return {
            "gain_db": 0.0,
            "decision": "blocked",
            "note": "无法测量，不自动调整",
            "expected_integrated_lufs": None,
        }

    target_gain = target_lufs - measurement["integrated_lufs"]
    headroom = max_true_peak_dbfs - measurement["true_peak_dbfs"]
    peak_limited_gain = headroom
    chosen = min(target_gain, peak_limited_gain)

    expected_i = measurement["integrated_lufs"] + chosen
    expected_tp = measurement["true_peak_dbfs"] + chosen

    target_shortfall = target_lufs - expected_i
    peak_margin = max_true_peak_dbfs - expected_tp

    if chosen <= peak_limited_gain + 1e-9 and target_gain > peak_limited_gain \
            + PEAK_TOLERANCE_DB:
        decision = "peak-limited"
        note = (f"峰值预算仅 {headroom:.2f} dB，达到目标响度还需 "
                f"{target_gain - peak_limited_gain:.2f} dB；"
                f"静态增益无法同时满足，未标成功")
    elif abs(target_shortfall) <= LOUDNESS_TOLERANCE_LU and \
            peak_margin >= -PEAK_TOLERANCE_DB:
        decision = "meets-target"
        note = "增益后预计同时满足响度目标与峰值上限"
    else:
        decision = "adjusted"
        note = "已施加增益，请以二次测量为准"

    return {
        "gain_db": round(chosen, 2),
        "decision": decision,
        "target_gain_db": round(target_gain, 2),
        "peak_headroom_db": round(headroom, 2),
        "expected_integrated_lufs": round(expected_i, 2),
        "expected_true_peak_dbfs": round(expected_tp, 2),
        "target_shortfall_lu": round(target_shortfall, 2),
        "note": note,
    }


def apply_gain(channels: list[array], gain_db: float) -> list[array]:
    factor = 10.0 ** (gain_db / 20.0)
    out = []
    for ch in channels:
        out.append(array("f", (x * factor for x in ch)))
    return out
