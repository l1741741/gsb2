"""导出:单圈循环 WAV 与连续三圈试听 WAV。

试听 = 成品单圈逐次拼放三遍,因此试听中的每个接点与实际循环文件的接点
逐次一致。保持源文件采样率、声道数与位深;不修改源文件。
"""

from __future__ import annotations

import os

from .engine import build_loop, verify_junction
from .wavio import WavData, write_wav


def export_loop(src: WavData, head: int, tail: int, overlap: int, curve: str,
                out_dir: str, stem: str) -> dict:
    """导出单圈与三圈试听,返回可从候选回溯到源区间的报告字典。"""

    loop_chs = build_loop(src, head, tail, overlap, curve)
    verify_junction(loop_chs, src, head, tail)

    os.makedirs(out_dir, exist_ok=True)
    loop_path = os.path.join(out_dir, f"{stem}.loop.wav")
    preview_path = os.path.join(out_dir, f"{stem}.preview3x.wav")

    clipped_loop = write_wav(loop_path, loop_chs, src.framerate, src.sampwidth)
    preview_chs = [c + c + c for c in loop_chs]
    clipped_preview = write_wav(preview_path, preview_chs, src.framerate, src.sampwidth)

    L = tail - head
    return {
        "loop_path": os.path.abspath(loop_path),
        "preview_path": os.path.abspath(preview_path),
        "source_path": src.path,
        "framerate": src.framerate,
        "channels": src.nchannels,
        "sampwidth_bytes": src.sampwidth,
        "source_span": {
            "head_frame": head,
            "tail_frame": tail,
            "start_sec": head / src.framerate,
            "end_sec": tail / src.framerate,
            "note": "源采样区间 [head, tail),半开区间",
        },
        "overlap_frames": overlap,
        "overlap_sec": overlap / src.framerate,
        "loop_frames": L,
        "loop_duration_sec": L / src.framerate,
        "preview_loops": 3,
        "preview_frames": L * 3,
        "preview_duration_sec": L * 3 / src.framerate,
        "clipped_samples_loop": clipped_loop,
        "clipped_samples_preview": clipped_preview,
        "curve": curve,
    }
