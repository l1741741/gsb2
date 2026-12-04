"""人工选定场序后导出逐行（逐场）检查片。

时间轴语义：源段含 N 个固定帧率源帧（时长 N/fps）；每个源帧的两个场按选定
顺序排成两个完整画面，输出帧率为 2*fps、共 2N 帧，因此输出时长仍是 N/fps——
“时间轴保持源段长度，每个源帧保留两个先后可见的时刻”。
"""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
from typing import Any, Callable

from . import __version__, TOOL_NAME
from .ffmpeg_io import (
    FFmpegError, open_field_stream, start_video_encoder,
)
from .intervals import IntervalSpec, resolve_interval
from .pngfont import draw_label_bar, trace_lines
from .probe import VideoInfo, probe_video
from .pipeline import interval_dir

LogFn = Callable[..., None]

ORDER_MEANING = {
    "tff": "TFF：每个源帧先显示顶场（top/偶数行，较早拍摄），再显示底场（bottom/奇数行）；"
           "输出序列 T0,B0,T1,B1,...",
    "bff": "BFF：每个源帧先显示底场（bottom/奇数行，较早拍摄），再显示顶场（top/偶数行）；"
           "输出序列 B0,T0,B1,T1,...",
}


def _sha256(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def export_clip(info: VideoInfo, spec: IntervalSpec, order: str,
               out_dir: str, *, out_path: str | None = None,
               crf: int = 18, pix_fmt: str = "yuv420p",
               burn_labels: bool = True, log: LogFn = print) -> dict[str, Any]:
    if order not in ORDER_MEANING:
        raise ValueError(f"order 必须是 tff 或 bff，收到 {order!r}")

    resolved = resolve_interval(spec, info)
    idir = interval_dir(out_dir, info, spec)
    os.makedirs(os.path.join(idir, "exports"), exist_ok=True)
    if out_path is None:
        out_path = os.path.join(idir, "exports", f"{spec.id}__{order}.mp4")
    out_path = os.path.abspath(out_path)
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    sidecar_path = out_path + ".fieldcheck.json"

    if not resolved.usable:
        record = {
            "tool": TOOL_NAME, "version": __version__, "exported": False,
            "input_file": info.path, "interval": resolved.to_dict(),
            "order": order, "error": resolved.reason,
        }
        with open(sidecar_path, "w", encoding="utf-8") as fh:
            json.dump(record, fh, ensure_ascii=False, indent=2)
        raise FFmpegError(f"区间 {spec.id} 状态为 {resolved.status}，无法导出：{resolved.reason}")

    assert resolved.i0 is not None
    i0 = resolved.i0
    fps = info.fps
    out_fps = fps * 2.0
    w, h = info.width, info.height
    start_sec = resolved.start_eff or spec.start_req
    logs_dir = os.path.join(idir, "logs")

    log(f"[{spec.id}] 解码两场（{w}x{h}，场拉伸为完整帧）并按 {order.upper()} 排序…")
    top = open_field_stream(info.path, start_sec, "top", w, h, "rgb24",
                            logs_dir, with_showinfo=False)
    bottom = open_field_stream(info.path, start_sec, "bottom", w, h, "rgb24",
                               logs_dir, with_showinfo=False)
    encoder = start_video_encoder(out_path, w, h, out_fps, crf=crf, pix_fmt=pix_fmt)

    source_frames = 0
    output_frames = 0
    max_source = resolved.n_expected
    decoder_eof = False
    decoders_reaped = False
    enc_rc = -1
    enc_err = ""
    rc_t = rc_b = 0
    err_t = err_b = ""
    try:
        k = 0
        while source_frames < max_source:  # 严格只导出请求区间对应的源帧
            tbuf = top.read_frame()
            bbuf = bottom.read_frame()
            if tbuf is None and bbuf is None:
                decoder_eof = True
                break
            if tbuf is None or bbuf is None:
                raise FFmpegError(f"两场流帧数不一致，在源帧 #{i0 + k} 附近结束")
            gi = i0 + k
            t_sec = gi / fps if fps > 0 else 0.0
            sequence = (("top", tbuf), ("bottom", bbuf)) if order == "tff" \
                else (("bottom", bbuf), ("top", tbuf))
            for parity, frame in sequence:
                if burn_labels:
                    buf = bytearray(frame)
                    draw_label_bar(
                        buf, w, h,
                        trace_lines(tool="FIELDCHECK EXPORT", interval_id=spec.id,
                                    order=order, step=output_frames,
                                    src_index=gi, parity=parity.upper(),
                                    time_sec=t_sec))
                    payload = bytes(buf)
                else:
                    payload = frame
                assert encoder.stdin is not None
                encoder.stdin.write(payload)
                output_frames += 1
            source_frames += 1
            k += 1
            if k % 50 == 0:
                log(f"  已处理 {k} 个源帧 / {output_frames} 个场时刻…")
        assert encoder.stdin is not None
        encoder.stdin.close()
        enc_rc = encoder.wait()
        enc_err = encoder.stderr.read().decode("utf-8", errors="replace") if encoder.stderr else ""
    except BrokenPipeError as exc:
        try:
            encoder.kill()
        except OSError:
            pass
        top.terminate()
        bottom.terminate()
        decoders_reaped = True
        raise FFmpegError(f"编码器管道断裂：{exc}") from exc
    finally:
        if not decoders_reaped:
            if decoder_eof or source_frames < max_source:
                # 读到片尾 EOF（或区间比预期短）：正常回收并检查返回码
                rc_t, err_t = top.close()
                rc_b, err_b = bottom.close()
            else:
                # 取满区间帧数即停止，上游还有剩余内容：温和终止
                top.terminate()
                bottom.terminate()
            decoders_reaped = True

    if enc_rc != 0:
        raise FFmpegError(f"ffmpeg 编码失败 (rc={enc_rc}):\n{enc_err[-3000:]}")
    if rc_t != 0 or rc_b != 0:
        raise FFmpegError(
            f"场解码失败 top rc={rc_t} {err_t[-500:]} | bottom rc={rc_b} {err_b[-500:]}")
    if source_frames == 0:
        raise FFmpegError("没有解码到任何源帧，未生成检查片")
    if source_frames < max_source:
        resolved.warnings.append(
            f"区间预期 {max_source} 帧，实际仅导出 {source_frames} 帧（接近片尾或解码提前结束）")

    # 用 ffprobe 回读成片，核对时长/帧数
    out_info = None
    probe_warning = None
    try:
        out_info = probe_video(out_path).to_dict()
    except Exception as exc:  # noqa: BLE001 - 回读失败不影响产物，但要记录
        probe_warning = f"导出后 ffprobe 回读失败: {exc}"

    size = os.path.getsize(out_path)
    record: dict[str, Any] = {
        "tool": TOOL_NAME,
        "version": __version__,
        "exported": True,
        "exported_at": __now(),
        "input_file": os.path.abspath(info.path),
        "output_file": os.path.abspath(out_path),
        "output_sha256": _sha256(out_path),
        "output_size_bytes": size,
        "interval": resolved.to_dict(),
        "order": order,
        "order_meaning": ORDER_MEANING[order],
        "timeline": {
            "source_fps": fps,
            "output_fps": out_fps,
            "source_segment_duration_sec": round(source_frames / fps, 6) if fps else None,
            "output_duration_sec": round(output_frames / out_fps, 6) if out_fps else None,
            "source_frames_used": source_frames,
            "output_field_frames": output_frames,
            "moments_per_source_frame": 2,
            "timeline_length_preserved": abs(
                source_frames / fps - output_frames / out_fps) < 1e-6 if fps else None,
        },
        "encoding": {
            "command_pipeline": "python raw rgb24 fields -> ffmpeg libx264",
            "codec": "libx264", "crf": crf, "pix_fmt": pix_fmt,
            "video_only": True, "audio": False,
            "field_geometry": "每个场从 WxH/2 最近邻拉伸到 WxH（不做插值去隔行）",
            "burned_trace_labels": burn_labels,
        },
        "post_probe": out_info,
        "warnings": resolved.warnings + ([probe_warning] if probe_warning else []),
    }
    with open(sidecar_path, "w", encoding="utf-8") as fh:
        json.dump(record, fh, ensure_ascii=False, indent=2)
    log(f"导出完成：{out_path}")
    log(f"  源帧 {source_frames} → 逐场帧 {output_frames}（{out_fps:g} fps），"
        f"时长 {record['timeline']['output_duration_sec']:.3f}s；侧车记录：{sidecar_path}")
    return record


def __now() -> str:
    from datetime import datetime
    return datetime.now().isoformat(timespec="seconds")
