"""控制轨引擎：合并来源、禁止区优先、强低频停顿、可调渐强/回落。

逐帧（固定更新率网格）流水线：
  audio[k]   带内低频 RMS 映射出的触发强度（0..1）
  manual[k]  手工脉冲包络（0..1，多个脉冲重叠取 max）
  combined   = max(audio, manual)      —— 重叠时最大强度只算一次上限，绝不相加
  forbidden  禁止区间内强制为 0，并清零 slew 状态与强持续计时（不溢出到下一段）
  duty FSM   连续强强度达到 max_hold_ms -> 进入 pause_ms 停顿，结束后可重新触发
  slew       attack_ms / release_ms 限制每帧升降速率，形成可调渐强与回落
  control[k] 最终归一化控制值（0..1）
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field

from .dsp import ControlGrid
from .markers import ForbidZone, MarkerTable, Pulse


@dataclass
class TrackConfig:
    # 强度映射
    gate: float = 0.05          # RMS 低于此值视为无低频
    full: float = 0.60         # RMS 达到此值映射为强度 1
    curve: float = 1.0         # gamma 曲线
    trigger_threshold: float = 0.20   # 判定“有触发”的强度门限（事件/证据用）
    # 包络 shaping
    attack_ms: float = 60.0    # 渐强时间（0 = 立即）
    release_ms: float = 180.0  # 回落时间（0 = 立即）
    # 强低频持续 -> 停顿
    strong_threshold: float = 0.70
    max_hold_ms: float = 900.0
    pause_ms: float = 700.0
    # 事件检测
    eps: float = 1e-3
    episode_merge_ms: float = 20.0


@dataclass
class DutyCycle:
    start_frame: int
    start_ms: float
    start_sample: int
    end_frame: int
    end_ms: float
    end_sample: int
    pause_ms: float


@dataclass
class PulseEvidence:
    row: int
    label: str
    time_ms: float
    duration_ms: float
    intensity: float
    start_frame: int
    start_sample: int
    end_frame: int
    end_sample: int
    audio_evidence_frames: int
    forbidden_frames: int
    total_frames: int
    classification: str  # manual_only | audio+manual | suppressed_by_forbid | partly_forbidden


@dataclass
class EngineResult:
    grid: ControlGrid
    audio: list[float]
    manual: list[float]
    combined: list[float]
    forbidden: list[bool]
    active_forbid: list[int]          # 每帧命中的禁止区下标，-1 表示无
    duty_state: list[str]             # normal | pause | forbid
    control: list[float]
    duty_cycles: list[DutyCycle] = field(default_factory=list)
    pulse_evidence: list[PulseEvidence] = field(default_factory=list)
    timeline_rows: list[dict] = field(default_factory=list)


# ---------------------------------------------------------------- 手工包络

def _pulse_shape(p: Pulse, t_ms: float) -> float:
    """单个手工脉冲的梯形目标包络；行内 attack/release 可选，缺省为平顶。"""
    d = p.duration_ms
    a = p.attack_ms if p.attack_ms is not None else 0.0
    r = p.release_ms if p.release_ms is not None else 0.0
    if a + r > d and d > 0:  # 时间不够时等比压缩，保证形状合法
        scale = d / (a + r)
        a *= scale
        r *= scale
    u = t_ms - p.time_ms
    if a > 0 and u < a:
        return max(0.0, u / a)
    if r > 0 and u > d - r:
        return max(0.0, (d - u) / r)
    return 1.0


def evaluate_manual(table: MarkerTable, grid: ControlGrid) -> list[float]:
    manual = [0.0] * grid.frames
    for p in table.pulses:
        lo = grid.frame_at_ms(p.time_ms)
        hi = grid.frame_at_ms(p.end_ms)
        lo = max(0, min(lo, grid.frames))
        hi = max(0, min(hi, grid.frames))
        for k in range(lo, hi):
            v = p.intensity * _pulse_shape(p, grid.times_ms[k])
            if v > manual[k]:
                manual[k] = v
    return manual


def build_forbid_mask(table: MarkerTable, grid: ControlGrid
                      ) -> tuple[list[bool], list[int], list[tuple[int, int, ForbidZone]]]:
    forbidden = [False] * grid.frames
    active = [-1] * grid.frames
    ranges: list[tuple[int, int, ForbidZone]] = []
    for zi, z in enumerate(table.forbids):
        lo = max(0, grid.frame_at_ms(z.start_ms))
        hi = max(0, min(grid.frame_at_ms(z.end_ms), grid.frames))
        ranges.append((lo, hi, z))
        for k in range(lo, hi):
            forbidden[k] = True
            active[k] = zi
    return forbidden, active, ranges


# ---------------------------------------------------------------- 主引擎

def run_engine(audio: list[float], table: MarkerTable, grid: ControlGrid,
               cfg: TrackConfig) -> EngineResult:
    k_n = grid.frames
    if len(audio) != k_n:
        raise ValueError(f"audio 长度 {len(audio)} 与网格帧数 {k_n} 不一致")

    manual = evaluate_manual(table, grid)
    forbidden, active_forbid, forbid_ranges = build_forbid_mask(table, grid)

    combined = [max(audio[k], manual[k]) for k in range(k_n)]
    duty_state = ["normal"] * k_n
    control = [0.0] * k_n
    duty_cycles: list[DutyCycle] = []

    dt_ms = 1000.0 / grid.rate
    up_step = (dt_ms / cfg.attack_ms) if cfg.attack_ms > 0 else float("inf")
    down_step = (dt_ms / cfg.release_ms) if cfg.release_ms > 0 else float("inf")

    y_prev = 0.0
    strong_start_ms: float | None = None
    pause_until_ms: float | None = None

    for k in range(k_n):
        t = grid.times_ms[k]

        # 1) 禁止区：最高优先级，硬归零并复位所有状态（防止越过禁区溢到下一段）
        if forbidden[k]:
            duty_state[k] = "forbid"
            control[k] = 0.0
            y_prev = 0.0
            strong_start_ms = None
            pause_until_ms = None
            continue

        # 2) 停顿状态机
        gate = combined[k]
        if pause_until_ms is not None:
            if t < pause_until_ms:
                duty_state[k] = "pause"
                gate = 0.0
            else:
                # 停顿结束，重新武装；若低频仍在则立即重新触发
                pause_until_ms = None
                strong_start_ms = None
                duty_state[k] = "normal"
        else:
            duty_state[k] = "normal"

        if pause_until_ms is None:
            if combined[k] >= cfg.strong_threshold:
                if strong_start_ms is None:
                    strong_start_ms = t
                elif t - strong_start_ms >= cfg.max_hold_ms - 1e-9:
                    # 持续强低频超时 -> 进入停顿
                    pause_until_ms = t + cfg.pause_ms
                    end_k = min(grid.frame_at_ms(pause_until_ms), k_n)
                    duty_cycles.append(DutyCycle(
                        start_frame=k,
                        start_ms=t,
                        start_sample=grid.anchors[k],
                        end_frame=end_k,
                        end_ms=pause_until_ms,
                        end_sample=grid.anchors[min(end_k, k_n - 1)],
                        pause_ms=cfg.pause_ms,
                    ))
                    duty_state[k] = "pause"
                    gate = 0.0
                    strong_start_ms = None
            else:
                strong_start_ms = None

        # 3) 可调渐强/回落 slew（向 gate 逼近）
        if gate > y_prev:
            y = gate if math.isinf(up_step) else min(gate, y_prev + up_step)
        else:
            y = gate if math.isinf(down_step) else max(gate, y_prev - down_step)
        if y < 0.0:
            y = 0.0
        elif y > 1.0:
            y = 1.0
        control[k] = y
        y_prev = y

    result = EngineResult(
        grid=grid, audio=audio, manual=manual, combined=combined,
        forbidden=forbidden, active_forbid=active_forbid,
        duty_state=duty_state, control=control, duty_cycles=duty_cycles,
    )
    result.pulse_evidence = classify_pulses(table, result, cfg)
    result.timeline_rows = build_timeline(result, table, cfg, forbid_ranges)
    return result


# ---------------------------------------------------------------- 证据分类

def classify_pulses(table: MarkerTable, result: EngineResult,
                    cfg: TrackConfig) -> list[PulseEvidence]:
    grid = result.grid
    out: list[PulseEvidence] = []
    for p in table.pulses:
        lo = max(0, grid.frame_at_ms(p.time_ms))
        hi = max(0, min(grid.frame_at_ms(p.end_ms), grid.frames))
        total = max(1, hi - lo)
        audio_frames = sum(
            1 for k in range(lo, hi) if result.audio[k] >= cfg.trigger_threshold
        )
        forb_frames = sum(1 for k in range(lo, hi) if result.forbidden[k])
        if forb_frames == total:
            cls = "suppressed_by_forbid"
        elif forb_frames > 0:
            cls = "partly_forbidden"
        elif audio_frames > 0:
            cls = "audio+manual"
        else:
            cls = "manual_only"
        end_frame = min(hi, grid.frames - 1)
        out.append(PulseEvidence(
            row=p.row, label=p.label or f"marker-row-{p.row}",
            time_ms=p.time_ms, duration_ms=p.duration_ms, intensity=p.intensity,
            start_frame=lo, start_sample=grid.anchors[min(lo, grid.frames - 1)],
            end_frame=hi, end_sample=grid.anchors[end_frame],
            audio_evidence_frames=audio_frames,
            forbidden_frames=forb_frames, total_frames=total,
            classification=cls,
        ))
    return out


# ---------------------------------------------------------------- 时间表

def _runs(values: list[float], threshold: float) -> list[tuple[int, int]]:
    runs: list[tuple[int, int]] = []
    n = len(values)
    i = 0
    while i < n:
        if values[i] >= threshold:
            j = i
            while j + 1 < n and values[j + 1] >= threshold:
                j += 1
            runs.append((i, j))
            i = j + 1
        else:
            i += 1
    return runs


def _merge_runs(runs: list[tuple[int, int]], gap_frames: int) -> list[tuple[int, int]]:
    if gap_frames <= 0 or not runs:
        return runs
    merged = [list(runs[0])]
    for i, j in runs[1:]:
        if i - merged[-1][1] - 1 <= gap_frames:
            merged[-1][1] = j
        else:
            merged.append([i, j])
    return [(a, b) for a, b in merged]


def _episode_rows(trajectory, i: int, j: int, grid: ControlGrid, *,
                   category: str, source: str, label: str,
                   threshold: float) -> list[dict]:
    """为单个活动片段 [i, j] 生成 onset/peak/release_start/release_end 四个地标。

    release_start 取“最后一个达到片段最大值的帧（峰值平台末端）的下一帧”，
    避免把 RMS 相位涟漪造成的瞬时小回落误判为回落；release_end 是片段后
    第一个低于门限的帧（slew 输出通常在此帧归零）。
    """
    n = grid.frames
    run_max = max(trajectory[i:j + 1])
    peak = i
    for k in range(i + 1, j + 1):  # 首个最大值帧
        if trajectory[k] > trajectory[peak]:
            peak = k
    peak_last = j
    for k in range(j, i - 1, -1):  # 最后一个最大值帧（平台末端）
        if trajectory[k] >= run_max - 1e-12:
            peak_last = k
            break
    release_start = min(peak_last + 1, n)
    release_end = min(j + 1, n)

    def mk(landmark: str, frame: int, value: float, detail: str) -> dict:
        if frame < n:
            return {
                "category": category, "source": source, "label": label,
                "landmark": landmark, "frame": frame,
                "time_ms": grid.times_ms[frame],
                "source_sample": grid.anchors[frame],
                "value": round(float(value), 6), "detail": detail,
            }
        # 边界落在网格末端之后：用毫秒直接换算源采样号
        t_ms = grid.times_ms[-1] + 1000.0 / grid.rate
        return {
            "category": category, "source": source, "label": label,
            "landmark": landmark, "frame": frame, "time_ms": t_ms,
            "source_sample": grid.n_samples,
            "value": round(float(value), 6), "detail": detail,
        }

    return [
        mk("onset", i, trajectory[i], f"触发起点（轨迹首次≥{threshold:g} 的帧）"),
        mk("peak", peak, run_max, "片段内首个最强帧"),
        mk("release_start", release_start,
           trajectory[release_start] if release_start < n else 0.0,
           "最终回落斜坡的第一帧（峰值平台结束之后）"),
        mk("release_end", release_end,
           trajectory[release_end] if release_end < n else 0.0,
           "回落到门限以下/归零的第一帧"),
    ]


def build_timeline(result: EngineResult, table: MarkerTable, cfg: TrackConfig,
                   forbid_ranges) -> list[dict]:
    grid = result.grid
    rows: list[dict] = []

    # 1) 音频来源片段的触发/回落帧（源侧证据；相邻短间隔合并）
    merge_frames = int(round(cfg.episode_merge_ms * grid.rate / 1000.0))
    audio_runs = _merge_runs(_runs(result.audio, cfg.trigger_threshold), merge_frames)
    for idx, (i, j) in enumerate(audio_runs, start=1):
        rows += _episode_rows(
            result.audio, i, j, grid,
            category="audio_source_episode", source="audio",
            label=f"lowfreq{idx:02d}", threshold=cfg.trigger_threshold,
        )

    # 2) 最终控制轨上的实际振动片段（每个触发/回落帧都有采样号）
    ctrl_runs = _runs(result.control, cfg.eps)
    for idx, (i, j) in enumerate(ctrl_runs, start=1):
        t0, t1 = grid.times_ms[i], grid.times_ms[j]
        src_tags = []
        if any(result.audio[k] >= cfg.trigger_threshold for k in range(i, j + 1)):
            src_tags.append("audio")
        for p in table.pulses:
            if p.time_ms <= t1 and p.end_ms >= t0:
                src_tags.append("manual")
                break
        source = "+".join(src_tags) if src_tags else "control"
        rows += _episode_rows(
            result.control, i, j, grid,
            category="control_episode", source=source,
            label=f"vibe{idx:02d}", threshold=cfg.eps,
        )

    # 3) 手工脉冲标记（含来源证据判定；缺音频证据单独标 manual_only）
    for ev in result.pulse_evidence:
        rows.append({
            "category": "manual_marker", "source": ev.classification,
            "label": ev.label, "landmark": "pulse_onset",
            "frame": ev.start_frame, "time_ms": ev.time_ms,
            "source_sample": ev.start_sample, "value": ev.intensity,
            "detail": (
                f"marker-row={ev.row}; duration_ms={ev.duration_ms:g}; "
                f"frames={ev.start_frame}..{ev.end_frame}; "
                f"audio_evidence_frames={ev.audio_evidence_frames}/{ev.total_frames}; "
                f"forbidden_frames={ev.forbidden_frames}"
            ),
        })
        if ev.classification in ("suppressed_by_forbid", "partly_forbidden"):
            rows.append({
                "category": "forbid_suppression", "source": "forbid",
                "label": ev.label, "landmark": "suppressed",
                "frame": ev.start_frame, "time_ms": ev.time_ms,
                "source_sample": ev.start_sample, "value": 0.0,
                "detail": f"手工脉冲被禁止区压制（forbidden_frames={ev.forbidden_frames}），控制值为 0",
            })
        if ev.classification == "manual_only":
            rows.append({
                "category": "manual_evidence", "source": "manual_only",
                "label": ev.label, "landmark": "no_audio_evidence",
                "frame": ev.start_frame, "time_ms": ev.time_ms,
                "source_sample": ev.start_sample, "value": ev.intensity,
                "detail": "该手工脉冲时间段内没有达到触发门限的低频音频，来源仅为手工标记",
            })

    # 4) 禁止区间边界
    for zi, (lo, hi, z) in enumerate(forbid_ranges):
        zlabel = z.label or f"forbid-{zi + 1}"
        rows.append({
            "category": "forbidden_zone", "source": "forbid", "label": zlabel,
            "landmark": "forbid_start", "frame": lo,
            "time_ms": z.start_ms,
            "source_sample": int(round(z.start_ms * grid.sample_rate / 1000.0)),
            "value": 0.0,
            "detail": f"禁止区间 [{z.start_ms:g}, {z.end_ms:g}) ms；网格帧 {lo}..{hi - 1}",
        })
        end_frame = hi if hi < grid.frames else grid.frames - 1
        rows.append({
            "category": "forbidden_zone", "source": "forbid", "label": zlabel,
            "landmark": "forbid_end", "frame": hi,
            "time_ms": z.end_ms,
            "source_sample": min(grid.n_samples,
                                 int(round(z.end_ms * grid.sample_rate / 1000.0))),
            "value": 0.0,
            "detail": f"禁止结束边界（半开区间）；下一帧 frame={end_frame + 1 if hi < grid.frames else hi}",
        })

    # 5) 强低频停顿周期
    for ci, cyc in enumerate(result.duty_cycles, start=1):
        rows.append({
            "category": "duty_limiter", "source": "duty",
            "label": f"pause{ci}", "landmark": "pause_start",
            "frame": cyc.start_frame, "time_ms": cyc.start_ms,
            "source_sample": cyc.start_sample, "value": 0.0,
            "detail": f"持续强低频达到 max_hold 后进入停顿 {cyc.pause_ms:g} ms",
        })
        rows.append({
            "category": "duty_limiter", "source": "duty",
            "label": f"pause{ci}", "landmark": "pause_end",
            "frame": cyc.end_frame, "time_ms": cyc.end_ms,
            "source_sample": cyc.end_sample, "value": result.control[min(cyc.end_frame, grid.frames - 1)],
            "detail": "停顿结束，允许重新触发",
        })

    # 按时间/帧排序并分配事件号
    order = {
        "audio_source_episode": 0, "control_episode": 1, "manual_marker": 2,
        "manual_evidence": 3, "forbid_suppression": 4, "forbidden_zone": 5,
        "duty_limiter": 6,
    }
    rows.sort(key=lambda r: (r["frame"] if isinstance(r["frame"], int) else 1 << 30,
                             order.get(r["category"], 9), r["landmark"]))
    for idx, r in enumerate(rows, start=1):
        r["event_id"] = f"E{idx:04d}"
    return rows
