"""毫秒标记表解析。

支持 CSV（首行表头，列名中英文均可、大小写不敏感），也支持无表头的位置列：
  time_ms, duration_ms, kind, intensity, attack_ms, release_ms, label

kind 取值：
  pulse/manual/trigger/脉冲/手工  -> 手工强度脉冲（默认）
  forbid/forbidden/mute/block/禁振/禁止 -> 禁止振动区间

时间单位均为毫秒；intensity 为 0..1，若写成 >1 则按百分数 /100 处理。
"""

from __future__ import annotations

import csv
from dataclasses import dataclass, field
from pathlib import Path

TIME_ALIASES = {"time_ms", "time", "t_ms", "start_ms", "起始ms", "时间ms", "时间(ms)", "时间"}
DUR_ALIASES = {"duration_ms", "duration", "dur_ms", "length_ms", "时长ms", "时长", "持续ms"}
KIND_ALIASES = {"kind", "type", "event", "类别", "类型", "事件"}
INT_ALIASES = {"intensity", "strength", "level", "amp", "强度", "力度", "幅值"}
ATTACK_ALIASES = {"attack_ms", "attack", "fade_in_ms", "渐强ms", "渐强", "起振ms"}
RELEASE_ALIASES = {"release_ms", "release", "decay_ms", "fade_out_ms", "回落ms", "回落", "衰减ms"}
LABEL_ALIASES = {"label", "name", "note", "tag", "标签", "名称", "备注", "说明"}

PULSE_KINDS = {"pulse", "manual", "trigger", "hit", "脉冲", "手工", "手动", "触发"}
FORBID_KINDS = {"forbid", "forbidden", "mute", "block", "stop", "禁振", "禁止", "静音", "禁区"}


@dataclass
class Pulse:
    time_ms: float
    duration_ms: float
    intensity: float
    row: int
    label: str = ""
    attack_ms: float | None = None
    release_ms: float | None = None

    @property
    def end_ms(self) -> float:
        return self.time_ms + self.duration_ms


@dataclass
class ForbidZone:
    start_ms: float
    duration_ms: float
    row: int
    label: str = ""

    @property
    def end_ms(self) -> float:
        return self.start_ms + self.duration_ms


@dataclass
class MarkerTable:
    pulses: list[Pulse] = field(default_factory=list)
    forbids: list[ForbidZone] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    path: str | None = None


def _norm_header(name: str) -> str:
    return (name or "").strip().lower().replace(" ", "").replace("_", "")


def _find_column(fieldnames: list[str], aliases: set[str]) -> int | None:
    normalized = {_norm_header(n): i for i, n in enumerate(fieldnames or [])}
    for alias in aliases:
        key = _norm_header(alias)
        if key in normalized:
            return normalized[key]
    # 再做一次包含匹配（例如 "time (ms)"）
    for i, n in enumerate(fieldnames or []):
        nn = _norm_header(n)
        for alias in aliases:
            na = _norm_header(alias)
            if na and (na in nn or nn in na):
                return i
    return None


def _parse_float(text: str | None, default: float | None = None) -> float | None:
    if text is None:
        return default
    s = str(text).strip()
    if s == "":
        return default
    try:
        return float(s)
    except ValueError as exc:
        raise ValueError(f"无法解析数值: {text!r}") from exc


def _parse_intensity(text: str | None, default: float) -> float:
    v = _parse_float(text, default)
    assert v is not None
    if v > 1.0:  # 兼容 0..100 的百分数写法
        v = v / 100.0
    return max(0.0, min(1.0, v))


def _classify_kind(raw: str | None) -> str:
    s = (raw or "").strip().lower()
    if s in FORBID_KINDS:
        return "forbid"
    if s in PULSE_KINDS or s == "":
        return "pulse"
    # 容错：包含关键字
    if any(k in s for k in ("forbid", "forbidden", "mute", "block", "禁", "止")):
        return "forbid"
    if any(k in s for k in ("pulse", "manual", "trigger", "脉冲", "手工", "触发")):
        return "pulse"
    return "pulse"


def load_markers(
    path: str | Path | None,
    *,
    default_pulse_duration_ms: float = 200.0,
    default_pulse_intensity: float = 0.8,
    audio_duration_ms: float | None = None,
) -> MarkerTable:
    """读取标记表。path 为 None 时返回空表（纯音频模式）。"""
    table = MarkerTable(path=str(path) if path else None)
    if path is None:
        return table

    with open(path, "r", encoding="utf-8-sig", newline="") as fh:
        sample = fh.read(4096)
        fh.seek(0)
        first_line = sample.splitlines()[0] if sample else ""
        has_header = any(ch.isalpha() for ch in first_line) and "," in first_line

        if has_header:
            reader = csv.DictReader(fh)
            fieldnames = reader.fieldnames or []
            i_time = _find_column(fieldnames, TIME_ALIASES)
            i_dur = _find_column(fieldnames, DUR_ALIASES)
            i_kind = _find_column(fieldnames, KIND_ALIASES)
            i_int = _find_column(fieldnames, INT_ALIASES)
            i_att = _find_column(fieldnames, ATTACK_ALIASES)
            i_rel = _find_column(fieldnames, RELEASE_ALIASES)
            i_label = _find_column(fieldnames, LABEL_ALIASES)
            if i_time is None:
                raise ValueError(
                    f"标记表 {path} 缺少时间列（需要 time_ms / 时间ms 等）；表头: {fieldnames}"
                )

            for row_idx, row in enumerate(reader, start=2):
                values = list(row.values())
                t_raw = row.get(fieldnames[i_time]) if i_time is not None else None
                if t_raw is None or str(t_raw).strip() == "":
                    continue  # 空行
                t_ms = _parse_float(t_raw)
                dur_ms = _parse_float(
                    row.get(fieldnames[i_dur]) if i_dur is not None else None,
                    default_pulse_duration_ms,
                )
                kind_raw = row.get(fieldnames[i_kind]) if i_kind is not None else None
                intensity = _parse_intensity(
                    row.get(fieldnames[i_int]) if i_int is not None else None,
                    default_pulse_intensity,
                )
                att = _parse_float(
                    row.get(fieldnames[i_att]) if i_att is not None else None, None
                )
                rel = _parse_float(
                    row.get(fieldnames[i_rel]) if i_rel is not None else None, None
                )
                label = (
                    str(row.get(fieldnames[i_label]) or "").strip()
                    if i_label is not None
                    else ""
                )
                _append_row(
                    table, row_idx, t_ms, dur_ms, _classify_kind(kind_raw),
                    intensity, att, rel, label, audio_duration_ms,
                )
        else:
            # 无表头位置列：time_ms[,kind[,intensity[,duration_ms[,label]]]]
            reader = csv.reader(fh)
            for row_idx, cols in enumerate(reader, start=1):
                if not cols or not str(cols[0]).strip():
                    continue
                t_ms = _parse_float(cols[0])
                kind_raw = cols[1] if len(cols) > 1 else None
                # 第二列可能是 kind 也可能是 intensity：按能否分类判断
                kind = _classify_kind(kind_raw)
                if kind_raw is not None and kind_raw.strip() and _looks_like_number(kind_raw):
                    intensity = _parse_intensity(kind_raw, default_pulse_intensity)
                    dur_ms = _parse_float(cols[3] if len(cols) > 3 else None,
                                         default_pulse_duration_ms)
                    label = cols[4] if len(cols) > 4 else ""
                else:
                    intensity = _parse_intensity(cols[2] if len(cols) > 2 else None,
                                                 default_pulse_intensity)
                    dur_ms = _parse_float(cols[3] if len(cols) > 3 else None,
                                          default_pulse_duration_ms)
                    label = cols[4] if len(cols) > 4 else ""
                _append_row(
                    table, row_idx, t_ms, dur_ms, kind, intensity, None, None,
                    label.strip() if isinstance(label, str) else "",
                    audio_duration_ms,
                )
    return table


def _looks_like_number(s: str) -> bool:
    try:
        float(str(s).strip())
        return True
    except ValueError:
        return False


def _append_row(table, row_idx, t_ms, dur_ms, kind, intensity, att, rel,
                label, audio_duration_ms) -> None:
    if t_ms is None:
        table.warnings.append(f"第 {row_idx} 行时间为空，已跳过")
        return
    if t_ms < 0:
        raise ValueError(f"标记表第 {row_idx} 行时间为负: {t_ms}")
    if dur_ms is None or dur_ms <= 0:
        raise ValueError(f"标记表第 {row_idx} 行时长必须为正数: {dur_ms}")
    if att is not None and att < 0:
        raise ValueError(f"标记表第 {row_idx} 行 attack 为负: {att}")
    if rel is not None and rel < 0:
        raise ValueError(f"标记表第 {row_idx} 行 release 为负: {rel}")

    end = t_ms + dur_ms
    if audio_duration_ms is not None and end > audio_duration_ms + 1e-6:
        table.warnings.append(
            f"第 {row_idx} 行 {label or kind} 结束于 {end:.1f}ms，"
            f"超出音频时长 {audio_duration_ms:.1f}ms，已按音频边界裁剪"
        )
        dur_ms = max(0.0, min(dur_ms, audio_duration_ms - t_ms))
        if dur_ms <= 0:
            table.warnings.append(f"第 {row_idx} 行完全在音频之外，已跳过")
            return

    if kind == "forbid":
        table.forbids.append(ForbidZone(t_ms, dur_ms, row_idx, label))
    else:
        table.pulses.append(
            Pulse(t_ms, dur_ms, intensity, row_idx, label, att, rel)
        )
