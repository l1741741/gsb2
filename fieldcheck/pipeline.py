"""区间处理编排：ffmpeg 取样 → 运动分析 → 预览产物 → manifest/analysis 落盘。"""

from __future__ import annotations

import os
from datetime import datetime
from typing import Any, Callable

from . import __version__, TOOL_NAME
from .ffmpeg_io import (
    FFmpegError, FieldPairReader, open_raw_stream,
)
from .html_report import write_candidate_gallery, write_compare, write_json
from .intervals import (
    IntervalSpec, ResolvedInterval, resolve_interval,
    ST_OK, ST_TRUNCATED, ST_EMPTY, ST_OUT_OF_RANGE, ST_INVALID,
)
from .metrics import Thresholds, analyze_pairs
from .pngfont import draw_label_bar, rgb_png_bytes, trace_lines, write_rgb_png
from .probe import VideoInfo, constant_rate_warning

LogFn = Callable[..., None]


def stem_for(path: str) -> str:
    stem = os.path.splitext(os.path.basename(path))[0]
    out = "".join(c if c.isalnum() or c in "._-" else "_" for c in stem)
    return out or "video"


def output_root(out_dir: str, info: VideoInfo) -> str:
    return os.path.join(out_dir, stem_for(info.path))


def interval_dir(out_dir: str, info: VideoInfo, spec: IntervalSpec) -> str:
    return os.path.join(output_root(out_dir, info), "intervals", spec.id)


def _now() -> str:
    return datetime.now().isoformat(timespec="seconds")


def _pts_verification(top_stream, frames: int, fps: float, i0: int | None) -> dict[str, Any]:
    pts_all = top_stream.pts_times()
    pts = pts_all[:frames]  # 提前截断时日志里可能含 ffmpeg 已多解码的帧，只核对已用帧
    info: dict[str, Any] = {"showinfo_pts_count_total": len(pts_all),
                            "pts_used": len(pts),
                            "first_pts_time": pts[0] if pts else None,
                            "last_pts_time": pts[-1] if pts else None}
    if len(pts) == frames and fps > 0 and i0 is not None:
        derived = [int(round(p * fps)) for p in pts]
        expected = list(range(i0, i0 + frames))
        info["pts_derived_first_frame"] = derived[0] if derived else None
        info["pts_derived_last_frame"] = derived[-1] if derived else None
        info["frame_mapping_matches_arithmetic"] = derived == expected
    else:
        info["frame_mapping_matches_arithmetic"] = None
    return info


def process_interval(info: VideoInfo, spec: IntervalSpec, out_dir: str,
                     *, want_previews: bool = False,
                     preview_width: int = 480,
                     thresholds: Thresholds | None = None,
                     log: LogFn = print) -> dict[str, Any]:
    """处理一个区间。want_previews=True 时额外生成逐场 PNG 与 HTML 对照页。"""
    th = thresholds or Thresholds()
    idir = interval_dir(out_dir, info, spec)
    os.makedirs(idir, exist_ok=True)
    resolved = resolve_interval(spec, info)

    manifest: dict[str, Any] = {
        "tool": TOOL_NAME,
        "version": __version__,
        "generated_at": _now(),
        "file": {
            "path": info.path,
            "basename": os.path.basename(info.path),
            "size_bytes": _safe_size(info.path),
            "probe": info.to_dict(),
        },
        "interval": resolved.to_dict(),
        "rate_warning": constant_rate_warning(info),
        "analysis_params": {"thresholds": th.to_dict()},
        "artifacts": {},
    }

    if not resolved.usable:
        write_json(os.path.join(idir, "manifest.json"), manifest)
        log(f"[{spec.id}] 跳过取样：{resolved.status} — {resolved.reason}")
        return {"id": spec.id, "dir": idir, "resolved": resolved.to_dict(),
                "analysis": None, "actual_frames": 0, "manifest": manifest}

    assert resolved.i0 is not None and resolved.i1 is not None
    i0, i1 = resolved.i0, resolved.i1
    fps = info.fps
    start_sec = resolved.start_eff or spec.start_req
    logs_dir = os.path.join(idir, "logs")
    aw = min(th.analyze_width, info.width)
    ah = max(8, round(aw * info.height / (2 * info.width)))

    metric_reader = FieldPairReader.open(
        info.path, start_sec, aw, ah, "gray", logs_dir, with_showinfo=True)
    rgb_reader: FieldPairReader | None = None
    full_stream = None
    pw = ph = 0
    src_dir = cand_t_dir = cand_b_dir = None
    if want_previews:
        pw = max(64, min(preview_width, info.width))
        ph = max(8, round(pw * info.height / info.width))
        rgb_reader = FieldPairReader.open(
            info.path, start_sec, pw, ph, "rgb24", logs_dir, with_showinfo=False)
        vf_full = f"scale={pw}:{ph}:flags=bilinear,format=rgb24"
        full_stream = open_raw_stream(
            info.path, start_sec, vf_full, pw, ph, "rgb24",
            log_dir=logs_dir, log_name="full_source", with_showinfo=False)
        src_dir = os.path.join(idir, "source_frames")
        cand_t_dir = os.path.join(idir, "candidate_tff", "frames")
        cand_b_dir = os.path.join(idir, "candidate_bff", "frames")
        for d in (src_dir, cand_t_dir, cand_b_dir):
            os.makedirs(d, exist_ok=True)

    preview_stats = {"source_png": 0, "field_png_writes": 0}
    stream_state = {"eof": False}
    max_frames = resolved.n_expected

    def pair_generator():
        k = 0
        while k < max_frames:  # 严格按区间终点截断，不把区间之后的帧取进来
            mp = metric_reader.read_pair()
            if mp is None:
                stream_state["eof"] = True
                break
            top_gray, bot_gray = mp
            gi = i0 + k
            t_sec = gi / fps if fps > 0 else None
            if want_previews:
                assert rgb_reader is not None and full_stream is not None
                rp = rgb_reader.read_pair()
                fp = full_stream.read_frame()
                if rp is None or fp is None:
                    raise FFmpegError(
                        f"预览流在源帧 #{gi} 附近提前结束（metric 有帧而 RGB 流无帧）")
                top_rgb, bot_rgb = rp

                src_buf = bytearray(fp)
                draw_label_bar(src_buf, pw, ph,
                               trace_lines(src_index=gi, time_sec=t_sec))
                write_rgb_png(os.path.join(src_dir, f"src_{gi:06d}.png"),
                              pw, ph, src_buf)
                preview_stats["source_png"] += 1

                for parity, rgb_frame, t_pos, b_pos in (
                    ("top", top_rgb, 2 * k, 2 * k + 1),
                    ("bottom", bot_rgb, 2 * k + 1, 2 * k),
                ):
                    buf = bytearray(rgb_frame)
                    draw_label_bar(
                        buf, pw, ph,
                        trace_lines(interval_id=spec.id, src_index=gi,
                                    parity=parity.upper(), time_sec=t_sec))
                    png_bytes = rgb_png_bytes(pw, ph, buf)
                    with open(os.path.join(cand_t_dir,
                                           f"{t_pos:05d}_src{gi:06d}_{parity}.png"),
                              "wb") as fh:
                        fh.write(png_bytes)
                    with open(os.path.join(cand_b_dir,
                                           f"{b_pos:05d}_src{gi:06d}_{parity}.png"),
                              "wb") as fh:
                        fh.write(png_bytes)
                    preview_stats["field_png_writes"] += 2
            yield gi, top_gray, bot_gray
            k += 1

    try:
        analysis = analyze_pairs(pair_generator(), aw, ah, fps, th)
    finally:
        # 取满区间帧数后上游 ffmpeg 仍有剩余帧：温和终止；读到 EOF 则正常回收并查 rc
        early_stop = not stream_state["eof"]
        if early_stop:
            metric_reader.terminate()
            if rgb_reader is not None:
                rgb_reader.terminate()
            if full_stream is not None:
                full_stream.terminate()
        else:
            rc_t, rc_b, err_t, err_b = metric_reader.close()
            if rgb_reader is not None:
                rgb_reader.close()
            if full_stream is not None:
                rc_f, err_f = full_stream.close()
                if rc_f != 0:
                    raise FFmpegError(f"完整源帧解码失败 (rc={rc_f}):\n{err_f}")
            if rc_t != 0 or rc_b != 0:
                raise FFmpegError(
                    f"场流解码失败 top rc={rc_t} / bottom rc={rc_b}:\n"
                    f"{err_t[-800:]}\n{err_b[-800:]}")

    frames_n = analysis["frames_decoded"]
    pts_info = _pts_verification(metric_reader.top, frames_n, fps, i0)
    if frames_n != resolved.n_expected:
        resolved.warnings.append(
            f"请求换算预期 {resolved.n_expected} 帧，实际解码 {frames_n} 帧"
            "（可能因片尾/关键帧边界；报告以实际帧数为准）")

    manifest["extraction"] = {
        "seek_start_sec": start_sec,
        "expected_frame_range": [i0, i1],
        "actual_frames_decoded": frames_n,
        "pts_verification": pts_info,
        "preview_stats": preview_stats,
        "note": "源帧号按固定帧率 r_frame_rate 换算，并用 -copyts+showinfo 绝对时间戳交叉核对",
    }
    manifest["analysis_size"] = [aw, ah]
    manifest["preview_size"] = [pw, ph] if want_previews else None

    write_json(os.path.join(idir, "analysis.json"), analysis)
    manifest["artifacts"]["analysis_json"] = "analysis.json"

    result: dict[str, Any] = {
        "id": spec.id,
        "dir": idir,
        "resolved": resolved.to_dict(),
        "analysis": analysis,
        "actual_frames": frames_n,
        "manifest": manifest,
    }

    if want_previews:
        _write_preview_pages(info, spec, idir, analysis, pw, ph)
        manifest["artifacts"].update({
            "compare_html": "compare.html",
            "candidate_tff_html": "candidate_tff/index.html",
            "candidate_bff_html": "candidate_bff/index.html",
        })
    write_json(os.path.join(idir, "manifest.json"), manifest)

    an = analysis
    log(f"[{spec.id}] {an['category_label_zh']}（实际 {frames_n} 帧，"
        f"源帧 #{analysis['frame_indices'][0] if analysis['frame_indices'] else '?'}"
        f"–#{analysis['frame_indices'][-1] if analysis['frame_indices'] else '?'}）")
    return result


def _write_preview_pages(info: VideoInfo, spec: IntervalSpec, idir: str,
                         analysis: dict[str, Any], pw: int, ph: int) -> None:
    series = analysis["series"]
    gi_list = analysis["frame_indices"]
    n = len(gi_list)
    fps = info.fps

    entries_tff: list[dict[str, Any]] = []
    entries_bff: list[dict[str, Any]] = []
    moments: list[dict[str, Any]] = []
    mad_values: list[float] = []

    for k in range(n):
        gi = gi_list[k]
        t = gi / fps if fps > 0 else 0.0
        # 两个候选在第 j=2k / 2k+1 时刻放置的场
        tff_top_j0 = 2 * k
        tff_bot_j1 = 2 * k + 1
        bff_bot_j0 = 2 * k
        bff_top_j1 = 2 * k + 1

        for j, parity_tff, parity_bff in (
            (2 * k, "top", "bottom"),
            (2 * k + 1, "bottom", "top"),
        ):
            tff_img_rel_compare = f"candidate_tff/frames/{j:05d}_src{gi:06d}_{parity_tff}.png"
            bff_img_rel_compare = f"candidate_bff/frames/{j:05d}_src{gi:06d}_{parity_bff}.png"
            tff_mad_in = None
            bff_mad_in = None
            tff_dx = None
            bff_dx = None
            if j == 2 * k:  # 偶数步：该源帧的第一时刻
                if k == 0:
                    tff_mad_in, bff_mad_in = None, None
                else:
                    ck = k - 1
                    tff_mad_in = series["c_mad"][ck]      # B[k-1] -> T[k]
                    tff_dx = series["c_dx"][ck]
                    bff_mad_in = series["d_mad"][ck]      # T[k-1] -> B[k]
                    bff_dx = series["d_dx"][ck]
                # j=2k 时 tff 放 top(T_k)，bff 放 bottom(B_k)；进入该时刻的
                # 候选内上一步分别是 C[k-1] / D[k-1]
            else:  # 奇数步 j=2k+1：同帧 A 对（方向相反）
                tff_mad_in = series["a_mad"][k]           # T_k -> B_k
                tff_dx = series["a_dx"][k]
                bff_mad_in = series["a_mad"][k]           # B_k -> T_k（MAD 相同）
                adx = series["a_dx"][k]
                bff_dx = (-adx if isinstance(adx, (int, float)) else None)
            if tff_mad_in is not None:
                mad_values.append(tff_mad_in)
            if bff_mad_in is not None:
                mad_values.append(bff_mad_in)
            moments.append({
                "j": j, "k": k, "gi": gi, "t": round(t, 4),
                "source": f"source_frames/src_{gi:06d}.png",
                "tff": {"pos": j, "parity": parity_tff, "img": tff_img_rel_compare,
                        "mad_in": tff_mad_in, "dx": tff_dx},
                "bff": {"pos": j, "parity": parity_bff, "img": bff_img_rel_compare,
                        "mad_in": bff_mad_in, "dx": bff_dx},
            })

        entries_tff.append({
            "pos": tff_top_j0, "gi": gi, "parity": "top", "time": t,
            "img": f"frames/{tff_top_j0:05d}_src{gi:06d}_top.png"})
        entries_tff.append({
            "pos": tff_bot_j1, "gi": gi, "parity": "bottom", "time": t,
            "img": f"frames/{tff_bot_j1:05d}_src{gi:06d}_bottom.png"})
        entries_bff.append({
            "pos": bff_bot_j0, "gi": gi, "parity": "bottom", "time": t,
            "img": f"frames/{bff_bot_j0:05d}_src{gi:06d}_bottom.png"})
        entries_bff.append({
            "pos": bff_top_j1, "gi": gi, "parity": "top", "time": t,
            "img": f"frames/{bff_top_j1:05d}_src{gi:06d}_top.png"})

    payload = {
        "file_name": os.path.basename(info.path),
        "interval_id": spec.id,
        "interval_spec": spec.text,
        "analysis": analysis,
        "mad_max": max(6.0, max(mad_values) * 1.1 if mad_values else 6.0),
        "moments": moments,
    }
    write_compare(os.path.join(idir, "compare.html"), payload)
    write_candidate_gallery(
        os.path.join(idir, "candidate_tff", "index.html"),
        candidate="tff", file_name=os.path.basename(info.path),
        interval_id=spec.id, interval_spec=spec.text,
        analysis=analysis, entries=entries_tff)
    write_candidate_gallery(
        os.path.join(idir, "candidate_bff", "index.html"),
        candidate="bff", file_name=os.path.basename(info.path),
        interval_id=spec.id, interval_spec=spec.text,
        analysis=analysis, entries=entries_bff)


def _safe_size(path: str) -> int | None:
    try:
        return os.path.getsize(path)
    except OSError:
        return None
