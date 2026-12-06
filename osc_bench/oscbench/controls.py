"""控制序列：以绝对采样时刻定义的频率 / 振幅 / 脉宽控制点。

时间约定（全工具统一）
----------------------
* 所有控制点的 ``t`` 都是**绝对采样下标**（从整段第 0 个采样开始），
  不是秒、也不是块内位置。``t=0`` 必须有第一个控制点。
* 相邻控制点之间是一段：``shape="linear"``（默认）按采样位置线性插值；
  ``shape="hold"`` 保持出发点的值直到下一个控制点所在采样。
* 相位以“周”为单位（``p in [0,1)``），约定初相位 ``phase0_cycles=0``：
  锯齿 ``y = 2p - 1``（p=0 时为 -1，随后上升）；
  方波 ``y = +1`` 当 ``p < duty``，否则 ``-1``（正脉冲从 p=0 开始）。
* 频率段对相位的推进用区间积分：第 k 个采样到第 k+1 个采样之间，
  线性段取区间中点频率，恒定段取保持值，因此相位只由绝对采样序列决定，
  与分块大小、是否只导出中间段无关。
"""

from __future__ import annotations

import json
import math
from bisect import bisect_right
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

SAMPLE_RATES = (44100, 48000)
WAVEFORMS = ("saw", "square")
SHAPES = ("linear", "hold")

# 脉宽是周期内高电平占比，物理上必须严格位于 (0, 1)。
# 0 与 1 是退化为直流的边界，按“超范围/无效”处理；0.001、0.999 这类
# 接近两端的设置是有效输入。
DUTY_MIN_EXCLUSIVE = 0.0
DUTY_MAX_EXCLUSIVE = 1.0


class ControlError(ValueError):
    """控制输入不合法（范围、时序、 schema 等）。"""


def _is_real_number(x: Any) -> bool:
    return isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(float(x))


def _as_sample_index(x: Any, what: str) -> int:
    if isinstance(x, bool) or not isinstance(x, (int, float)):
        raise ControlError(f"{what} 必须是整数采样下标，收到 {x!r}")
    if float(x) != int(x):
        raise ControlError(f"{what} 必须是整数采样下标，收到 {x!r}（不接受小数）")
    return int(x)


@dataclass(frozen=True)
class Point:
    t: int
    v: float
    shape: str = "linear"  # 从本点到下一点之间的段类型


class ParamTrack:
    """一条按绝对采样下标排布的参数控制轨。"""

    def __init__(
        self,
        name: str,
        points: list[Point],
        n_samples: int,
        validator: Callable[[float, int], None] | None = None,
    ) -> None:
        if not points:
            raise ControlError(f"控制轨 {name!r} 至少需要一个控制点")
        self.name = name
        self.points = list(points)
        self.n = n_samples
        ts = [p.t for p in self.points]
        if ts[0] != 0:
            raise ControlError(
                f"控制轨 {name!r} 第一个控制点必须位于 t=0（绝对采样 0），收到 t={ts[0]}"
            )
        for i, p in enumerate(self.points):
            if p.t < 0 or p.t > n_samples:
                raise ControlError(
                    f"控制轨 {name!r} 控制点 #{i} t={p.t} 超出整段范围 [0, {n_samples}]"
                )
            if i > 0 and p.t <= ts[i - 1]:
                raise ControlError(
                    f"控制轨 {name!r} 控制点时间必须严格递增：t={ts[i - 1]} 之后收到 t={p.t}"
                )
            if p.shape not in SHAPES:
                raise ControlError(
                    f"控制轨 {name!r} t={p.t} 的 shape={p.shape!r} 非法，"
                    f"只支持 {list(SHAPES)}"
                )
            if validator is not None:
                validator(p.v, p.t)
        self.ts = ts

    # -- 采样时刻取值 -----------------------------------------------------
    def value_at(self, k: int) -> float:
        """第 k 个绝对采样时刻的参数值（控制点本身取控制点值）。"""
        ts = self.ts
        if k <= ts[0]:
            return self.points[0].v
        if k >= ts[-1]:
            return self.points[-1].v
        i = bisect_right(ts, k) - 1
        p = self.points[i]
        if p.shape == "hold":
            return p.v
        q = self.points[i + 1]
        span = q.t - p.t
        return p.v + (q.v - p.v) * (k - p.t) / span

    # -- 相位积分用 -------------------------------------------------------
    def step_integral(self, k: int) -> float:
        """参数轨迹在采样区间 [k, k+1] 上的积分（单位：参数值 × 采样数）。

        区间端点都是整数采样，因此一个步长内不会跨过内部控制点；
        线性段用区间中点值（即梯形积分的精确结果），恒定段用保持值。
        """
        ts = self.ts
        if k >= ts[-1]:
            return self.points[-1].v
        i = bisect_right(ts, k) - 1
        p = self.points[i]
        if p.shape == "hold":
            return p.v
        q = self.points[i + 1]
        span = q.t - p.t
        mid = k + 0.5
        return p.v + (q.v - p.v) * (mid - p.t) / span

    def sample_values(self, start: int = 0, count: int | None = None) -> list[float]:
        if count is None:
            count = self.n - start
        return [self.value_at(k) for k in range(start, start + count)]


@dataclass
class Spec:
    """一份完整的试听台输入。"""

    name: str
    fs: int
    n: int
    waveform: str
    frequency: ParamTrack
    amplitude: ParamTrack
    duty: ParamTrack | None
    phase0: float = 0.0
    description: str = ""
    source_path: str | None = None
    segment_start: int = 0
    segment_length: int | None = None  # None 表示导出整段
    analysis_hint: dict[str, Any] | None = None  # 报告用稳定窗口提示

    @property
    def segment_end(self) -> int:
        if self.segment_length is None:
            return self.n
        return self.segment_start + self.segment_length

    def validate_segment(self) -> None:
        if self.segment_start < 0 or self.segment_start > self.n:
            raise ControlError(
                f"导出段起点 segment.start={self.segment_start} 超出 [0, {self.n}]"
            )
        if self.segment_length is not None:
            if self.segment_length <= 0:
                raise ControlError("segment.length 必须为正整数")
            if self.segment_end > self.n:
                raise ControlError(
                    f"导出段 [{self.segment_start}, {self.segment_end}) 超出整段长度 {self.n}"
                )


def _validate_frequency(v: float, t: int, fs: int) -> None:
    if v <= 0:
        raise ControlError(f"频率控制点 t={t} 的频率 v={v} 必须为正数（Hz）")
    if v > fs / 2.0:
        raise ControlError(
            f"频率控制点 t={t} 的频率 v={v:g} Hz 超过奈奎斯特频率 {fs / 2:g} Hz；"
            "基频必须在带内（高频谐波折叠正是本工具要对比的现象）"
        )


def _validate_amplitude(v: float, t: int) -> None:
    if not (0.0 <= v <= 1.0):
        raise ControlError(
            f"振幅控制点 t={t} 的振幅 v={v} 超出 [0, 1]（振幅为线性增益）"
        )


def _validate_duty(v: float, t: int) -> None:
    if not (DUTY_MIN_EXCLUSIVE < v < DUTY_MAX_EXCLUSIVE):
        raise ControlError(
            f"脉宽控制点 t={t} 的 duty={v} 超出有效开区间 (0, 1)；"
            "接近两端的 0.001 / 0.999 等是有效设置，<=0 或 >=1 属于超范围/退化输入"
        )


def _parse_points(raw: Any, track_name: str, n: int, fs: int) -> list[Point]:
    if not isinstance(raw, list) or not raw:
        raise ControlError(f"controls.{track_name} 必须是非空控制点数组")
    validator: Callable[[float, int], None] | None = None
    if track_name == "frequency":
        validator = lambda v, t: _validate_frequency(v, t, fs)  # noqa: E731
    elif track_name == "amplitude":
        validator = _validate_amplitude
    elif track_name == "duty":
        validator = _validate_duty
    else:
        raise ControlError(f"未知控制轨 {track_name!r}，只支持 frequency/amplitude/duty")
    points: list[Point] = []
    for i, item in enumerate(raw):
        if not isinstance(item, dict):
            raise ControlError(f"controls.{track_name}[{i}] 必须是对象")
        if "t" not in item or "v" not in item:
            raise ControlError(
                f"controls.{track_name}[{i}] 必须包含采样时刻 t 与值 v"
            )
        t = _as_sample_index(item["t"], f"controls.{track_name}[{i}].t")
        v = item["v"]
        if not _is_real_number(v):
            raise ControlError(f"controls.{track_name}[{i}].v={v!r} 不是有限数值")
        shape = item.get("shape", "linear")
        if not isinstance(shape, str):
            raise ControlError(f"controls.{track_name}[{i}].shape 必须是字符串")
        points.append(Point(t=t, v=float(v), shape=shape))
    # 构造 ParamTrack 会做排序/范围/校验
    ParamTrack(track_name, points, n, validator)
    return points


def spec_from_dict(data: dict[str, Any], source_path: str | None = None) -> Spec:
    if not isinstance(data, dict):
        raise ControlError("输入文件顶层必须是 JSON 对象")
    name = str(data.get("name") or Path(source_path or "input").stem)
    fs = data.get("sample_rate", 44100)
    if isinstance(fs, bool) or not isinstance(fs, int) or fs not in SAMPLE_RATES:
        raise ControlError(
            f"sample_rate={fs!r} 不支持，只可选 {list(SAMPLE_RATES)} Hz"
        )
    if "duration_samples" in data:
        n = _as_sample_index(data["duration_samples"], "duration_samples")
    elif "duration_seconds" in data:
        ds = data["duration_seconds"]
        if not _is_real_number(ds) or ds <= 0:
            raise ControlError("duration_seconds 必须是正数")
        n = int(round(float(ds) * fs))
    else:
        raise ControlError("必须提供 duration_samples（或 duration_seconds）")
    if n <= 0:
        raise ControlError("duration_samples 必须为正整数")

    waveform = data.get("waveform", "saw")
    if waveform not in WAVEFORMS:
        raise ControlError(f"waveform={waveform!r} 不支持，只支持 {list(WAVEFORMS)}")

    controls = data.get("controls")
    if not isinstance(controls, dict):
        raise ControlError("缺少 controls 对象（至少包含 frequency 与 amplitude）")

    freq_points = _parse_points(controls.get("frequency"), "frequency", n, fs)
    amp_points = _parse_points(controls.get("amplitude"), "amplitude", n, fs)
    duty_track: ParamTrack | None = None
    if waveform == "square":
        if "duty" not in controls:
            raise ControlError("方波输入必须提供 controls.duty 脉宽控制点")
        duty_points = _parse_points(controls["duty"], "duty", n, fs)
        duty_track = ParamTrack("duty", duty_points, n, _validate_duty)
    elif "duty" in controls:
        # 锯齿波忽略脉宽；但如果给了非法 duty 仍报错，避免静默吞掉超范围输入。
        _parse_points(controls["duty"], "duty", n, fs)

    phase0 = data.get("initial_phase_cycles", 0.0)
    if not _is_real_number(phase0):
        raise ControlError("initial_phase_cycles 必须是数值（单位：周期）")
    phase0 = float(phase0) % 1.0

    seg = data.get("segment")
    seg_start, seg_len = 0, None
    if seg is not None:
        if not isinstance(seg, dict):
            raise ControlError("segment 必须是对象 {start, length?}")
        seg_start = _as_sample_index(seg.get("start", 0), "segment.start")
        if "length" in seg and seg["length"] is not None:
            seg_len = _as_sample_index(seg["length"], "segment.length")

    spec = Spec(
        name=name,
        fs=fs,
        n=n,
        waveform=waveform,
        frequency=ParamTrack("frequency", freq_points, n,
                             lambda v, t: _validate_frequency(v, t, fs)),
        amplitude=ParamTrack("amplitude", amp_points, n, _validate_amplitude),
        duty=duty_track,
        phase0=phase0,
        description=str(data.get("description", "")),
        source_path=source_path,
        segment_start=seg_start,
        segment_length=seg_len,
        analysis_hint=data.get("analysis") if isinstance(data.get("analysis"), dict) else None,
    )
    spec.validate_segment()
    return spec


def load_spec(path: str | Path) -> Spec:
    p = Path(path)
    try:
        text = p.read_text(encoding="utf-8")
    except OSError as exc:
        raise ControlError(f"无法读取输入文件 {p}: {exc}") from exc
    try:
        data = json.loads(text)
    except json.JSONDecodeError as exc:
        raise ControlError(f"输入文件 {p} 不是合法 JSON：{exc}") from exc
    return spec_from_dict(data, source_path=str(p))


def control_summary(spec: Spec) -> dict[str, Any]:
    """供报告使用的控制轨摘要（含绝对采样位置）。"""
    def track_dict(tr: ParamTrack | None) -> list[dict[str, Any]] | None:
        if tr is None:
            return None
        return [
            {"t": p.t, "time_s": p.t / spec.fs, "v": p.v, "shape": p.shape}
            for p in tr.points
        ]

    return {
        "name": spec.name,
        "description": spec.description,
        "sample_rate": spec.fs,
        "duration_samples": spec.n,
        "duration_seconds": spec.n / spec.fs,
        "waveform": spec.waveform,
        "initial_phase_cycles": spec.phase0,
        "segment": {
            "start": spec.segment_start,
            "length": spec.segment_length if spec.segment_length is not None
            else spec.n - spec.segment_start,
            "end": spec.segment_end,
        },
        "controls": {
            "frequency": track_dict(spec.frequency),
            "amplitude": track_dict(spec.amplitude),
            "duty": track_dict(spec.duty),
        },
    }
