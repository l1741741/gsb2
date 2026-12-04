"""段清单 (manifest) 加载与规范化。

清单是一份 UTF-8 JSON, 例如::

    {
      "timeline_start": "0ms",
      "options": {"gap_mode": "black", "fps": "30", "audio_sample_rate": 48000},
      "segments": [
        {
          "id": "A",
          "file": "sources/source_a.mp4",
          "origin": "0ms",
          "range": {"in": "0", "out": "4"}
        },
        {
          "id": "B",
          "file": "sources/source_b.mp4",
          "origin": "3000ms",
          "range": {"in": "0", "out": "4"}
        },
        {
          "id": "C",
          "file": "sources/source_c.mp4",
          "origin": "17/2",
          "range": {"in": "0", "out": "7/2"}
        }
      ]
    }

语义: ``origin`` 是该文件自身时间戳 0 (编码器/重启后归零) 在采集时间轴上
对应的时刻; ``range.in/out`` 是文件本地的选用区间。文件路径相对于清单文件
所在目录解析。
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Optional

from .timeutil import Time, TimeParseError, parse_time


class ManifestError(ValueError):
    """清单结构或字段不合法。"""


@dataclass(frozen=True)
class SegmentInput:
    index: int
    seg_id: str
    label: Optional[str]
    file_raw: str
    path: Path
    origin: Time
    src_in: Time
    src_out: Time
    raw: dict[str, Any] = field(default_factory=dict, compare=False)


@dataclass
class Manifest:
    path: Path
    base_dir: Path
    raw: dict[str, Any]
    segments: list[SegmentInput]
    timeline_start: Optional[Time] = None
    fps: Optional[Time] = None
    sample_rate: Optional[int] = None
    channels: Optional[int] = None
    gap_mode: Optional[str] = None
    width: Optional[int] = None
    height: Optional[int] = None
    audio_codec: Optional[str] = None

    def resolve_path(self, file_raw: str) -> Path:
        p = Path(file_raw).expanduser()
        if p.is_absolute():
            return p
        candidate = (self.base_dir / p).resolve()
        if candidate.exists():
            return candidate
        cwd_candidate = (Path.cwd() / p).resolve()
        if cwd_candidate.exists():
            return cwd_candidate
        # 即使不存在也返回清单旁的规范化路径, 预检查会报“材料打不开”。
        return candidate


def _first(d: dict[str, Any], keys: list[str]) -> Any:
    for k in keys:
        if k in d and d[k] is not None:
            return d[k]
    return None


def _parse_required_time(value: Any, field: str, seg_id: str) -> Time:
    try:
        return parse_time(value, field=field)
    except TimeParseError as exc:
        raise ManifestError(f"段 {seg_id}: {exc}") from exc


def _parse_optional_int(value: Any, field: str, ctx: str) -> Optional[int]:
    if value is None:
        return None
    if isinstance(value, bool):
        raise ManifestError(f"{ctx}: {field} 不能是布尔值")
    try:
        return int(value)
    except (TypeError, ValueError) as exc:
        raise ManifestError(f"{ctx}: {field} 必须是整数, 得到 {value!r}") from exc


def load_manifest(path: str | Path) -> Manifest:
    manifest_path = Path(path).expanduser().resolve()
    if not manifest_path.is_file():
        raise ManifestError(f"清单文件不存在或不是文件: {manifest_path}")
    try:
        raw = json.loads(manifest_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise ManifestError(f"清单不是合法 JSON: {manifest_path} 第 {exc.lineno} 行: {exc.msg}") from exc
    if not isinstance(raw, dict):
        raise ManifestError("清单根节点必须是 JSON 对象")

    options = raw.get("options") or raw.get("output") or {}
    if options is None:
        options = {}
    if not isinstance(options, dict):
        raise ManifestError('清单的 "options"/"output" 必须是对象')

    seg_raw_list = raw.get("segments")
    if seg_raw_list is None:
        seg_raw_list = raw.get("clips")
    if not isinstance(seg_raw_list, list) or not seg_raw_list:
        raise ManifestError('清单必须包含非空的 "segments" 数组')

    manifest = Manifest(
        path=manifest_path,
        base_dir=manifest_path.parent,
        raw=raw,
        segments=[],
        timeline_start=None,
        fps=None,
        sample_rate=None,
        channels=None,
        gap_mode=None,
        width=None,
        height=None,
        audio_codec=None,
    )

    ts = _first(raw, ["timeline_start", "timeline_start_ms", "origin_start"])
    if ts is not None:
        manifest.timeline_start = parse_time(ts, field="timeline_start")

    fps_val = _first(options, ["fps", "frame_rate"])
    if fps_val is not None:
        manifest.fps = parse_time(fps_val, field="options.fps")
        if manifest.fps <= 0:
            raise ManifestError("options.fps 必须为正数")

    manifest.sample_rate = _parse_optional_int(
        _first(options, ["audio_sample_rate", "sample_rate", "audio_sr"]),
        "audio_sample_rate", "options")
    if manifest.sample_rate is not None and manifest.sample_rate <= 0:
        raise ManifestError("options.audio_sample_rate 必须为正数")

    manifest.channels = _parse_optional_int(
        _first(options, ["audio_channels", "channels"]), "audio_channels", "options")
    if manifest.channels is not None and manifest.channels not in (1, 2):
        raise ManifestError("options.audio_channels 目前只支持 1 或 2")

    gap_mode = _first(options, ["gap_mode", "gap_strategy"])
    if gap_mode is not None:
        gap_mode = str(gap_mode).strip().lower()
        if gap_mode not in ("black", "hold"):
            raise ManifestError('options.gap_mode 只支持 "black" 或 "hold"')
        manifest.gap_mode = gap_mode

    manifest.width = _parse_optional_int(_first(options, ["width", "video_width"]), "width", "options")
    manifest.height = _parse_optional_int(_first(options, ["height", "video_height"]), "height", "options")
    if (manifest.width is None) != (manifest.height is None):
        raise ManifestError("options.width 与 options.height 必须同时给出")
    if manifest.width is not None and (manifest.width <= 0 or manifest.height is not None and manifest.height <= 0):
        raise ManifestError("options.width/height 必须为正数")

    codec = _first(options, ["audio_codec", "codec"])
    if codec is not None:
        codec = str(codec).strip().lower()
        if codec not in ("aac", "pcm", "pcm_s16le"):
            raise ManifestError('options.audio_codec 只支持 "aac" 或 "pcm"')
        manifest.audio_codec = "pcm" if codec in ("pcm", "pcm_s16le") else "aac"

    seen_ids: dict[str, int] = {}
    for i, seg_raw in enumerate(seg_raw_list):
        ctx = f"segments[{i}]"
        if not isinstance(seg_raw, dict):
            raise ManifestError(f"{ctx} 必须是对象")

        seg_id = _first(seg_raw, ["id", "name", "segment_id"])
        seg_id = str(seg_id).strip() if seg_id is not None else f"seg-{i + 1}"
        if seg_id in seen_ids:
            seen_ids[seg_id] += 1
            seg_id = f"{seg_id}#{seen_ids[seg_id]}"
        else:
            seen_ids[seg_id] = 1

        label = _first(seg_raw, ["label", "title", "description"])
        label = str(label) if label is not None else None

        file_raw = _first(seg_raw, ["file", "path", "src", "source"])
        if file_raw is None or not str(file_raw).strip():
            raise ManifestError(f"段 {seg_id}: 缺少 file 字段")
        file_raw = str(file_raw).strip()

        origin_val = _first(seg_raw, ["origin", "collection_start", "start_origin", "clock_start"])
        if origin_val is None:
            raise ManifestError(f"段 {seg_id}: 缺少 origin (采集起点) 字段")
        origin = _parse_required_time(origin_val, "origin", seg_id)

        range_obj = seg_raw.get("range")
        if range_obj is None:
            range_obj = seg_raw.get("interval") or {}
        if isinstance(range_obj, str):
            # 允许 "in/out" 之外的简写 "1.0:3.5"? 不支持; 字符串区间请用对象。
            raise ManifestError(f"段 {seg_id}: range 必须是含 in/out 的对象")
        if range_obj is None:
            range_obj = {}
        if not isinstance(range_obj, dict):
            raise ManifestError(f"段 {seg_id}: range 必须是对象")

        in_val = _first(range_obj, ["in", "start", "from", "begin"])
        if in_val is None:
            in_val = _first(seg_raw, ["in", "start_in", "src_in"])
        out_val = _first(range_obj, ["out", "end", "to", "finish"])
        if out_val is None:
            out_val = _first(seg_raw, ["out", "end_out", "src_out"])
        dur_val = _first(range_obj, ["duration", "dur"])
        if dur_val is None:
            dur_val = _first(seg_raw, ["duration", "dur"])

        if in_val is None:
            raise ManifestError(f"段 {seg_id}: 选用区间缺少 in (文件内起点)")
        src_in = _parse_required_time(in_val, "range.in", seg_id)
        if out_val is None:
            if dur_val is None:
                raise ManifestError(f"段 {seg_id}: 选用区间缺少 out (文件内终点), 也未提供 duration")
            src_dur = _parse_required_time(dur_val, "range.duration", seg_id)
            if src_dur <= 0:
                raise ManifestError(f"段 {seg_id}: range.duration 必须为正数")
            src_out = src_in + src_dur
        else:
            src_out = _parse_required_time(out_val, "range.out", seg_id)

        if src_out <= src_in:
            raise ManifestError(
                f"段 {seg_id}: 选用区间不合法: in={src_in} 必须小于 out={src_out}")
        if src_in < 0:
            raise ManifestError(f"段 {seg_id}: range.in 不能为负: {src_in}")

        path = manifest.resolve_path(file_raw)
        manifest.segments.append(SegmentInput(
            index=i,
            seg_id=seg_id,
            label=label,
            file_raw=file_raw,
            path=path,
            origin=origin,
            src_in=src_in,
            src_out=src_out,
            raw=seg_raw,
        ))

    return manifest
