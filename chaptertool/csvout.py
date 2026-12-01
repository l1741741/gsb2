"""导出「源段 / 成片时间 / 落帧差」对照表 CSV（utf-8-sig，Excel 可直接打开）。"""

from __future__ import annotations

import csv
from pathlib import Path

from .mapping import CSV_COLUMNS


def write_mapping_csv(path: str | Path, table_rows: list[dict]) -> Path:
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    with p.open("w", encoding="utf-8-sig", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=CSV_COLUMNS, extrasaction="ignore",
                                lineterminator="\n")
        writer.writeheader()
        for row in table_rows:
            writer.writerow(row)
    return p
