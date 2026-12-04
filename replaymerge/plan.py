"""合片计划: 预检查与合成共用的唯一时间线真相。

时间轴约定
----------
* 清单里的 ``origin`` 把每个文件本地时间 0 映射到“采集时间轴”上的时刻;
  选用区间 ``[in, out]`` 因而映射为采集轴区间 ``[origin+in, origin+out]``。
* 重叠仲裁按采集起点排序: 先开始的有效段保留重叠覆盖部分; 后开始的段把
  与已安排区间重叠的前缀裁掉, 从剩余区间接上。整段被覆盖则标记
  ``fully_covered`` 并移出时间线。
* 相邻有效段之间的空隙按原位置、原时长保留为补齐项 (黑画面或冻结前一画面,
  音频一律静音)。开头没有可保持画面的 hold 空隙自动降级为黑画面。
* 最后把采集轴整体平移到输出时间轴 (输出 t=0 由 ``timeline_start`` 或第一个
  有效段起点决定)。每个计划边界用**同一套全局规则**分别吸附到输出帧率网格和
  采样率网格, 相邻项共享边界, 所以各项帧数/样点数之和严格等于总量, 不会因
  分段各自取整而在结尾多出一串帧或样点。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from fractions import Fraction
from pathlib import Path
from typing import Any, Optional

from .manifest import Manifest, SegmentInput
from .probe import MediaInfo, probe_media
from .timeutil import Time, clock_str, decimal_str, grid_index

GAP_BLACK = "black"
GAP_HOLD = "hold"
GAP_HOLD_FALLBACK = "hold_black_fallback"

STATUS_USED = "used"
STATUS_COVERED = "fully_covered"
STATUS_ERROR = "error"
STATUS_PENDING = "pending"

ITEM_SOURCE = "source"
ITEM_GAP = "gap"


@dataclass
class Options:
    """CLI 显式传入的覆盖项; None 表示未指定, 由清单/内置默认补齐。"""
    fps: Optional[Time] = None
    sample_rate: Optional[int] = None
    channels: Optional[int] = None
    gap_mode: Optional[str] = None
    width: Optional[int] = None
    height: Optional[int] = None
    audio_codec: Optional[str] = None          # "aac" | "pcm"
    crf: str = "20"
    preset: str = "veryfast"
    ffmpeg_bin: str = "ffmpeg"
    ffprobe_bin: str = "ffprobe"


@dataclass
class SegmentPlan:
    index: int
    seg_id: str
    label: Optional[str]
    file_raw: str
    path: Path
    media: Optional[MediaInfo]
    origin: Time
    req_in: Time
    req_out: Time
    tl_start: Time                    # origin + req_in (采集轴)
    tl_end: Time                      # origin + req_out
    status: str = STATUS_PENDING
    errors: list[str] = field(default_factory=list)
    # 仲裁后实际采用的来源区间 / 采集区间 (仅 used)
    eff_in: Optional[Time] = None
    eff_out: Optional[Time] = None
    eff_tl_start: Optional[Time] = None
    eff_tl_end: Optional[Time] = None
    item_seq: Optional[int] = None
    # 重叠审计信息
    overlap_kept_by: Optional[str] = None
    overlap_lost_start: Optional[Time] = None
    overlap_lost_end: Optional[Time] = None
    covered_by: Optional[str] = None


@dataclass
class PlanItem:
    seq: int
    kind: str                         # source | gap
    out_start: Time                   # 输出时间轴 [start, end)
    out_end: Time
    n_video: int
    n_audio: int
    # source 项
    segment_index: Optional[int] = None
    src_in: Optional[Time] = None
    src_out: Optional[Time] = None
    tl_start: Optional[Time] = None   # 采集轴区间 (审计)
    tl_end: Optional[Time] = None
    # gap 项
    strategy: Optional[str] = None     # black | hold | hold_black_fallback
    hold_from_seq: Optional[int] = None
    note: Optional[str] = None

    @property
    def duration(self) -> Time:
        return self.out_end - self.out_start


@dataclass
class Plan:
    manifest: Manifest
    options: Options
    fps: Time
    sample_rate: int
    channels: int
    output_origin: Time                # 采集轴上映射到输出 0 的时刻
    width: int
    height: int
    items: list[PlanItem]
    segments: list[SegmentPlan]
    errors: list[str]
    warnings: list[str]
    total_frames: int
    total_samples: int
    total_duration: Time
    gap_mode: str = GAP_BLACK
    audio_codec: str = "aac"
    black_gaps: list[PlanItem] = field(default_factory=list)
    hold_gaps: list[PlanItem] = field(default_factory=list)
    no_audio_segments: list[str] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return not self.errors

    def source_items(self) -> list[PlanItem]:
        return [it for it in self.items if it.kind == ITEM_SOURCE]


def _allocate(start: Time, end: Time, fps: Time, sr: int) -> tuple[int, int]:
    """同一全局网格规则下的项内帧数 / 样点数 (边界共享 -> 求和严格闭合)。"""
    v_start = grid_index(start, fps)
    v_end = grid_index(end, fps)
    a_start = grid_index(start, Fraction(sr, 1))
    a_end = grid_index(end, Fraction(sr, 1))
    return v_end - v_start, a_end - a_start


def build_plan(
    manifest: Manifest,
    options: Options,
    *,
    media_list: Optional[list[MediaInfo]] = None,
) -> Plan:
    """根据清单与选项生成计划。``media_list`` 仅供测试注入; 正式流程走 ffprobe。"""
    errors: list[str] = []
    warnings: list[str] = []

    # 优先级: 命令行显式参数 > 清单 options > 内置默认。
    fps = options.fps if options.fps is not None else (
        manifest.fps if manifest.fps is not None else Fraction(30, 1))
    sr = options.sample_rate if options.sample_rate is not None else (
        manifest.sample_rate if manifest.sample_rate is not None else 48000)
    channels = options.channels if options.channels is not None else (
        manifest.channels if manifest.channels is not None else 2)
    gap_mode = options.gap_mode if options.gap_mode is not None else (
        manifest.gap_mode if manifest.gap_mode is not None else GAP_BLACK)
    audio_codec = options.audio_codec if options.audio_codec is not None else (
        manifest.audio_codec if manifest.audio_codec is not None else "aac")
    width = options.width if options.width is not None else manifest.width
    height = options.height if options.height is not None else manifest.height

    if sr <= 0 or channels not in (1, 2) or fps <= 0:
        errors.append(f"输出参数非法: fps={fps}, sample_rate={sr}, channels={channels}")

    segments: list[SegmentPlan] = []
    for seg in manifest.segments:
        assert isinstance(seg, SegmentInput)
        if media_list is not None and seg.index < len(media_list):
            media = media_list[seg.index]
        else:
            media = probe_media(seg.path, options.ffprobe_bin)

        sp = SegmentPlan(
            index=seg.index,
            seg_id=seg.seg_id,
            label=seg.label,
            file_raw=seg.file_raw,
            path=seg.path,
            media=media,
            origin=seg.origin,
            req_in=seg.src_in,
            req_out=seg.src_out,
            tl_start=seg.origin + seg.src_in,
            tl_end=seg.origin + seg.src_out,
        )

        if media is None or not media.exists:
            sp.errors.append(f"源文件不存在: {seg.file_raw} (解析为 {seg.path})")
        elif not media.openable:
            sp.errors.append(f"材料打不开: {media.error or 'ffprobe 无法解析'} ({seg.file_raw})")

        if media is not None and media.openable and media.duration is not None:
            dur = media.duration
            if seg.src_in < 0:
                sp.errors.append(f"选用区间起点越界: in={seg.src_in} < 0")
            if seg.src_out > dur:
                sp.errors.append(
                    f"选用区间越界: out={decimal_str(seg.src_out)}s 超过素材时长 "
                    f"{decimal_str(dur)}s ({seg.file_raw})")
            if seg.src_in >= dur:
                sp.errors.append(
                    f"选用区间起点越界: in={decimal_str(seg.src_in)}s 已达到素材时长 "
                    f"{decimal_str(dur)}s ({seg.file_raw})")
        elif media is not None and media.openable and media.duration is None:
            warnings.append(f"段 {seg.seg_id}: ffprobe 未取得时长, 跳过区间越界核对")

        if media is not None and media.video is not None and media.video.r_frame_rate is not None:
            rf = media.video.r_frame_rate
            af = media.video.avg_frame_rate
            if af is not None and rf > 0 and abs(float(rf - af)) / float(rf) > 0.02:
                warnings.append(
                    f"段 {seg.seg_id}: 画面帧率可能非恒定 (r_frame_rate={rf}, "
                    f"avg_frame_rate={af}), 合成时按目标 {fps}fps 做帧率归一化")

        for msg in sp.errors:
            errors.append(f"[段 {seg.seg_id}] {msg}")
        if sp.errors:
            sp.status = STATUS_ERROR
        segments.append(sp)

    valid = [sp for sp in segments if sp.status != STATUS_ERROR]

    # ---- 重叠仲裁: 按采集起点 (并列时按清单顺序) 扫描 ----
    ordered = sorted(valid, key=lambda p: (p.tl_start, p.index))
    max_end: Optional[Time] = None
    max_end_owner: Optional[str] = None
    pieces: list[SegmentPlan] = []

    for sp in ordered:
        s, e = sp.tl_start, sp.tl_end
        if max_end is not None and max_end >= e:
            # 整段落在更早开始的段的覆盖并集内 (扫描规则下即被 max_end 拥有者完整覆盖)。
            sp.status = STATUS_COVERED
            sp.covered_by = max_end_owner
            sp.overlap_lost_start = s
            sp.overlap_lost_end = e
            continue

        win_start = s
        if max_end is not None and max_end > s:
            # 与更早段重叠的前缀归先开始的段; 当前段从 max_end 接上。
            win_start = max_end
            sp.overlap_kept_by = max_end_owner
            sp.overlap_lost_start = s
            sp.overlap_lost_end = max_end

        sp.status = STATUS_USED
        sp.eff_tl_start = win_start
        sp.eff_tl_end = e
        sp.eff_in = sp.req_in + (win_start - s)
        sp.eff_out = sp.req_out
        pieces.append(sp)

        max_end = e
        max_end_owner = sp.seg_id

    # ---- 输出画布尺寸: 显式参数 > 第一个有效源 > 1280x720 ----
    if width is None or height is None:
        dims: Optional[tuple[int, int]] = None
        for sp in pieces:
            if sp.media is not None and sp.media.video is not None and sp.media.video.width and sp.media.video.height:
                dims = (sp.media.video.width, sp.media.video.height)
                break
        if dims is None:
            dims = (1280, 720)
            warnings.append("未能从素材取得画面尺寸, 输出画布回退为 1280x720")
        width, height = dims

    if not pieces:
        errors.append("没有任何可用于合成的有效段 (全部缺失/打不开/越界或被完全覆盖)")
        output_origin = manifest.timeline_start or Fraction(0, 1)
        items: list[PlanItem] = []
        return Plan(
            manifest=manifest, options=options, fps=fps, sample_rate=sr, channels=channels,
            output_origin=output_origin, width=width, height=height, items=items,
            segments=segments, errors=errors, warnings=warnings,
            total_frames=0, total_samples=0, total_duration=Fraction(0),
            gap_mode=gap_mode, audio_codec=audio_codec,
        )

    first_start = pieces[0].eff_tl_start  # type: ignore[operator]
    if manifest.timeline_start is not None:
        output_origin = manifest.timeline_start
        if output_origin > first_start:
            errors.append(
                f"timeline_start={decimal_str(output_origin)}s 晚于首个有效段起点 "
                f"{decimal_str(first_start)}s; 输出时间轴不能从内容之后开始")
            return Plan(
                manifest=manifest, options=options, fps=fps, sample_rate=sr, channels=channels,
                output_origin=output_origin, width=width, height=height, items=[],
                segments=segments, errors=errors, warnings=warnings,
                total_frames=0, total_samples=0, total_duration=Fraction(0),
                gap_mode=gap_mode, audio_codec=audio_codec,
            )
    else:
        output_origin = first_start

    # ---- 组装时间线项: 开头补齐 + 源段 + 段间空档 ----
    items: list[PlanItem] = []
    black_gaps: list[PlanItem] = []
    hold_gaps: list[PlanItem] = []
    no_audio: list[str] = []
    seq = 0

    def add_gap(gs: Time, ge: Time, strategy: str, hold_from: Optional[int], note: Optional[str]) -> PlanItem:
        nonlocal seq
        out_s, out_e = gs - output_origin, ge - output_origin
        nv, na = _allocate(out_s, out_e, fps, sr)
        item = PlanItem(
            seq=seq, kind=ITEM_GAP, out_start=out_s, out_end=out_e,
            n_video=nv, n_audio=na, tl_start=gs, tl_end=ge,
            strategy=strategy, hold_from_seq=hold_from, note=note,
        )
        seq += 1
        items.append(item)
        if strategy == GAP_HOLD:
            hold_gaps.append(item)
        else:
            black_gaps.append(item)
        if nv <= 0 or na <= 0:
            errors.append(
                f"补齐区间 [{clock_str(gs)}, {clock_str(ge)}] 时长 {decimal_str(ge - gs)}s "
                f"按 {fps}fps/{sr}Hz 舍入后为 {nv} 帧 / {na} 样点, 长度过短无法渲染")
        return item

    if output_origin < first_start:
        if gap_mode == GAP_HOLD:
            add_gap(output_origin, first_start, GAP_HOLD_FALLBACK, None,
                     "开头没有前一画面可保持, 按要求降级为黑画面并补静音")
        else:
            add_gap(output_origin, first_start, GAP_BLACK, None,
                    "清单时间轴起点早于首个有效段, 开头空档以黑画面补齐")

    for i, sp in enumerate(pieces):
        out_s = sp.eff_tl_start - output_origin  # type: ignore[operator]
        out_e = sp.eff_tl_end - output_origin    # type: ignore[operator]
        nv, na = _allocate(out_s, out_e, fps, sr)
        item = PlanItem(
            seq=seq, kind=ITEM_SOURCE, out_start=out_s, out_end=out_e,
            n_video=nv, n_audio=na, segment_index=sp.index,
            src_in=sp.eff_in, src_out=sp.eff_out,
            tl_start=sp.eff_tl_start, tl_end=sp.eff_tl_end,
        )
        sp.item_seq = seq
        seq += 1
        items.append(item)

        if sp.media is not None and not sp.media.has_audio:
            no_audio.append(sp.seg_id)

        if nv <= 0 or na <= 0:
            errors.append(
                f"段 {sp.seg_id} 实际选用区间时长 {decimal_str(sp.eff_tl_end - sp.eff_tl_start)}s "
                f"按输出网格舍入后为 {nv} 帧 / {na} 样点, 长度过短无法渲染")

        if i + 1 < len(pieces):
            nxt = pieces[i + 1]
            assert nxt.eff_tl_start is not None and sp.eff_tl_end is not None
            if nxt.eff_tl_start > sp.eff_tl_end:
                if gap_mode == GAP_HOLD:
                    add_gap(sp.eff_tl_end, nxt.eff_tl_start, GAP_HOLD, item.seq, None)
                else:
                    add_gap(sp.eff_tl_end, nxt.eff_tl_start, GAP_BLACK, None, None)

    total_frames = sum(it.n_video for it in items)
    total_samples = sum(it.n_audio for it in items)
    total_duration = items[-1].out_end if items else Fraction(0)

    # 闭合性自检: 总量必须等于最后一个边界的全局网格序号 (分段舍入不得产生尾部余量)。
    expect_frames = grid_index(total_duration, fps)
    expect_samples = grid_index(total_duration, Fraction(sr, 1))
    if total_frames != expect_frames:
        warnings.append(f"帧计数闭合检查异常: 分项求和 {total_frames} != 全局网格 {expect_frames}")
    if total_samples != expect_samples:
        warnings.append(f"样点计数闭合检查异常: 分项求和 {total_samples} != 全局网格 {expect_samples}")

    if no_audio:
        warnings.append(f"无音轨真实段将以静音填充等长音频: {', '.join(no_audio)}")

    return Plan(
        manifest=manifest, options=options, fps=fps, sample_rate=sr, channels=channels,
        output_origin=output_origin, width=width, height=height, items=items,
        segments=segments, errors=errors, warnings=warnings,
        total_frames=total_frames, total_samples=total_samples,
        total_duration=total_duration, gap_mode=gap_mode, audio_codec=audio_codec,
        black_gaps=black_gaps, hold_gaps=hold_gaps, no_audio_segments=no_audio,
    )


# ---------------------------------------------------------------------------
# 报告序列化 (需求 5: 源文件 / 实际选用范围 / 目标区间 / 补齐策略)
# ---------------------------------------------------------------------------

def _t(v: Optional[Time]) -> Optional[str]:
    return decimal_str(v) if v is not None else None


def plan_to_dict(plan: Plan) -> dict[str, Any]:
    m = plan.manifest
    seg_by_index = {sp.index: sp for sp in plan.segments}

    segments_out: list[dict[str, Any]] = []
    for sp in plan.segments:
        media = sp.media.report() if sp.media is not None else None
        entry: dict[str, Any] = {
            "index": sp.index,
            "id": sp.seg_id,
            "label": sp.label,
            "source_file": sp.file_raw,
            "resolved_path": str(sp.path),
            "media": media,
            "collection_origin_seconds": _t(sp.origin),
            "requested_range_file_seconds": [_t(sp.req_in), _t(sp.req_out)],
            "requested_collection_interval": [_t(sp.tl_start), _t(sp.tl_end)],
            "status": sp.status,
            "errors": sp.errors,
        }
        if sp.status == STATUS_USED:
            entry["actual_source_range_seconds"] = [_t(sp.eff_in), _t(sp.eff_out)]
            entry["actual_collection_interval"] = [_t(sp.eff_tl_start), _t(sp.eff_tl_end)]
            entry["output_item_seq"] = sp.item_seq
            if sp.overlap_kept_by:
                entry["overlap"] = {
                    "lost_prefix_collection_interval": [_t(sp.overlap_lost_start), _t(sp.overlap_lost_end)],
                    "kept_by": sp.overlap_kept_by,
                    "rule": "重叠部分由采集起点更早的有效段保留, 本段从剩余区间接上",
                }
        elif sp.status == STATUS_COVERED:
            entry["fully_covered"] = {
                "covered_by": sp.covered_by,
                "overlap_interval": [_t(sp.overlap_lost_start), _t(sp.overlap_lost_end)],
                "rule": "整段被更早开始的有效段覆盖, 不进入时间线",
            }
        segments_out.append(entry)

    items_out: list[dict[str, Any]] = []
    for it in plan.items:
        entry = {
            "seq": it.seq,
            "type": it.kind,
            "target_interval_output_seconds": [_t(it.out_start), _t(it.out_end)],
            "target_clock": [clock_str(it.out_start), clock_str(it.out_end)],
            "duration_seconds": _t(it.duration),
            "video_frames": it.n_video,
            "audio_samples": it.n_audio,
        }
        if it.kind == ITEM_SOURCE:
            sp = seg_by_index[it.segment_index]  # type: ignore[arg-type]
            entry["segment_id"] = sp.seg_id
            entry["source_file"] = sp.file_raw
            entry["actual_source_range_seconds"] = [_t(it.src_in), _t(it.src_out)]
            entry["collection_interval"] = [_t(it.tl_start), _t(it.tl_end)]
            entry["audio"] = "source" if (sp.media is not None and sp.media.has_audio) else "silence_filled_no_audio_track"
        else:
            entry["gap_strategy"] = it.strategy
            entry["collection_interval"] = [_t(it.tl_start), _t(it.tl_end)]
            if it.strategy == GAP_HOLD:
                entry["hold_previous_frame_from_item_seq"] = it.hold_from_seq
            if it.note:
                entry["note"] = it.note
            entry["audio"] = "silence"
        items_out.append(entry)

    fill = {
        "gap_mode": plan.gap_mode,
        "black_gap_count": len(plan.black_gaps),
        "black_gap_duration_seconds": _t(sum((g.duration for g in plan.black_gaps), Fraction(0))),
        "hold_gap_count": len(plan.hold_gaps),
        "hold_gap_duration_seconds": _t(sum((g.duration for g in plan.hold_gaps), Fraction(0))),
        "no_audio_segments_silence_filled": plan.no_audio_segments,
        "silence_audio_item_count": sum(
            1 for it in plan.items
            if it.kind == ITEM_GAP or (
                it.kind == ITEM_SOURCE
                and (sp := seg_by_index.get(it.segment_index)) is not None
                and sp.media is not None and not sp.media.has_audio)
        ),
    }

    return {
        "tool": "replaymerge",
        "schema_version": 1,
        "manifest": str(plan.manifest.path),
        "options": {
            "fps": str(plan.fps),
            "fps_decimal": decimal_str(plan.fps, 6),
            "audio_sample_rate": plan.sample_rate,
            "audio_channels": plan.channels,
            "gap_mode": plan.gap_mode,
            "canvas_width": plan.width,
            "canvas_height": plan.height,
            "audio_codec": plan.audio_codec,
            "video_codec": "libx264",
            "crf": plan.options.crf,
            "preset": plan.options.preset,
        },
        "time_origin": {
            "collection_origin_mapped_to_output_zero_seconds": _t(plan.output_origin),
            "meaning": "所有视频帧与音频样点共用此时间原点; 输出 t=0 对应采集轴该时刻",
        },
        "total": {
            "duration_seconds": _t(plan.total_duration),
            "video_frames": plan.total_frames,
            "audio_samples": plan.total_samples,
            "video_stream_duration_seconds": decimal_str(Fraction(plan.total_frames) / plan.fps, 9),
            "audio_stream_duration_seconds": decimal_str(Fraction(plan.total_samples) / plan.sample_rate, 9),
        },
        "segments": segments_out,
        "timeline": items_out,
        "fill_strategies": fill,
        "validation": {"ok": plan.ok, "errors": plan.errors, "warnings": plan.warnings},
    }
