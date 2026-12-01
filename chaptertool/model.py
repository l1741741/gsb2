"""输入表的数据模型与加载（JSON / CSV）。

章节表（节目时钟）示例 JSON::

    {
      "program_duration": 30.0,
      "chapters": [
        {"id": "c1", "title": "开场 & 序曲 <Live>", "start": "00:00", "end": 6.0}
      ]
    }

剪段表（按成片顺序排列）示例 JSON::

    {
      "segments": [
        {"id": "s1", "label": "A机开场",
         "src_start": 0.0, "src_end": 6.0,
         "out_start": 0.0, "out_end": 6.0},
        {"id": "t1", "label": "灯光过场",
         "src_start": null, "src_end": null,
         "out_start": 6.0, "out_end": 7.0,
         "title": "过场 · 灯光暗转", "emit_chapter": true}
      ]
    }

时间字段支持秒数或 ``HH:MM:SS[.mmm]`` / ``MM:SS[.fff]``。
CSV 表头同时接受英文键与常用中文列名。
"""

from __future__ import annotations

import csv
import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .timeparse import parse_time


# ---------------------------------------------------------------------------
# 规范化后的数据结构（全部为纯数据，便于序列化与测试）
# ---------------------------------------------------------------------------


@dataclass
class Chapter:
    id: str
    title: str
    start: float
    end: float | None = None  # 节目时钟秒；None 时按相邻章节/节目总长推导
    raw_index: int = 0

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "title": self.title,
            "start": self.start,
            "end": self.end,
            "order": self.raw_index,
        }


@dataclass
class Segment:
    id: str
    out_start: float
    out_end: float
    src_start: float | None = None  # None => 无来源过场
    src_end: float | None = None
    label: str = ""
    kind: str = "source"  # "source" | "transition"
    title: str | None = None  # 过场可选的章节标题
    emit_chapter: bool = False
    source_file: str | None = None
    note: str | None = None
    order: int = 0

    @property
    def is_transition(self) -> bool:
        return self.src_start is None or self.src_end is None

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "label": self.label,
            "kind": self.kind,
            "source_file": self.source_file,
            "src_start": self.src_start,
            "src_end": self.src_end,
            "out_start": self.out_start,
            "out_end": self.out_end,
            "title": self.title,
            "emit_chapter": self.emit_chapter,
            "note": self.note,
            "order": self.order,
        }


@dataclass
class TableLoad:
    chapters: list[Chapter] = field(default_factory=list)
    segments: list[Segment] = field(default_factory=list)
    program_duration: float | None = None
    parse_findings: list[dict[str, Any]] = field(default_factory=list)


# ---------------------------------------------------------------------------
# 列名别名
# ---------------------------------------------------------------------------

_CHAPTER_ALIASES = {
    "id": "id", "chapter_id": "id", "chapter": "id", "编号": "id", "章节id": "id", "章节编号": "id",
    "title": "title", "name": "title", "chapter_title": "title", "标题": "title", "章节标题": "title", "名称": "title",
    "start": "start", "start_time": "start", "start_sec": "start", "开始": "start", "开始时间": "start", "起点": "start", "章节起点": "start",
    "end": "end", "end_time": "end", "end_sec": "end", "结束": "end", "结束时间": "end", "终点": "end", "章节终点": "end",
}

_SEGMENT_ALIASES = {
    "id": "id", "segment_id": "id", "seg_id": "id", "编号": "id", "段id": "id", "剪段id": "id",
    "label": "label", "name": "label", "segment": "label", "标签": "label", "名称": "label", "片段": "label",
    "source_file": "source_file", "source": "source_file", "源文件": "source_file", "素材文件": "source_file",
    "src_start": "src_start", "source_start": "src_start", "src_in": "src_start", "源开始": "src_start", "源起点": "src_start", "源区间开始": "src_start",
    "src_end": "src_end", "source_end": "src_end", "src_out": "src_end", "源结束": "src_end", "源终点": "src_end", "源区间结束": "src_end",
    "out_start": "out_start", "output_start": "out_start", "dst_start": "out_start", "成片开始": "out_start", "成片起点": "out_start", "画面开始": "out_start", "输出开始": "out_start",
    "out_end": "out_end", "output_end": "out_end", "dst_end": "out_end", "成片结束": "out_end", "成片终点": "out_end", "画面结束": "out_end", "输出结束": "out_end",
    "kind": "kind", "type": "kind", "类型": "kind", "类别": "kind",
    "title": "title", "chapter_title": "title", "章节标题": "title", "标题": "title",
    "emit_chapter": "emit_chapter", "as_chapter": "emit_chapter", "出章节": "emit_chapter", "生成章节": "emit_chapter",
    "note": "note", "notes": "note", "备注": "note", "说明": "note",
}

_TRUE_TOKENS = {"1", "true", "yes", "y", "on", "是", "真", "t"}


def _norm_header(name: str) -> str:
    return str(name).strip().lower().replace(" ", "").replace("-", "_")


def _row_to_fields(row: dict[str, str], aliases: dict[str, str]) -> dict[str, str]:
    fields: dict[str, str] = {}
    for raw_key, value in row.items():
        if raw_key is None:
            continue
        key = _norm_header(raw_key)
        target = aliases.get(key) or aliases.get(raw_key.strip())
        if target is None:
            continue
        if value is None:
            value = ""
        fields[target] = str(value).strip()
    return fields


def _is_true(value: str | None) -> bool:
    return bool(value) and value.strip().lower() in _TRUE_TOKENS


def _opt_time(fields: dict[str, str], key: str, label: str, findings: list[dict], where: str) -> float | None:
    if key not in fields or fields[key] == "":
        return None
    try:
        return parse_time(fields[key], field=label)
    except ValueError as exc:
        findings.append({
            "code": "table_parse_error", "severity": "error",
            "message": f"{where} 的 {label} 无法解析: {exc}",
            "details": {"field": key, "value": fields[key]},
        })
        return None


# ---------------------------------------------------------------------------
# 章节表加载
# ---------------------------------------------------------------------------


def load_chapters(path: str | Path) -> tuple[list[Chapter], float | None, list[dict]]:
    """加载节目章节表，返回 (章节列表, 节目总长, 解析问题)。"""
    p = Path(path)
    findings: list[dict] = []
    suffix = p.suffix.lower()
    if suffix == ".csv":
        rows = _read_csv(p)
        raw_chapters = [_row_to_fields(r, _CHAPTER_ALIASES) for r in rows]
        program_duration = None
    else:
        data = json.loads(p.read_text(encoding="utf-8"))
        if isinstance(data, list):
            raw_chapters = data
            program_duration = None
        elif isinstance(data, dict):
            raw_chapters = data.get("chapters") or data.get("items") or []
            program_duration = data.get("program_duration") or data.get("duration") or data.get("program_end")
            if program_duration is not None:
                try:
                    program_duration = parse_time(program_duration, "program_duration")
                except ValueError as exc:
                    findings.append({"code": "table_parse_error", "severity": "error",
                                     "message": f"program_duration 无法解析: {exc}", "details": {}})
                    program_duration = None
        else:
            raise ValueError(f"章节表格式不支持: {p}")

    chapters: list[Chapter] = []
    for idx, raw in enumerate(raw_chapters):
        if isinstance(raw, Chapter):
            chapters.append(raw)
            continue
        if not isinstance(raw, dict):
            findings.append({"code": "table_parse_error", "severity": "error",
                             "message": f"第 {idx + 1} 条章节不是对象", "details": {"index": idx}})
            continue
        get = raw.get
        cid = str(get("id") or get("chapter_id") or get("编号") or f"chapter-{idx + 1}")
        title = str(get("title") or get("name") or get("标题") or get("章节标题") or cid)
        start_raw = get("start", get("start_time", get("开始", get("起点"))))
        end_raw = get("end", get("end_time", get("结束", get("终点"))))
        try:
            start = parse_time(start_raw, f"章节 {cid} 的 start")
        except ValueError as exc:
            findings.append({"code": "chapter_invalid", "severity": "error",
                             "message": f"章节 {cid} 起点非法: {exc}", "details": {"chapter_id": cid}})
            continue
        end = None
        if end_raw not in (None, ""):
            try:
                end = parse_time(end_raw, f"章节 {cid} 的 end")
            except ValueError as exc:
                findings.append({"code": "chapter_invalid", "severity": "error",
                                 "message": f"章节 {cid} 终点非法: {exc}", "details": {"chapter_id": cid}})
                continue
        chapters.append(Chapter(id=cid, title=title, start=start, end=end, raw_index=idx))
    chapters.sort(key=lambda c: (c.start, c.raw_index))
    return chapters, program_duration, findings


# ---------------------------------------------------------------------------
# 剪段表加载
# ---------------------------------------------------------------------------


def load_segments(path: str | Path) -> tuple[list[Segment], list[dict]]:
    """加载按成片顺序排列的剪段表。"""
    p = Path(path)
    findings: list[dict] = []
    if p.suffix.lower() == ".csv":
        rows = _read_csv(p)
        raw_segments = [_row_to_fields(r, _SEGMENT_ALIASES) for r in rows]
        # CSV 归一化后的值都在 fields 字典里（字符串）
        normalized: list[dict[str, Any]] = []
        for f in raw_segments:
            item: dict[str, Any] = dict(f)
            item["_csv"] = True
            normalized.append(item)
    else:
        data = json.loads(p.read_text(encoding="utf-8"))
        if isinstance(data, list):
            normalized = data
        elif isinstance(data, dict):
            normalized = data.get("segments") or data.get("clips") or data.get("items") or []
        else:
            raise ValueError(f"剪段表格式不支持: {p}")

    segments: list[Segment] = []
    for idx, raw in enumerate(normalized):
        if isinstance(raw, Segment):
            segments.append(raw)
            continue
        if not isinstance(raw, dict):
            findings.append({"code": "table_parse_error", "severity": "error",
                             "message": f"第 {idx + 1} 个剪段不是对象", "details": {"index": idx}})
            continue

        if raw.get("_csv"):
            f = raw
            sid = f.get("id") or f"segment-{idx + 1}"
            label = f.get("label") or sid
            out_start = _opt_time(f, "out_start", f"剪段 {sid} 的成片起点", findings, f"第 {idx + 1} 段")
            out_end = _opt_time(f, "out_end", f"剪段 {sid} 的成片终点", findings, f"第 {idx + 1} 段")
            src_start = _opt_time(f, "src_start", f"剪段 {sid} 的源起点", findings, f"第 {idx + 1} 段")
            src_end = _opt_time(f, "src_end", f"剪段 {sid} 的源终点", findings, f"第 {idx + 1} 段")
            kind = (f.get("kind") or ("transition" if src_start is None else "source")).strip().lower()
            title = f.get("title") or None
            emit = _is_true(f.get("emit_chapter"))
            source_file = f.get("source_file") or None
            note = f.get("note") or None
        else:
            def g(*keys: str) -> Any:
                for k in keys:
                    if k in raw and raw[k] not in (None, ""):
                        return raw[k]
                return None

            sid = str(g("id", "segment_id", "seg_id", "编号") or f"segment-{idx + 1}")
            label = str(g("label", "name", "标签") or sid)
            try:
                out_start = parse_time(g("out_start", "output_start", "成片开始", "成片起点"), f"剪段 {sid} 的 out_start")
                out_end = parse_time(g("out_end", "output_end", "成片结束", "成片终点"), f"剪段 {sid} 的 out_end")
            except ValueError as exc:
                findings.append({"code": "segment_invalid", "severity": "error",
                                 "message": f"剪段 {sid} 的成片区间非法: {exc}", "details": {"segment_id": sid}})
                continue
            src_start_raw = g("src_start", "source_start", "源开始", "源起点")
            src_end_raw = g("src_end", "source_end", "源结束", "源终点")
            src_start = src_end = None
            if src_start_raw is not None:
                try:
                    src_start = parse_time(src_start_raw, f"剪段 {sid} 的 src_start")
                except ValueError as exc:
                    findings.append({"code": "segment_invalid", "severity": "error",
                                     "message": f"剪段 {sid} 的源起点非法: {exc}", "details": {"segment_id": sid}})
                    continue
            if src_end_raw is not None:
                try:
                    src_end = parse_time(src_end_raw, f"剪段 {sid} 的 src_end")
                except ValueError as exc:
                    findings.append({"code": "segment_invalid", "severity": "error",
                                     "message": f"剪段 {sid} 的源终点非法: {exc}", "details": {"segment_id": sid}})
                    continue
            kind = str(g("kind", "type", "类型") or ("transition" if src_start is None else "source")).strip().lower()
            title = g("title", "chapter_title", "标题")
            title = str(title) if title is not None else None
            emit_raw = g("emit_chapter", "as_chapter", "出章节")
            emit = bool(emit_raw) if isinstance(emit_raw, bool) else _is_true(str(emit_raw)) if emit_raw is not None else False
            source_file = g("source_file", "source", "源文件")
            source_file = str(source_file) if source_file is not None else None
            note = g("note", "notes", "备注")
            note = str(note) if note is not None else None

        if out_start is None or out_end is None:
            findings.append({"code": "segment_invalid", "severity": "error",
                             "message": f"剪段 {sid} 缺少成片区间", "details": {"segment_id": sid}})
            continue
        if out_end <= out_start:
            findings.append({"code": "segment_invalid", "severity": "error",
                             "message": f"剪段 {sid} 的成片区间长度为正: [{out_start}, {out_end})",
                             "details": {"segment_id": sid}})
            continue
        if (src_start is None) != (src_end is None):
            findings.append({"code": "segment_invalid", "severity": "error",
                             "message": f"剪段 {sid} 的源区间必须同时给出起止，或都留空表示无来源过场",
                             "details": {"segment_id": sid}})
            continue
        if src_start is not None and src_end is not None and src_end <= src_start:
            findings.append({"code": "segment_invalid", "severity": "error",
                             "message": f"剪段 {sid} 的源区间长度为正: [{src_start}, {src_end})",
                             "details": {"segment_id": sid}})
            continue
        if src_start is None:
            kind = "transition"
        segments.append(Segment(
            id=sid, label=label, out_start=out_start, out_end=out_end,
            src_start=src_start, src_end=src_end, kind=kind, title=title,
            emit_chapter=emit, source_file=source_file, note=note, order=idx,
        ))
    # 剪段表的书写顺序就是成片顺序；加载后仍按 out_start 排序做几何分析，
    # 但保留 order 用于确定性的并列裁决。
    segments.sort(key=lambda s: (s.out_start, s.order))
    return segments, findings


def _read_csv(path: Path) -> list[dict[str, str]]:
    # 尝试 utf-8-sig（Excel 导出常见 BOM），失败回退 gbk? 离线工具优先 utf-8。
    for enc in ("utf-8-sig", "utf-8", "gb18030"):
        try:
            with path.open("r", encoding=enc, newline="") as fh:
                return list(csv.DictReader(fh))
        except UnicodeDecodeError:
            continue
    raise ValueError(f"无法识别 CSV 编码: {path}")
