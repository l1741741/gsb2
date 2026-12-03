"""把展平 PNG 与时间表写入输出目录。

安全策略（对应需求第 4 条）：

1. 解码、展平、排期、PNG 编码全部在内存中完成后才碰文件系统；
   损坏输入会在任何输出动作之前抛错，原片只读不写。
2. 所有成品先写进输出目录同级的临时暂存目录，全部成功后再交换发布；
   发布时若旧目录存在，先改名为备份，交换成功后删除备份，失败则回滚。
3. 因此损坏输入 / 写盘失败都不会破坏上一次成功导出的成品。
"""

from __future__ import annotations

import json
import os
import shutil
import tempfile
import uuid
from pathlib import Path

from .errors import AnimError
from .model import OutputRow, Source
from .pngcodec import encode_png_rgba
from .schedule import Slot
from .timeline import build_timeline_dict, sources_csv, timeline_csv


def _publish(stage: Path, out_dir: Path) -> None:
    out_dir.parent.mkdir(parents=True, exist_ok=True)
    backup: Path | None = None
    if out_dir.exists() or out_dir.is_symlink():
        if not out_dir.is_dir():
            raise AnimError(f"输出路径已存在且不是目录: {out_dir}")
        backup = out_dir.parent / f".{out_dir.name}.old-{os.getpid()}-{uuid.uuid4().hex[:8]}"
        os.rename(out_dir, backup)
    try:
        os.rename(stage, out_dir)
    except OSError:
        if backup is not None and backup.exists():
            try:
                os.rename(backup, out_dir)
            except OSError:
                pass
        raise
    if backup is not None:
        shutil.rmtree(backup, ignore_errors=True)


def export_frames(
    source: Source,
    rows: list[OutputRow],
    slots: list[Slot],
    meta: dict,
    out_dir: str | Path,
    *,
    options: dict | None = None,
) -> Path:
    out = Path(out_dir).expanduser().resolve()
    options = options or {}

    # 先在内存里把所有 PNG 与时间表内容准备好（编码失败也不会留下半成品目录）
    png_blobs = [(row.file, encode_png_rgba(row.rgba, source.width, source.height)) for row in rows]
    timeline = build_timeline_dict(source, rows, slots, meta, options)
    json_text = json.dumps(timeline, ensure_ascii=False, indent=2) + "\n"
    csv_main = timeline_csv(timeline)
    csv_sources = sources_csv(timeline)

    out.parent.mkdir(parents=True, exist_ok=True)
    stage = Path(
        tempfile.mkdtemp(prefix=f".{out.name}.staging-", dir=str(out.parent))
    )
    try:
        for name, blob in png_blobs:
            (stage / name).write_bytes(blob)
        (stage / "timeline.json").write_text(json_text, encoding="utf-8")
        (stage / "timeline.csv").write_text(csv_main, encoding="utf-8-sig", newline="")
        (stage / "timeline_sources.csv").write_text(
            csv_sources, encoding="utf-8-sig", newline=""
        )
        _publish(stage, out)
    except Exception as exc:  # 任何失败都清掉暂存目录，绝不留下半成品
        shutil.rmtree(stage, ignore_errors=True)
        if isinstance(exc, AnimError):
            raise
        raise AnimError(f"写出输出失败: {exc}") from exc
    return out
