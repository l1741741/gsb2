"""丢包表的解析、诊断与合并。

丢包表两种格式，均以采样号（0 起，半开区间 ``[start, start+length)``）表示：

1. 文本：每行 ``首采样号 样本数``，``#`` 之后为注释，空行忽略；
2. JSON：``[[start, length], ...]`` 或 ``[{"start": .., "length": ..}, ...]``。

规则：
- 允许相邻或重叠，合并时保留每个输入项的原始下标用于诊断；
- 末尾刚好碰到文件长度（``start + length == n_samples``）有效；
- 非法项（负数、零长度、越界、类型错误）诊断到具体输入项下标。
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field


class LossTableError(ValueError):
    """丢包表非法。消息中带输入项下标，便于定位。"""


@dataclass(frozen=True)
class LossItem:
    """丢包表中的一项，``[start, start + length)`` 为半开区间。"""

    start: int
    length: int

    @property
    def end(self) -> int:
        return self.start + self.length

    def as_tuple(self) -> tuple[int, int]:
        return self.start, self.length


@dataclass(frozen=True)
class Gap:
    """合并后的一个连续缺口。"""

    start: int
    end: int
    """缺口结束位置（不含）。"""
    source_items: tuple[int, ...]
    """构成该缺口的输入项下标（按输入顺序）。"""

    @property
    def length(self) -> int:
        return self.end - self.start


def parse_loss_table(text: str, n_samples: int) -> list[LossItem]:
    """解析丢包表文本并逐项校验。

    自动识别 JSON 与纯文本两种格式。``n_samples`` 为 WAV 总样本数，
    用于越界诊断。所有错误累计后一次性抛出，消息逐项列出。
    """
    stripped = text.lstrip()
    if stripped.startswith("["):
        raw_entries = _parse_json(stripped)
    else:
        raw_entries = _parse_text(text)

    items: list[LossItem] = []
    errors: list[str] = []
    for index, entry in enumerate(raw_entries):
        problem = _validate_entry(entry, n_samples)
        if problem is not None:
            errors.append(f"第 {index} 项 {entry!r}: {problem}")
        else:
            items.append(LossItem(start=int(entry[0]), length=int(entry[1])))

    if errors:
        raise LossTableError("丢包表存在非法项：\n  " + "\n  ".join(errors))
    return items


def _parse_json(text: str) -> list:
    try:
        data = json.loads(text)
    except json.JSONDecodeError as exc:
        raise LossTableError(f"JSON 丢包表解析失败: {exc}") from exc
    if not isinstance(data, list):
        raise LossTableError("JSON 丢包表必须是数组")

    entries: list = []
    for index, element in enumerate(data):
        if isinstance(element, dict):
            start = element.get("start")
            length = element.get("length")
            entries.append([start, length])
        elif isinstance(element, (list, tuple)) and len(element) == 2:
            entries.append([element[0], element[1]])
        else:
            raise LossTableError(
                f"JSON 第 {index} 项必须是 [start, length] 或 "
                f"{{'start': .., 'length': ..}}，实际为 {element!r}"
            )
    return entries


def _parse_text(text: str) -> list[list[str]]:
    entries: list[list[str]] = []
    for line in text.splitlines():
        line = line.split("#", 1)[0].strip()
        if not line:
            continue
        fields = line.split()
        if len(fields) != 2:
            raise LossTableError(
                f"文本丢包表每行须为 '首采样号 样本数'，实际为 {line!r}"
            )
        entries.append(fields)
    return entries


def _validate_entry(entry: object, n_samples: int) -> str | None:
    if not isinstance(entry, (list, tuple)) or len(entry) != 2:
        return "必须是两个整数"
    start, length = entry
    if isinstance(start, bool) or isinstance(length, bool):
        return "布尔值不是合法采样号"
    if not isinstance(start, int) or not isinstance(length, int):
        # 纯文本入口进来时是字符串，先尝试转换
        if isinstance(start, str) and isinstance(length, str):
            try:
                start = int(start)
                length = int(length)
            except ValueError:
                return "首采样号与样本数必须是整数"
        else:
            return "首采样号与样本数必须是整数"
    if start < 0:
        return f"首采样号不能为负（{start}）"
    if length <= 0:
        return f"样本数必须为正整数（{length}）"
    if start >= n_samples:
        return f"首采样号 {start} 超出文件长度 {n_samples}"
    if start + length > n_samples:
        return (
            f"区间 [{start}, {start + length}) 超出文件长度 {n_samples}"
            "（末尾刚好等于文件长度才有效）"
        )
    return None


def merge_gaps(items: list[LossItem]) -> list[Gap]:
    """合并相邻或重叠的丢包项。

    输入按首采样号排序后扫描：当前缺口与下一项相邻（``end == next.start``）
    或重叠即并入同一缺口。返回缺口按位置升序，每项记录合并来源下标。
    """
    if not items:
        return []

    ordered = sorted(
        enumerate(items), key=lambda pair: (pair[1].start, pair[1].end)
    )

    gaps: list[Gap] = []
    first_index, first_item = ordered[0]
    cur_start = first_item.start
    cur_end = first_item.end
    cur_sources = [first_index]

    for source_index, item in ordered[1:]:
        if item.start <= cur_end:
            # 相邻或重叠（完全包含时 end 不变）
            cur_end = max(cur_end, item.end)
            cur_sources.append(source_index)
        else:
            gaps.append(
                Gap(cur_start, cur_end, tuple(_preserve_order(cur_sources)))
            )
            cur_start = item.start
            cur_end = item.end
            cur_sources = [source_index]

    gaps.append(Gap(cur_start, cur_end, tuple(_preserve_order(cur_sources))))
    return gaps


def _preserve_order(indices: list[int]) -> list[int]:
    """合并扫描按位置排序，报告里来源下标恢复为输入表顺序。"""
    return sorted(indices)


def gap_mask(n_samples: int, gaps: list[Gap]) -> bytearray:
    """生成有效/失效掩码：1 表示缺口样本。"""
    mask = bytearray(n_samples)
    for gap in gaps:
        mask[gap.start : gap.end] = b"\x01" * gap.length
    return mask
