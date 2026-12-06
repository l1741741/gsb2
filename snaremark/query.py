"""任意查询窗 -> 全片时间定位，并校验 CSV/清单与短 WAV 边界互相对得上。"""
from __future__ import annotations

import csv
import json
import wave
from dataclasses import dataclass
from pathlib import Path


@dataclass
class QueryResult:
    manifest_path: Path
    window_samples: tuple[int, int]
    window_seconds: tuple[float, float]
    rows: list[dict]
    alignment_checks: list[dict]
    aligned: bool
    out_csv: Path | None


def _read_csv(path: Path) -> list[dict]:
    with path.open("r", encoding="utf-8-sig", newline="") as f:
        return list(csv.DictReader(f))


def _check_clip(manifest_dir: Path, clip: dict, source_sr: int,
                source_n: int) -> dict:
    cp = manifest_dir / clip["file"]
    check = {
        "hit_id": clip.get("hit_id"), "file": clip["file"], "exists": cp.is_file(),
        "csv_start": clip["start_sample"], "csv_end": clip["end_sample"],
        "wav_frames": None, "wav_sr": None, "wav_channels": None,
        "wav_width_bits": None, "boundary_match": False, "format_ok": False,
        "ok": False,
    }
    if not cp.is_file():
        return check
    try:
        with wave.open(str(cp), "rb") as wf:
            check["wav_frames"] = wf.getnframes()
            check["wav_sr"] = wf.getframerate()
            check["wav_channels"] = wf.getnchannels()
            check["wav_width_bits"] = wf.getsampwidth() * 8
    except wave.Error as exc:
        check["error"] = str(exc)
        return check
    check["format_ok"] = (
        check["wav_sr"] == source_sr and check["wav_channels"] == 1
        and check["wav_width_bits"] == 16)
    check["boundary_match"] = (
        check["wav_frames"] == clip["end_sample"] - clip["start_sample"]
        and 0 <= clip["start_sample"] < clip["end_sample"] <= source_n)
    check["ok"] = check["format_ok"] and check["boundary_match"]
    return check


def query_manifest(manifest_path: str | Path, *,
                   window: tuple[float, float] | None = None,
                   window_samples: tuple[int, int] | None = None,
                   include_all: bool = False,
                   out_csv: str | Path | None = None) -> QueryResult:
    mp = Path(manifest_path)
    manifest = json.loads(mp.read_text(encoding="utf-8"))
    base = mp.parent
    sr = int(manifest["source"]["sample_rate"])
    n = int(manifest["source"]["n_samples"])

    if window_samples is not None:
        a, b = int(window_samples[0]), int(window_samples[1])
    elif window is not None:
        a = int(round(float(window[0]) * sr))
        b = int(round(float(window[1]) * sr))
    else:
        raise ValueError("必须提供 window(秒) 或 window_samples(采样号)")
    a = max(0, min(a, n))
    b = max(0, min(b, n))
    if b <= a:
        raise ValueError(f"查询窗无效: [{a}, {b}] 样本")

    csv_name = (manifest["outputs"]["candidates_csv"] if include_all
                else manifest["outputs"]["hits_csv"])
    rows = _read_csv(base / csv_name)
    selected = [r for r in rows if a <= int(r["onset_sample"]) <= b]

    checks = [_check_clip(base, clip, sr, n) for clip in manifest.get("clips", [])]
    aligned = all(c["ok"] for c in checks) if checks else True

    out_path = None
    if out_csv is not None:
        out_path = Path(out_csv)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        if selected:
            with out_path.open("w", newline="", encoding="utf-8-sig") as f:
                w = csv.DictWriter(f, fieldnames=list(selected[0].keys()))
                w.writeheader()
                w.writerows(selected)
        else:
            out_path.write_text("", encoding="utf-8")

    return QueryResult(
        manifest_path=mp, window_samples=(a, b),
        window_seconds=(a / sr, b / sr), rows=selected,
        alignment_checks=checks, aligned=aligned, out_csv=out_path)


def format_query_report(qr: QueryResult) -> str:
    a, b = qr.window_samples
    sa, sb = qr.window_seconds
    lines = [
        f"查询窗: 样本 [{a}, {b}] = 时间 [{sa:.4f}s, {sb:.4f}s]（全片绝对坐标）",
        f"窗内打点 {len(qr.rows)} 个:",
    ]
    for r in qr.rows:
        lines.append(
            f"  {r.get('hit_id') or r.get('cid'):>6} "
            f"onset={r['onset_sample']:>8}  ({float(r['onset_time_s']):.4f}s) "
            f"score={r.get('match_score','')} clip={r.get('clip_file','-')} "
            + (f" overlap={r.get('overlap_with','')}" if r.get("overlap_with") else ""))
    bad = [c for c in qr.alignment_checks if not c["ok"]]
    lines.append(f"短音频边界对齐校验: {len(qr.alignment_checks) - len(bad)}/"
                 f"{len(qr.alignment_checks)} 个片段与 CSV/manifest 一致")
    for c in bad:
        lines.append(f"  [不一致] {c['file']}: exists={c['exists']} "
                     f"csv=[{c['csv_start']},{c['csv_end']}] "
                     f"wav_frames={c['wav_frames']} sr={c['wav_sr']}")
    if qr.out_csv:
        lines.append(f"查询结果已写出: {qr.out_csv}")
    return "\n".join(lines)
