"""裁剪计划、核图（预览）与裁剪执行。

实现要点：
- 解码交给 ffmpeg 自动旋转（autorotate），滤镜链第一步把画面 scale 到
  显示尺寸并 setsar=1，之后 crop/pad 全部在显示坐标系内进行 ——
  因此旋转方向永远与播放器一致，不会镜像。
- 输出文件先写临时名再原子改名，失败的任务不会碰已有成品。
"""
from __future__ import annotations

import os
import subprocess
from dataclasses import dataclass, field

from .geom import clamp_rect, floor_even, source_range
from .probe import VideoInfo

CONVENTIONS = (
    "坐标原点=显示画面左上角，x向右、y向下，单位=显示像素（方形像素）；"
    "显示画面=编码帧按旋转标记摆正后再按SAR拉伸；"
    "显示尺寸四舍五入到整数像素；裁剪宽高向下取偶（yuv420p 需要偶数）；"
    "源范围为编码像素坐标（浮点，未取整）"
)

MIN_DIM = 2  # yuv420p 最小编码尺寸


class CropError(Exception):
    """裁剪计划或执行失败（原因写入信息）。"""


@dataclass
class Plan:
    info: VideoInfo
    rect_requested: tuple[int, int, int, int]          # 用户矩形（显示坐标）
    mode: str                                          # intersect | pad
    pad_color: str = "black"
    crop: tuple[int, int, int, int] = (0, 0, 0, 0)     # 实际裁剪（交集，宽高取偶）
    pad: tuple[int, int, int, int] | None = None       # (w, h, offset_x, offset_y)
    out_size: tuple[int, int] = (0, 0)
    notes: list[str] = field(default_factory=list)


def build_plan(info: VideoInfo, rect, mode: str = "intersect",
               pad_color: str = "black") -> Plan:
    if mode not in ("intersect", "pad"):
        raise CropError(f"未知模式: {mode}（可选 intersect / pad）")
    x, y, w, h = (int(v) for v in rect)
    if w <= 0 or h <= 0:
        raise CropError(f"矩形宽高必须为正，收到 {w}x{h}")

    DW, DH = info.display_width, info.display_height
    inter = clamp_rect(x, y, w, h, DW, DH)
    if inter is None:
        raise CropError(
            f"矩形 ({x},{y},{w},{h}) 与画面 {DW}x{DH} 完全没有交集")
    ix, iy, iw, ih = inter
    cw, ch = floor_even(iw), floor_even(ih)
    if (cw, ch) != (iw, ih):
        note = f"交集宽高 {iw}x{ih} 向下取偶为 {cw}x{ch}"
    else:
        note = ""
    if cw < MIN_DIM or ch < MIN_DIM:
        raise CropError(
            f"裁剪后有效尺寸 {cw}x{ch}，小于目标编码（yuv420p）最小尺寸 "
            f"{MIN_DIM}x{MIN_DIM}，无法编码")

    plan = Plan(info=info, rect_requested=(x, y, w, h), mode=mode,
                pad_color=pad_color, crop=(ix, iy, cw, ch))
    if note:
        plan.notes.append(note)

    if mode == "pad":
        pw, ph = floor_even(w), floor_even(h)
        if (pw, ph) != (w, h):
            plan.notes.append(f"补边目标宽高 {w}x{h} 向下取偶为 {pw}x{ph}")
        if pw < MIN_DIM or ph < MIN_DIM:
            raise CropError(
                f"补边目标尺寸 {pw}x{ph} 小于最小编码尺寸 {MIN_DIM}x{MIN_DIM}")
        plan.pad = (pw, ph, ix - x, iy - y)
        plan.out_size = (pw, ph)
    else:
        plan.out_size = (cw, ch)
    return plan


def _display_prefilter(info: VideoInfo) -> str:
    # autorotate 已在解码时摆正方向；这里只做 SAR -> 方形像素的定尺寸缩放
    return f"scale={info.display_width}:{info.display_height}:flags=lanczos,setsar=1"


def crop_filter(plan: Plan) -> str:
    ix, iy, cw, ch = plan.crop
    vf = f"{_display_prefilter(plan.info)},crop={cw}:{ch}:{ix}:{iy}"
    if plan.pad is not None:
        pw, ph, ox, oy = plan.pad
        vf += f",pad={pw}:{ph}:{ox}:{oy}:color={plan.pad_color}"
    return vf


def preview_filter(plan: Plan) -> str:
    x, y, w, h = plan.rect_requested
    ix, iy, cw, ch = plan.crop
    return (
        f"{_display_prefilter(plan.info)},"
        f"drawbox=x={x}:y={y}:w={w}:h={h}:color=red:t=3,"
        f"drawbox=x={ix}:y={iy}:w={cw}:h={ch}:color=lime:t=3"
    )


def _run(cmd: list[str]) -> None:
    p = subprocess.run(cmd, capture_output=True, text=True)
    if p.returncode != 0:
        tail = (p.stderr.strip().splitlines() or ["未知错误"])[-1]
        raise CropError(f"ffmpeg 失败: {tail[:300]}")


def _atomic_tmp(out_path: str) -> str:
    base, ext = os.path.splitext(out_path)
    return f"{base}.tmp-{os.getpid()}{ext}"


def make_preview(plan: Plan, out_png: str, time: float | None = None) -> str:
    """输出显示方向正确的单帧核对图：红框=用户矩形，绿框=实际裁剪范围。"""
    tmp = _atomic_tmp(out_png)
    cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error"]
    if time:
        cmd += ["-ss", str(time)]
    cmd += ["-i", plan.info.path,
            "-vf", preview_filter(plan),
            "-frames:v", "1", "-map_metadata", "-1", tmp]
    try:
        _run(cmd)
        os.replace(tmp, out_png)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)
    return out_png


def run_crop(plan: Plan, out_path: str) -> str:
    """按显示方向摆正、方形像素导出；输出无旋转信息。原子写入。"""
    tmp = _atomic_tmp(out_path)
    cmd = [
        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
        "-i", plan.info.path,
        "-map", "0:v:0", "-map", "0:a?",
        "-vf", crop_filter(plan),
        "-c:v", "libx264", "-preset", "medium", "-crf", "18",
        "-pix_fmt", "yuv420p",
        "-c:a", "aac",
        "-map_metadata", "-1", "-movflags", "+faststart",
        tmp,
    ]
    try:
        _run(cmd)
        os.replace(tmp, out_path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)
    return out_path


def plan_report(plan: Plan, out_path: str | None = None) -> dict:
    info = plan.info
    ix, iy, cw, ch = plan.crop
    sx, sy, sw, sh = source_range(info.rotation, info.sar,
                                  info.coded_width, info.coded_height,
                                  ix, iy, cw, ch)
    rep = {
        "src": info.path,
        "codec": info.codec, "pix_fmt": info.pix_fmt,
        "coded": {"width": info.coded_width, "height": info.coded_height,
                  "sar": f"{info.sar.numerator}:{info.sar.denominator}"},
        "rotation": {"raw_ccw_deg": info.rotation_raw,
                     "normalized_ccw_deg": info.rotation},
        "display": {"width": info.display_width, "height": info.display_height},
        "rect_requested_display": list(plan.rect_requested),
        "mode": plan.mode,
        "crop_applied_display": {"x": ix, "y": iy, "w": cw, "h": ch},
        "pad": (None if plan.pad is None else {
            "w": plan.pad[0], "h": plan.pad[1],
            "offset_x": plan.pad[2], "offset_y": plan.pad[3],
            "color": plan.pad_color}),
        "source_range_coded": {"x": round(sx, 3), "y": round(sy, 3),
                               "w": round(sw, 3), "h": round(sh, 3)},
        "output_size": {"width": plan.out_size[0], "height": plan.out_size[1]},
        "notes": plan.notes,
        "conventions": CONVENTIONS,
    }
    if out_path is not None:
        rep["output"] = out_path
    return rep
