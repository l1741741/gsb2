"""端到端转换编排（CLI 与样片/测试共用的 Python API）。"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from .csvout import write_mapping_csv
from .errors import ChapterToolError, VerificationError
from .ffmeta import write_ffmeta
from .model import load_chapters, load_segments
from .probe import find_binary, probe_video
from .report import write_reports
from .verify import create_chaptered_copy


def run_conversion(
    *,
    video: str | Path,
    chapters: str | Path,
    segments: str | Path,
    outdir: str | Path,
    copy: str | Path | None = None,
    ffmpeg_bin: str | None = None,
    ffprobe_bin: str | None = None,
    time_origin: str = "first-frame",
    include_transitions: bool = False,
    decode_check: bool = True,
    command: str = "",
) -> dict[str, Any]:
    """执行一次完整转换。

    返回结果字典，``status`` 为：
    * ``ok`` —— 分析完成且（若要求）副本核对通过；
    * ``validation_failed`` —— 输入存在错误级问题（如区间争用），已落报告但未出章节/副本；
    * ``verify_failed`` —— 章节/对照表已导出，但副本生成或读回核对失败（已清理暂存）。
    """
    out = Path(outdir)
    out.mkdir(parents=True, exist_ok=True)
    ffprobe = ffprobe_bin or find_binary("ffprobe")
    ffmpeg = ffmpeg_bin or find_binary("ffmpeg")

    chapter_list, program_duration, ch_findings = load_chapters(chapters)
    segment_list, seg_findings = load_segments(segments)
    table_findings = ch_findings + seg_findings

    video_probe = probe_video(video, ffprobe)

    # 延迟导入避免循环
    from .mapping import build_plan
    plan = build_plan(
        video_probe, chapter_list, segment_list,
        table_findings=table_findings,
        program_duration=program_duration,
        time_origin=time_origin,
        include_transitions=include_transitions,
    )

    # 对照表与报告总是先落盘（异常分类本身就是要求的交付物）
    csv_path = write_mapping_csv(out / "mapping_table.csv", plan["table_rows"])

    verification: dict[str, Any] | None = None
    copy_error: str | None = None
    copy_dest: Path | None = Path(copy) if copy else None

    if plan["blocked"]:
        write_reports(out, plan, command=command)
        return {
            "status": "validation_failed",
            "outdir": str(out),
            "report_md": str(out / "report.md"),
            "report_json": str(out / "report.json"),
            "csv": str(csv_path),
            "plan": plan,
        }

    ffmeta_path = write_ffmeta(out / "chapters.ffmeta", plan["export_chapters"])

    if copy_dest is not None:
        try:
            verification = create_chaptered_copy(
                video=video,
                ffmeta_path=ffmeta_path,
                dest=copy_dest,
                expected_chapters=plan["export_chapters"],
                ffmpeg_bin=ffmpeg,
                ffprobe_bin=ffprobe,
                decode_check=decode_check,
            )
            (out / "verify.json").write_text(
                json_dumps(verification), encoding="utf-8"
            )
        except VerificationError as exc:
            verification = exc.report or {"ok": False, "errors": [str(exc)]}
            copy_error = exc.message
            (out / "verify.json").write_text(json_dumps(verification), encoding="utf-8")
        except ChapterToolError as exc:
            copy_error = exc.message
            verification = {"ok": False, "errors": [exc.message]}
            (out / "verify.json").write_text(json_dumps(verification), encoding="utf-8")

    _, md_path = write_reports(
        out, plan, verification=verification, copy_error=copy_error, command=command
    )

    if copy_dest is not None and (verification is None or not verification.get("ok")):
        status = "verify_failed"
    else:
        status = "ok"

    return {
        "status": status,
        "outdir": str(out),
        "report_md": str(md_path),
        "report_json": str(out / "report.json"),
        "csv": str(csv_path),
        "ffmeta": str(ffmeta_path),
        "copy": str(copy_dest) if copy_dest else None,
        "verification": verification,
        "copy_error": copy_error,
        "plan": plan,
    }


def json_dumps(obj: Any) -> str:
    import json
    return json.dumps(obj, ensure_ascii=False, indent=2, default=str)
