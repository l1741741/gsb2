"""端到端复核：生成合成小样 -> 分析 -> 对照 manifest 期望与原波形校验。

被 ``python3 -m chordlab verify`` 与 ``tests/test_chordlab.py`` 共用。
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import wave
from typing import Any, Dict, List, Optional

from .analyze import analyze_wav
from .dsp import FrameConfig
from .export import (
    copy_source_wav,
    export_cuts,
    write_frame_trace_json,
    write_intervals_csv,
    write_result_json,
)
from .notes import Tuning
from .report import write_report
from .segment import SegmentParams
from .synth import generate_demo
from .wavio import cut_range, read_wav


def _ov(iv: Dict[str, Any], ws: float, we: float) -> bool:
    return iv["start_s"] < we and iv["end_s"] > ws


def _check(name: str, ok: bool, detail: str) -> Dict[str, Any]:
    return {"name": name, "ok": bool(ok), "detail": detail}


def evaluate_checks(
    manifest: Dict[str, Any],
    result: Dict[str, Any],
    cut_manifest: List[Dict[str, Any]],
    wav_path: str,
) -> List[Dict[str, Any]]:
    intervals = result["intervals"]
    checks: List[Dict[str, Any]] = []

    # 1) WAV 格式与时长
    with wave.open(wav_path, "rb") as wf:
        ch, sw, sr, nfr = wf.getnchannels(), wf.getsampwidth(), wf.getframerate(), wf.getnframes()
    expect_n = int(round(float(manifest["total_s"]) * int(manifest["sample_rate"])))
    checks.append(_check(
        "wav_16bit_mono",
        ch == 1 and sw == 2 and sr == 44100 and abs(nfr - expect_n) <= sr // 10,
        f"channels={ch} sampwidth={sw} sr={sr} frames={nfr} 期望≈{expect_n}",
    ))

    # 2) 逐期望区段核对标签类别与低音
    section_best: Dict[str, Dict[str, Any]] = {}
    for sec in manifest["sections"]:
        sid = sec["id"]
        ws, we = sec["window_start_s"], sec["window_end_s"]
        overlap = [iv for iv in intervals if _ov(iv, ws, we)]
        desc = "; ".join(
            f"{iv['id']}:{iv['primary_display']}/{iv['category']}/bass={iv['bass_note']}"
            f"[{iv['start_s']:.1f}-{iv['end_s']:.1f}]"
            for iv in overlap
        ) or "无重叠区间"

        if sec["kind"] == "silence":
            ok = any(iv["category"] == "silence" for iv in overlap)
            checks.append(_check(f"section_{sid}", ok, f"期望静音窗 {ws}-{we}s；命中: {desc}"))
            continue

        if sec["kind"] == "single":
            hit = [iv for iv in overlap if iv["category"] == "single"
                   and iv.get("bass_midi") == sec["bass_midi"]]
            ok = bool(hit)
            checks.append(_check(
                f"section_{sid}", ok,
                f"期望单音 {sec['bass_name']}（MIDI {sec['bass_midi']}）；命中: {desc}",
            ))
            continue

        # inversion / handoff 的和弦段
        label_hits = [iv for iv in overlap if iv["primary_key"] == sec["label_key"]]
        chord_hits = [iv for iv in label_hits if iv["category"] == "chord"]
        bass_hits = [iv for iv in chord_hits if iv.get("bass_midi") == sec["bass_midi"]]
        best = max(chord_hits or label_hits or overlap, key=lambda iv: iv.get("top_score", 0))
        section_best[sid] = best
        ok = bool(bass_hits)
        checks.append(_check(
            f"section_{sid}", ok,
            f"期望 {sec['label_key']} + 低音 {sec['bass_name']}(MIDI {sec['bass_midi']})；命中: {desc}",
        ))

    # 3) 三种转位低音序列必须是 C3 / E3 / G3，且根音都是 C:maj
    seq = []
    for sid in ("A1", "A2", "A3"):
        iv = section_best.get(sid)
        seq.append(None if iv is None else (iv["primary_key"], iv.get("bass_midi")))
    ok_seq = seq == [("C:maj", 48), ("C:maj", 52), ("C:maj", 55)]
    checks.append(_check(
        "inversion_bass_sequence", ok_seq,
        f"三个 C 大三位置的 (根音标签, 低音MIDI) 序列 = {seq}；期望 [('C:maj',48),('C:maj',52),('C:maj',55)]",
    ))

    # 4) 交接：C->G 两个标签与各自低音；重叠区有非稳定/候选痕迹
    bc = section_best.get("B_C")
    bg = section_best.get("B_G")
    ok_handoff = (
        bc is not None and bc["primary_key"] == "C:maj" and bc.get("bass_midi") == 60
        and bg is not None and bg["primary_key"] == "G:maj" and bg.get("bass_midi") == 55
    )
    checks.append(_check(
        "handoff_C_to_G", ok_handoff,
        f"B_C={None if bc is None else (bc['primary_key'], bc.get('bass_midi'))}；"
        f"B_G={None if bg is None else (bg['primary_key'], bg.get('bass_midi'))}",
    ))
    overlap_zone = [iv for iv in intervals if _ov(iv, 15.0, 16.4)]
    zone_desc = "; ".join(
        f"{iv['id']}:{iv['primary_display']}/{iv['category']}/stable={iv['stable']}"
        for iv in overlap_zone
    ) or "无"
    zone_ok = any(iv["category"] in ("ambiguous", "insufficient") or not iv["stable"] for iv in overlap_zone)
    checks.append(_check(
        "handoff_overlap_kept_as_fragment", zone_ok,
        f"交接重叠区 15.0-16.4s 区间: {zone_desc}（期望出现近似候选/证据不足/短片段之一）",
    ))

    # 5) 首尾留量夹取：直接验证 cut_range 语义 + 导出 WAV 帧数与清单一致
    n = result["meta"]["n_samples"]
    sr = result["meta"]["sample_rate"]
    chord_ivs = [iv for iv in intervals if iv["category"] != "silence"]
    first_iv = min(chord_ivs, key=lambda iv: iv["start_sample"])
    last_iv = max(chord_ivs, key=lambda iv: iv["end_sample"])
    cr_head = cut_range(n, first_iv["start_sample"], first_iv["end_sample"],
                        pad_head=2 * sr, pad_tail=0)
    cr_tail = cut_range(n, last_iv["start_sample"], last_iv["end_sample"],
                        pad_head=0, pad_tail=2 * sr)
    ok_clamp = (cr_head.clamped_head and cr_head.actual_start == 0
                and cr_head.requested_start < 0
                and cr_tail.clamped_tail and cr_tail.actual_end == n
                and cr_tail.requested_end > n)
    checks.append(_check(
        "cut_padding_head_tail_clamp", ok_clamp,
        f"首段 {first_iv['id']} 前留 2s -> 实际 {cr_head.actual_start}-{cr_head.actual_end} "
        f"(请求起点 {cr_head.requested_start}, clamped_head={cr_head.clamped_head})；"
        f"末段 {last_iv['id']} 后留 2s -> 实际 {cr_tail.actual_start}-{cr_tail.actual_end} "
        f"(请求终点 {cr_tail.requested_end}, clamped_tail={cr_tail.clamped_tail})",
    ))

    wav_frame_ok = True
    wav_detail = []
    for c in cut_manifest:
        fpath = os.path.join(os.path.dirname(wav_path), "analysis", c["file"])
        if not os.path.exists(fpath):
            # 兼容 workdir 直接就是 analysis 父目录的情况
            fpath = os.path.join(os.path.dirname(wav_path), c["file"])
        if not os.path.exists(fpath):
            wav_frame_ok = False
            wav_detail.append(f"{c['interval_id']}: 文件缺失 {c['file']}")
            continue
        with wave.open(fpath, "rb") as wf:
            nfr = wf.getnframes()
        if nfr != c["cut_n_samples"]:
            wav_frame_ok = False
            wav_detail.append(f"{c['interval_id']}: wav帧数 {nfr} != 清单 {c['cut_n_samples']}")
    checks.append(_check(
        "cut_wav_frames_match_manifest", wav_frame_ok,
        f"{len(cut_manifest)} 个切样帧数与 cut_manifest 一致"
        + ("；问题: " + "; ".join(wav_detail) if wav_detail else ""),
    ))

    # 6) 产物文件与报告内容
    adir = os.path.join(os.path.dirname(wav_path), "analysis")
    required = ["intervals.csv", "intervals.json", "frame_trace.json", "report.html",
                os.path.join("cuts", "cut_manifest.json"), "source.wav"]
    missing = [r for r in required if not os.path.exists(os.path.join(adir, r))]
    report_text = ""
    rp = os.path.join(adir, "report.html")
    if os.path.exists(rp):
        with open(rp, "r", encoding="utf-8") as fh:
            report_text = fh.read()
    report_ok = (
        not missing
        and "C 大三" in report_text
        and "E3" in report_text
        and "slMinStable" in report_text
        and "segmentFromTrace" in report_text
    )
    checks.append(_check(
        "artifacts_and_report", report_ok,
        ("缺少: " + ", ".join(missing)) if missing else
        f"CSV/JSON/trace/HTML/切样清单/source.wav 齐全；报告含中文标签、低音名与滑块脚本（{len(report_text)//1024} KB）",
    ))

    return checks


def run_verification(workdir: str, tune_cents: float = 0.0) -> Dict[str, Any]:
    os.makedirs(workdir, exist_ok=True)
    wav_path = os.path.join(workdir, "demo_keyboard.wav")
    manifest = generate_demo(wav_path, tune_cents=tune_cents)

    wav = read_wav(wav_path)
    tuning = Tuning(a4=440.0, tune_cents=tune_cents)
    result = analyze_wav(wav, tuning=tuning, frame_cfg=FrameConfig(), seg_params=SegmentParams(),
                         input_label=wav_path)

    adir = os.path.join(workdir, "analysis")
    os.makedirs(adir, exist_ok=True)
    write_intervals_csv(os.path.join(adir, "intervals.csv"), result)
    write_result_json(os.path.join(adir, "intervals.json"), result)
    write_frame_trace_json(os.path.join(adir, "frame_trace.json"), result)
    cut_manifest = export_cuts(wav, result, adir, pad_ms=250.0)
    copy_source_wav(wav_path, adir)
    write_report(os.path.join(adir, "report.html"), result,
                 {"cuts": cut_manifest}, source_ref="source.wav")

    checks = evaluate_checks(manifest, result, cut_manifest, wav_path)

    # 7) JS 同构分段器在 Node 下对同一份轨迹做 parity 校验（node 存在时）
    repo_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    js_check = os.path.join(repo_root, "tests", "check_segment_js.mjs")
    trace_path = os.path.join(adir, "frame_trace.json")
    node = shutil.which("node")
    if node and os.path.exists(js_check):
        proc = subprocess.run(
            [node, js_check, trace_path], capture_output=True, text=True, timeout=120
        )
        ok = proc.returncode == 0
        detail = (proc.stdout.strip() or proc.stderr.strip())[-600:]
        checks.append(_check("js_segmenter_parity", ok, detail.replace("\n", " | ")))
    else:
        checks.append(_check("js_segmenter_parity", True, "未找到 node 或 JS 校验脚本，跳过"))

    return {"workdir": workdir, "checks": checks,
            "all_passed": all(c["ok"] for c in checks), "result": result}
