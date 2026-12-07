"""Output rendering and sidecar file handling.

Produces the four artifacts requested by the workflow:

* ``ids.png``        — numeric id map with no interpolation. Written both as an
                       grayscale image (pixel value == material id) and, when
                       every id fits the palette, an indexed PNG whose palette
                       entries are the material colors.
* ``proof.png``      — visible color proof: decided pixels use material colors,
                       pending pixels use a loud configurable marker color.
* ``pending_mask.png``— white where an artist still has to choose, black elsewhere.
* ``pending.csv`` / ``report.json`` — coordinate lists and the full counts.
"""

from __future__ import annotations

import csv
import json
import os

from .palette import PENDING_ID
from .png import write_gray, write_indexed, write_rgba
from .pipeline import EXACT, PENDING, TRANSPARENT, RepairResult

DEFAULT_PENDING_COLOR = (255, 0, 255)  # magenta: absent from typical tables


def render_proof(
    result: RepairResult,
    pending_color: tuple[int, int, int] = DEFAULT_PENDING_COLOR,
) -> bytearray:
    """RGBA buffer: material colors for decided pixels, marker for pending."""
    palette = result.palette
    colors = {m.id: m.rgb for m in palette.materials}
    out = bytearray(result.width * result.height * 4)
    for i, mat_id in enumerate(result.ids):
        d = i * 4
        if mat_id == PENDING_ID:
            out[d], out[d + 1], out[d + 2] = pending_color
            out[d + 3] = 255
        else:
            r, g, b = colors[mat_id]
            out[d], out[d + 1], out[d + 2] = r, g, b
            # The background entry stays transparent in the proof when the
            # source itself carried alpha; otherwise the table color is used.
            out[d + 3] = 0 if mat_id == palette.background_id and result.status[i] == TRANSPARENT else 255
    return out


def render_mask(result: RepairResult) -> bytearray:
    """Grayscale mask: 255 on pending pixels, 0 everywhere else."""
    return bytearray(255 if s == PENDING else 0 for s in result.status)


def render_id_gray(result: RepairResult) -> bytearray:
    """Grayscale id buffer (pixel value = material id, 255 = pending)."""
    return bytearray(result.ids)


def write_outputs(
    result: RepairResult,
    out_dir: str,
    prefix: str,
    pending_color: tuple[int, int, int] = DEFAULT_PENDING_COLOR,
) -> dict[str, str]:
    """Write all artifacts. Returns the path map used by the report."""
    base = f"{out_dir.rstrip('/')}/{prefix}"
    os.makedirs(out_dir, exist_ok=True)
    paths = {
        "ids_gray": f"{base}.ids.png",
        "proof": f"{base}.proof.png",
        "pending_mask": f"{base}.pending_mask.png",
        "pending_csv": f"{base}.pending.csv",
        "report": f"{base}.report.json",
    }

    write_gray(paths["ids_gray"], render_id_gray(result), result.width, result.height)

    # Also emit the indexed variant when the id range fits a PNG PLTE chunk;
    # index == id means the file is still a pure lookup-table id map.
    max_id = max(result.palette.by_id)
    if max_id <= 254:
        palette_entries = [(0, 0, 0)] * (max_id + 1)
        for material in result.palette.materials:
            palette_entries[material.id] = material.rgb
        indexed_path = f"{base}.ids.indexed.png"
        write_indexed(
            indexed_path,
            bytes(mat_id if mat_id != PENDING_ID else 0 for mat_id in result.ids),
            result.width,
            result.height,
            palette_entries,
            transparent_index=result.palette.background_id,
        )
        paths["ids_indexed"] = indexed_path

    proof = render_proof(result, pending_color)
    write_rgba(paths["proof"], proof, result.width, result.height)
    write_gray(paths["pending_mask"], render_mask(result), result.width, result.height)
    _write_pending_csv(result, paths["pending_csv"])
    return paths


def _write_pending_csv(result: RepairResult, path: str) -> None:
    with open(path, "w", newline="", encoding="utf-8") as handle:
        writer = csv.writer(handle)
        writer.writerow(
            [
                "x",
                "y",
                "r",
                "g",
                "b",
                "reason",
                "nearest_id",
                "nearest_name",
                "nearest_distance",
                "second_id",
                "second_name",
                "second_distance",
                "assigned_id",
            ]
        )
        names = result.palette.by_id
        for p in result.pending:
            writer.writerow(
                [
                    p.x,
                    p.y,
                    p.rgb[0],
                    p.rgb[1],
                    p.rgb[2],
                    p.reason,
                    p.nearest_id,
                    names[p.nearest_id].name,
                    f"{p.nearest_distance:.3f}",
                    p.second_id,
                    names[p.second_id].name,
                    f"{p.second_distance:.3f}",
                    "",
                ]
            )


def build_report(result: RepairResult, paths: dict[str, str]) -> dict:
    palette = result.palette
    return {
        "size": {"width": result.width, "height": result.height},
        "config": _config_to_json(result.config),
        "counts_by_id": [
            {
                "id": m.id,
                "name": m.name,
                "rgb": list(m.rgb),
                "pixels": result.counts_by_id.get(m.id, 0),
            }
            for m in palette.materials
        ],
        "counts_by_status": dict(sorted(result.counts_by_status.items())),
        "totals": {
            "automatic_changes": sum(
                result.counts_by_status.get(s, 0)
                for s in ("auto_distance", "auto_neighbor")
            ),
            "manual_changes": result.counts_by_status.get("manual", 0),
            "still_pending": result.counts_by_status.get(PENDING, 0),
            "exact_kept": result.counts_by_status.get(EXACT, 0),
            "transparent_as_background": result.counts_by_status.get(TRANSPARENT, 0),
        },
        "pending": [
            {
                "x": p.x,
                "y": p.y,
                "rgb": list(p.rgb),
                "reason": p.reason,
                "nearest_id": p.nearest_id,
                "nearest_distance": round(p.nearest_distance, 3),
                "second_id": p.second_id,
                "second_distance": round(p.second_distance, 3),
            }
            for p in result.pending
        ],
        "outputs": paths,
    }


def _config_to_json(config) -> dict:
    return {
        "distance_threshold": config.distance_threshold,
        "margin_threshold": config.margin_threshold,
        "neighborhood_radius": config.neighborhood_radius,
        "support_threshold": config.support_threshold,
        "dominance_ratio": config.dominance_ratio,
        "foreign_fraction": config.foreign_fraction,
        "max_rounds": config.max_rounds,
        "metric": config.metric,
        "tie_break": config.tie_break,
        "tie_margin": config.tie_margin,
    }


def write_report(result: RepairResult, paths: dict[str, str], extra: dict | None = None) -> None:
    report = build_report(result, paths)
    if extra:
        report["manual_application"] = extra
    with open(paths["report"], "w", encoding="utf-8") as handle:
        json.dump(report, handle, ensure_ascii=False, indent=2)
        handle.write("\n")


def load_assignments(path: str) -> dict[tuple[int, int], int]:
    """Load artist assignments.

    Supported formats:

    * JSON: ``{"assignments": [{"x": 3, "y": 4, "id": 1}, ...]}`` or a bare list
    * CSV: the pending.csv with the trailing ``assigned_id`` column filled in
      (rows whose assigned_id is blank are skipped)
    """
    if path.lower().endswith(".json"):
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
        rows = data["assignments"] if isinstance(data, dict) else data
        if not isinstance(rows, list):
            raise ValueError(f"{path}: assignment JSON must be a list or {'assignments': [...]}")
        out = {}
        for row in rows:
            _validate_assignment_row(row, path)
            out[(int(row["x"]), int(row["y"]))] = int(row["id"])
        return out

    # CSV fallback (also accepts the pending.csv exported by this tool).
    out = {}
    with open(path, "r", newline="", encoding="utf-8") as handle:
        reader = csv.DictReader(handle)
        if not reader.fieldnames or "assigned_id" not in reader.fieldnames:
            raise ValueError(
                f"{path}: CSV needs an 'assigned_id' column (use the exported pending.csv)"
            )
        for row in reader:
            value = (row.get("assigned_id") or "").strip()
            if value:
                out[(int(row["x"]), int(row["y"]))] = int(value)
    return out


def _validate_assignment_row(row, path: str) -> None:
    if not isinstance(row, dict) or not all(k in row for k in ("x", "y", "id")):
        raise ValueError(f"{path}: every assignment needs x, y and id fields")
