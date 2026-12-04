"""把 :class:`~replaymerge.plan.Plan` 渲染成一份可播放 MP4。

实现方式: 为计划中的每个时间线项构造一条规范化滤镜分支, 所有分支在同一个
``filter_complex`` 图里 ``concat`` 后只编码一次。每个分支都用计划里全局分配
好的整数帧数 / 样点数做硬性收口 (``trim=end_frame`` / ``atrim=end_sample``,
不足时用克隆末帧 / 静音补齐), 因此分段舍入不会在结尾累积出多余帧或样点。
"""

from __future__ import annotations

import subprocess
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional

from .plan import (
    GAP_BLACK,
    GAP_HOLD,
    GAP_HOLD_FALLBACK,
    ITEM_GAP,
    ITEM_SOURCE,
    Plan,
    PlanItem,
)
from .probe import count_video_frames, probe_media
from .timeutil import ffmpeg_time


class RenderError(RuntimeError):
    """ffmpeg 合成或成片核对失败。"""


@dataclass
class RenderResult:
    output: Path
    ffmpeg_returncode: int
    video_frames_read: Optional[int]
    probe: object
    work_dir: Optional[Path] = None
    graph_script: Optional[Path] = None
    stderr_tail: str = ""
    verification: dict = field(default_factory=dict)


def _layout(channels: int) -> str:
    if channels == 1:
        return "mono"
    if channels == 2:
        return "stereo"
    raise RenderError(f"不支持的声道数: {channels}")


def build_filter_script(plan: Plan) -> tuple[str, list[Path], dict[int, int]]:
    """返回 (滤镜脚本, 输入文件列表, item.seq -> 输入序号)。

    输入只包含 source 项引用的真实文件; 黑画面/静音/冻结帧都是图内源或
    前一分支的派生。
    """
    source_items = [it for it in plan.items if it.kind == ITEM_SOURCE]
    inputs: list[Path] = []
    input_index_by_seq: dict[int, int] = {}
    seg_by_index = {sp.index: sp for sp in plan.segments}
    for k, it in enumerate(source_items):
        sp = seg_by_index[it.segment_index]  # type: ignore[arg-type]
        inputs.append(sp.path)
        input_index_by_seq[it.seq] = k

    # hold 缺口 -> 它冻结的前一个 source 项 seq
    hold_target: dict[int, int] = {}
    for it in plan.items:
        if it.kind == ITEM_GAP and it.strategy == GAP_HOLD and it.hold_from_seq is not None:
            hold_target[it.hold_from_seq] = it.seq

    fps_s = str(plan.fps)
    sr = plan.sample_rate
    layout = _layout(plan.channels)
    w, h = plan.width, plan.height
    # 按帧序号重排 PTS: 分支内第 j 帧严格落在 j/fps。裁切/tpad/冻结派生可能残留
    # 源时间戳 (hold 分支的原末帧尤其明显), 若不按序号重排, concat 边界会出现
    # PTS 跳变, 被输出 CFR 同步补成一串重复帧并挤掉片尾。
    if plan.fps.denominator == 1:
        rate_expr = str(plan.fps.numerator)
    else:
        rate_expr = f"({plan.fps.numerator}/{plan.fps.denominator})"
    idx_pts = f"setpts=N/({rate_expr}*TB)"
    lines: list[str] = []

    for it in plan.items:
        k = it.seq
        nv, na = it.n_video, it.n_audio
        if nv <= 0 or na <= 0:
            raise RenderError(f"计划项 seq={k} 的帧数/样点数非正, 拒绝渲染")

        if it.kind == ITEM_SOURCE:
            ii = input_index_by_seq[k]
            assert it.src_in is not None and it.src_out is not None
            ss = ffmpeg_time(it.src_in)
            se = ffmpeg_time(it.src_out)

            # ---- 视频: 按实际选用区间裁切 -> 统一帧率/画布 -> 精确收口到 nv 帧 ----
            v_chain = (
                f"[{ii}:v]trim=start={ss}:end={se},"
                f"setpts=PTS-STARTPTS,"
                f"fps={fps_s},"
                f"scale={w}:{h}:flags=lanczos:force_original_aspect_ratio=decrease,"
                f"pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:color=black,"
                f"setsar=1,format=yuv420p,"
                f"tpad=stop_mode=clone:stop={nv},"
                f"trim=end_frame={nv},"
                f"{idx_pts}"
            )
            if k in hold_target:
                gseq = hold_target[k]
                # 分流一份给紧随其后的 hold 缺口冻结末帧
                lines.append(f"{v_chain},split=2[v{k}][h{gseq}]")
            else:
                lines.append(f"{v_chain}[v{k}]")

            sp = seg_by_index[it.segment_index]  # type: ignore[arg-type]
            if sp.media is not None and sp.media.has_audio:
                # ---- 音频: 同一源区间裁切 -> 重采样/统一格式 -> 精确收口到 na 样点 ----
                lines.append(
                    f"[{ii}:a]atrim=start={ss}:end={se},"
                    f"asetpts=PTS-STARTPTS,"
                    f"aresample={sr},"
                    f"aformat=sample_fmts=fltp:channel_layouts={layout},"
                    f"atrim=end_sample={na},apad,atrim=end_sample={na},"
                    f"asetpts=PTS-STARTPTS[a{k}]"
                )
            else:
                # 无音轨真实段: 等长静音
                lines.append(
                    f"anullsrc=r={sr}:cl={layout},"
                    f"atrim=end_sample={na},asetpts=PTS-STARTPTS[a{k}]"
                )

        elif it.strategy in (GAP_BLACK, GAP_HOLD_FALLBACK):
            # ---- 黑画面缺口 (开头 hold 降级也走这里) ----
            lines.append(
                f"color=c=black:s={w}x{h}:r={fps_s},"
                f"format=yuv420p,trim=end_frame={nv},{idx_pts}[v{k}]"
            )
            lines.append(
                f"anullsrc=r={sr}:cl={layout},"
                f"atrim=end_sample={na},asetpts=PTS-STARTPTS[a{k}]"
            )

        elif it.strategy == GAP_HOLD:
            # ---- 冻结前一真实段的最后一帧, 持续 nv 帧 ----
            prev_seq = it.hold_from_seq
            prev_item = next(x for x in plan.items if x.seq == prev_seq)
            prev_nv = prev_item.n_video
            lines.append(
                f"[h{k}]trim=start_frame={prev_nv - 1}:end_frame={prev_nv},"
                f"tpad=start_mode=clone:start={max(0, nv - 1)},"
                f"trim=end_frame={nv},{idx_pts}[v{k}]"
            )
            lines.append(
                f"anullsrc=r={sr}:cl={layout},"
                f"atrim=end_sample={na},asetpts=PTS-STARTPTS[a{k}]"
            )
        else:  # pragma: no cover - 计划构造保证不会到这里
            raise RenderError(f"未知计划项策略: {it.strategy!r} (seq={k})")

    concat_inputs = "".join(f"[v{it.seq}][a{it.seq}]" for it in plan.items)
    n_items = len(plan.items)
    lines.append(f"{concat_inputs}concat=n={n_items}:v=1:a=1[vc][ac]")
    # 全局硬收口: 与计划总量严格一致 (正常情况下是 no-op 保险)
    lines.append(f"[vc]trim=end_frame={plan.total_frames},setpts=PTS-STARTPTS[vfinal]")
    lines.append(f"[ac]atrim=end_sample={plan.total_samples},asetpts=PTS-STARTPTS[afinal]")

    return ";\n".join(lines) + ";\n", inputs, input_index_by_seq


def render_plan(
    plan: Plan,
    output: str | Path,
    *,
    ffmpeg_bin: Optional[str] = None,
    ffprobe_bin: Optional[str] = None,
    keep_work_dir: bool = False,
    work_root: Optional[str | Path] = None,
) -> RenderResult:
    """执行合成并核对成片。失败时抛出 :class:`RenderError`。"""
    ffmpeg_bin = ffmpeg_bin or plan.options.ffmpeg_bin
    ffprobe_bin = ffprobe_bin or plan.options.ffprobe_bin
    output_path = Path(output).expanduser().resolve()
    output_path.parent.mkdir(parents=True, exist_ok=True)

    script, inputs, _ = build_filter_script(plan)

    if work_root is not None:
        work_dir = Path(work_root)
        work_dir.mkdir(parents=True, exist_ok=True)
        cleanup = False
    else:
        work_dir = Path(tempfile.mkdtemp(prefix="replaymerge-", dir=str(Path(tempfile.gettempdir()))))
        cleanup = not keep_work_dir
    # 图脚本始终落盘一份便于排错 (失败时临时目录不会被清理)。
    graph_path = work_dir / "filter_complex.txt"
    graph_path.write_text(script, encoding="utf-8")
    log_path = work_dir / "ffmpeg.stderr.log"

    cmd: list[str] = [ffmpeg_bin, "-y", "-hide_banner", "-loglevel", "error"]
    for src in inputs:
        cmd += ["-i", str(src)]
    # 作为单个 argv 元素传入, 不经 shell; 图内的 ; , [ ] 由 ffmpeg 自己解析。
    cmd += ["-filter_complex", script]
    cmd += ["-map", "[vfinal]", "-map", "[afinal]"]
    cmd += ["-c:v", "libx264", "-preset", plan.options.preset, "-crf", plan.options.crf,
            "-pix_fmt", "yuv420p", "-r", str(plan.fps), "-frames:v", str(plan.total_frames)]
    if plan.audio_codec == "pcm":
        cmd += ["-c:a", "pcm_s16le"]
    else:
        cmd += ["-c:a", "aac", "-b:a", "192k"]
    cmd += ["-ar", str(plan.sample_rate), "-ac", str(plan.channels),
            "-movflags", "+faststart", str(output_path)]

    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=7200)
    except FileNotFoundError as exc:
        raise RenderError(f"找不到 ffmpeg ({ffmpeg_bin}); 请安装 ffmpeg 并加入 PATH") from exc
    except subprocess.TimeoutExpired as exc:
        log_path.write_text("", encoding="utf-8")
        raise RenderError("ffmpeg 合成超时 (超过 2 小时)") from exc

    log_path.write_text(proc.stderr or "", encoding="utf-8")
    if proc.returncode != 0 or not output_path.exists() or output_path.stat().st_size == 0:
        tail = (proc.stderr or "").strip()[-4000:]
        raise RenderError(
            f"ffmpeg 合成失败 (退出码 {proc.returncode}); 日志: {log_path}\n"
            f"命令: {' '.join(str(c) for c in cmd[:8])}...\n{tail}")

    # ---- 成片核对: 帧总数必须等于计划总量 ----
    media = probe_media(output_path, ffprobe_bin)
    frames_read = count_video_frames(output_path, ffprobe_bin)
    verification: dict = {
        "probe_openable": media.openable,
        "video_codec": media.video.codec_name if media.video else None,
        "video_r_frame_rate": str(media.video.r_frame_rate) if media.video and media.video.r_frame_rate else None,
        "width": media.video.width if media.video else None,
        "height": media.video.height if media.video else None,
        "audio_codec": media.audio.codec_name if media.audio else None,
        "audio_sample_rate": media.audio.sample_rate if media.audio else None,
        "audio_channels": media.audio.channels if media.audio else None,
        "frames_read": frames_read,
        "planned_frames": plan.total_frames,
        "planned_samples": plan.total_samples,
        "container_duration_seconds": str(media.duration) if media.duration else None,
        "planned_duration_seconds": str(plan.total_duration),
    }

    if not media.openable:
        raise RenderError(f"成片无法被 ffprobe 读取: {media.error}")
    if frames_read is not None and frames_read != plan.total_frames:
        raise RenderError(
            f"成片帧核对失败: 实际解码 {frames_read} 帧, 计划 {plan.total_frames} 帧; "
            f"拒绝交付时间线不一致的成片")
    if media.video is None or media.video.codec_name != "h264":
        raise RenderError(f"成片视频编码不是 H.264: {media.video.codec_name if media.video else None}")
    if media.audio is None:
        raise RenderError("成片缺少音频流 (应为统一采样率的音轨或静音轨)")
    if media.audio.sample_rate != plan.sample_rate:
        raise RenderError(f"成片采样率 {media.audio.sample_rate} != 计划 {plan.sample_rate}")
    if media.audio.channels != plan.channels:
        raise RenderError(f"成片声道数 {media.audio.channels} != 计划 {plan.channels}")

    result = RenderResult(
        output=output_path,
        ffmpeg_returncode=proc.returncode,
        video_frames_read=frames_read,
        probe=media,
        work_dir=work_dir,
        graph_script=graph_path,
        stderr_tail=(proc.stderr or "")[-2000:],
        verification=verification,
    )
    if cleanup:
        import shutil
        shutil.rmtree(work_dir, ignore_errors=True)
    return result
