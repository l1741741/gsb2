"""编辑速度曲线计划的解析与求值。

计划是一个 JSON 文件, 描述**输出时间轴**上的采样点 (接触表格子) 与若干
分段速度曲线。每一段把输出时间 ``t_out`` 映射到源片时间 ``t_src``::

    t_src = S(t_out)

- ``rate`` 段:   S(t) = source_at_start + rate * (t - start), rate 带符号
                  (正=正放, 负=倒放, 0=停格);
- ``freeze`` 段: 整段保持同一个源时间 (停格);
- ``ease`` 段:   在 source_start -> source_end 之间按缓动函数走完整段
                  (source_end < source_start 即倒放缓动);
- ``keyframes``: 任意 (输出时刻, 源时刻) 关键点折线, 可在一段内多次变速、
                  换向、再次经过同一位置。

段与段之间允许留空 (输出时间断点 -> 该区间内的采样查不到曲线) 或在边界
发生源时间跳变 (剪辑断点), 这些都会进入诊断报告而不是被悄悄抹平。
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from . import SCHEMA

TIME_EPS = 1e-9
LOOKUP_EPS = 1e-7
JUMP_EPS = 1e-4


class PlanError(ValueError):
    pass


# ---------- 缓动函数 ----------

def ease_linear(u: float) -> float:
    return u


def ease_in(u: float) -> float:
    return u * u


def ease_out(u: float) -> float:
    return 1.0 - (1.0 - u) * (1.0 - u)


def ease_in_out(u: float) -> float:
    if u < 0.5:
        return 2.0 * u * u
    return 1.0 - (-2.0 * u + 2.0) ** 2 / 2.0


def ease_smoothstep(u: float) -> float:
    return 3.0 * u * u - 2.0 * u * u * u


EASINGS = {
    "linear": ease_linear,
    "ease_in": ease_in,
    "ease_out": ease_out,
    "ease_in_out": ease_in_out,
    "smoothstep": ease_smoothstep,
}


def _ease_derivative(name: str, u: float) -> float:
    if name == "linear":
        return 1.0
    if name == "ease_in":
        return 2.0 * u
    if name == "ease_out":
        return 2.0 * (1.0 - u)
    if name == "ease_in_out":
        return 4.0 * u if u < 0.5 else 4.0 * (1.0 - u)
    if name == "smoothstep":
        return 6.0 * u * (1.0 - u)
    return 1.0


# ---------- 数据模型 ----------

@dataclass
class Sample:
    t: float
    sid: Optional[str] = None
    note: Optional[str] = None
    generated: bool = False


@dataclass
class CurveEval:
    src_time: float
    speed: float           # d(t_src)/d(t_out), 带符号; 0 表示停格
    segment_id: str
    kind: str
    u: float               # 段内归一化位置 (keyframes 为所在折线段 u)


@dataclass
class Segment:
    sid: str
    kind: str
    start: float
    end: float
    # rate / freeze
    rate: Optional[float] = None
    source_at_start: Optional[float] = None
    source_const: Optional[float] = None
    # ease
    source_end: Optional[float] = None
    easing: str = "linear"
    # keyframes: [(out_t, src_t), ...] 已按 out_t 排序
    keyframes: List[Tuple[float, float]] = field(default_factory=list)
    raw: Dict[str, Any] = field(default_factory=dict)
    degenerate: bool = False
    degenerate_code: Optional[str] = None
    degenerate_message: Optional[str] = None

    @property
    def duration(self) -> float:
        return self.end - self.start

    def covers(self, t: float, eps: float = LOOKUP_EPS) -> bool:
        return self.start - eps <= t <= self.end + eps

    def evaluate(self, t: float) -> CurveEval:
        t = min(max(t, self.start), self.end)
        if self.kind == "freeze":
            return CurveEval(self.source_const, 0.0, self.sid, "freeze", 0.0)
        if self.kind == "rate":
            u = 0.0 if self.duration == 0 else (t - self.start) / self.duration
            return CurveEval(self.source_at_start + self.rate * (t - self.start),
                             self.rate, self.sid, "rate", u)
        if self.kind == "ease":
            u = 0.0 if self.duration == 0 else (t - self.start) / self.duration
            ease_fn = EASINGS[self.easing]
            span = self.source_end - self.source_at_start
            src = self.source_at_start + span * ease_fn(u)
            speed = span * _ease_derivative(self.easing, u) / self.duration
            return CurveEval(src, speed, self.sid, f"ease:{self.easing}", u)
        if self.kind == "keyframes":
            kfs = self.keyframes
            if t <= kfs[0][0]:
                t0, s0 = kfs[0]
                t1, s1 = kfs[1]
            elif t >= kfs[-1][0]:
                t0, s0 = kfs[-2]
                t1, s1 = kfs[-1]
            else:
                t0 = s0 = t1 = s1 = 0.0
                for i in range(len(kfs) - 1):
                    if kfs[i][0] <= t <= kfs[i + 1][0]:
                        t0, s0 = kfs[i]
                        t1, s1 = kfs[i + 1]
                        break
            dt = t1 - t0
            u = 0.0 if dt == 0 else (t - t0) / dt
            src = s0 + (s1 - s0) * u
            speed = 0.0 if dt == 0 else (s1 - s0) / dt
            return CurveEval(src, speed, self.sid, "keyframes", u)
        raise PlanError(f"未知段类型: {self.kind}")


@dataclass
class SheetConfig:
    title: Optional[str] = None
    columns: int = 0                 # 0 = 自动
    cell_width: int = 0             # 0 = 源原生宽度 (受 max_cell_width 约束)
    max_cell_width: int = 1280
    max_sheet_width: int = 2600
    cells_per_sheet: int = 12
    label_scale: int = 2
    margin: int = 24
    gap: int = 18

    @classmethod
    def from_dict(cls, d: Optional[Dict[str, Any]]) -> "SheetConfig":
        d = d or {}
        known = {f for f in cls.__dataclass_fields__}  # type: ignore[attr-defined]
        kwargs = {k: v for k, v in d.items() if k in known}
        cfg = cls(**kwargs)
        if cfg.cells_per_sheet < 1:
            raise PlanError("sheet.cells_per_sheet 必须 >= 1")
        if cfg.label_scale < 1 or cfg.label_scale > 6:
            raise PlanError("sheet.label_scale 取值 1..6")
        return cfg


@dataclass
class Plan:
    raw: Dict[str, Any]
    samples: List[Sample]
    segments: List[Segment]
    sheet: SheetConfig
    snap_eps: float = 1e-6
    jump_eps: float = JUMP_EPS
    source: Optional[str] = None
    plan_path: Optional[Path] = None

    def segment_at(self, t: float) -> Optional[Segment]:
        """返回覆盖输出时刻 t 的段; 边界点优先取从该点开始的后一段。"""
        chosen: Optional[Segment] = None
        for seg in self.segments:  # 已按 start 排序
            if seg.start <= t + LOOKUP_EPS:
                if seg.covers(t):
                    chosen = seg
            else:
                break
        return chosen

    def evaluate(self, t: float) -> Optional[CurveEval]:
        seg = self.segment_at(t)
        if seg is None:
            return None
        return seg.evaluate(t)


# ---------- 加载与规范化 ----------

def load_plan(path: Union[str, Path, Dict[str, Any]]) -> Plan:
    if isinstance(path, dict):
        data = path
        plan_path = None
    else:
        plan_path = Path(path)
        try:
            data = json.loads(plan_path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as exc:
            raise PlanError(f"计划文件不是合法 JSON: {plan_path}: {exc}") from exc
    if not isinstance(data, dict):
        raise PlanError("计划顶层必须是 JSON 对象")
    segments = [_parse_segment(i, raw) for i, raw in enumerate(data.get("segments") or [])]
    segments.sort(key=lambda s: (s.start, s.end))
    _check_overlaps(segments)
    samples = _parse_samples(data, segments)
    sheet = SheetConfig.from_dict(data.get("sheet"))
    snap_eps = float(data.get("snap_eps", 1e-6))
    jump_eps = float(data.get("jump_eps", JUMP_EPS))
    if snap_eps < 0 or jump_eps < 0:
        raise PlanError("eps 不能为负")
    return Plan(raw=data, samples=samples, segments=segments, sheet=sheet,
                snap_eps=snap_eps, jump_eps=jump_eps,
                source=data.get("source"), plan_path=plan_path)


def _parse_segment(i: int, raw: Any) -> Segment:
    if not isinstance(raw, dict):
        raise PlanError(f"segments[{i}] 必须是对象")
    sid = str(raw.get("id") or raw.get("name") or f"seg{i + 1}")
    kind = str(raw.get("kind") or raw.get("type") or "rate").lower()
    try:
        start = float(raw["start"])
        end = float(raw["end"])
    except (KeyError, TypeError, ValueError) as exc:
        raise PlanError(f"段 {sid}: 缺少或非法的 start/end") from exc

    seg = Segment(sid=sid, kind=kind, start=start, end=end, raw=raw)

    def fnum(*names: str) -> Optional[float]:
        for n in names:
            if n in raw and raw[n] is not None:
                return float(raw[n])
        return None

    if kind in ("rate", "constant", "linear"):
        seg.kind = "rate"
        seg.source_at_start = fnum("source_at_start", "source_start", "src_start", "anchor")
        rate = fnum("rate", "speed", "velocity")
        source_end = fnum("source_end", "src_end")
        if rate is None:
            if seg.source_at_start is None or source_end is None:
                raise PlanError(
                    f"段 {sid}: rate 段需要 rate, 或同时给出 source_at_start 与 source_end")
            if end - start == 0:
                rate = 0.0
            else:
                rate = (source_end - seg.source_at_start) / (end - start)
        seg.rate = rate
        if seg.source_at_start is None:
            seg.source_at_start = 0.0
        if abs(rate) <= 1e-12:
            seg.degenerate = True
            seg.degenerate_code = "zero_rate"
            seg.degenerate_message = f"段 {sid} 的速率为 0, 曲线退化为停格"

    elif kind == "freeze" or kind == "hold" or kind == "stop":
        seg.kind = "freeze"
        const = fnum("source", "source_time", "source_at", "frame_source",
                     "source_at_start", "source_start")
        if const is None:
            raise PlanError(f"段 {sid}: freeze 段需要 source (保持的源时间)")
        seg.source_const = const

    elif kind in ("ease", "easing", "curve"):
        seg.kind = "ease"
        seg.source_at_start = fnum("source_at_start", "source_start", "src_start")
        seg.source_end = fnum("source_end", "src_end")
        easing = str(raw.get("easing") or raw.get("ease") or "smoothstep").lower()
        if easing not in EASINGS:
            raise PlanError(f"段 {sid}: 未知缓动 {easing}; 可选 {sorted(EASINGS)}")
        seg.easing = easing
        if seg.source_at_start is None or seg.source_end is None:
            raise PlanError(f"段 {sid}: ease 段需要 source_start 与 source_end")
        if abs(seg.source_end - seg.source_at_start) <= 1e-12:
            seg.degenerate = True
            seg.degenerate_code = "zero_source_span"
            seg.degenerate_message = f"段 {sid}: 源时间跨度为 0, 缓动曲线退化為停格"

    elif kind in ("keyframes", "keyframe", "polyline"):
        seg.kind = "keyframes"
        kfs_raw = raw.get("keyframes") or raw.get("keys") or []
        if len(kfs_raw) < 2:
            raise PlanError(f"段 {sid}: keyframes 至少需要 2 个关键点")
        kfs: List[Tuple[float, float]] = []
        for j, k in enumerate(kfs_raw):
            if not isinstance(k, dict):
                raise PlanError(f"段 {sid} keyframes[{j}] 必须是对象 {{t, src}}")
            try:
                kt, ks = float(k["t"]), float(k["src"])
            except (KeyError, TypeError, ValueError) as exc:
                raise PlanError(f"段 {sid} keyframes[{j}] 缺少 t/src") from exc
            kfs.append((kt, ks))
        kfs.sort(key=lambda p: p[0])
        for j in range(1, len(kfs)):
            if abs(kfs[j][0] - kfs[j - 1][0]) <= TIME_EPS:
                raise PlanError(f"段 {sid}: 关键点输出时间重复: {kfs[j][0]}")
        seg.keyframes = kfs
        # 段区间默认对齐关键点首末
        if "start" not in raw:
            seg.start = kfs[0][0]
        if "end" not in raw:
            seg.end = kfs[-1][0]
        for j in range(1, len(kfs)):
            if abs(kfs[j][1] - kfs[j - 1][1]) <= 1e-12:
                seg.degenerate = True
                seg.degenerate_code = "hold_piece"
                seg.degenerate_message = (
                    f"段 {sid}: 关键点 {kfs[j-1][0]:.3f}->{kfs[j][0]:.3f} "
                    f"源时间不变 ({kfs[j][1]:.3f}), 段内存在停格")
                break
    else:
        raise PlanError(f"段 {sid}: 未知 kind={kind!r}")

    if seg.end - seg.start <= TIME_EPS:
        seg.degenerate = True
        if seg.degenerate_code is None:
            seg.degenerate_code = "zero_duration"
        seg.degenerate_message = seg.degenerate_message or f"段 {sid}: 输出时长为 0"
    return seg


def _check_overlaps(segments: List[Segment]) -> None:
    for i in range(1, len(segments)):
        prev, cur = segments[i - 1], segments[i]
        if cur.start < prev.end - LOOKUP_EPS:
            raise PlanError(
                f"分段时间重叠: 段 {prev.sid} 结束于 {prev.end}, "
                f"段 {cur.sid} 开始于 {cur.start}")


def _parse_samples(data: Dict[str, Any], segments: List[Segment]) -> List[Sample]:
    raw_samples = data.get("samples")
    samples: List[Sample] = []
    if raw_samples:
        for i, item in enumerate(raw_samples):
            if isinstance(item, (int, float)):
                samples.append(Sample(t=float(item), sid=f"s{i + 1:03d}"))
            elif isinstance(item, dict):
                if "t" not in item or item["t"] is None:
                    raise PlanError(f"samples[{i}] 缺少 t")
                samples.append(Sample(
                    t=float(item["t"]),
                    sid=str(item.get("id") or f"s{i + 1:03d}"),
                    note=item.get("note") or item.get("label"),
                ))
            else:
                raise PlanError(f"samples[{i}] 格式非法")
    else:
        step = data.get("sample_step")
        count = data.get("sample_count")
        if step is None and count is None:
            raise PlanError(
                "计划需要 samples 输出时间点列表; 或提供 sample_step / sample_count 自动生成")
        starts = [s.start for s in segments]
        ends = [s.end for s in segments]
        t0 = float(data.get("output_start", min(starts) if starts else 0.0))
        t1 = float(data.get("output_end", max(ends) if ends else 0.0))
        if t1 < t0:
            raise PlanError("output_end < output_start")
        if step is not None:
            step = float(step)
            if step <= 0:
                raise PlanError("sample_step 必须 > 0")
            n = int(round((t1 - t0) / step))
            for k in range(n + 1):
                samples.append(Sample(t=t0 + k * step, sid=f"auto{k + 1:03d}",
                                      generated=True))
        else:
            count = int(count)
            if count < 1:
                raise PlanError("sample_count 必须 >= 1")
            for k in range(count):
                t = t0 if count == 1 else t0 + (t1 - t0) * k / (count - 1)
                samples.append(Sample(t=t, sid=f"auto{k + 1:03d}", generated=True))
    samples.sort(key=lambda s: s.t)
    return samples


def parse_times_csv(text: str) -> List[Sample]:
    """CLI ``--times`` 用: 逗号分隔的输出时刻。"""
    out: List[Sample] = []
    for i, part in enumerate(text.split(","), start=1):
        part = part.strip()
        if not part:
            continue
        out.append(Sample(t=float(part), sid=f"cli{i:03d}"))
    if not out:
        raise PlanError("--times 没有解析到任何时刻")
    return out


# ---------- 曲线诊断 ----------

def analyze_curve(plan: Plan) -> Dict[str, Any]:
    """只基于曲线本身的诊断: 退化段 / 输出断点 / 换向与停格行为。"""
    degenerate: List[Dict[str, Any]] = []
    freezes: List[Dict[str, Any]] = []
    for seg in plan.segments:
        if seg.degenerate:
            degenerate.append({
                "segment_id": seg.sid,
                "code": seg.degenerate_code,
                "message": seg.degenerate_message,
                "start": seg.start, "end": seg.end,
            })
        if seg.kind == "freeze":
            freezes.append({"segment_id": seg.sid, "start": seg.start,
                            "end": seg.end, "source_time": seg.source_const})
        if seg.kind == "keyframes":
            for j in range(1, len(seg.keyframes)):
                if seg.keyframes[j][1] < seg.keyframes[j - 1][1] - 1e-9:
                    pass  # 倒放是合法曲线行为, 由 direction_changes 体现
    breakpoints: List[Dict[str, Any]] = []
    direction_changes: List[Dict[str, Any]] = []
    segs = [s for s in plan.segments if s.duration > TIME_EPS or s.kind == "freeze"]
    for i in range(1, len(segs)):
        prev, cur = segs[i - 1], segs[i]
        gap = cur.start - prev.end
        if gap > plan.jump_eps:
            breakpoints.append({
                "type": "coverage_gap",
                "message": f"输出时间轴在 {prev.end:.3f}s..{cur.start:.3f}s 没有曲线覆盖 "
                           f"(缺口 {gap:.3f}s), 落在其中的采样将标记为无曲线",
                "start": prev.end, "end": cur.start, "length": gap,
                "prev_segment": prev.sid, "next_segment": cur.sid,
            })
        elif abs(gap) <= plan.jump_eps:
            try:
                left = prev.evaluate(prev.end)
                right = cur.evaluate(cur.start)
            except PlanError:
                continue
            delta = right.src_time - left.src_time
            if abs(delta) > plan.jump_eps:
                breakpoints.append({
                    "type": "mapping_jump",
                    "message": f"输出时刻 {cur.start:.3f}s 处源时间从 "
                               f"{left.src_time:.3f}s 跳到 {right.src_time:.3f}s "
                               f"(Δ={delta:+.3f}s), 属于剪辑/曲线断点",
                    "at_out": cur.start,
                    "left_src": left.src_time, "right_src": right.src_time,
                    "delta_src": delta,
                    "prev_segment": prev.sid, "next_segment": cur.sid,
                })
            if (left.speed < -1e-9 and right.speed > 1e-9) or \
               (left.speed > 1e-9 and right.speed < -1e-9):
                direction_changes.append({
                    "at_out": cur.start,
                    "from_speed": left.speed, "to_speed": right.speed,
                    "message": f"在输出 {cur.start:.3f}s 处播放方向反转 "
                               f"({left.speed:+.2f} -> {right.speed:+.2f})",
                })
    # 采样时间范围两端的覆盖缺口 (首段之前 / 末段之后仍有输出时刻)
    if plan.samples and segs:
        t_lo = min(s.t for s in plan.samples)
        t_hi = max(s.t for s in plan.samples)
        first, last = segs[0], segs[-1]
        if first.start - t_lo > plan.jump_eps:
            length = first.start - t_lo
            breakpoints.append({
                "type": "coverage_gap", "position": "leading",
                "message": f"最早采样 {t_lo:.3f}s 早于第一段起点 {first.start:.3f}s "
                           f"(缺口 {length:.3f}s), 这些输出时刻无曲线",
                "start": t_lo, "end": first.start, "length": length,
                "next_segment": first.sid,
            })
        if t_hi - last.end > plan.jump_eps:
            length = t_hi - last.end
            breakpoints.append({
                "type": "coverage_gap", "position": "trailing",
                "message": f"最晚采样 {t_hi:.3f}s 晚于最后一段终点 {last.end:.3f}s "
                           f"(缺口 {length:.3f}s), 这些输出时刻无曲线",
                "start": last.end, "end": t_hi, "length": length,
                "prev_segment": last.sid,
            })
    # 段内关键帧换向
    for seg in plan.segments:
        if seg.kind != "keyframes":
            continue
        for j in range(1, len(seg.keyframes) - 1):
            s0 = seg.keyframes[j][1] - seg.keyframes[j - 1][1]
            s1 = seg.keyframes[j + 1][1] - seg.keyframes[j][1]
            if s0 * s1 < 0:
                direction_changes.append({
                    "at_out": seg.keyframes[j][0],
                    "from_speed": s0 / max(1e-12, seg.keyframes[j][0] - seg.keyframes[j - 1][0]),
                    "to_speed": s1 / max(1e-12, seg.keyframes[j + 1][0] - seg.keyframes[j][0]),
                    "message": f"段 {seg.sid} 在输出 {seg.keyframes[j][0]:.3f}s 处换向",
                })
    return {
        "degenerate_segments": degenerate,
        "freeze_segments": freezes,
        "breakpoints": breakpoints,
        "direction_changes": direction_changes,
    }
