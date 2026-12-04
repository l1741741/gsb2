"""检查区间的解析与取样边界裁决。

区间用“请求时间”表达（秒，或 mm:ss[.fff] / hh:mm:ss），例如 ``0.5-3.5``。
工具把请求边界换算成完整源帧索引 [i0, i1)，并对片尾越界、空区间给出
显式状态，而不是静默截断或崩溃。
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from typing import Any

from .probe import VideoInfo

# 状态枚举
ST_OK = "ok"                  # 区间完整落在片尾之前
ST_TRUNCATED = "truncated_tail"  # 终点超出片尾，已夹到片尾，只取到可用帧
ST_OUT_OF_RANGE = "out_of_range"  # 起点已在片尾之外
ST_EMPTY = "empty"           # 起止为空 / 长度为 0 / 不足一帧
ST_INVALID = "invalid"        # 无法解析或起点为负等

_EPS = 1e-6


def parse_time_token(token: str) -> float:
    """解析 ``12.5``、``1:05``、``1:05.500``、``01:02:03`` 为秒。"""
    t = token.strip()
    if not t:
        raise ValueError("空时间")
    if re.fullmatch(r"[+-]?\d+(\.\d+)?", t):
        return float(t)
    parts = t.split(":")
    if not 1 <= len(parts) <= 3:
        raise ValueError(f"无法解析时间: {token!r}")
    try:
        nums = [float(p) for p in parts]
    except ValueError as exc:
        raise ValueError(f"无法解析时间: {token!r}") from exc
    if any(n < 0 for n in nums):
        raise ValueError(f"时间不能为负: {token!r}")
    if len(nums) == 2:  # mm:ss[.fff]
        return nums[0] * 60.0 + nums[1]
    if len(nums) == 3:  # hh:mm:ss
        return nums[0] * 3600.0 + nums[1] * 60.0 + nums[2]
    return nums[0]


def parse_interval_text(text: str) -> tuple[float, float]:
    """解析 ``START-END`` 形式的区间（分隔符为第一个 ``-``）。"""
    s = text.strip()
    if "-" not in s:
        raise ValueError(
            f"区间格式应为 起始-结束（秒或 mm:ss），收到 {text!r}，例如 '1.0-3.5'"
        )
    start_s, end_s = s.split("-", 1)
    start = parse_time_token(start_s)
    end = parse_time_token(end_s)
    return start, end


@dataclass
class IntervalSpec:
    id: str
    text: str
    start_req: float
    end_req: float

    @classmethod
    def from_text(cls, text: str, index: int, spec_id: str | None = None) -> "IntervalSpec":
        start, end = parse_interval_text(text)
        return cls(id=spec_id or f"i{index:02d}", text=text.strip(),
                   start_req=start, end_req=end)

    @classmethod
    def from_dict(cls, d: dict[str, Any], index: int) -> "IntervalSpec":
        if "start" not in d or "end" not in d:
            raise ValueError(f"区间定义缺少 start/end: {d!r}")
        start = float(d["start"])
        end = float(d["end"])
        sid = str(d.get("id") or f"i{index:02d}")
        text = d.get("text") or f"{start:g}-{end:g}"
        return cls(id=sanitize_id(sid), text=str(text), start_req=start, end_req=end)


def sanitize_id(raw: str) -> str:
    s = re.sub(r"[^A-Za-z0-9_.-]+", "_", str(raw)).strip("._")
    return s or "interval"


@dataclass
class ResolvedInterval:
    spec: IntervalSpec
    status: str
    reason: str = ""
    start_req: float = 0.0
    end_req: float = 0.0
    start_eff: float | None = None     # 实际取样起点时间（首帧时刻）
    end_eff: float | None = None        # 实际取样终点（夹到片尾后的请求终点）
    i0: int | None = None               # 首个源帧全局索引（含）
    i1: int | None = None               # 末个源帧全局索引（不含）
    n_expected: int = 0
    end_clamped: bool = False
    warnings: list[str] = field(default_factory=list)

    @property
    def usable(self) -> bool:
        return self.status in (ST_OK, ST_TRUNCATED) and self.n_expected > 0

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.spec.id,
            "spec": self.spec.text,
            "requested_start": self.start_req,
            "requested_end": self.end_req,
            "status": self.status,
            "reason": self.reason,
            "start_time_effective": self.start_eff,
            "end_time_effective": self.end_eff,
            "start_frame": self.i0,
            "end_frame_exclusive": self.i1,
            "expected_frames": self.n_expected,
            "end_clamped_to_duration": self.end_clamped,
            "warnings": self.warnings,
        }


def resolve_interval(spec: IntervalSpec, info: VideoInfo) -> ResolvedInterval:
    """把请求时间换算为源帧索引并裁决边界状态。"""
    ri = ResolvedInterval(spec=spec, status=ST_OK,
                          start_req=spec.start_req, end_req=spec.end_req)
    fps = info.fps if info.fps > 0 else 0.0

    if spec.start_req < -_EPS:
        ri.status = ST_INVALID
        ri.reason = f"起点为负: {spec.start_req}"
        return ri
    if spec.end_req <= spec.start_req + _EPS:
        ri.status = ST_EMPTY
        ri.reason = (f"区间为空：起点 {spec.start_req:g}s 不早于终点 "
                     f"{spec.end_req:g}s")
        return ri

    duration = info.duration
    total_est = info.frame_count_estimate

    # 起点已在片尾之外
    if duration is not None and spec.start_req >= duration - _EPS:
        ri.status = ST_OUT_OF_RANGE
        ri.reason = (f"起点 {spec.start_req:g}s 已到达/超过片尾 "
                     f"({duration:.3f}s)，没有可取的源帧")
        ri.start_eff = duration
        return ri
    if total_est is not None and fps > 0:
        i0_guess = math.ceil(spec.start_req * fps - 1e-6)
        if i0_guess >= total_est:
            ri.status = ST_OUT_OF_RANGE
            ri.reason = (f"起点对应源帧 #{i0_guess}，超出声明总帧数 {total_est}")
            return ri

    end_req = spec.end_req
    if duration is not None and end_req > duration + _EPS:
        end_req = duration
        ri.end_clamped = True
        ri.status = ST_TRUNCATED
        ri.warnings.append(
            f"终点 {spec.end_req:g}s 超出片尾 {duration:.3f}s，已夹取到片尾；"
            "实际可用帧以解码结果为准"
        )

    if fps <= 0:
        ri.status = ST_INVALID
        ri.reason = "无法确定固定帧率，不能换算源帧号"
        return ri

    i0 = max(0, math.ceil(spec.start_req * fps - 1e-6))
    i1 = max(i0, math.ceil(end_req * fps - 1e-6))

    # 不足一帧（请求区间短于一个帧周期且起点不对齐时，ceil 可能仍给出 1 帧；
    # 若换算后没有帧则按空区间处理）
    if i1 <= i0:
        ri.status = ST_EMPTY
        ri.reason = (f"请求区间 {spec.start_req:g}-{spec.end_req:g}s 不足一个源帧周期 "
                     f"(1/{fps:g}s)，没有完整源帧")
        return ri

    ri.i0, ri.i1 = i0, i1
    ri.n_expected = i1 - i0
    ri.start_eff = i0 / fps
    ri.end_eff = i1 / fps  # 末帧之后的理论边界
    if abs(ri.start_eff - spec.start_req) > 1e-6:
        ri.warnings.append(
            f"请求起点 {spec.start_req:g}s 未对齐帧边界，实际从源帧 #{i0} "
            f"（{ri.start_eff:.6f}s）开始取完整帧"
        )
    if ri.end_clamped:
        ri.reason = "终点越界，按片尾实际可用帧取样"
    return ri


def load_specs_file(path: str) -> list[IntervalSpec]:
    import json
    with open(path, "r", encoding="utf-8") as fh:
        data = json.load(fh)
    if isinstance(data, dict) and "intervals" in data:
        raw_list = data["intervals"]
    elif isinstance(data, list):
        raw_list = data
    else:
        raise ValueError("区间规格文件应为 {\"intervals\": [...]} 或区间数组")
    specs: list[IntervalSpec] = []
    for idx, item in enumerate(raw_list, start=1):
        if isinstance(item, str):
            specs.append(IntervalSpec.from_text(item, idx))
        elif isinstance(item, dict):
            specs.append(IntervalSpec.from_dict(item, idx))
        else:
            raise ValueError(f"第 {idx} 个区间定义格式无法识别: {item!r}")
    return specs
