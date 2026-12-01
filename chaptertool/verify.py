"""生成「只改容器元数据」的成片副本并读回核对。

安全策略
--------
1. 永远不直接写目标路径：先在目标同目录的隐藏临时目录里生成暂存副本；
2. ffmpeg 仅用 ``-c copy``（不重编码，压缩码流逐包复制），章节来自 ffmeta；
3. 用 ffprobe 读回章节，逐条核对时间与**原始标题**（含特殊符号/emoji），
   并核对每条读回章节 ``end > start``（无零长章节）、章节起点落在真实帧上；
4. 核对源/副本的流参数与每个流的包大小序列（证明除容器章节外码流未变）；
5. 可选全片解码检查（``ffmpeg -xerror -f null -``）；
6. 全部通过后才 ``os.replace`` 原子发布到目标路径；任何失败都删除暂存目录，
   目标路径不会出现半成品，原片更不会被触碰。
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import tempfile
import time
from pathlib import Path
from typing import Any

from .errors import ChapterToolError, VerificationError
from .probe import find_binary, probe_packets, probe_streams, probe_video, run_ffmpeg

CHAPTER_TIME_TOL_SEC = 0.002   # 章节时间读回容差（µs 时间基 + 容器量化）
FRAME_LANDING_TOL_SEC = 0.005  # 章节起点与副本真实帧的最大偏差


def sha256_file(path: str | Path, *, buf_size: int = 1 << 20) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        while True:
            chunk = fh.read(buf_size)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def ffprobe_chapters(path: str | Path, ffprobe_bin: str) -> list[dict[str, Any]]:
    from .probe import _run_json
    data = _run_json([
        ffprobe_bin, "-v", "error", "-show_chapters", "-of", "json", str(path)
    ])
    return data.get("chapters", []) or []


def create_chaptered_copy(
    *,
    video: str | Path,
    ffmeta_path: str | Path,
    dest: str | Path,
    expected_chapters: list[dict[str, Any]],
    ffmpeg_bin: str | None = None,
    ffprobe_bin: str | None = None,
    decode_check: bool = True,
) -> dict[str, Any]:
    """生成并核对章节副本；成功返回核对报告，失败抛 VerificationError。"""
    video = Path(video)
    ffmeta_path = Path(ffmeta_path)
    dest = Path(dest)
    ffmpeg = ffmpeg_bin or find_binary("ffmpeg")
    ffprobe = ffprobe_bin or find_binary("ffprobe")
    dest.parent.mkdir(parents=True, exist_ok=True)

    stage_dir = Path(tempfile.mkdtemp(prefix=".chaptertool-stage-", dir=str(dest.parent)))
    stage_out = stage_dir / dest.name
    ffmpeg_log = stage_dir / "ffmpeg.log"
    try:
        cmd = [
            ffmpeg, "-y",
            "-i", str(video),
            "-i", str(ffmeta_path),
            "-map", "0",
            "-map_metadata", "0",
            "-map_chapters", "1",
            "-c", "copy",
            str(stage_out),
        ]
        try:
            proc = run_ffmpeg(cmd, timeout=7200)
            ffmpeg_log.write_text(proc.stderr or "", encoding="utf-8")
        except ChapterToolError as exc:
            ffmpeg_log.write_text(exc.message, encoding="utf-8")
            report = {"ok": False, "stage": str(stage_out), "errors": [f"ffmpeg 生成副本失败: {exc.message}"]}
            raise VerificationError("章节副本生成失败", report=report) from exc

        report = verify_copy(
            source_video=video,
            copy_video=stage_out,
            expected_chapters=expected_chapters,
            ffprobe_bin=ffprobe,
            ffmpeg_bin=ffmpeg,
            decode_check=decode_check,
        )
        report["stage"] = str(stage_out)
        report["ffmpeg_log"] = str(ffmpeg_log)
        if not report.get("ok"):
            raise VerificationError("章节副本读回核对未通过", report=report)

        # 全部核对通过：原子发布（同目录 rename，覆盖旧的同名副本）
        os.replace(stage_out, dest)
        report["dest"] = str(dest)
        try:
            report["dest_sha256"] = sha256_file(dest)
            report["dest_size"] = dest.stat().st_size
        except OSError:
            pass
        return report
    finally:
        # 无论成功失败都清理暂存目录；成功时 stage_out 已被 rename 走
        shutil.rmtree(stage_dir, ignore_errors=True)


def verify_copy(
    *,
    source_video: Path,
    copy_video: Path,
    expected_chapters: list[dict[str, Any]],
    ffprobe_bin: str,
    ffmpeg_bin: str,
    decode_check: bool,
) -> dict[str, Any]:
    """对暂存副本做全套读回核对，返回结构化报告（不抛异常）。"""
    errors: list[str] = []
    checks: dict[str, Any] = {}

    # ---- 1. 章节数量 / 时间 / 标题 / 非零长 -------------------------------
    try:
        readback = ffprobe_chapters(copy_video, ffprobe_bin)
    except ChapterToolError as exc:
        return {"ok": False, "errors": [f"ffprobe 读回章节失败: {exc.message}"], "checks": {}}

    title_checks: list[dict[str, Any]] = []
    time_checks: list[dict[str, Any]] = []
    frame_landing: list[dict[str, Any]] = []

    if len(readback) != len(expected_chapters):
        errors.append(f"章节数量不一致：导出 {len(expected_chapters)} 条，读回 {len(readback)} 条")

    copy_probe = None
    try:
        copy_probe = probe_video(copy_video, ffprobe_bin)
    except ChapterToolError as exc:
        errors.append(f"探测副本帧时间失败: {exc.message}")
    copy_frame_times = [f.rel for f in copy_probe.frames] if copy_probe else []

    for i, exp in enumerate(expected_chapters):
        exp_title = exp["title"]
        exp_start = float(exp["start_us"]) / 1_000_000.0
        exp_end = float(exp["end_us"]) / 1_000_000.0
        item: dict[str, Any] = {"index": i, "expected_title": exp_title,
                                 "expected_start_sec": exp_start, "expected_end_sec": exp_end}
        if i >= len(readback):
            item["match"] = False
            errors.append(f"缺少第 {i + 1} 条章节《{exp_title}》")
            title_checks.append(item)
            continue
        got = readback[i]
        got_title = (got.get("tags") or {}).get("title", "")
        got_start = _safe_float(got.get("start_time"))
        got_end = _safe_float(got.get("end_time"))
        title_ok = got_title == exp_title
        start_ok = got_start is not None and abs(got_start - exp_start) <= CHAPTER_TIME_TOL_SEC
        end_ok = got_end is not None and abs(got_end - exp_end) <= max(CHAPTER_TIME_TOL_SEC, 0.01)
        positive = got_start is not None and got_end is not None and got_end > got_start
        item.update({
            "readback_title": got_title,
            "readback_start_sec": got_start,
            "readback_end_sec": got_end,
            "title_exact": title_ok,
            "start_within_tol": start_ok,
            "end_within_tol": end_ok,
            "positive_length": positive,
        })
        title_checks.append(item)
        time_checks.append({
            "index": i, "title": exp_title,
            "expected_start": exp_start, "readback_start": got_start,
            "delta_sec": None if got_start is None else round(got_start - exp_start, 6),
        })
        if not title_ok:
            errors.append(f"第 {i + 1} 条标题不一致：期望 {exp_title!r}，读回 {got_title!r}")
        if not start_ok:
            errors.append(f"第 {i + 1} 条章节起点偏差超容差：期望 {exp_start:.6f}，读回 {got_start}")
        if not positive:
            errors.append(f"第 {i + 1} 条章节《{exp_title}》读回为零长/负长 "
                          f"(start={got_start}, end={got_end})")

        # 章节起点必须落在副本的真实可见帧上
        if copy_frame_times and got_start is not None:
            from .mapping import snap_to_frame
            snap = snap_to_frame(copy_frame_times, got_start)
            landing = abs(snap["delta_sec"])
            frame_landing.append({
                "index": i, "title": exp_title,
                "chapter_start": got_start,
                "nearest_frame_index": snap["frame_index"],
                "nearest_frame_time": snap["frame_time"],
                "landing_delta_sec": round(snap["delta_sec"], 6),
                "within_tol": landing <= FRAME_LANDING_TOL_SEC,
            })
            if landing > FRAME_LANDING_TOL_SEC:
                errors.append(f"第 {i + 1} 条章节起点未落到真实帧：偏差 {landing:.6f}s")

    checks["chapters"] = {
        "expected_count": len(expected_chapters),
        "readback_count": len(readback),
        "title_checks": title_checks,
        "time_checks": time_checks,
        "frame_landing": frame_landing,
        "all_titles_exact": all(t.get("title_exact") for t in title_checks) if title_checks else False,
        "all_positive": all(t.get("positive_length") for t in title_checks) if title_checks else False,
    }

    # ---- 2. 流参数与包大小序列（码流复制证据） ----------------------------
    streams_ok, stream_detail = _compare_streams(source_video, copy_video, ffprobe_bin)
    checks["streams"] = stream_detail
    if not streams_ok:
        errors.append("源片与副本的流/包核对不一致（详见 checks.streams）")

    # ---- 3. 全片解码检查 ---------------------------------------------------
    decode_info: dict[str, Any] = {"ran": False, "ok": True}
    if decode_check:
        try:
            proc = run_ffmpeg([
                ffmpeg_bin, "-v", "error", "-xerror", "-i", str(copy_video),
                "-f", "null", "-",
            ], timeout=7200)
            stderr = proc.stderr or ""
            # VFR 时间戳可能让 null muxer 打印 non-monotonic dts 提示；
            # 这不是解码错误（-xerror 下真正的解码错误会让进程非零退出）。
            benign_lines = [
                ln for ln in stderr.splitlines()
                if "non monotonically increasing dts" in ln
                or "non-monotonically increasing" in ln
            ]
            hard_lines = [
                ln for ln in stderr.splitlines()
                if ln and ln not in benign_lines
            ]
            decode_info = {
                "ran": True, "ok": not hard_lines,
                "returncode": proc.returncode,
                "timestamp_warning_count": len(benign_lines),
                "stderr_tail": stderr[-2000:],
            }
            if hard_lines:
                errors.append("副本全片解码出现错误输出: " + hard_lines[-1])
        except ChapterToolError as exc:
            decode_info = {"ran": True, "ok": False, "error": exc.message[-1500:]}
            errors.append(f"副本全片解码失败: {exc.message[-300:]}")
    checks["decode"] = decode_info

    return {
        "ok": not errors,
        "errors": errors,
        "checks": checks,
        "verified_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
    }


def _safe_float(value: Any) -> float | None:
    if value in (None, "N/A"):
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _compare_streams(source: Path, copy: Path, ffprobe_bin: str) -> tuple[bool, dict[str, Any]]:
    """比较源/副本的流参数与每流包大小序列。

    ffmpeg 9 把章节写成额外的 text/data 章节轨（以及容器章节原子），
    因此副本允许比源多一个 codec_type=data 的章节轨；源里的每一条流都必须
    按相同索引/类型/参数存在，且包大小序列完全一致（-c copy 证据）。
    """
    try:
        src_streams = probe_streams(source, ffprobe_bin)
        dst_streams = probe_streams(copy, ffprobe_bin)
        src_packets = {p.stream_index: p for p in probe_packets(source, ffprobe_bin)}
        dst_packets = {p.stream_index: p for p in probe_packets(copy, ffprobe_bin)}
    except ChapterToolError as exc:
        return False, {"error": str(exc)}

    detail: dict[str, Any] = {"source_streams": src_streams, "copy_streams": dst_streams,
                              "per_stream": [], "added_streams": []}
    ok = True
    for s in src_streams:
        idx = int(s["index"])
        d = next((x for x in dst_streams if int(x["index"]) == idx), None)
        row: dict[str, Any] = {"source_index": idx, "codec_type": s.get("codec_type"),
                               "codec_name": s.get("codec_name")}
        if d is None:
            row["match"] = False
            row["problem"] = "副本缺少该流"
            ok = False
            detail["per_stream"].append(row)
            continue
        param_keys = ("codec_type", "codec_name", "width", "height", "pix_fmt",
                     "sample_rate", "channels")
        mismatches = {k: {"source": s.get(k), "copy": d.get(k)}
                      for k in param_keys if s.get(k) != d.get(k)}
        row["params_match"] = not mismatches
        row["param_mismatches"] = mismatches
        sp = src_packets.get(idx)
        dp = dst_packets.get(idx)
        if sp is None or dp is None:
            row["packets_match"] = False
            row["problem"] = "缺少包统计"
            ok = False
        else:
            row["source_packet_count"] = sp.count
            row["copy_packet_count"] = dp.count
            row["packet_sizes_identical"] = sp.sizes == dp.sizes
            if sp.sizes != dp.sizes:
                ok = False
                row["problem"] = "包大小序列不一致（不是纯流复制）"
        if mismatches:
            ok = False
        row["match"] = row.get("params_match", False) and row.get("packet_sizes_identical", False)
        detail["per_stream"].append(row)

    src_indices = {int(s["index"]) for s in src_streams}
    for d in dst_streams:
        if int(d["index"]) not in src_indices:
            detail["added_streams"].append(d)
    # 新增流只允许是章节数据轨
    for added in detail["added_streams"]:
        if added.get("codec_type") not in ("data", "subtitle"):
            ok = False
            detail.setdefault("unexpected_added_stream", []).append(added)
    detail["all_original_streams_preserved"] = ok
    return ok, detail
