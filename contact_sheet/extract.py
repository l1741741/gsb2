"""用本机 ffmpeg 按帧序号精确抽取源帧。

策略: 对所有需要的**唯一**源帧序号做一次 (或分块) ``select=eq(n,N)+...``
过滤, 一次解码扫描输出全部目标帧, 输出 PNG 序列按序号升序排列, 再把
``wanted[k]`` 与第 k 个输出文件一一对应。这里的 ``n`` 是过滤器看到的
帧序号, 与 :mod:`contact_sheet.ffprobe` 按 PTS 排序得到的帧序号一致
(端到端测试以母版像素逐帧比对验证, 含 H.264 B 帧与 VFR)。

只抽取映射成功的帧; 缺失时刻不会产生任何文件, 也不会用 seek 就近取帧。
"""

from __future__ import annotations

import os
import shutil
from pathlib import Path
from typing import Dict, List, Optional, Sequence

from .ffprobe import ToolError, find_tool, run_command

# 每个 ffmpeg 调用最多列多少个 eq(n,N), 控制过滤器表达式长度
_CHUNK = 128


def build_select_filter(indices: Sequence[int]) -> str:
    # 逗号在 filtergraph 语法里是过滤器分隔符, 必须用反斜杠转义;
    # 作为单个 argv 传给 subprocess (不经过 shell)。
    terms = "+".join(f"eq(n\\,{int(n)})" for n in indices)
    return f"select={terms}"


def _link_or_copy(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    if dst.exists() or dst.is_symlink():
        dst.unlink()
    try:
        os.link(src, dst)
    except OSError:
        shutil.copyfile(src, dst)


def extract_unique_frames(source: str,
                          frame_indices: Sequence[int],
                          work_dir: Path,
                          ffmpeg_bin: Optional[str] = None,
                          timeout: float = 1800.0,
                          log=print) -> Dict[int, Path]:
    """抽取唯一帧, 返回 ``帧序号 -> by_source/frame_{idx:06d}.png`` 路径。

    中间序列放在 ``work_dir/_seq``; 成功后把每个目标帧硬链/复制到
    ``work_dir/by_source/frame_{idx:06d}.png``。
    """
    ffmpeg = ffmpeg_bin or find_tool("ffmpeg", "FFMPEG")
    wanted = sorted(set(int(i) for i in frame_indices))
    if not wanted:
        return {}
    seq_dir = work_dir / "_seq"
    by_source = work_dir / "by_source"
    seq_dir.mkdir(parents=True, exist_ok=True)
    by_source.mkdir(parents=True, exist_ok=True)

    result: Dict[int, Path] = {}
    chunks = [wanted[i:i + _CHUNK] for i in range(0, len(wanted), _CHUNK)]
    for ci, chunk in enumerate(chunks, start=1):
        if len(chunks) > 1:
            log(f"  抽取批次 {ci}/{len(chunks)}: {len(chunk)} 帧")
        # 清空本批旧序列
        for old in seq_dir.glob(f"batch{ci:02d}_*.png"):
            old.unlink()
        pattern = str(seq_dir / f"batch{ci:02d}_%05d.png")
        cmd = [
            ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
            "-i", source,
            "-map", "0:v:0",
            "-vf", build_select_filter(chunk),
            "-fps_mode", "passthrough",
            "-pix_fmt", "rgb24",
            "-start_number", "1",
            pattern,
        ]
        proc = run_command(cmd, timeout=timeout, check=False)
        if proc.returncode != 0:
            tail = (proc.stderr or "").strip()[-1500:]
            raise ToolError(f"ffmpeg 抽帧失败 (批次 {ci}):\n{tail}")
        files = sorted(seq_dir.glob(f"batch{ci:02d}_*.png"))
        if len(files) != len(chunk):
            raise ToolError(
                f"抽帧数量不符: 请求 {len(chunk)} 帧 {chunk[:5]}... , "
                f"实际输出 {len(files)} 个文件; 请检查源片帧表与解码器顺序")
        for idx, seq_file in zip(chunk, files):
            target = by_source / f"frame_{idx:06d}.png"
            _link_or_copy(seq_file, target)
            result[idx] = target
    # 序列文件已硬链/复制到 by_source, 清理暂存目录 (硬链不丢数据)。
    shutil.rmtree(seq_dir, ignore_errors=True)
    return result


def place_slot_frames(slots, out_dir: Path) -> None:
    """为每个映射成功的格子在 ``frames/slot_{slot:04d}.png`` 放单帧文件。"""
    frames_dir = out_dir / "frames"
    frames_dir.mkdir(parents=True, exist_ok=True)
    for sm in slots:
        if sm.status != "ok" or sm.frame_index is None:
            continue
        src = out_dir / "by_source" / f"frame_{sm.frame_index:06d}.png"
        if not src.is_file():
            raise ToolError(f"缺少已抽取的源帧文件: {src}")
        dst = frames_dir / f"slot_{sm.slot:04d}.png"
        _link_or_copy(src, dst)
        sm.frame_file = str(src.relative_to(out_dir))
        sm.slot_file = str(dst.relative_to(out_dir))
