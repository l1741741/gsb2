"""Manifest / manual annotation loading and validation.

A manifest describes one program clock and the camera files anchored to it.

JSON example
------------
```json
{
  "project": "晚会回放对齐样例",
  "program": {"date": "2026-11-30", "fps": "25", "drop_frame": false},
  "cameras": [
    {"id": "A", "label": "一组主机位", "files": [
      {"id": "A1", "path": "media/camA_A1.mp4",
       "program_start": "2026-11-30 23:59:56:00", "notes": "开场前"}
    ]}
  ]
}
```

CSV annotation tables (one row per file) are also accepted; the program
columns ``program_date`` / ``program_fps`` / ``drop_frame`` may be repeated
on every row or supplied on the first row that carries them.
"""

from __future__ import annotations

import csv
import json
from dataclasses import dataclass, field
from datetime import date
from pathlib import Path
from fractions import Fraction
from typing import Optional

from .timecode import ClockSpec, TimecodeError, parse_tc, spec_for, parse_rate


class ManifestError(ValueError):
    pass


@dataclass
class FileEntry:
    id: str
    path: Path
    program_start_text: str
    camera_id: str
    camera_label: str = ""
    fps_override: Optional[Fraction] = None
    drop_frame: Optional[bool] = None
    notes: str = ""
    # Parsed anchor (filled by loader):
    anchor_coord: Optional[Fraction] = None

    def resolve(self, base_dir: Path) -> "FileEntry":
        p = Path(self.path)
        if not p.is_absolute():
            p = (base_dir / p).resolve()
        else:
            p = p.resolve()
        return FileEntry(
            id=self.id, path=p, program_start_text=self.program_start_text,
            camera_id=self.camera_id, camera_label=self.camera_label,
            fps_override=self.fps_override, drop_frame=self.drop_frame,
            notes=self.notes, anchor_coord=self.anchor_coord,
        )


@dataclass
class Camera:
    id: str
    label: str
    files: list[FileEntry] = field(default_factory=list)


@dataclass
class Manifest:
    path: Path
    project: str
    program_date: date
    spec: ClockSpec
    cameras: list[Camera]
    source_format: str = "json"

    def all_files(self) -> list[FileEntry]:
        out: list[FileEntry] = []
        for cam in self.cameras:
            out.extend(cam.files)
        return out

    def camera(self, camera_id: str) -> Optional[Camera]:
        for cam in self.cameras:
            if cam.id == camera_id:
                return cam
        return None


def _parse_date(s: str) -> date:
    try:
        y, m, d = s.strip().replace("/", "-").split("-")
        return date(int(y), int(m), int(d))
    except (ValueError, AttributeError) as exc:
        raise ManifestError(f"节目日期需要 YYYY-MM-DD，收到 {s!r}") from exc


def _bool(v: Optional[str]) -> bool:
    if v is None:
        return False
    return str(v).strip().lower() in ("1", "true", "yes", "y", "是", "丢帧", "df")


def _build_manifest(
    *,
    path: Path,
    project: str,
    program_date: date,
    spec: ClockSpec,
    cameras: list[Camera],
    source_format: str,
) -> Manifest:
    if not cameras:
        raise ManifestError("manifest 中没有任何机位（cameras）")
    cam_ids = [c.id for c in cameras]
    if len(set(cam_ids)) != len(cam_ids):
        raise ManifestError(f"机位 id 重复: {cam_ids}")
    file_ids: set[str] = set()
    for cam in cameras:
        if not cam.files:
            raise ManifestError(f"机位 {cam.id} 没有任何文件")
        for fe in cam.files:
            if not fe.id:
                raise ManifestError(f"机位 {cam.id} 存在缺少 id 的文件条目")
            if fe.id in file_ids:
                raise ManifestError(f"文件 id 重复: {fe.id}")
            file_ids.add(fe.id)
            if not fe.program_start_text:
                raise ManifestError(f"文件 {fe.id} 缺少 program_start 节目时码标注")
            try:
                tv = parse_tc(fe.program_start_text, spec, program_date)
            except TimecodeError as exc:
                raise ManifestError(f"文件 {fe.id} 的 program_start 无法解析: {exc}") from exc
            fe.anchor_coord = tv.coord
            if fe.drop_frame is not None and fe.drop_frame != spec.drop_frame:
                # File-level TC convention override is not used for the program
                # anchor (the anchor is a program-clock label); keep the field
                # for metadata but the program spec governs annotation parsing.
                pass
    return Manifest(
        path=path.resolve(), project=project or path.stem,
        program_date=program_date, spec=spec, cameras=cameras,
        source_format=source_format,
    )


def load_json_manifest(path: Path) -> Manifest:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise ManifestError(f"JSON manifest 解析失败 {path}: {exc}") from exc
    if not isinstance(data, dict):
        raise ManifestError("manifest 顶层必须是对象")
    prog = data.get("program") or {}
    date_text = prog.get("date") or data.get("program_date")
    if not date_text:
        raise ManifestError("manifest 缺少 program.date（节目日 YYYY-MM-DD，跨午夜规则的基准）")
    program_date = _parse_date(str(date_text))
    fps_text = str(prog.get("fps") or data.get("program_fps") or "25")
    drop = bool(prog.get("drop_frame", data.get("drop_frame", False)))
    try:
        spec = spec_for(fps_text, drop)
    except TimecodeError as exc:
        raise ManifestError(f"program.fps 非法: {exc}") from exc

    cameras: list[Camera] = []
    raw_cams = data.get("cameras")
    if not isinstance(raw_cams, list):
        raise ManifestError("manifest 需要 cameras 数组")
    for ci, cam_raw in enumerate(raw_cams):
        if not isinstance(cam_raw, dict):
            raise ManifestError(f"cameras[{ci}] 必须是对象")
        cid = str(cam_raw.get("id") or cam_raw.get("camera") or "").strip()
        if not cid:
            raise ManifestError(f"cameras[{ci}] 缺少 id")
        label = str(cam_raw.get("label") or cid)
        files: list[FileEntry] = []
        for fi, fraw in enumerate(cam_raw.get("files", [])):
            if not isinstance(fraw, dict):
                raise ManifestError(f"机位 {cid} files[{fi}] 必须是对象")
            fid = str(fraw.get("id") or fraw.get("file_id") or f"{cid}-F{fi+1}").strip()
            fpath = fraw.get("path") or fraw.get("file") or fraw.get("src")
            if not fpath:
                raise ManifestError(f"文件 {fid} 缺少 path")
            fps_override = None
            if fraw.get("fps"):
                try:
                    fps_override = parse_rate(str(fraw["fps"]))
                except TimecodeError as exc:
                    raise ManifestError(f"文件 {fid} fps 非法: {exc}") from exc
            drop_override = None
            if "drop_frame" in fraw:
                drop_override = bool(fraw["drop_frame"])
            files.append(FileEntry(
                id=fid, path=Path(str(fpath)),
                program_start_text=str(fraw.get("program_start") or fraw.get("program_tc") or ""),
                camera_id=cid, camera_label=label,
                fps_override=fps_override, drop_frame=drop_override,
                notes=str(fraw.get("notes") or ""),
            ).resolve(path.parent))
        cameras.append(Camera(id=cid, label=label, files=files))
    return _build_manifest(
        path=path, project=str(data.get("project") or ""),
        program_date=program_date, spec=spec, cameras=cameras, source_format="json",
    )


_CSV_REQUIRED = {"camera_id", "path", "program_start"}


def load_csv_manifest(path: Path) -> Manifest:
    """Load a human spreadsheet annotation.

    Header aliases (case-insensitive): camera/camera_id/机位; id/file_id/文件;
    path/file/文件路径; program_start/program_tc/节目时码; fps/帧率;
    drop_frame/丢帧; program_date/节目日期; program_fps/节目帧率; notes/备注;
    camera_label/机位名.
    """
    try:
        with path.open("r", encoding="utf-8-sig", newline="") as fh:
            rows = list(csv.DictReader(fh))
    except OSError as exc:
        raise ManifestError(f"无法读取 CSV {path}: {exc}") from exc
    if not rows:
        raise ManifestError(f"CSV 标注表为空: {path}")

    def norm_key(k: str) -> str:
        return (k or "").strip().lower().replace(" ", "_")

    alias = {
        "camera": "camera_id", "camera_id": "camera_id", "cam": "camera_id",
        "机位": "camera_id", "机位id": "camera_id",
        "id": "file_id", "file_id": "file_id", "文件id": "file_id", "文件": "file_id",
        "path": "path", "file": "path", "文件路径": "path", "视频": "path",
        "program_start": "program_start", "program_tc": "program_start",
        "节目时码": "program_start", "起始节目时码": "program_start",
        "fps": "fps", "帧率": "fps", "文件帧率": "fps",
        "drop_frame": "drop_frame", "丢帧": "drop_frame",
        "program_date": "program_date", "节目日期": "program_date",
        "program_fps": "program_fps", "节目帧率": "program_fps",
        "camera_label": "camera_label", "机位名": "camera_label", "机位名称": "camera_label",
        "notes": "notes", "备注": "notes", "说明": "notes",
    }
    normalized: list[dict[str, str]] = []
    for row in rows:
        nr: dict[str, str] = {}
        for k, v in row.items():
            if k is None:
                continue
            key = alias.get(norm_key(k), norm_key(k))
            nr[key] = (v or "").strip()
        normalized.append(nr)

    missing = _CSV_REQUIRED - set().union(*(set(r) for r in normalized))
    if missing:
        raise ManifestError(f"CSV 缺少必需列 {sorted(missing)}（需要 camera_id, path, program_start）")

    date_text = next((r.get("program_date") for r in normalized if r.get("program_date")), "")
    if not date_text:
        raise ManifestError("CSV 缺少 program_date 列（至少在一行填写节目日 YYYY-MM-DD）")
    program_date = _parse_date(date_text)
    fps_text = next((r.get("program_fps") for r in normalized if r.get("program_fps")), "25")
    drop_text = next((r.get("drop_frame") for r in normalized if r.get("drop_frame")), "")
    # Per-file drop_frame may refer to the file; program drop is inferred from
    # program_fps convention unless an explicit program-level marker exists via
    # a column value like "df" on program rows — keep simple: program drop when
    # program_fps is 29.97/59.94 and any row marks drop_frame=program? We use
    # an explicit `program_drop` alias if present.
    program_drop = _bool(next((r.get("program_drop") for r in normalized if r.get("program_drop")), ""))
    if not program_drop and parse_rate(fps_text) == parse_rate("29.97"):
        # Default NTSC program clocks to drop-frame, the common convention.
        program_drop = True
    spec = spec_for(fps_text, program_drop)

    cam_map: dict[str, Camera] = {}
    for idx, r in enumerate(normalized):
        cid = r["camera_id"]
        cam = cam_map.get(cid)
        if cam is None:
            cam = Camera(id=cid, label=r.get("camera_label") or cid)
            cam_map[cid] = cam
        if r.get("camera_label") and cam.label == cid:
            cam.label = r["camera_label"]
        fid = r.get("file_id") or f"{cid}-F{idx+1}"
        fps_override = parse_rate(r["fps"]) if r.get("fps") else None
        drop_override = _bool(r["drop_frame"]) if r.get("drop_frame") else None
        fe = FileEntry(
            id=fid, path=Path(r["path"]), program_start_text=r["program_start"],
            camera_id=cid, camera_label=cam.label,
            fps_override=fps_override, drop_frame=drop_override,
            notes=r.get("notes", ""),
        ).resolve(path.parent)
        cam.files.append(fe)
    return _build_manifest(
        path=path, project=path.stem, program_date=program_date,
        spec=spec, cameras=list(cam_map.values()), source_format="csv",
    )


def load_manifest(path: str | Path) -> Manifest:
    p = Path(path)
    if not p.exists():
        raise ManifestError(f"manifest 不存在: {p}")
    suffix = p.suffix.lower()
    if suffix == ".json":
        return load_json_manifest(p)
    if suffix in (".csv", ".tsv", ".txt"):
        if suffix == ".tsv":
            # TSV: reuse CSV loader by sniffing delimiter is overkill; convert
            # via csv with delimiter guessed.
            return _load_delimited(p, "\t")
        return load_csv_manifest(p)
    # Try JSON first, then CSV.
    try:
        return load_json_manifest(p)
    except ManifestError:
        return load_csv_manifest(p)


def _load_delimited(path: Path, delimiter: str) -> Manifest:
    """Load a tab-delimited annotation by normalising it to a temp CSV."""
    import io
    import tempfile
    text = path.read_text(encoding="utf-8-sig")
    reader = csv.DictReader(io.StringIO(text), delimiter=delimiter)
    fieldnames = reader.fieldnames or []
    rows = list(reader)
    with tempfile.NamedTemporaryFile("w", suffix=".csv", delete=False,
                                     encoding="utf-8", newline="") as fh:
        writer = csv.writer(fh)
        writer.writerow(fieldnames)
        for row in rows:
            writer.writerow([row.get(k, "") for k in fieldnames])
        tmp = Path(fh.name)
    try:
        return load_csv_manifest(tmp)
    finally:
        try:
            tmp.unlink()
        except OSError:
            pass
