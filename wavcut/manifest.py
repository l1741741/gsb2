"""取样清单读取。

支持两种格式：

- CSV（``.csv``）：首行表头，UTF-8（兼容带 BOM 的 UTF-8-SIG，Excel 可直接另存）。
- JSON（``.json``）：对象数组，或 ``{"segments": [ ... ]}``。

规范列名：``name``、``source``、``start``、``end``、
``margin_before``、``margin_after``、``margin``、``note``。
同时接受常见中英文表头别名（见 :data:`HEADER_ALIASES`）。

时间字段值的解释与取整规则统一在 :mod:`wavcut.timefmt` 中。
"""

from __future__ import annotations

import csv
import json
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any

__all__ = ["ManifestRow", "load_manifest", "ManifestLoadError", "CANONICAL_FIELDS"]

CANONICAL_FIELDS = (
    "name",
    "source",
    "start",
    "end",
    "margin_before",
    "margin_after",
    "margin",
    "note",
)

# 表头别名 -> 规范字段。匹配前会 strip 并对英文做小写化。
HEADER_ALIASES: dict[str, str] = {
    # name
    "name": "name",
    "segment": "name",
    "segment_name": "name",
    "clip_name": "name",
    "名称": "name",
    "段名": "name",
    "片段名": "name",
    "分段名": "name",
    # source
    "source": "source",
    "src": "source",
    "file": "source",
    "wav": "source",
    "wav_file": "source",
    "源文件": "source",
    "来源文件": "source",
    "音频文件": "source",
    "音频": "source",
    # start
    "start": "start",
    "start_time": "start",
    "start_sample": "start",
    "begin": "start",
    "in": "start",
    "开始": "start",
    "起点": "start",
    "起始": "start",
    "开始位置": "start",
    # end
    "end": "end",
    "end_time": "end",
    "end_sample": "end",
    "finish": "end",
    "out": "end",
    "结束": "end",
    "终点": "end",
    "终止": "end",
    "结束位置": "end",
    # margins
    "margin_before": "margin_before",
    "before_margin": "margin_before",
    "pad_before": "margin_before",
    "lead": "margin_before",
    "pre": "margin_before",
    "前余量": "margin_before",
    "前置余量": "margin_before",
    "开头余量": "margin_before",
    "前段余量": "margin_before",
    "margin_after": "margin_after",
    "after_margin": "margin_after",
    "pad_after": "margin_after",
    "tail": "margin_after",
    "post": "margin_after",
    "后余量": "margin_after",
    "后置余量": "margin_after",
    "结尾余量": "margin_after",
    "后段余量": "margin_after",
    "margin": "margin",
    "padding": "margin",
    "余量": "margin",
    "前后余量": "margin",
    # note
    "note": "note",
    "notes": "note",
    "comment": "note",
    "备注": "note",
    "说明": "note",
}

REQUIRED_FIELDS = ("name", "start", "end")


class ManifestLoadError(Exception):
    """清单文件本身无法读取或结构不完整。"""


@dataclass
class ManifestRow:
    """清单中的一行（``index`` 为从 1 开始的数据行号，便于报错定位）。"""

    index: int
    name: Any = None
    source: Any = None
    start: Any = None
    end: Any = None
    margin_before: Any = None
    margin_after: Any = None
    margin: Any = None
    note: Any = None
    raw: dict[str, Any] | None = None

    def get(self, field: str) -> Any:
        return getattr(self, field)


def _normalize_key(key: Any) -> str | None:
    if key is None:
        return None
    text = str(key).strip()
    if not text:
        return None
    lowered = text.lower()
    return HEADER_ALIASES.get(lowered) or HEADER_ALIASES.get(text)


def _row_from_dict(data: dict[str, Any], index: int) -> ManifestRow:
    canonical: dict[str, Any] = {}
    for key, value in data.items():
        field = _normalize_key(key)
        if field is not None and field not in canonical:
            canonical[field] = value
    return ManifestRow(index=index, raw=dict(data), **canonical)


def _load_csv(path: Path) -> list[ManifestRow]:
    try:
        with open(path, "r", encoding="utf-8-sig", newline="") as f:
            reader = csv.DictReader(f)
            if reader.fieldnames is None:
                raise ManifestLoadError(f"{path}: CSV 缺少表头")
            rows: list[ManifestRow] = []
            for offset, data in enumerate(reader):
                # 跳过整行空白（DictReader 会给出全 None/空串的行）。
                if data is None or all(
                    v is None or str(v).strip() == "" for v in data.values()
                ):
                    continue
                rows.append(_row_from_dict(data, offset + 1))
    except UnicodeDecodeError as exc:
        raise ManifestLoadError(
            f"{path}: CSV 不是 UTF-8 编码（可另存为 UTF-8）: {exc}"
        ) from exc
    except OSError as exc:
        raise ManifestLoadError(f"无法读取清单 {path}: {exc}") from exc
    return rows


def _load_json(path: Path) -> list[ManifestRow]:
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise ManifestLoadError(f"无法读取清单 {path}: {exc}") from exc
    try:
        data = json.loads(text)
    except json.JSONDecodeError as exc:
        raise ManifestLoadError(f"{path}: JSON 解析失败: {exc}") from exc
    if isinstance(data, dict) and "segments" in data:
        data = data["segments"]
    if not isinstance(data, list):
        raise ManifestLoadError(
            f"{path}: JSON 顶层必须是数组或含 segments 数组的对象"
        )
    rows: list[ManifestRow] = []
    for i, item in enumerate(data, start=1):
        if not isinstance(item, dict):
            raise ManifestLoadError(f"{path}: 第 {i} 项不是对象")
        rows.append(_row_from_dict(item, i))
    return rows


def load_manifest(path: str | os.PathLike[str]) -> list[ManifestRow]:
    """读取清单并映射为 :class:`ManifestRow` 列表。

    注意：这里只做结构映射；字段缺失、重名、范围非法等语义校验在
    :mod:`wavcut.cutter` 的预检阶段统一完成，以便一次性报告全部问题。
    """
    path = Path(path)
    if not path.exists():
        raise ManifestLoadError(f"清单文件不存在: {path}")
    suffix = path.suffix.lower()
    if suffix == ".csv":
        rows = _load_csv(path)
    elif suffix in (".json", ".jsonl"):
        if suffix == ".jsonl":
            # JSON Lines：逐行解析为数组
            rows = _load_jsonl(path)
        else:
            rows = _load_json(path)
    else:
        # 兜底：按内容猜测
        rows = _load_csv(path)
    if not rows:
        raise ManifestLoadError(f"{path}: 清单中没有任何数据行")
    return rows


def _load_jsonl(path: Path) -> list[ManifestRow]:
    rows: list[ManifestRow] = []
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError as exc:
        raise ManifestLoadError(f"无法读取清单 {path}: {exc}") from exc
    for i, line in enumerate(lines, start=1):
        line = line.strip()
        if not line:
            continue
        try:
            item = json.loads(line)
        except json.JSONDecodeError as exc:
            raise ManifestLoadError(f"{path}: 第 {i} 行 JSON 解析失败: {exc}") from exc
        if not isinstance(item, dict):
            raise ManifestLoadError(f"{path}: 第 {i} 行不是对象")
        rows.append(_row_from_dict(item, i))
    return rows
