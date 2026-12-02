"""提示区间表的数据模型与 CSV 读取。

表格是教学组维护的唯一事实来源，支持中英文表头：

- ``id`` / 编号 / 任务id：唯一标识，成品轨为 ``<id>.wav``
- ``start`` / 起点 / 练习开始：练习区间起点（全片时间，秒或时间码）
- ``end`` / 终点 / 练习结束：练习区间终点
- ``pad_before`` / 前余量：起点前保留的余量秒数（缺省取配置）
- ``pad_after`` / 后余量：终点后保留的余量秒数
- ``cue`` / 提示音：可选提示音规格（预置名 / ``tone:频率:时长`` / WAV 路径）
- ``cue_at`` / 提示位置：提示音起点，``start``（默认）/``end`` / 绝对时间 / ``start+0.5``
- ``cues`` / 提示音列表：可选 JSON 数组，多条提示音事件
- ``name`` / 名称：仅用于清单可读性
- ``enabled`` / 启用：``false/0/否`` 的行会被跳过并在清单中标 skipped
"""

from __future__ import annotations

import csv
import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Optional

from .errors import TableError
from .timeutil import parse_time

_ANCHOR_OFFSET_RE = re.compile(
    r"^\s*(start|end|起点|终点)\s*([+-])\s*(\d+(?:\.\d+)?)\s*$",
    re.IGNORECASE,
)

HEADER_ALIASES = {
    "id": "id",
    "编号": "id",
    "任务id": "id",
    "任务编号": "id",
    "task_id": "id",
    "taskid": "id",
    "name": "name",
    "名称": "name",
    "标题": "name",
    "任务名": "name",
    "label": "name",
    "start": "start",
    "起点": "start",
    "开始": "start",
    "开始时间": "start",
    "练习开始": "start",
    "练习起点": "start",
    "start_time": "start",
    "in": "start",
    "end": "end",
    "终点": "end",
    "结束": "end",
    "结束时间": "end",
    "练习结束": "end",
    "练习终点": "end",
    "end_time": "end",
    "out": "end",
    "pad_before": "pad_before",
    "前余量": "pad_before",
    "前置余量": "pad_before",
    "余量前": "pad_before",
    "lead_in": "pad_before",
    "lead": "pad_before",
    "margin_before": "pad_before",
    "pad_after": "pad_after",
    "后余量": "pad_after",
    "后置余量": "pad_after",
    "余量后": "pad_after",
    "tail_out": "pad_after",
    "tail": "pad_after",
    "margin_after": "pad_after",
    "cue": "cue",
    "提示音": "cue",
    "提示音规格": "cue",
    "cue_sound": "cue",
    "cue_spec": "cue",
    "cue_at": "cue_at",
    "提示位置": "cue_at",
    "提示时间": "cue_at",
    "提示点": "cue_at",
    "cue_position": "cue_at",
    "cues": "cues",
    "提示音列表": "cues",
    "cue_events": "cues",
    "enabled": "enabled",
    "启用": "enabled",
    "是否启用": "enabled",
}

_FALSE_TOKENS = {"false", "0", "no", "n", "off", "否", "不启用", "停用", "跳过"}


@dataclass
class CueEventSpec:
    """表格里的一条提示音事件（尚未解析成音频）。"""

    cue_id: str
    spec_raw: str
    at_expr: str = "start"
    source_row: int = 0


@dataclass
class Row:
    id: str
    start: float
    end: float
    pad_before: float
    pad_after: float
    name: str = ""
    enabled: bool = True
    cue_spec: Optional[str] = None
    cue_at: str = "start"
    extra_cues: list[CueEventSpec] = field(default_factory=list)
    line_no: int = 0
    raw: dict[str, str] = field(default_factory=dict)

    @property
    def duration(self) -> float:
        return self.end - self.start

    def cue_events(self) -> list[CueEventSpec]:
        events: list[CueEventSpec] = []
        if self.cue_spec is not None and self.cue_spec.strip() != "":
            events.append(
                CueEventSpec(
                    cue_id=f"{self.id}:cue1",
                    spec_raw=self.cue_spec.strip(),
                    at_expr=(self.cue_at or "start").strip(),
                    source_row=self.line_no,
                )
            )
        events.extend(self.extra_cues)
        for idx, ev in enumerate(events, start=1):
            if ev.cue_id in (None, ""):
                ev.cue_id = f"{self.id}:cue{idx}"
        return events


def _norm_header(name: str) -> str:
    return (name or "").strip().lower().replace(" ", "").replace("_", "").replace("-", "")


# 别名表的键同样经过归一化，保证 ``pad_before`` 表头与 ``padbefore`` 别名都能命中
_NORMALIZED_ALIASES = {_norm_header(alias): logical for alias, logical in HEADER_ALIASES.items()}


def _parse_bool(value: Optional[str]) -> bool:
    if value is None:
        return True
    return str(value).strip().lower() not in _FALSE_TOKENS


def _parse_optional_float(value: Optional[str], field_name: str, default: float, line_no: int) -> float:
    if value is None or str(value).strip() == "":
        return default
    try:
        return parse_time(value, field=field_name)
    except ValueError as exc:
        raise TableError(f"第 {line_no} 行 {exc}") from exc


def load_rows(
    table_path: str | Path,
    default_pad_before: float = 1.0,
    default_pad_after: float = 1.5,
) -> list[Row]:
    """读取并校验区间表，返回 :class:`Row` 列表（保持表内顺序）。"""
    path = Path(table_path)
    if not path.is_file():
        raise TableError(f"提示区间表不存在: {path}")

    # utf-8-sig 兼容带 BOM 的 Excel 导出
    try:
        with path.open("r", encoding="utf-8-sig", newline="") as fh:
            reader = csv.DictReader(fh)
            if not reader.fieldnames:
                raise TableError(f"表格为空或缺少表头: {path}")
            mapping: dict[str, str] = {}
            for raw_header in reader.fieldnames:
                key = _NORMALIZED_ALIASES.get(_norm_header(raw_header))
                if key and key not in mapping.values():
                    mapping[raw_header] = key
            if "id" not in mapping.values():
                raise TableError(
                    "表头缺少 id/编号 列；需要至少包含 id、start/起点、end/终点 列"
                )
            if "start" not in mapping.values() or "end" not in mapping.values():
                raise TableError("表头缺少 start/起点 或 end/终点 列")

            rows: list[Row] = []
            seen_ids: set[str] = set()
            for line_no, raw_row in enumerate(reader, start=2):
                # 整行空白跳过
                if raw_row is None or all(
                    (v is None or str(v).strip() == "") for v in raw_row.values()
                ):
                    continue

                get = lambda logical: next(  # noqa: E731 - 局部小工具
                    (raw_row[h] for h, logical_name in mapping.items() if logical_name == logical),
                    None,
                )

                row_id = (get("id") or "").strip() if get("id") is not None else ""
                if not row_id:
                    raise TableError(f"第 {line_no} 行缺少 id/编号")
                # id 会直接用作成品文件名，禁止路径分隔与跳转，避免写出 tracks 目录
                if (
                    "/" in row_id or "\\" in row_id or "\x00" in row_id
                    or row_id in (".", "..") or Path(row_id).name != row_id
                ):
                    raise TableError(
                        f"第 {line_no} 行 id={row_id!r} 含路径分隔符或非法文件名字符；"
                        f"请使用不含 / \\ 的唯一编号（中文、字母、数字、-_.,() 均可）"
                    )
                if row_id in seen_ids:
                    raise TableError(f"id 重复: {row_id}（第 {line_no} 行）；每条区间必须有唯一 id")
                seen_ids.add(row_id)

                try:
                    start = parse_time(get("start"), field=f"第 {line_no} 行 start")
                    end = parse_time(get("end"), field=f"第 {line_no} 行 end")
                except ValueError as exc:
                    raise TableError(str(exc)) from exc
                if end <= start:
                    raise TableError(
                        f"第 {line_no} 行 ({row_id}) end({end}) 必须大于 start({start})"
                    )

                pb = _parse_optional_float(
                    get("pad_before"), "pad_before", default_pad_before, line_no
                )
                pa = _parse_optional_float(
                    get("pad_after"), "pad_after", default_pad_after, line_no
                )
                if pb < 0 or pa < 0:
                    raise TableError(f"第 {line_no} 行 ({row_id}) 余量不能为负")

                enabled = _parse_bool(get("enabled"))
                cue_spec = get("cue")
                cue_at = (get("cue_at") or "start").strip() or "start"

                extra: list[CueEventSpec] = []
                cues_raw = get("cues")
                if cues_raw and cues_raw.strip():
                    try:
                        cues_data = json.loads(cues_raw)
                    except json.JSONDecodeError as exc:
                        raise TableError(
                            f"第 {line_no} 行 ({row_id}) cues 列不是合法 JSON: {exc}"
                        ) from exc
                    if not isinstance(cues_data, list):
                        raise TableError(f"第 {line_no} 行 ({row_id}) cues 必须是 JSON 数组")
                    for j, ev in enumerate(cues_data, start=1):
                        if not isinstance(ev, dict):
                            raise TableError(f"第 {line_no} 行 ({row_id}) cues[{j}] 必须是对象")
                        spec = ev.get("spec") or ev.get("cue") or ev.get("sound")
                        if not spec or not str(spec).strip():
                            raise TableError(
                                f"第 {line_no} 行 ({row_id}) cues[{j}] 缺少 spec"
                            )
                        extra.append(
                            CueEventSpec(
                                cue_id=str(ev.get("id") or f"{row_id}:cuex{j}"),
                                spec_raw=str(spec).strip(),
                                at_expr=str(ev.get("at") or ev.get("position") or "start").strip(),
                                source_row=line_no,
                            )
                        )

                rows.append(
                    Row(
                        id=row_id,
                        start=start,
                        end=end,
                        pad_before=pb,
                        pad_after=pa,
                        name=(get("name") or "").strip() if get("name") else "",
                        enabled=enabled,
                        cue_spec=cue_spec.strip() if cue_spec and cue_spec.strip() else None,
                        cue_at=cue_at,
                        extra_cues=extra,
                        line_no=line_no,
                        raw={k: (v or "") for k, v in raw_row.items() if k is not None},
                    )
                )
    except UnicodeDecodeError as exc:
        raise TableError(f"表格编码无法识别（请存为 UTF-8）: {path}: {exc}") from exc

    if not rows:
        raise TableError(f"表格中没有任何数据行: {path}")
    return rows


def resolve_anchor(expr: str, row: Row) -> float:
    """把提示位置表达式解析成全片时间（秒）。

    支持 ``start`` / ``end`` / 绝对时间 / ``start+0.5`` / ``end-0.25``。
    """
    text = (expr or "start").strip()
    m = _ANCHOR_OFFSET_RE.match(text)
    if m:
        base = row.start if m.group(1).lower() in ("start", "起点") else row.end
        delta = float(m.group(3)) * (1.0 if m.group(2) == "+" else -1.0)
        return base + delta
    low = text.lower()
    if low in ("start", "begin", "起点", "开始"):
        return row.start
    if low in ("end", "finish", "终点", "结束"):
        return row.end
    return parse_time(text, field="提示位置")
