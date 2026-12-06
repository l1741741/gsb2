"""单帧查验流水线: 取帧 -> 还原 -> (可选)分析缩放 -> 对应点 -> 诊断 -> 报告。"""

from __future__ import annotations

import os
from dataclasses import dataclass, field

from .errors import MeasurementError
from .eyeorder import EyeOrderVerdict, diagnose_eye_order
from .ffmpeg_io import VideoMeta, read_frame_eyes
from .geometry import VerticalVerdict, analyze_vertical
from .imaging import Match, find_correspondences
from .proof import render_proof, write_csv
from .regions import Region, RegionSpec, assign_depths


@dataclass
class InspectionResult:
    path: str
    frame_index: int
    time_sec: float
    meta: VideoMeta
    mono_width: int
    compressed: bool
    analysis_width: int
    matches: list[Match] = field(default_factory=list)
    vertical: VerticalVerdict | None = None
    eye_order: EyeOrderVerdict | None = None
    warnings: list[str] = field(default_factory=list)
    spec: RegionSpec | None = None


def _analysis_dims(mono_width: int, height: int,
                   analysis_width: int | None) -> tuple[int, int, float]:
    """决定分析尺度; 返回 (分析宽, 分析高, 还原->分析缩放比)。"""
    if not analysis_width or analysis_width >= mono_width:
        return mono_width, height, 1.0
    scale = analysis_width / mono_width
    return analysis_width, max(2, round(height * scale)), scale


def _scale_rgb(rgb: bytearray, src_w: int, src_h: int,
               dst_w: int, dst_h: int) -> bytearray:
    """最近邻缩放到分析尺度(缩小仅为加速, 坐标在输出时映射回还原尺度)。"""
    if (src_w, src_h) == (dst_w, dst_h):
        return rgb
    out = bytearray(dst_w * dst_h * 3)
    for y in range(dst_h):
        sy = min(src_h - 1, int(y * src_h / dst_h))
        for x in range(dst_w):
            sx = min(src_w - 1, int(x * src_w / dst_w))
            si = (sy * src_w + sx) * 3
            di = (y * dst_w + x) * 3
            out[di:di + 3] = rgb[si:si + 3]
    return out


def _scale_spec(spec: RegionSpec | None, ref_w: int, ref_h: int,
                base_w: int = 320, base_h: int = 240) -> RegionSpec | None:
    """把区域文件坐标按比例映射到当前视频的还原单眼尺度。

    区域文件按样片基准(base_w×base_h)标注; 实际视频分辨率不同时,
    区域框与用户点等比缩放, 深度语义保持不变。视频即基准尺寸时原样返回。
    """
    if spec is None or (ref_w == base_w and ref_h == base_h):
        return spec
    sx, sy = ref_w / base_w, ref_h / base_h
    scaled = RegionSpec(expected_near_sign=spec.expected_near_sign)
    for r in spec.regions:
        scaled.regions.append(Region(
            name=r.name, depth=r.depth,
            x=round(r.x * sx), y=round(r.y * sy),
            w=round(r.w * sx), h=round(r.h * sy),
        ))
    scaled.points = [(round(x * sx), round(y * sy))
                     for x, y in spec.points]
    return scaled


def inspect_frame(path: str, frame_index: int,
                  mono_width: int, compressed: bool,
                  spec: RegionSpec | None,
                  analysis_width: int | None = None,
                  win: int = 9, max_disp: int = 60,
                  max_dy: int = 20) -> InspectionResult:
    """对指定帧执行完整查验, 不产生文件(校样由 export_proof 单独导出)。"""
    meta, left, right = read_frame_eyes(
        path, frame_index, mono_width, compressed
    )
    real_mono = mono_width if compressed else meta.width // 2
    # 区域坐标先适配到当前还原尺度, 再随分析缩放进入匹配。
    spec = _scale_spec(spec, real_mono, meta.height)
    aw, ah, scale = _analysis_dims(real_mono, meta.height, analysis_width)
    left_a = _scale_rgb(left, real_mono, meta.height, aw, ah)
    right_a = _scale_rgb(right, real_mono, meta.height, aw, ah)

    user_points = spec.points if spec else []
    matches = find_correspondences(
        left_a, right_a, aw, ah,
        user_points=user_points,
        win=win, max_disp=max(1, round(max_disp * scale)),
        max_dy=max(1, round(max_dy * scale)),
        analysis_scale=scale,
    )
    if spec:
        assign_depths(matches, spec)

    result = InspectionResult(
        path=path, frame_index=frame_index,
        time_sec=frame_index / meta.fps if meta.fps else 0.0,
        meta=meta, mono_width=real_mono, compressed=compressed,
        analysis_width=aw, matches=matches, spec=spec,
    )
    if not meta.has_fixed_fps:
        result.warnings.append(
            "r_frame_rate 与 avg_frame_rate 不一致, 非严格固定帧率, "
            "时间轴按 avg_frame_rate 换算"
        )

    if not matches:
        # 布局解码都成功了, 失败属于"画面测不出来"。
        raise MeasurementError(
            f"第 {frame_index} 帧未得到任何可靠对应点: "
            "画面可能无纹理、两眼互相遮挡或超出搜索范围"
        )

    result.vertical = analyze_vertical(matches, real_mono, meta.height)
    if spec is not None:
        result.eye_order = diagnose_eye_order(matches, spec)
    else:
        result.warnings.append("未提供区域文件, 跳过眼序诊断")
    return result


def export_proof(result: InspectionResult,
                 left_rgb: bytearray, right_rgb: bytearray,
                 out_png: str, out_csv: str,
                 spec: RegionSpec | None) -> None:
    """用还原尺度的原始两眼画面导出校样 PNG 与逐点 CSV。"""
    eye_summary = (result.eye_order.verdict
                   if result.eye_order else "manual")
    os.makedirs(os.path.dirname(os.path.abspath(out_png)), exist_ok=True)
    render_proof(
        out_png, left_rgb, right_rgb,
        result.mono_width, result.meta.height,
        result.matches, spec or RegionSpec(),
        result.frame_index, result.meta.fps,
        result.vertical, eye_summary,
    )
    write_csv(out_csv, result.matches,
              result.frame_index, result.meta.fps)
