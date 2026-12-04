"""静止段检测核心。

时间模型（同时支持 CFR / VFR）：
- 每帧的显示时间戳（pts）与帧时长（duration）全部来自 ffprobe，
  静止段长度用真实显示时间相减，绝不使用“帧号差 × 平均帧间隔”；
- 某帧缺少 duration 时，用同文件已知帧时长的中位数兜底，并在结果中标记；
- 最后一帧的时长容器里可能没有记录，采用中位数估算并在报告注明。

判定模型（兼顾压缩噪声与缓慢运动）：
- 相邻帧 MAD <= tolerance 只说明这一步“没动”；
- 同时维护“锚点帧”：只有当前帧相对锚点的 MAD 也 <= tolerance 才算静止，
  慢移内容每步都很小但会持续累积、迟早越过容忍值，从而打断静止段，
  不会因为一连串小相邻差被整段误判为静止；
- 静止段在以下情况结束：出现变化帧、进入忽略时段、视频结束。
"""

from __future__ import annotations

from dataclasses import dataclass, field

from .config import IgnoreWindow, ScanConfig
from .ffmpeg_wrap import (
    analysis_dimensions,
    gray_stream,
    read_gray_frames,
)
from .imaging import (
    block_grid_mad,
    hottest_block,
    map_rect_to_source,
    mean_abs_diff,
    mean_abs_diff_sampled,
    sample_indices,
)

GRID_COLS, GRID_ROWS = 8, 6


@dataclass
class FrameInfo:
    index: int
    pts: float | None
    duration: float | None          # 容器记录的帧时长，None 表示缺失
    duration_estimated: bool        # 该帧时长是否为估算值


@dataclass
class Candidate:
    start_time: float
    end_time: float
    duration: float
    anchor_index: int               # 静止段第一帧（段内帧）
    break_index: int | None         # 第一个变化帧；None 表示一直静到文件结束
    frame_count: int                # 涉及帧数（静止段内的帧数）
    at_file_start: bool
    at_file_end: bool
    end_duration_estimated: bool
    anchor_to_break_mad: float | None
    max_change_location: dict | None
    ignore_split: bool = False
    # 核对图渲染阶段回填
    contact_sheet: str | None = None


@dataclass
class ScanResult:
    path: str
    width: int
    height: int
    is_vfr: bool
    frame_count: int
    duration: float | None
    candidates: list[Candidate] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    error: str | None = None
    # 供核对图阶段使用，不进报告序列化
    frames_meta: list[FrameInfo] = field(default_factory=list, repr=False)
    analysis_w: int = 0
    analysis_h: int = 0
    crop: tuple[int, int, int, int] | None = None
    # 检测阶段保留的候选锚点灰度帧（每段一帧，数量少、内存可控）
    anchor_grays: dict[int, bytes] = field(default_factory=dict, repr=False)


def median(values: list[float]) -> float:
    ordered = sorted(values)
    n = len(ordered)
    if n % 2:
        return ordered[n // 2]
    return (ordered[n // 2 - 1] + ordered[n // 2]) / 2


def _drop_duplicate_pts(frames: list[dict]) -> tuple[list[dict], list[str]]:
    """移除与前一帧同显示时间戳的容器补点帧。

    部分编码器（含 B 帧重排时）会在容器尾部写入重复 PTS 的补点帧，
    ffprobe 能数到它、但解码输出里没有对应画面；保留它会让“探测帧数 > 解码帧数”，
    并污染末帧时长统计。按显示时间戳去重并记录告警。
    """
    kept: list[dict] = []
    dropped = 0
    last_pts = None
    for fr in frames:
        pts = fr.get("pts_time")
        if pts is not None and pts == last_pts:
            dropped += 1
            continue
        kept.append(fr)
        if pts is not None:
            last_pts = pts
    notes = [f"检测到 {dropped} 个重复显示时间戳的容器补点帧，已从分析中排除"] \
        if dropped else []
    return kept, notes


def _build_frame_meta(probe_frames: list[dict], warnings: list[str]) -> list[FrameInfo]:
    metas: list[FrameInfo] = []
    known_durations = [
        f["duration_time"] for f in probe_frames
        if f["duration_time"] is not None and f["duration_time"] > 0
    ]
    fallback = median(known_durations) if known_durations else None

    pts_missing = any(f["pts_time"] is None for f in probe_frames)
    if pts_missing:
        warnings.append("部分帧缺少 pts_time，已按解码顺序以已知帧时长累计显示时间")
    running_pts = 0.0
    for i, fr in enumerate(probe_frames):
        pts = fr["pts_time"]
        if pts is None:
            pts = running_pts
        running_pts = pts + (fallback or 0.0)

        dur = fr["duration_time"]
        estimated = False
        if dur is None or dur <= 0:
            dur = fr.get("pkt_duration_time")
        if dur is None or dur <= 0:
            if fallback is None:
                warnings.append("容器完全没有帧时长信息，按 25fps 估算")
                dur = 1 / 25
            else:
                dur = fallback
            estimated = True
        metas.append(FrameInfo(i, pts, dur, estimated))

    if any(m.duration_estimated for m in metas):
        if fallback is not None:
            warnings.append(
                "存在缺少 duration 的帧，已采用同文件帧时长中位数 "
                f"{fallback:.6f}s 估算，末帧候选的结束时间可能存在偏差"
            )
        else:
            warnings.append(
                "容器完全没有帧时长信息，全部按 25fps 估算，"
                "末帧候选的结束时间可能存在偏差"
            )
    return metas


def _detect_vfr(metas: list[FrameInfo], avg_rate: str) -> tuple[bool, str | None]:
    durs = [m.duration for m in metas if m.duration and not m.duration_estimated]
    if len(durs) >= 4:
        spread = max(durs) - min(durs)
        if spread > 1e-3:
            return True, f"帧时长在 {min(durs):.4f}s~{max(durs):.4f}s 间变化"
    if avg_rate and "/" in avg_rate:
        num, den = avg_rate.split("/")
        try:
            if float(den) != 0:
                rate = float(num) / float(den)
                if rate > 0:
                    return False, f"固定帧率 {rate:.3f} fps"
        except ValueError:
            pass
    return False, None


def scan_video(path: str, cfg: ScanConfig) -> ScanResult:
    """对单个视频执行完整检测，任何异常都封装在返回值里而不是抛出。"""
    from .ffmpeg_wrap import probe_video

    try:
        probe = probe_video(path)
    except Exception as exc:  # 批处理要求单文件失败不影响后续
        return _failed(path, str(exc))

    stream = probe["stream"]
    src_w, src_h = int(stream["width"]), int(stream["height"])
    warnings: list[str] = []
    raw_frames = probe["frames"]
    raw_frames, dup_notes = _drop_duplicate_pts(raw_frames)
    warnings.extend(dup_notes)
    metas = _build_frame_meta(raw_frames, warnings)
    if not metas:
        return _failed(path, "ffprobe 未报告任何视频帧")

    crop = cfg.pixel_region(src_w, src_h)
    aw, ah = analysis_dimensions(src_w, src_h, crop, cfg.analysis_width)
    is_vfr, rate_note = _detect_vfr(metas, stream.get("avg_frame_rate", ""))

    result = ScanResult(
        path=path,
        width=src_w,
        height=src_h,
        is_vfr=is_vfr,
        frame_count=len(metas),
        duration=metas[-1].pts + metas[-1].duration,
        warnings=warnings,
        frames_meta=metas,
        analysis_w=aw,
        analysis_h=ah,
        crop=crop,
    )
    if rate_note:
        result.warnings.append(rate_note)
    if crop:
        result.warnings.append(
            f"仅检查画面区域 x={crop[0]} y={crop[1]} w={crop[2]} h={crop[3]}"
        )

    try:
        proc = gray_stream(path, crop, cfg.analysis_width,
                           effective_width=aw)
        gray_frames = list(read_gray_frames(proc, aw * ah))
    except Exception as exc:
        result.error = f"画面解码失败：{exc}"
        return result

    if len(gray_frames) != len(metas):
        # 帧数对不上时继续分析已对齐的部分，但必须明确告警，避免报告误导
        result.warnings.append(
            f"解码帧数 {len(gray_frames)} 与探测帧数 {len(metas)} 不一致，"
            "仅分析两者重合的前缀部分"
        )
        n = min(len(gray_frames), len(metas))
        gray_frames = gray_frames[:n]
        metas = metas[:n]
        result.frames_meta = metas
        result.frame_count = len(metas)
        if n < 2:
            result.error = "可分析帧数不足 2 帧"
            return result

    try:
        result.candidates = _sweep(gray_frames, metas, cfg, path, result)
    except Exception as exc:
        result.error = f"检测过程失败：{type(exc).__name__}: {exc}"
        return result

    # 只保留候选锚点帧供核对图校验，长片也不会占用整段内存
    for cand in result.candidates:
        result.anchor_grays[cand.anchor_index] = gray_frames[cand.anchor_index]
    return result


def _sweep(gray_frames: list[bytes], metas: list[FrameInfo],
           cfg: ScanConfig, path: str, result: ScanResult) -> list[Candidate]:
    ignores = cfg.ignores_for(path)
    tol = cfg.tolerance

    def in_ignore(pts: float) -> IgnoreWindow | None:
        for win in ignores:
            if win.contains(pts):
                return win
        return None

    def close_run(start_idx: int, end_idx_exclusive: int,
                  break_idx: int | None, split_by_ignore: bool):
        """闭合 [start_idx, end_idx_exclusive) 的静止段。"""
        if end_idx_exclusive - start_idx < 1:
            return
        start_meta = metas[start_idx]
        end_meta = metas[end_idx_exclusive - 1]
        if break_idx is not None:
            end_time = metas[break_idx].pts
            end_estimated = False
        else:
            # 静到文件末尾：末帧时长可能缺失，按估算规则处理
            end_time = end_meta.pts + end_meta.duration
            end_estimated = end_meta.duration_estimated
        duration = end_time - start_meta.pts
        if duration + 1e-9 < cfg.min_duration:
            return

        mad = None
        location = None
        if break_idx is not None:
            mad = mean_abs_diff(gray_frames[start_idx], gray_frames[break_idx])
            grid = block_grid_mad(
                gray_frames[start_idx], gray_frames[break_idx],
                result.analysis_w, result.analysis_h, GRID_COLS, GRID_ROWS,
            )
            hot = hottest_block(grid, result.analysis_w, result.analysis_h,
                                GRID_COLS, GRID_ROWS)
            hot["rect_source"] = map_rect_to_source(
                hot["rect_analysis"], result.analysis_w, result.analysis_h,
                result.crop, result.width, result.height,
            )
            location = hot

        candidates.append(Candidate(
            start_time=start_meta.pts,
            end_time=end_time,
            duration=duration,
            anchor_index=start_idx,
            break_index=break_idx,
            frame_count=end_idx_exclusive - start_idx,
            at_file_start=start_idx == 0,
            at_file_end=break_idx is None,
            end_duration_estimated=end_estimated,
            anchor_to_break_mad=mad,
            max_change_location=location,
            ignore_split=split_by_ignore,
        ))

    candidates: list[Candidate] = []
    sample_idx = sample_indices(result.analysis_w, result.analysis_h)
    # 状态：anchor_idx 是当前潜在静止段的第一帧；
    # in_run 表示锚点之后已经出现过“与锚点一致”的帧，即静止段成立；
    # anchor_after_ignore 标记当前锚点是否建立在忽略时段之后，
    # 这样忽略窗前后被切开的两段都会带上“忽略切断”标记。
    anchor_idx = 0
    in_run = False
    anchor_after_ignore = False
    prev_valid = not (in_ignore(metas[0].pts) is not None)
    if not prev_valid:
        # 首帧落在忽略时段：锚点暂挂，等离开忽略时段再建立
        anchor_idx = -1

    for i in range(1, len(metas)):
        pts = metas[i].pts
        cur_valid = in_ignore(pts) is None

        if not cur_valid:
            # 忽略帧：切断并丢弃任何跨越它的静止段，保证前后两段不合并
            if prev_valid and in_run:
                close_run(anchor_idx, i, None, split_by_ignore=True)
            anchor_idx = -1
            in_run = False
            prev_valid = False
            continue

        if not prev_valid:
            # 离开忽略时段后的第一个有效帧：新锚点从此开始，并打上来历标记
            anchor_idx = i
            in_run = False
            anchor_after_ignore = True
            prev_valid = True
            continue

        adj = mean_abs_diff_sampled(
            gray_frames[i - 1], gray_frames[i], sample_idx)
        vs_anchor = mean_abs_diff_sampled(
            gray_frames[anchor_idx], gray_frames[i], sample_idx)
        static = adj <= tol and vs_anchor <= tol

        if static:
            # 相邻没动、相对锚点也没动：静止段成立并延续
            in_run = True
        else:
            # 出现变化（慢移累积或真正切画面）：闭合旧段，锚点前移
            if in_run:
                close_run(anchor_idx, i, i,
                          split_by_ignore=anchor_after_ignore)
            anchor_idx = i
            in_run = False
            anchor_after_ignore = False

    # 文件结束：仍在静止段则以“静到最后一帧”闭合
    if in_run and anchor_idx >= 0:
        close_run(anchor_idx, len(metas), None,
                  split_by_ignore=anchor_after_ignore)

    return candidates


def _failed(path: str, reason: str) -> ScanResult:
    return ScanResult(
        path=path, width=0, height=0, is_vfr=False,
        frame_count=0, duration=None, error=reason,
    )
