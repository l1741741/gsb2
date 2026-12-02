"""片段清单读取与完整验收流水线。"""

from __future__ import annotations

import json
import os
from copy import deepcopy

from .analyzer import (apply_gain, cut_analysis, measure_channels,
                       measure_file, plan_gain)
from .mediaio import MediaError, decode_float, probe, write_adjusted

LOUDNESS_TOLERANCE_LU = 0.5
PEAK_TOLERANCE_DB = 0.1
CUT_DELTA_WARN_LU = 5.0


def load_manifest(path: str) -> dict:
    """读取并校验片段清单。

    结构示例见 demo/manifest.example.json。
    """
    with open(path, "r", encoding="utf-8") as fh:
        data = json.load(fh)
    if "max_true_peak_dbfs" not in data:
        raise ValueError("清单缺少共同峰值上限 max_true_peak_dbfs")
    clips = data.get("clips")
    if not isinstance(clips, list) or not clips:
        raise ValueError("清单 clips 必须是非空数组")
    base_dir = data.get("base_dir") or os.path.dirname(os.path.abspath(path))
    for i, clip in enumerate(clips):
        if "file" not in clip:
            raise ValueError(f"clips[{i}] 缺少 file")
        if "target_lufs" not in clip:
            raise ValueError(f"clips[{i}] 缺少 target_lufs")
        clip["_abs_path"] = os.path.join(base_dir, clip["file"])
        clip.setdefault("id", f"clip{i + 1}")
    data["_base_dir"] = base_dir
    data["_manifest_path"] = os.path.abspath(path)
    return data


def _judge_after(meas: dict, target_lufs: float, max_tp: float) -> dict:
    """对调整后的实测结果做达标判定；达不到就如实说明差距。"""
    if meas["status"] == "silent":
        return {"pass": True, "issues": ["无声素材，无响度/峰值要求"]}
    if meas["status"] == "unmeasurable":
        return {"pass": False, "issues": ["无法测量，不能判定达标"]}

    issues = []
    i_delta = meas["integrated_lufs"] - target_lufs
    if abs(i_delta) > LOUDNESS_TOLERANCE_LU:
        direction = "偏高" if i_delta > 0 else "偏低"
        issues.append(
            f"积分响度 {meas['integrated_lufs']} LUFS，距目标 "
            f"{target_lufs} LUFS {direction} {abs(i_delta):.2f} LU"
        )
    tp_over = meas["true_peak_dbfs"] - max_tp
    if tp_over > PEAK_TOLERANCE_DB:
        issues.append(
            f"真峰值 {meas['true_peak_dbfs']} dBFS，超过上限 "
            f"{max_tp} dBFS 共 {tp_over:.2f} dB"
        )
    # 单声道先削波预警：任一声道真峰值高于整体目标上限
    hot_channels = [c["channel"] for c in meas["per_channel"]
                    if c["true_peak_dbfs"] > max_tp + PEAK_TOLERANCE_DB]
    if hot_channels:
        issues.append(
            f"声道 {hot_channels} 真峰值超出共同峰值上限（单侧先削波风险）"
        )
    return {"pass": not issues, "issues": issues}


def run_pipeline(manifest: dict, out_dir: str,
                 cross_check: bool = True) -> dict:
    """执行完整流水线并返回报告结构。"""
    os.makedirs(out_dir, exist_ok=True)
    max_tp = manifest["max_true_peak_dbfs"]
    clips = manifest["clips"]

    clip_reports = []
    timeline = 0.0
    for idx, clip in enumerate(clips):
        src = clip["_abs_path"]
        report = {
            "id": clip["id"],
            "file": clip["file"],
            "target_lufs": clip["target_lufs"],
        }
        # ---- 首轮测量 ----
        first = measure_file(src, cross_check=cross_check)
        report["first_measurement"] = first
        report["play_timeline_start_s"] = round(timeline, 3)
        if first.get("duration_s") is not None:
            timeline += float(first["duration_s"])

        # ---- 增益决策 ----
        plan = plan_gain(first, clip["target_lufs"], max_tp)
        report["gain_plan"] = plan

        # ---- 写调整结果并二次实测 ----
        adjusted_path = None
        if first["status"] in ("normal", "silent"):
            try:
                channels, frames = decode_float(src)
                before_frames = frames
                before_channels = len(channels)
                adjusted = apply_gain(channels, plan["gain_db"])
                base = os.path.splitext(os.path.basename(src))[0]
                ext = ".mov" if first.get("has_video") else ".wav"
                adjusted_path = os.path.join(
                    out_dir, f"{base}.adjusted{ext}")
                write_adjusted(src, adjusted, adjusted_path)

                second = measure_file(adjusted_path, cross_check=cross_check)
                # 强制校验：声道与持续时间不变
                adj_info = probe(adjusted_path)
                second["duration_preserved"] = (
                    adj_info["duration_s"] is not None
                    and abs(adj_info["duration_s"]
                            - (before_frames / 48000)) < 0.02
                )
                second["channels_preserved"] = (
                    adj_info["channels"] == before_channels
                )
                second["adjusted_path"] = adjusted_path
                second["verdict"] = _judge_after(
                    second, clip["target_lufs"], max_tp)
                report["second_measurement"] = second
            except MediaError as exc:
                report["second_measurement"] = {
                    "status": "unmeasurable",
                    "reason": f"调整结果写回或复测失败: {exc}",
                    "verdict": {"pass": False, "issues": [str(exc)]},
                }
        else:
            report["second_measurement"] = {
                "status": "unmeasurable",
                "reason": first.get("reason", "首轮即无法测量"),
                "verdict": {
                    "pass": False,
                    "issues": ["无法测量素材，未生成调整结果"],
                },
            }
        clip_reports.append(report)

    # ---- 切点分析（按播放顺序，时间定位到整条循环时间线）----
    cuts = []
    cursor = 0.0
    for i in range(len(clip_reports) - 1):
        f_rep = clip_reports[i]
        s_rep = clip_reports[i + 1]
        cursor += float(
            f_rep["first_measurement"].get("duration_s") or 0.0)
        cut = cut_analysis(
            f_rep["first_measurement"],
            s_rep["first_measurement"],
            play_index=i + 1,
            timeline_in_s=cursor,
        )
        if cut.get("loudness_delta_lu") is not None and \
                abs(cut["loudness_delta_lu"]) >= CUT_DELTA_WARN_LU:
            cut["warning"] = (
                f"切点短时响度跳变 {cut['loudness_delta_lu']:+.2f} LU，"
                f"超过 ±{CUT_DELTA_WARN_LU} LU 预警线"
            )
        cuts.append(cut)

    overall_pass = all(
        r["second_measurement"].get("verdict", {}).get("pass", False)
        for r in clip_reports
    ) and not any(c.get("warning") for c in cuts)

    return {
        "manifest": os.path.basename(manifest.get("_manifest_path", "manifest")),
        "max_true_peak_dbfs": max_tp,
        "cut_delta_warn_lu": CUT_DELTA_WARN_LU,
        "overall_pass": overall_pass,
        "clips": clip_reports,
        "cuts": cuts,
    }


def _json_safe(obj):
    """把非有限浮点转为 None，保证输出是严格合法的 JSON。"""
    import math
    if isinstance(obj, float):
        return obj if math.isfinite(obj) else None
    if isinstance(obj, dict):
        return {k: _json_safe(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [_json_safe(v) for v in obj]
    return obj


def save_report(report: dict, json_path: str) -> None:
    with open(json_path, "w", encoding="utf-8") as fh:
        json.dump(_json_safe(report), fh, ensure_ascii=False, indent=2,
                  allow_nan=False)
