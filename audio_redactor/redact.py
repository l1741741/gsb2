#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
redact.py — 会议录音离线遮盖工具（纯标准库，无第三方依赖）

能力：
  1. 毫秒级区间输入，区分无效 / 越界裁剪 / 重叠合并 / 边界贴合等情况并逐条报告；
  2. 支持「静音」与「本地生成提示音」两种整段替换，交界按整采样硬切，
     遮盖区间内不混入任何原声采样；
  3. 原版输出保留完整时间轴、采样率、位深与声道，未标记采样逐字节不变；
     试听版由成品下混为单声道，时长一帧不少；
  4. 输出 JSON 报告（每条标记的最终采样位置、冲突处理、校验结果），
     并导出只含替换音、不含原声的边界试听片段。

仅支持 PCM WAV（8/16/24/32-bit，单/双声道）。
"""

from __future__ import annotations

import argparse
import json
import math
import os
import struct
import sys
import wave
from collections import namedtuple

WavParams = namedtuple("WavParams", ["nchannels", "sampwidth", "framerate", "nframes"])

SILENCE_MODE = "silence"
BEEP_MODE = "beep"
KNOWN_MODES = (SILENCE_MODE, BEEP_MODE)


# --------------------------------------------------------------------------- #
# PCM 采样编解码（8bit 无符号，16/24/32bit 有符号小端）
# --------------------------------------------------------------------------- #
def _max_amp(sampwidth: int) -> int:
    if sampwidth == 1:
        return 127
    return (1 << (8 * sampwidth - 1)) - 1


def decode_samples(frames: bytes, nchannels: int, sampwidth: int):
    """整段字节 -> 有符号整数采样列表（8bit 减去 128 偏置）。"""
    if sampwidth == 1:
        return [b - 128 for b in frames]
    if sampwidth == 2:
        return list(struct.unpack("<%dh" % (len(frames) // 2), frames))
    if sampwidth == 4:
        return list(struct.unpack("<%di" % (len(frames) // 4), frames))
    if sampwidth == 3:
        out = []
        for i in range(0, len(frames), 3):
            out.append(int.from_bytes(frames[i:i + 3], "little", signed=True))
        return out
    raise ValueError("不支持的采样位宽: %d 字节" % sampwidth)


def encode_sample(value: int, sampwidth: int) -> bytes:
    if sampwidth == 1:
        return bytes([value + 128])
    return int(value).to_bytes(sampwidth, "little", signed=True)


def encode_samples(values, sampwidth: int) -> bytes:
    if sampwidth == 1:
        return bytes(b + 128 for b in values)
    if sampwidth == 2:
        return struct.pack("<%dh" % len(values), *values)
    if sampwidth == 4:
        return struct.pack("<%di" % len(values), *values)
    return b"".join(int(v).to_bytes(3, "little", signed=True) for v in values)


def clamp_quantize(x: float, sampwidth: int) -> int:
    peak = _max_amp(sampwidth)
    x = max(-1.0, min(1.0, x))
    v = int(round(x * peak))
    return max(-peak - 1, min(peak, v))


def silence_value(sampwidth: int) -> int:
    """有符号域的静音值（0）；8bit 编码时由 encode_sample 加回 128。"""
    return 0


# --------------------------------------------------------------------------- #
# WAV 读写
# --------------------------------------------------------------------------- #
def read_wav(path: str):
    with wave.open(path, "rb") as wf:
        if wf.getcomptype() != "NONE":
            raise ValueError("仅支持未压缩 PCM WAV，文件 %s 为 %s" % (path, wf.getcomptype()))
        params = WavParams(
            nchannels=wf.getnchannels(),
            sampwidth=wf.getsampwidth(),
            framerate=wf.getframerate(),
            nframes=wf.getnframes(),
        )
        frames = wf.readframes(params.nframes)
    expected = params.nframes * params.nchannels * params.sampwidth
    if len(frames) != expected:
        raise ValueError("WAV 数据长度异常：期望 %d 字节，实际 %d" % (expected, len(frames)))
    return params, frames


def write_wav(path: str, params: WavParams, frames: bytes) -> None:
    with wave.open(path, "wb") as wf:
        wf.setnchannels(params.nchannels)
        wf.setsampwidth(params.sampwidth)
        wf.setframerate(params.framerate)
        wf.writeframes(frames)


# --------------------------------------------------------------------------- #
# 区间规划：毫秒输入 -> 采样位置，分类 / 裁剪 / 合并 / 冲突裁决
# --------------------------------------------------------------------------- #
def ms_to_samples_outward(start_ms: float, end_ms: float, framerate: int):
    """
    外扩取整：起点向下取整、终点向上取整，保证请求的时间跨度被完整覆盖，
    交界处宁可各多盖至多一个采样，也不让原声漏进遮盖区间。
    """
    start_sample = math.floor(start_ms / 1000.0 * framerate)
    end_sample = math.ceil(end_ms / 1000.0 * framerate)
    return start_sample, end_sample


def _is_finite_number(x) -> bool:
    return isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x)


def plan_segments(markers, params: WavParams):
    """
    返回 (accepted, rejected)：
      accepted: 逐条通过校验的标记（含裁剪信息与采样位置）
      rejected: 被拒绝的标记及原因
    合并在 merge_segments() 中完成。
    """
    framerate = params.framerate
    nframes = params.nframes
    duration_ms = nframes / framerate * 1000.0

    accepted, rejected = [], []
    for idx, raw in enumerate(markers, start=1):
        mid = raw.get("id") or ("m%d" % idx)
        entry = {"id": mid, "input_order": idx, "raw": raw}

        start_ms, end_ms = raw.get("start_ms"), raw.get("end_ms")
        if not (_is_finite_number(start_ms) and _is_finite_number(end_ms)):
            rejected.append({**entry, "reason": "invalid_fields",
                             "detail": "start_ms/end_ms 必须是有限数值"})
            continue

        mode = raw.get("mode", SILENCE_MODE)
        mode_defaulted = "mode" not in raw
        if mode not in KNOWN_MODES:
            rejected.append({**entry, "reason": "unknown_mode",
                             "detail": "mode=%r 不在 %s 中" % (mode, KNOWN_MODES)})
            continue

        if end_ms <= start_ms:
            rejected.append({**entry, "reason": "non_positive_duration",
                             "detail": "end_ms(=%s) 必须大于 start_ms(=%s)" % (end_ms, start_ms)})
            continue

        s_raw, e_raw = ms_to_samples_outward(start_ms, end_ms, framerate)
        if e_raw <= 0 or s_raw >= nframes:
            rejected.append({**entry, "reason": "fully_outside_bounds",
                             "detail": "区间完全落在文件 [0, %.3fms] 之外" % duration_ms})
            continue

        s, e = max(0, s_raw), min(nframes, e_raw)
        if e <= s:  # 防御性分支，正常逻辑下不会触发
            rejected.append({**entry, "reason": "zero_samples_after_clamp", "detail": "裁剪后无有效采样"})
            continue

        clipped = (s != s_raw) or (e != e_raw)
        entry.update({
            "mode": mode,
            "mode_defaulted": mode_defaulted,
            "start_ms": start_ms,
            "end_ms": end_ms,
            "raw_start_sample": s_raw,
            "raw_end_sample": e_raw,
            "start_sample": s,
            "end_sample": e,
            "clipped": clipped,
            "boundary_touch": [d for d, hit in
                               (("start", s == 0), ("end", e == nframes)) if hit],
        })
        accepted.append(entry)

    return accepted, rejected


def merge_segments(accepted):
    """
    按采样位置排序后合并真正重叠（start < 上一段 end）的区间；相邻不合并。
    模式冲突时，起始最早（并列按输入顺序）的标记模式生效，冲突逐条记录。
    """
    ordered = sorted(accepted, key=lambda m: (m["start_sample"], m["end_sample"], m["input_order"]))
    segments = []
    for m in ordered:
        if segments and m["start_sample"] < segments[-1]["end_sample"]:
            seg = segments[-1]
            if m["mode"] != seg["mode"]:
                seg["mode_conflicts"].append({
                    "marker_id": m["id"],
                    "requested_mode": m["mode"],
                    "kept_mode": seg["mode"],
                    "decided_by": seg["source_markers"][0],
                })
            seg["source_markers"].append(m["id"])
            seg["end_sample"] = max(seg["end_sample"], m["end_sample"])
            m["segment_id"] = seg["id"]
        else:
            seg = {
                "id": "seg%d" % (len(segments) + 1),
                "start_sample": m["start_sample"],
                "end_sample": m["end_sample"],
                "mode": m["mode"],
                "source_markers": [m["id"]],
                "mode_conflicts": [],
            }
            segments.append(seg)
            m["segment_id"] = seg["id"]
    return segments


# --------------------------------------------------------------------------- #
# 替换音生成
# --------------------------------------------------------------------------- #
def beep_value(abs_frame: int, framerate: int, freq: float, gain: float, sampwidth: int) -> int:
    """绝对帧号上的提示音采样值（有符号域），按帧号生成保证相位确定、可复算校验。"""
    phase = 2.0 * math.pi * freq * abs_frame / framerate
    return clamp_quantize(math.sin(phase) * gain, sampwidth)


def build_replacement(seg, params: WavParams, beep_freq: float, beep_gain: float) -> bytes:
    nframes = seg["end_sample"] - seg["start_sample"]
    width, nch = params.sampwidth, params.nchannels
    if seg["mode"] == SILENCE_MODE:
        one_frame = encode_sample(silence_value(width), width) * nch
        return one_frame * nframes
    # 提示音：按绝对帧号逐帧生成，相位确定、可复算校验；
    # 不能按整数周期平铺——采样率/频率非整除时会发生相位漂移。
    out = bytearray()
    for f in range(seg["start_sample"], seg["end_sample"]):
        v = beep_value(f, params.framerate, beep_freq, beep_gain, width)
        out.extend(encode_sample(v, width) * nch)  # 双声道同时替换为同一提示音
    return bytes(out)


# --------------------------------------------------------------------------- #
# 应用遮盖（流式，未遮盖部分原样拷贝字节）
# --------------------------------------------------------------------------- #
def apply_redaction(src_path: str, out_path: str, segments, params: WavParams,
                    beep_freq: float, beep_gain: float) -> None:
    frame_size = params.nchannels * params.sampwidth
    with wave.open(src_path, "rb") as src, wave.open(out_path, "wb") as dst:
        dst.setnchannels(params.nchannels)
        dst.setsampwidth(params.sampwidth)
        dst.setframerate(params.framerate)
        pos = 0
        for seg in segments:
            s, e = seg["start_sample"], seg["end_sample"]
            if s > pos:
                src.setpos(pos)
                dst.writeframes(src.readframes(s - pos))  # 原版采样逐字节保留
            dst.writeframes(build_replacement(seg, params, beep_freq, beep_gain))
            pos = e
        if pos < params.nframes:
            src.setpos(pos)
            dst.writeframes(src.readframes(params.nframes - pos))


# --------------------------------------------------------------------------- #
# 试听版下混（时长与帧数不变，仅声道缩减）
# --------------------------------------------------------------------------- #
def downmix_preview(redacted_path: str, preview_path: str) -> WavParams:
    with wave.open(redacted_path, "rb") as src:
        p = WavParams(src.getnchannels(), src.getsampwidth(), src.getframerate(), src.getnframes())
        if p.nchannels == 1:
            data = src.readframes(p.nframes)
        else:
            chunks = []
            remaining = p.nframes
            while remaining:
                n = min(remaining, 65536)
                frames = src.readframes(n)
                vals = decode_samples(frames, p.nchannels, p.sampwidth)
                mono = []
                for i in range(0, len(vals), p.nchannels):
                    total = sum(vals[i:i + p.nchannels])
                    mono.append(int(round(total / p.nchannels)))
                chunks.append(encode_samples(mono, p.sampwidth))
                remaining -= n
            data = b"".join(chunks)
    mono_params = WavParams(1, p.sampwidth, p.framerate, p.nframes)
    write_wav(preview_path, mono_params, data)
    return mono_params


# --------------------------------------------------------------------------- #
# 边界试听片段：窗口完全落在遮盖区间内部，不含任何原声
# --------------------------------------------------------------------------- #
def export_boundary_clips(redacted_path: str, out_dir: str, stem: str,
                          segments, params: WavParams, clip_ms: float):
    win = max(1, int(round(clip_ms / 1000.0 * params.framerate)))
    frame_size = params.nchannels * params.sampwidth
    with wave.open(redacted_path, "rb") as src:
        all_frames = src.readframes(params.nframes)
    clips = []
    for seg in segments:
        s, e = seg["start_sample"], seg["end_sample"]
        length = e - s
        ranges = []
        if length <= 2 * win:
            ranges.append(("full", s, e))  # 短区间整段导出，天然不含原声
        else:
            ranges.append(("head", s, s + win))   # 紧贴起点边界，整体仍在遮盖区内
            ranges.append(("tail", e - win, e))   # 紧贴终点边界，整体仍在遮盖区内
        for label, a, b in ranges:
            fname = "%s.%s.%s.wav" % (stem, seg["id"], label)
            fpath = os.path.join(out_dir, fname)
            write_wav(fpath, params, all_frames[a * frame_size:b * frame_size])
            clips.append({"segment_id": seg["id"], "label": label, "file": fname,
                          "start_sample": a, "end_sample": b,
                          "start_ms": a / params.framerate * 1000.0,
                          "end_ms": b / params.framerate * 1000.0})
    return clips


# --------------------------------------------------------------------------- #
# 数值校验：未遮盖逐字节一致；遮盖区内静音全零 / 提示音逐采样匹配
# --------------------------------------------------------------------------- #
def verify_outputs(params: WavParams, src_frames: bytes, redacted_frames: bytes,
                   preview_frames: bytes, segments, beep_freq: float, beep_gain: float):
    width, nch, framerate = params.sampwidth, params.nchannels, params.framerate
    frame_size = width * nch
    result = {"masked_frames": 0, "unchecked_frames": 0,
              "gap_byte_mismatches": 0, "mask_sample_mismatches": 0,
              "preview_mask_mismatches": 0, "preview_frame_count_equal": False,
              "redacted_frame_count_equal": False}

    result["redacted_frame_count_equal"] = len(redacted_frames) == len(src_frames)

    # 1) 未遮盖区间逐字节比对
    pos = 0
    for seg in segments:
        s, e = seg["start_sample"], seg["end_sample"]
        if s > pos:
            a, b = pos * frame_size, s * frame_size
            if src_frames[a:b] != redacted_frames[a:b]:
                result["gap_byte_mismatches"] += 1
        pos = e
    if pos < params.nframes:
        a = pos * frame_size
        if src_frames[a:] != redacted_frames[a:]:
            result["gap_byte_mismatches"] += 1

    # 2) 遮盖区内逐采样校验（双声道每个采样都查）
    red_vals = decode_samples(redacted_frames, nch, width)
    for seg in segments:
        s, e = seg["start_sample"], seg["end_sample"]
        result["masked_frames"] += e - s
        for f in range(s, e):
            for ch in range(nch):
                idx = f * nch + ch
                got = red_vals[idx]
                if seg["mode"] == SILENCE_MODE:
                    expected = 0
                else:
                    expected = beep_value(f, framerate, beep_freq, beep_gain, width)
                if got != expected:
                    result["mask_sample_mismatches"] += 1

    # 3) 试听版：帧数一致 + 遮盖区规则成立
    mono_nframes = len(preview_frames) // width
    result["preview_frame_count_equal"] = mono_nframes == params.nframes
    mono_vals = decode_samples(preview_frames, 1, width)
    for seg in segments:
        for f in range(seg["start_sample"], seg["end_sample"]):
            got = mono_vals[f]
            if seg["mode"] == SILENCE_MODE:
                expected = 0
            else:
                expected = beep_value(f, framerate, beep_freq, beep_gain, width)
            if got != expected:
                result["preview_mask_mismatches"] += 1

    result["passed"] = (
        result["redacted_frame_count_equal"]
        and result["preview_frame_count_equal"]
        and result["gap_byte_mismatches"] == 0
        and result["mask_sample_mismatches"] == 0
        and result["preview_mask_mismatches"] == 0
    )
    return result


# --------------------------------------------------------------------------- #
# 主流程
# --------------------------------------------------------------------------- #
def run(src_path: str, markers_path: str, out_dir: str,
        beep_freq: float, beep_gain: float, clip_ms: float):
    os.makedirs(out_dir, exist_ok=True)
    params, src_frames = read_wav(src_path)
    with open(markers_path, "r", encoding="utf-8") as f:
        marker_doc = json.load(f)
    markers = marker_doc.get("markers", marker_doc if isinstance(marker_doc, list) else [])
    if not isinstance(markers, list):
        raise ValueError("markers.json 需要包含 markers 数组")

    accepted, rejected = plan_segments(markers, params)
    segments = merge_segments(accepted)

    stem = os.path.splitext(os.path.basename(src_path))[0]
    redacted_path = os.path.join(out_dir, stem + ".redacted.wav")
    preview_path = os.path.join(out_dir, stem + ".preview.wav")
    report_path = os.path.join(out_dir, stem + ".report.json")

    apply_redaction(src_path, redacted_path, segments, params, beep_freq, beep_gain)
    mono_params = downmix_preview(redacted_path, preview_path)
    clips = export_boundary_clips(redacted_path, out_dir, stem, segments, params, clip_ms)

    _, redacted_frames = read_wav(redacted_path)
    _, preview_frames = read_wav(preview_path)
    verification = verify_outputs(params, src_frames, redacted_frames, preview_frames,
                                  segments, beep_freq, beep_gain)

    def seg_view(seg):
        return {
            "id": seg["id"],
            "mode": seg["mode"],
            "start_sample": seg["start_sample"],
            "end_sample": seg["end_sample"],
            "start_ms": seg["start_sample"] / params.framerate * 1000.0,
            "end_ms": seg["end_sample"] / params.framerate * 1000.0,
            "frame_count": seg["end_sample"] - seg["start_sample"],
            "source_markers": seg["source_markers"],
            "mode_conflicts": seg["mode_conflicts"],
        }

    def marker_view(m):
        view = {k: m[k] for k in ("id", "mode", "mode_defaulted", "start_ms", "end_ms",
                                  "raw_start_sample", "raw_end_sample",
                                  "start_sample", "end_sample", "clipped",
                                  "boundary_touch", "segment_id") if k in m}
        view["effective_start_ms"] = m["start_sample"] / params.framerate * 1000.0
        view["effective_end_ms"] = m["end_sample"] / params.framerate * 1000.0
        return view

    report = {
        "source": {
            "path": os.path.abspath(src_path),
            "nchannels": params.nchannels,
            "sampwidth_bytes": params.sampwidth,
            "framerate": params.framerate,
            "nframes": params.nframes,
            "duration_ms": params.nframes / params.framerate * 1000.0,
        },
        "rounding_rule": "outward: floor(start_ms), ceil(end_ms) — 交界外扩，保证不漏原声",
        "merge_rule": "严格重叠(start < 上一段 end)才合并；模式冲突由最早起始标记裁决",
        "outputs": {
            "redacted": os.path.abspath(redacted_path),
            "preview": os.path.abspath(preview_path),
            "preview_params": {"nchannels": mono_params.nchannels,
                               "sampwidth_bytes": mono_params.sampwidth,
                               "framerate": mono_params.framerate,
                               "nframes": mono_params.nframes},
        },
        "beep": {"freq_hz": beep_freq, "gain": beep_gain},
        "summary": {
            "input_markers": len(markers),
            "accepted": len(accepted),
            "rejected": len(rejected),
            "merged_segments": len(segments),
            "clipped_markers": sum(1 for m in accepted if m["clipped"]),
            "overlap_merges": sum(len(s["source_markers"]) - 1 for s in segments),
            "mode_conflicts": sum(len(s["mode_conflicts"]) for s in segments),
        },
        "markers": [marker_view(m) for m in
                    sorted(accepted, key=lambda m: m["input_order"])],
        "rejected_markers": [{k: r[k] for k in ("id", "reason", "detail", "raw")}
                             for r in rejected],
        "segments": [seg_view(s) for s in segments],
        "boundary_clips": clips,
        "verification": verification,
    }
    with open(report_path, "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)

    return report, report_path


def main(argv=None):
    ap = argparse.ArgumentParser(
        description="会议录音离线遮盖：毫秒区间 -> 静音/提示音替换，输出版本与试听版")
    ap.add_argument("input_wav", help="输入 PCM WAV（8/16/24/32-bit，单/双声道）")
    ap.add_argument("markers_json",
                    help='标记文件，{"markers":[{"id"可选,"start_ms":..,"end_ms":..,'
                         '"mode":"silence"|"beep"}]}，mode 缺省为 silence')
    ap.add_argument("--out-dir", default="out", help="输出目录（默认 ./out）")
    ap.add_argument("--beep-freq", type=float, default=1000.0, help="提示音频率 Hz（默认 1000）")
    ap.add_argument("--beep-gain", type=float, default=0.3, help="提示音线性增益 0~1（默认 0.3）")
    ap.add_argument("--clip-ms", type=float, default=150.0,
                    help="边界试听片段窗口长度毫秒（默认 150，短区间整段导出）")
    args = ap.parse_args(argv)

    if not (0.0 < args.beep_gain <= 1.0):
        ap.error("--beep-gain 必须在 (0, 1] 区间")
    if args.beep_freq <= 0 or args.clip_ms <= 0:
        ap.error("--beep-freq 与 --clip-ms 必须为正数")

    report, report_path = run(args.input_wav, args.markers_json, args.out_dir,
                              args.beep_freq, args.beep_gain, args.clip_ms)
    s = report["summary"]
    v = report["verification"]
    print("输入标记 %d：接受 %d（其中越界裁剪 %d，重叠合并 %d 处，模式冲突 %d 处），拒绝 %d"
          % (s["input_markers"], s["accepted"], s["clipped_markers"],
             s["overlap_merges"], s["mode_conflicts"], s["rejected"]))
    for r in report["rejected_markers"]:
        print("  拒绝 %s：%s（%s）" % (r["id"], r["reason"], r["detail"]))
    print("最终遮盖段 %d 个，边界试听片段 %d 个"
          % (s["merged_segments"], len(report["boundary_clips"])))
    print("校验：%s（未遮盖字节不一致 %d，遮盖采样不匹配 %d，试听版不匹配 %d）"
          % ("通过" if v["passed"] else "未通过", v["gap_byte_mismatches"],
             v["mask_sample_mismatches"], v["preview_mask_mismatches"]))
    print("报告：%s" % report_path)
    return 0 if v["passed"] else 2


if __name__ == "__main__":
    sys.exit(main())
