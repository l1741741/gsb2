"""区间清单与可试听短样导出。

关键一致性约束: 短样边界和清单里的 ``clip_start/clip_end`` 由同一个函数
:func:`clip_bounds` 计算,因此指定同一个段落时,二者必然一致;
前后留量在靠近文件首尾时收在源文件内,不会补零、不会越界。
"""

from __future__ import annotations

import csv
import json
import os

from .detect import StereoEvent
from .wavio import WaveData, write_wav


def clip_bounds(
    event: StereoEvent, sample_rate: int, n_frames: int, pad_seconds: float
) -> tuple[int, int]:
    """短样/清单共用的边界计算(采样下标,左闭右开)。"""
    pad = int(round(pad_seconds * sample_rate))
    start = max(0, event.start_sample - pad)
    end = min(n_frames, event.end_sample + pad)
    return start, end


def clip_filename(event: StereoEvent, start_sample: int, sr: int) -> str:
    return f"{event.event_id}_{start_sample / sr:09.3f}s.wav"


def export_clips(
    wav: WaveData,
    events: list[StereoEvent],
    out_dir: str,
    pad_seconds: float,
) -> list[dict]:
    """为每个事件导出一个与源同声道的 WAV 短样,返回清单元数据行。"""
    os.makedirs(out_dir, exist_ok=True)
    rows: list[dict] = []
    sr = wav.sample_rate

    for ev in events:
        clip_start, clip_end = clip_bounds(ev, sr, wav.n_frames, pad_seconds)
        channels = tuple(ch[clip_start:clip_end] for ch in wav.channels)
        name = clip_filename(ev, clip_start, sr)
        write_wav(os.path.join(out_dir, name), sr, channels)

        row = {
            "event_id": ev.event_id,
            "clip_file": name,
            "verdict": ev.verdict,
            "labels": "|".join(ev.labels),
            "clip_start_sample": clip_start,
            "clip_end_sample": clip_end,
            "clip_start_time": clip_start / sr,
            "clip_end_time": clip_end / sr,
            "pad_seconds": pad_seconds,
            "channels": _channel_rows(ev, sr),
        }
        rows.append(row)
    return rows


def _channel_rows(ev: StereoEvent, sr: int) -> list[dict]:
    out = []
    for side, tr in (("L", ev.left), ("R", ev.right)):
        if tr is None:
            continue
        out.append(
            {
                "side": side,
                "track_id": tr.track_id,
                "start_sample": tr.start_sample,
                "end_sample": tr.end_sample,
                "start_time": tr.start_time,
                "end_time": tr.end_time,
                "peak_sample": tr.peak_sample,
                "peak_time": tr.peak_time,
                "peak_dbfs": round(tr.peak_dbfs, 2),
                "freq_min_hz": round(tr.freq_min, 1),
                "freq_max_hz": round(tr.freq_max, 1),
                "freq_median_hz": round(tr.freq_median, 1),
                "max_strength_db": round(tr.max_strength_db, 2),
                "median_strength_db": round(tr.median_strength_db, 2),
                "active_seconds": round(tr.active_seconds, 3),
                "span_seconds": round(tr.span_seconds, 3),
                "n_gaps": tr.n_gaps,
                "labels": "|".join(tr.labels),
                "verdict": tr.verdict,
                "ref_notes": "|".join(tr.ref_notes),
            }
        )
    return out


def write_manifest_csv(path: str, rows: list[dict], sample_rate: int) -> None:
    """写剪辑师用的区间清单(每个声道一行,事件列对齐)。"""
    fieldnames = [
        "event_id", "side", "track_id", "verdict", "labels",
        "start_time", "end_time", "start_sample", "end_sample",
        "peak_time", "peak_sample", "peak_dbfs",
        "freq_min_hz", "freq_max_hz", "freq_median_hz",
        "max_strength_db", "median_strength_db",
        "active_seconds", "span_seconds", "n_gaps",
        "clip_file", "clip_start_time", "clip_end_time",
        "clip_start_sample", "clip_end_sample", "ref_notes",
    ]
    with open(path, "w", encoding="utf-8", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=fieldnames)
        writer.writeheader()
        for row in rows:
            for ch in row["channels"]:
                writer.writerow(
                    {
                        "event_id": row["event_id"],
                        "clip_file": row["clip_file"],
                        "verdict": row["verdict"],
                        "labels": row["labels"],
                        "clip_start_time": f"{row['clip_start_time']:.3f}",
                        "clip_end_time": f"{row['clip_end_time']:.3f}",
                        "clip_start_sample": row["clip_start_sample"],
                        "clip_end_sample": row["clip_end_sample"],
                        **ch,
                        "start_time": f"{ch['start_time']:.3f}",
                        "end_time": f"{ch['end_time']:.3f}",
                        "peak_time": f"{ch['peak_time']:.3f}",
                        "ref_notes": ch["ref_notes"],
                    }
                )


def write_json_report(
    path: str,
    wav: WaveData,
    cfg,
    references: list,
    events: list[StereoEvent],
    clip_rows: list[dict] | None,
    pad_seconds: float | None,
) -> None:
    """写机器可读的完整报告(含配置、参考、每个声道的采样位置)。"""
    payload = {
        "source": {
            "path": wav.path,
            "sample_rate": wav.sample_rate,
            "channels": wav.n_channels,
            "n_frames": wav.n_frames,
            "duration": wav.duration,
        },
        "config": cfg.__dict__,
        "references": [ref.__dict__ for ref in references],
        "events": [ev.to_dict(wav.sample_rate) for ev in events],
        "clips": None,
    }
    if clip_rows is not None:
        payload["clips"] = [
            {k: v for k, v in row.items() if k != "channels"} for row in clip_rows
        ]
        payload["clip_pad_seconds"] = pad_seconds
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=2)


def format_text_table(events: list[StereoEvent], sample_rate: int) -> str:
    """终端直读的区间表。"""
    lines = [
        f"{'事件':<6}{'声道':<5}{'起点(s)':>9}{'终点(s)':>9}"
        f"{'持续(s)':>9}{'频率范围(Hz)':>16}{'峰值dBFS':>10}{'强度dB':>8}  判定/标签",
        "-" * 100,
    ]
    for ev in events:
        for side, tr in (("L", ev.left), ("R", ev.right)):
            if tr is None:
                continue
            lines.append(
                f"{ev.event_id:<6}{side:<5}"
                f"{tr.start_time:>9.3f}{tr.end_time:>9.3f}"
                f"{tr.active_seconds:>9.3f}"
                f"{tr.freq_min:>7.0f}-{tr.freq_max:<7.0f}"
                f"{tr.peak_dbfs:>10.1f}{tr.max_strength_db:>8.1f}  "
                f"{tr.verdict} [{','.join(tr.labels)}]"
            )
    lines.append("")
    lines.append("时间均为源文件时间;采样位置见 JSON/CSV 报告。")
    return "\n".join(lines)
