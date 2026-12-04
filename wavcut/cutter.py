"""清单预检、切割规划、批量执行与外部清单（JSON/CSV）写出。

设计要点：

- **先全量预检、后写文件**：重名、非法范围、缺失源文件、输出已存在等问题一次性
  收集并报错，预检通过前不创建输出目录、不写任何 WAV。
- **每段独立、无位置状态**：每个 :class:`SegmentPlan` 都携带自己的源文件、
  切点与标记；渲染时独立打开源文件 seek 到对应字节范围，重叠/乱序片段互不影响。
- **流式**：音频按块拷贝（见 :func:`wavcut.riff.copy_audio_range`）。
- 报告同时给出源文件坐标与输出文件坐标，核心段与含余量的实际截取段都可查。
"""

from __future__ import annotations

import csv
import hashlib
import json
from dataclasses import dataclass, field
from datetime import datetime
from decimal import Decimal, ROUND_HALF_UP
from pathlib import Path
from typing import Any

from . import __version__
from .manifest import ManifestRow, load_manifest
from .riff import WavFile, WavError, read_wav_info, write_cut_wav
from .timefmt import TimeSpecError, parse_time_spec, samples_to_seconds

__all__ = [
    "ManifestValidationError",
    "SegmentPlan",
    "CutResult",
    "build_plans",
    "render_plan",
    "run_cut",
    "build_report",
    "write_report_files",
    "REPORT_JSON_NAME",
    "REPORT_CSV_NAME",
]

REPORT_JSON_NAME = "segments_report.json"
REPORT_CSV_NAME = "segments_report.csv"

ROUNDING_RULE_TEXT = (
    "时间值为纯整数时按 0-based 采样帧直接使用；含小数点的裸数字或带 "
    "s/sec/second 后缀的值按十进制秒处理，使用 Decimal 精确计算并以 "
    "ROUND_HALF_UP（四舍五入，半值向上）换算为采样；带 smp/sample/frame "
    "后缀的整数按采样数处理。所有字段共用此规则。"
)

COORDINATE_CONVENTION = (
    "所有采样坐标均为 0-based 帧序号；区间为半开区间 [start, end)，"
    "包含起始采样、不包含结束采样。输出坐标相对该段 WAV 的第一个音频帧；"
    "source_sample 为原文件帧号，output_sample 为新文件帧号。"
)


class ManifestValidationError(Exception):
    """清单存在一个或多个语义错误；``errors`` 为全部错误信息。"""

    def __init__(self, errors: list[str]):
        self.errors = errors
        super().__init__(
            "清单校验失败，共 %d 个问题：\n  - %s"
            % (len(errors), "\n  - ".join(errors))
        )


@dataclass
class SegmentPlan:
    row_index: int
    name: str
    source_path: Path
    wav: WavFile
    start_raw: Any
    end_raw: Any
    margin_before_raw: Any
    margin_after_raw: Any
    core_start: int
    core_end: int
    margin_before_req: int
    margin_after_req: int
    cut_start: int
    cut_end: int
    clipped_before: bool
    clipped_after: bool
    output_path: Path
    included_markers: list[dict[str, Any]] = field(default_factory=list)
    excluded_markers: list[dict[str, Any]] = field(default_factory=list)


@dataclass
class CutResult:
    plan: SegmentPlan
    bytes_written: int
    sha256: str


def _is_blank(value: Any) -> bool:
    return value is None or (isinstance(value, str) and value.strip() == "")


def validate_segment_name(name: Any) -> str | None:
    """返回错误信息；合法返回 None。"""
    if _is_blank(name):
        return "段名（name/名称）为空"
    text = str(name).strip()
    if text in (".", ".."):
        return f"段名 {name!r} 不合法"
    if "/" in text or "\\" in text:
        return f"段名 {name!r} 不能包含路径分隔符（/ 或 \\）"
    if any(ord(ch) < 0x20 for ch in text):
        return f"段名 {name!r} 包含控制字符"
    return None


def _resolve_source(
    row: ManifestRow,
    manifest_dir: Path,
    default_source: "str | Path | None",
) -> Path | None:
    raw = row.source if not _is_blank(row.source) else default_source
    if _is_blank(raw):
        return None
    p = Path(str(raw).strip())
    if not p.is_absolute():
        # 清单行内的 source 相对于清单目录；默认源（CLI --source）由调用方
        # 预先按进程当前工作目录解析为绝对路径。
        p = manifest_dir / p
    return p.resolve()


def _margin_value(row: ManifestRow, which: str) -> Any:
    if which == "before":
        primary = row.margin_before
    else:
        primary = row.margin_after
    if not _is_blank(primary):
        return primary
    return row.margin  # 共享 margin；可能为 None/空


def build_plans(
    rows: list[ManifestRow],
    manifest_dir: Path,
    out_dir: Path,
    default_source: str | None = None,
    overwrite: bool = False,
) -> list[SegmentPlan]:
    """把清单行编译为 :class:`SegmentPlan`；发现任何错误即抛
    :class:`ManifestValidationError`（不产生文件）。"""
    errors: list[str] = []
    plans: list[SegmentPlan] = []

    # CLI --source 之类的默认源：相对路径按进程当前工作目录解析。
    default_source_path: str | Path | None = default_source
    if not _is_blank(default_source):
        p = Path(str(default_source).strip())
        if not p.is_absolute():
            p = Path.cwd() / p
        default_source_path = p.resolve()

    # ---- 1. 段名：非空、文件名安全、清单内唯一（含大小写折叠碰撞）----
    seen_exact: dict[str, int] = {}
    seen_fold: dict[str, int] = {}
    for row in rows:
        name_err = validate_segment_name(row.name)
        if name_err:
            errors.append(f"第 {row.index} 行: {name_err}")
            continue
        name = str(row.name).strip()
        if name in seen_exact:
            errors.append(
                f"第 {row.index} 行: 段名 {name!r} 与第 {seen_exact[name]} 行重复"
                f"（输出文件名必须唯一）"
            )
        else:
            seen_exact[name] = row.index
        fold = name.casefold()
        if fold in seen_fold and seen_fold[fold] != row.index:
            errors.append(
                f"第 {row.index} 行: 段名 {name!r} 与第 {seen_fold[fold]} 行"
                f"仅大小写不同，在 macOS/Windows 不区分大小写的文件系统上会互相覆盖"
            )
        else:
            seen_fold.setdefault(fold, row.index)

    # ---- 2. 输出 / 报告文件是否已存在（默认绝不覆盖）----
    out_dir = Path(out_dir)
    planned_outputs: dict[str, Path] = {}
    for row in rows:
        if validate_segment_name(row.name) is not None:
            continue
        name = str(row.name).strip()
        out_path = out_dir / f"{name}.wav"
        planned_outputs[name] = out_path
        if out_path.exists() and not overwrite:
            errors.append(
                f"第 {row.index} 行: 输出文件已存在: {out_path}；"
                f"确认可覆盖后请加 --overwrite"
            )
    for report_name in (REPORT_JSON_NAME, REPORT_CSV_NAME):
        report_path = out_dir / report_name
        if report_path.exists() and not overwrite:
            errors.append(
                f"输出清单已存在: {report_path}；确认可覆盖后请加 --overwrite"
            )

    # ---- 3. 源文件解析与 WAV 元信息（按路径缓存，失败只记一次）----
    wav_cache: dict[Path, WavFile] = {}
    wav_errors: dict[Path, str] = {}

    def get_wav(path: Path) -> WavFile | None:
        if path in wav_cache:
            return wav_cache[path]
        if path in wav_errors:
            return None
        try:
            wav = read_wav_info(path)
        except (WavError, OSError) as exc:
            wav_errors[path] = str(exc)
            errors.append(f"源文件无法读取 {path}: {exc}")
            return None
        wav_cache[path] = wav
        return wav

    # ---- 4. 逐行解析时间、校验核心范围、计算实际切点与标记归属 ----
    for row in rows:
        name_err = validate_segment_name(row.name)
        name = str(row.name).strip() if name_err is None else f"<第{row.index}行>"

        if _is_blank(row.start) or _is_blank(row.end):
            errors.append(f"第 {row.index} 行（{name}）: 缺少 start/end 时间")
            continue

        source_path = _resolve_source(row, manifest_dir, default_source_path)
        if source_path is None:
            errors.append(
                f"第 {row.index} 行（{name}）: 缺少 source 源文件"
                f"（可在清单每行填写，或用 CLI --source 指定默认源）"
            )
            continue

        wav = get_wav(source_path)
        if wav is None:
            continue  # 源文件错误已记录

        try:
            core_start = parse_time_spec(row.start, wav.sample_rate, f"第{row.index}行 start")
            core_end = parse_time_spec(row.end, wav.sample_rate, f"第{row.index}行 end")
            mb_raw = _margin_value(row, "before")
            ma_raw = _margin_value(row, "after")
            margin_before_req = (
                0 if _is_blank(mb_raw)
                else parse_time_spec(mb_raw, wav.sample_rate, f"第{row.index}行 margin_before")
            )
            margin_after_req = (
                0 if _is_blank(ma_raw)
                else parse_time_spec(ma_raw, wav.sample_rate, f"第{row.index}行 margin_after")
            )
        except TimeSpecError as exc:
            errors.append(f"第 {row.index} 行（{name}）: {exc}")
            continue

        if core_start >= core_end:
            errors.append(
                f"第 {row.index} 行（{name}）: 核心范围无效 "
                f"start={core_start} 采样 >= end={core_end} 采样（区间左闭右开）"
            )
            continue
        if core_end > wav.total_frames:
            errors.append(
                f"第 {row.index} 行（{name}）: 核心结束 {core_end} 超出源文件总帧数 "
                f"{wav.total_frames}（{source_path.name}）；余量可以裁切，核心段必须在文件内"
            )
            continue

        cut_start = max(0, core_start - margin_before_req)
        cut_end = min(wav.total_frames, core_end + margin_after_req)
        # 裁切标志看“请求的余量是否越过文件边界”：即使核心本身贴在 0 帧、
        # 前余量被全部裁掉（cut_start == core_start == 0）也算发生了裁切。
        clipped_before = (
            margin_before_req > 0 and core_start - margin_before_req < 0
        )
        clipped_after = (
            margin_after_req > 0 and core_end + margin_after_req > wav.total_frames
        )

        output_path = planned_outputs.get(name, out_dir / f"{name}.wav")

        included: list[dict[str, Any]] = []
        excluded: list[dict[str, Any]] = []
        for cue in wav.cues:
            frame = cue.sample_offset
            record = {
                "cue_id": cue.cue_id,
                "name": cue.name,
                "source_sample": frame,
            }
            if cut_start <= frame < cut_end:
                included.append({**record, "output_sample": frame - cut_start})
            else:
                reason = (
                    "before_cut_start" if frame < cut_start else "at_or_after_cut_end"
                )
                excluded.append({**record, "reason": reason})

        plans.append(
            SegmentPlan(
                row_index=row.index,
                name=name,
                source_path=source_path,
                wav=wav,
                start_raw=row.start,
                end_raw=row.end,
                margin_before_raw=mb_raw,
                margin_after_raw=ma_raw,
                core_start=core_start,
                core_end=core_end,
                margin_before_req=margin_before_req,
                margin_after_req=margin_after_req,
                cut_start=cut_start,
                cut_end=cut_end,
                clipped_before=clipped_before,
                clipped_after=clipped_after,
                output_path=output_path,
                included_markers=included,
                excluded_markers=excluded,
            )
        )

    if errors:
        raise ManifestValidationError(errors)
    return plans


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            block = f.read(1 << 20)
            if not block:
                break
            digest.update(block)
    return digest.hexdigest()


def render_plan(plan: SegmentPlan) -> CutResult:
    """按单个计划渲染 WAV（独立打开源、流式拷贝），并计算校验和。"""
    markers = [
        (m["cue_id"], m["output_sample"], m["name"]) for m in plan.included_markers
    ]
    size = write_cut_wav(
        plan.output_path,
        plan.wav,
        plan.cut_start,
        plan.cut_end,
        markers,
    )
    return CutResult(
        plan=plan,
        bytes_written=size,
        sha256=_sha256_file(plan.output_path),
    )


def _seconds_display(samples: int, rate: int) -> str:
    value = samples_to_seconds(samples, rate).quantize(
        Decimal("0.000001"), rounding=ROUND_HALF_UP
    )
    return format(value, "f")


def _segment_report(result: CutResult) -> dict[str, Any]:
    p = result.plan
    w = p.wav
    return {
        "name": p.name,
        "output_file": p.output_path.name,
        "output_path": str(p.output_path),
        "bytes": result.bytes_written,
        "sha256": result.sha256,
        "source": {
            "path": str(p.source_path),
            "sample_rate": w.sample_rate,
            "channels": w.channels,
            "channel_order": "mono" if w.channels == 1 else "left,right（保持源声道顺序）",
            "bits_per_sample": w.bits_per_sample,
            "block_align": w.block_align,
            "total_frames": w.total_frames,
            "duration_seconds": _seconds_display(w.total_frames, w.sample_rate),
        },
        "input": {
            "start_raw": p.start_raw,
            "end_raw": p.end_raw,
            "margin_before_raw": p.margin_before_raw,
            "margin_after_raw": p.margin_after_raw,
            "core_start_samples": p.core_start,
            "core_end_samples": p.core_end,
            "margin_before_samples_requested": p.margin_before_req,
            "margin_after_samples_requested": p.margin_after_req,
        },
        "core": {
            "start_source_sample": p.core_start,
            "end_source_sample_exclusive": p.core_end,
            "start_seconds": _seconds_display(p.core_start, w.sample_rate),
            "end_seconds": _seconds_display(p.core_end, w.sample_rate),
            # —— 输出文件坐标 ——
            "start_output_sample": p.core_start - p.cut_start,
            "end_output_sample_exclusive": p.core_end - p.cut_start,
        },
        "actual_cut": {
            # —— 源文件坐标 ——
            "start_source_sample": p.cut_start,
            "end_source_sample_exclusive": p.cut_end,
            "first_source_sample": p.cut_start,
            "last_source_sample": p.cut_end - 1,
            "margin_before_clipped_to_file_edge": p.clipped_before,
            "margin_after_clipped_to_file_edge": p.clipped_after,
            # —— 输出文件坐标 ——
            "start_output_sample": 0,
            "end_output_sample_exclusive": p.cut_end - p.cut_start,
            "output_frames": p.cut_end - p.cut_start,
        },
        "markers_included": p.included_markers,
        "markers_excluded": p.excluded_markers,
    }


def build_report(
    manifest_path: Path,
    out_dir: Path,
    results: list[CutResult],
) -> dict[str, Any]:
    return {
        "tool": "wavcut",
        "version": __version__,
        "generated_at": datetime.now().isoformat(timespec="seconds"),
        "manifest": str(Path(manifest_path).resolve()),
        "output_dir": str(Path(out_dir).resolve()),
        "rounding_rule": ROUNDING_RULE_TEXT,
        "coordinate_convention": COORDINATE_CONVENTION,
        "segment_count": len(results),
        "segments": [_segment_report(r) for r in results],
    }


def write_report_files(out_dir: Path, report: dict[str, Any]) -> tuple[Path, Path]:
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    json_path = out_dir / REPORT_JSON_NAME
    csv_path = out_dir / REPORT_CSV_NAME

    json_path.write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )

    columns = [
        ("name", "段名"),
        ("output_file", "输出文件"),
        ("source_path", "源文件"),
        ("sample_rate", "采样率"),
        ("channels", "声道数"),
        ("bits_per_sample", "位深"),
        ("total_frames", "源总帧数"),
        ("core_start_source", "核心起_源采样"),
        ("core_end_source", "核心止_源采样(不含)"),
        ("core_start_output", "核心起_输出坐标"),
        ("core_end_output", "核心止_输出坐标(不含)"),
        ("cut_start_source", "实际切点起_源采样"),
        ("cut_end_source", "实际切点止_源采样(不含)"),
        ("first_source_sample", "首采样_源坐标"),
        ("last_source_sample", "尾采样_源坐标"),
        ("output_frames", "输出帧数"),
        ("margin_before_req", "前余量_请求采样"),
        ("margin_after_req", "后余量_请求采样"),
        ("margin_before_clipped", "前余量裁切"),
        ("margin_after_clipped", "后余量裁切"),
        ("marker_count", "携带标记数"),
        ("markers", "标记(ID:名称@输出坐标)"),
        ("sha256", "输出SHA256"),
        ("bytes", "输出字节数"),
    ]
    with open(csv_path, "w", encoding="utf-8-sig", newline="") as f:
        writer = csv.writer(f)
        writer.writerow([title for _key, title in columns])
        for seg in report["segments"]:
            src = seg["source"]
            inp = seg["input"]
            core = seg["core"]
            cut = seg["actual_cut"]
            markers = ";".join(
                f"{m['cue_id']}:{m['name'] or ''}@{m['output_sample']}"
                for m in seg["markers_included"]
            )
            values = {
                "name": seg["name"],
                "output_file": seg["output_file"],
                "source_path": src["path"],
                "sample_rate": src["sample_rate"],
                "channels": src["channels"],
                "bits_per_sample": src["bits_per_sample"],
                "total_frames": src["total_frames"],
                "core_start_source": core["start_source_sample"],
                "core_end_source": core["end_source_sample_exclusive"],
                "core_start_output": core["start_output_sample"],
                "core_end_output": core["end_output_sample_exclusive"],
                "cut_start_source": cut["start_source_sample"],
                "cut_end_source": cut["end_source_sample_exclusive"],
                "first_source_sample": cut["first_source_sample"],
                "last_source_sample": cut["last_source_sample"],
                "output_frames": cut["output_frames"],
                "margin_before_req": inp["margin_before_samples_requested"],
                "margin_after_req": inp["margin_after_samples_requested"],
                "margin_before_clipped": int(cut["margin_before_clipped_to_file_edge"]),
                "margin_after_clipped": int(cut["margin_after_clipped_to_file_edge"]),
                "marker_count": len(seg["markers_included"]),
                "markers": markers,
                "sha256": seg["sha256"],
                "bytes": seg["bytes"],
            }
            writer.writerow([values[key] for key, _title in columns])
    return json_path, csv_path


def run_cut(
    manifest_path: str | Path,
    out_dir: str | Path,
    *,
    default_source: str | None = None,
    overwrite: bool = False,
    write_report: bool = True,
) -> dict[str, Any]:
    """完整流程：读清单 → 全量预检 → 逐段渲染 → 写外部清单。返回报告 dict。"""
    manifest_path = Path(manifest_path).resolve()
    out_dir = Path(out_dir).resolve()
    rows = load_manifest(manifest_path)
    plans = build_plans(
        rows,
        manifest_dir=manifest_path.parent,
        out_dir=out_dir,
        default_source=default_source,
        overwrite=overwrite,
    )
    out_dir.mkdir(parents=True, exist_ok=True)
    results = [render_plan(plan) for plan in plans]
    report = build_report(manifest_path, out_dir, results)
    if write_report:
        write_report_files(out_dir, report)
    return report
