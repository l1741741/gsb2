"""Cue-sheet loading and validation (JSON and CSV)."""

from __future__ import annotations

import csv
import json
from dataclasses import dataclass
from pathlib import Path

from .models import Cue, CueTask
from .timecode import parse_time

DEFAULT_SAMPLE_RATE = 48000
DEFAULT_CHANNELS = 2
DEFAULT_BIT_DEPTH = 16
DEFAULT_EDGE_MODE = "pad"          # pad | clamp
DEFAULT_CONFLICT_MODE = "error"    # error | trim
DEFAULT_CUE_FREQ = 1000.0
DEFAULT_CUE_DURATION = 0.05
DEFAULT_CUE_GAIN_DB = -6.0

VALID_EDGE_MODES = ("pad", "clamp")
VALID_CONFLICT_MODES = ("error", "trim")
VALID_BIT_DEPTHS = (16, 24)


@dataclass
class Config:
    source: Path
    output_dir: Path
    sample_rate: int = DEFAULT_SAMPLE_RATE
    channels: int = DEFAULT_CHANNELS
    bit_depth: int = DEFAULT_BIT_DEPTH
    edge_mode: str = DEFAULT_EDGE_MODE
    conflict_mode: str = DEFAULT_CONFLICT_MODE
    cue_frequency_hz: float = DEFAULT_CUE_FREQ
    cue_duration_s: float = DEFAULT_CUE_DURATION
    cue_gain_db: float = DEFAULT_CUE_GAIN_DB
    tasks: list[CueTask] = None  # type: ignore[assignment]

    def __post_init__(self) -> None:
        if self.tasks is None:
            self.tasks = []


def _parse_cue_cell(cell: str, task_id: str, defaults: Config) -> list[Cue]:
    """Parse a CSV cue cell.

    Syntax (cues separated by ``;``, fields by ``|``)::

        id@time[|frequency_hz[|duration_s[|gain_db[|channels]]]]

    A bare ``@time`` form gets an auto-generated cue id.
    """
    cues: list[Cue] = []
    for index, raw in enumerate(cell.split(";"), start=1):
        raw = raw.strip()
        if not raw:
            continue
        fields = [part.strip() for part in raw.split("|")]
        head = fields[0]
        if "@" in head:
            cue_id, time_text = head.split("@", 1)
            cue_id = cue_id.strip() or f"{task_id}-cue{index}"
        else:
            cue_id, time_text = f"{task_id}-cue{index}", head
        freq = float(fields[1]) if len(fields) > 1 and fields[1] else defaults.cue_frequency_hz
        duration = float(fields[2]) if len(fields) > 2 and fields[2] else defaults.cue_duration_s
        gain = float(fields[3]) if len(fields) > 3 and fields[3] else defaults.cue_gain_db
        channels = fields[4] if len(fields) > 4 and fields[4] else "all"
        cues.append(
            Cue(
                id=cue_id,
                time=parse_time(time_text),
                frequency=freq,
                duration=duration,
                gain_db=gain,
                channels=channels,
            )
        )
    return cues


def _coerce_tasks(raw_tasks: list[dict], defaults: Config) -> list[CueTask]:
    tasks: list[CueTask] = []
    seen: set[str] = set()
    for row in raw_tasks:
        task_id = str(row["id"]).strip()
        if not task_id:
            raise ValueError("task with empty id")
        if task_id in seen:
            raise ValueError(f"duplicate task id: {task_id}")
        seen.add(task_id)

        start = parse_time(row["start"])
        end = parse_time(row["end"])
        if start < 0 or end <= start:
            raise ValueError(f"task {task_id}: require 0 <= start < end")
        pre_pad = parse_time(row.get("pre_pad", 0) or 0)
        post_pad = parse_time(row.get("post_pad", 0) or 0)
        if pre_pad < 0 or post_pad < 0:
            raise ValueError(f"task {task_id}: pad values must be >= 0")

        raw_cues = row.get("cues") or []
        cues: list[Cue] = []
        if isinstance(raw_cues, str):
            cues = _parse_cue_cell(raw_cues, task_id, defaults)
        elif isinstance(raw_cues, list):
            cue_seen: set[str] = set()
            for i, raw_cue in enumerate(raw_cues, start=1):
                if isinstance(raw_cue, str):
                    parsed = _parse_cue_cell(raw_cue, task_id, defaults)
                else:
                    cid = str(raw_cue.get("id") or f"{task_id}-cue{i}")
                    parsed = [
                        Cue(
                            id=cid,
                            time=parse_time(raw_cue["time"]),
                            frequency=float(raw_cue.get("frequency", defaults.cue_frequency_hz)),
                            duration=float(raw_cue.get("duration", defaults.cue_duration_s)),
                            gain_db=float(raw_cue.get("gain_db", defaults.cue_gain_db)),
                            channels=str(raw_cue.get("channels", "all")),
                        )
                    ]
                for cue in parsed:
                    if cue.id in cue_seen:
                        raise ValueError(f"task {task_id}: duplicate cue id {cue.id}")
                    cue_seen.add(cue.id)
                cues.extend(parsed)
        else:
            raise ValueError(f"task {task_id}: cues must be a list or CSV cell string")

        tasks.append(
            CueTask(
                id=task_id,
                start=start,
                end=end,
                pre_pad=pre_pad,
                post_pad=post_pad,
                cues=cues,
            )
        )
    if not tasks:
        raise ValueError("no tasks in cue sheet")
    return tasks


def load_config(
    path: str | Path,
    source_override: str | Path | None = None,
    output_override: str | Path | None = None,
) -> Config:
    config_path = Path(path)
    text = config_path.read_text(encoding="utf-8")
    if config_path.suffix.lower() == ".csv":
        data = _load_csv(text)
    else:
        data = json.loads(text)

    base = config_path.parent
    if source_override is not None:
        source = Path(source_override)
        if not source.is_absolute():
            source = (base / source).resolve()
    else:
        if "source" not in data:
            raise ValueError(
                "config missing required field: source "
                "(or pass --source for CSV sheets)"
            )
        source = Path(data["source"])
        if not source.is_absolute():
            source = (base / source).resolve()
    if output_override is not None:
        output_dir = Path(output_override)
        if not output_dir.is_absolute():
            output_dir = (base / output_dir).resolve()
    else:
        output_dir = Path(data.get("output_dir", "out"))
        if not output_dir.is_absolute():
            output_dir = (base / output_dir).resolve()

    config = Config(
        source=source,
        output_dir=output_dir,
        sample_rate=int(data.get("sample_rate", DEFAULT_SAMPLE_RATE)),
        channels=int(data.get("channels", DEFAULT_CHANNELS)),
        bit_depth=int(data.get("bit_depth", DEFAULT_BIT_DEPTH)),
        edge_mode=str(data.get("edge_mode", DEFAULT_EDGE_MODE)),
        conflict_mode=str(data.get("conflict_mode", DEFAULT_CONFLICT_MODE)),
        cue_frequency_hz=float(data.get("cue_frequency_hz", DEFAULT_CUE_FREQ)),
        cue_duration_s=float(data.get("cue_duration_s", DEFAULT_CUE_DURATION)),
        cue_gain_db=float(data.get("cue_gain_db", DEFAULT_CUE_GAIN_DB)),
    )
    if config.sample_rate <= 0:
        raise ValueError("sample_rate must be positive")
    if config.channels <= 0:
        raise ValueError("channels must be positive")
    if config.bit_depth not in VALID_BIT_DEPTHS:
        raise ValueError(f"bit_depth must be one of {VALID_BIT_DEPTHS}")
    if config.edge_mode not in VALID_EDGE_MODES:
        raise ValueError(f"edge_mode must be one of {VALID_EDGE_MODES}")
    if config.conflict_mode not in VALID_CONFLICT_MODES:
        raise ValueError(f"conflict_mode must be one of {VALID_CONFLICT_MODES}")
    if config.cue_frequency_hz <= 0 or config.cue_duration_s <= 0:
        raise ValueError("cue frequency and duration must be positive")

    config.tasks = _coerce_tasks(data["tasks"], config)
    return config


def _load_csv(text: str) -> dict:
    reader = csv.DictReader(text.splitlines())
    required = {"id", "start", "end"}
    if reader.fieldnames is None or not required.issubset(reader.fieldnames):
        raise ValueError(f"CSV must contain columns: {sorted(required)}")
    tasks: list[dict] = []
    for row in reader:
        clean = {key: (value or "").strip() for key, value in row.items() if key}
        tasks.append(clean)
    return {"tasks": tasks}


def write_example_sheet(path: str | Path) -> Path:
    """Drop a documented example sheet next to a user's target path."""
    target = Path(path)
    example = {
        "source": "input/lesson.mov",
        "output_dir": "out",
        "sample_rate": DEFAULT_SAMPLE_RATE,
        "channels": DEFAULT_CHANNELS,
        "bit_depth": DEFAULT_BIT_DEPTH,
        "edge_mode": DEFAULT_EDGE_MODE,
        "conflict_mode": DEFAULT_CONFLICT_MODE,
        "cue_frequency_hz": DEFAULT_CUE_FREQ,
        "cue_duration_s": DEFAULT_CUE_DURATION,
        "cue_gain_db": DEFAULT_CUE_GAIN_DB,
        "tasks": [
            {
                "id": "take-01",
                "start": "00:00:10.000",
                "end": "00:00:18.000",
                "pre_pad": 0.5,
                "post_pad": 0.5,
                "cues": [
                    {"id": "ready", "time": "00:00:10.500"},
                    {"id": "mark", "time": 15.25, "frequency": 2000},
                ],
            }
        ],
    }
    target.write_text(json.dumps(example, ensure_ascii=False, indent=2), encoding="utf-8")
    return target
