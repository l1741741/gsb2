"""时间轴与截取/展开/合并排期。

时间规则（固定且可追溯）
------------------------
* 内部全部用毫秒 :class:`Fraction` 精确运算。
* 第 i 帧在单遍源时间轴上占据半开区间 ``[cum[i], cum[i+1])``，
  ``cum[i+1] = cum[i] + effective_delay_i``。
* 从累计时长定位时，时刻 ``t == cum[k]`` 恰好落在第 k 帧的切换点，
  按「进入下一帧」处理，即时刻属于新帧 k 而不是旧帧 k-1。
* 截取窗口 ``[start, end)`` 与各帧区间取交集；首尾帧被切在中间时，
  只保留交集长度作为该输出片段的时长，PNG 画面仍是该帧的完整展平结果。
* 零延时帧在解码阶段已按 ``--zero-delay-ms``（默认 100ms）替换为正时长，
  原始延迟与替换标记保留在时间表里。
* ``plays=N`` 把截取结果连续展开 N 轮；每一轮都由同一份确定性展平帧序列
  构成，因此每一轮第一张图与单独播放（同样截取）的第一张逐字节一致。
"""

from __future__ import annotations

import hashlib
from fractions import Fraction

from .errors import AnimError
from .model import OutputRow, Slot, Source


def parse_ms(value: str | int | float | Fraction | None, *, default: Fraction | None = None) -> Fraction:
    if value is None:
        if default is not None:
            return default
        raise AnimError("缺少毫秒时间参数")
    if isinstance(value, Fraction):
        f = value
    elif isinstance(value, int):
        f = Fraction(value)
    elif isinstance(value, float):
        f = Fraction(str(value))  # 经字符串避免二进制浮点噪声
    else:
        text = str(value).strip()
        try:
            f = Fraction(text)  # 接受 "100"、"1.5"、"1450/3"
        except ValueError as exc:
            raise AnimError(f"无法解析毫秒时间: {value!r}（支持整数、小数或 a/b 分数）") from exc
    if f < 0:
        raise AnimError(f"时间不能为负: {value}")
    return f


def ms_exact(f: Fraction) -> str:
    """精确毫秒的可读文本：整数显示 ``120``，分数显示 ``100/3``。"""
    if f.denominator == 1:
        return str(f.numerator)
    return f"{f.numerator}/{f.denominator}"


def ms_text(f: Fraction, places: int = 6) -> str:
    """CSV 用的十进制文本（最多 6 位小数，去掉尾随 0）。"""
    if f.denominator == 1:
        return str(f.numerator)
    text = f"{float(f):.{places}f}".rstrip("0").rstrip(".")
    return text or "0"


def cumulative_durations(source: Source) -> list[Fraction]:
    cum = [Fraction(0)]
    for fr in source.frames:
        cum.append(cum[-1] + fr.delay_ms)
    return cum


def build_schedule(
    source: Source,
    states: list[bytes],
    *,
    start_ms: str | Fraction | None = None,
    end_ms: str | Fraction | None = None,
    plays: int = 1,
    merge_same: bool = False,
) -> tuple[list[OutputRow], list[Slot], dict]:
    """构建输出行与全部来源片段。

    返回 ``(rows, slots, meta)``：``rows`` 与输出 PNG 一一对应（编号 1..N）；
    ``slots`` 是合并前的全部展开片段（追溯用）；``meta`` 是时间轴元信息。
    """
    if plays < 1:
        raise AnimError("--plays 必须是 >=1 的整数")
    if len(states) != len(source.frames):
        raise AnimError("内部错误：展平帧数量与源帧数量不一致")

    cum = cumulative_durations(source)
    total = cum[-1]
    start = parse_ms(start_ms, default=Fraction(0))
    end = parse_ms(end_ms, default=total)

    if start > total:
        raise AnimError(
            f"--start-ms={ms_exact(start)} 超出单遍总时长 {ms_exact(total)} ms"
        )
    if end > total:
        raise AnimError(
            f"--end-ms={ms_exact(end)} 超出单遍总时长 {ms_exact(total)} ms"
        )
    if end <= start:
        raise AnimError(
            f"截取区间为空: start={ms_exact(start)}ms, end={ms_exact(end)}ms；"
            "需要 end > start"
        )

    # 1) 单遍内与截取窗口相交的源帧片段（半开区间）
    segments: list[tuple[int, Fraction, Fraction, Fraction]] = []
    for i, fr in enumerate(source.frames):
        fi0, fi1 = cum[i], cum[i + 1]
        lo = max(fi0, start)
        hi = min(fi1, end)
        if hi > lo:  # 恰好相切（边界）时交集为空，正确排除
            segments.append((i, hi - lo, lo, hi))

    if not segments:
        raise AnimError("截取区间没有覆盖任何帧的显示时长")

    # 2) 连续展开 plays 轮，赋予展开时间轴坐标
    slots: list[Slot] = []
    cursor = Fraction(0)
    slot_index = 0
    for loop in range(plays):
        for src_index, keep, src_lo, src_hi in segments:
            slot_index += 1
            t0, t1 = cursor, cursor + keep
            slots.append(
                Slot(
                    slot_index=slot_index,
                    loop=loop,
                    source_index=src_index,
                    keep_ms=keep,
                    src_lo_ms=src_lo,
                    src_hi_ms=src_hi,
                    t0_ms=t0,
                    t1_ms=t1,
                )
            )
            cursor = t1

    expanded_total = cursor

    # 3) 分组：默认一片段一行；merge_same 时把相邻且展平像素完全相同的片段合并
    rows: list[OutputRow] = []
    group_slots: list[list[Slot]] = []
    for slot in slots:
        img = states[slot.source_index]
        if merge_same and group_slots:
            prev_slot = group_slots[-1][-1]
            if states[prev_slot.source_index] == img:
                group_slots[-1].append(slot)
                continue
        group_slots.append([slot])

    for group in group_slots:
        first = group[0]
        img = states[first.source_index]
        row_index = len(rows) + 1
        sha = hashlib.sha256(img).hexdigest()
        rows.append(
            OutputRow(
                index=row_index,
                file=f"{row_index:04d}.png",
                rgba=img,
                sha256=sha,
                t0_ms=group[0].t0_ms,
                t1_ms=group[-1].t1_ms,
                sources=group,
            )
        )

    meta = {
        "total_duration_ms_exact": ms_exact(total),
        "clip_start_ms_exact": ms_exact(start),
        "clip_end_ms_exact": ms_exact(end),
        "clip_kept_ms_exact": ms_exact(end - start),
        "plays": plays,
        "merge_same": merge_same,
        "expanded_total_ms_exact": ms_exact(expanded_total),
        "source_frame_count": len(source.frames),
        "segment_count_in_clip": len(segments),
        "expanded_slot_count": len(slots),
        "output_png_count": len(rows),
        "boundary_rule": "half-open [cum[i], cum[i+1]); t==cum[k] selects frame k (next frame)",
        "zero_delay_rule": (
            f"encoded zero duration -> effective {ms_exact(source.zero_delay_ms)} ms "
            "(--zero-delay-ms to override); raw value retained per frame"
        ),
    }
    return rows, slots, meta
