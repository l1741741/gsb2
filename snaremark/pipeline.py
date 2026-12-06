"""把检测、分段、CSV、清单与 HTML 报告串成一次完整运行。"""
from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path

from . import __version__, report as report_mod
from .detect import DetectParams, DetectionResult, load_refs_for_detect, run_detection
from .segments import export_clips
from .wavfile import read_wav


def sha256_file(path: str | Path, chunk: int = 1 << 20) -> str:
    h = hashlib.sha256()
    with Path(path).open("rb") as f:
        while True:
            block = f.read(chunk)
            if not block:
                break
            h.update(block)
    return h.hexdigest()


def analyze(wav_path: str | Path, ref_paths: list[str], neg_paths: list[str],
            params: DetectParams) -> DetectionResult:
    audio = read_wav(wav_path)
    pos_refs, neg_refs = load_refs_for_detect(audio, list(ref_paths), list(neg_paths), params)
    return run_detection(audio, pos_refs, neg_refs, params)


@dataclass
class RunOutputs:
    out_dir: Path
    result: DetectionResult
    candidates_csv: Path
    hits_csv: Path
    compare_csv: Path | None
    compare_summary: dict | None
    manifest: Path
    report_html: Path | None
    clips: list[dict]
    overlaps: list[dict]


def _ref_manifest(refs) -> list[dict]:
    out = []
    for r in refs:
        info = {
            "name": r.name, "kind": r.kind, "path": r.path,
            "source_sample_rate": r.source_sr, "sample_rate": r.sr,
            "resampled": r.resampled, "onset_sample": r.onset_sample,
        }
        try:
            info["sha256"] = sha256_file(r.path)
        except OSError:
            info["sha256"] = None
        out.append(info)
    return out


def write_run(out_dir: str | Path, result: DetectionResult, *,
              compare_thresholds: tuple[float, float] | None = None,
              write_html: bool = True, html_title: str | None = None) -> RunOutputs:
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)

    # 先导出短 WAV 并回填 Candidate 的 clip 边界/重叠字段，
    # 再写 hits.csv，保证 CSV 中的边界与实际片段文件一致。
    clips, overlaps = export_clips(result, out)

    candidates_csv = report_mod.write_candidates_csv(out / "candidates.csv", result)
    hits_csv = report_mod.write_hits_csv(out / "hits.csv", result)

    compare_csv = None
    compare_summary = None
    if compare_thresholds is not None:
        compare_csv, compare_summary = report_mod.write_threshold_compare_csv(
            out / "threshold_compare.csv", result,
            float(compare_thresholds[0]), float(compare_thresholds[1]))

    audio = result.audio
    n_cand = len(result.candidates)
    manifest = {
        "tool": "snaremark",
        "version": __version__,
        "created_at": datetime.now().isoformat(timespec="seconds"),
        "source": {
            "path": audio.path,
            "sha256_pcm_int16": audio.sha256(),
            "sample_rate": audio.sample_rate,
            "channels": 1,
            "sample_width_bits": 16,
            "n_samples": audio.n_samples,
            "duration_s": audio.duration_s,
        },
        "params": result.params.to_dict(),
        "range_samples": list(result.range_samples),
        "references": {
            "positive": _ref_manifest(result.pos_refs),
            "negative": _ref_manifest(result.neg_refs),
        },
        "reference_tags": result.reference_tags,
        "reference_info": getattr(result, "reference_info", []),
        "reference_health": result.ref_health,
        "threshold_compare": compare_summary,
        "summary": {
            "candidates": n_cand,
            "accepted": len(result.accepted),
            "filtered_threshold": sum(
                1 for c in result.candidates if c.decision == "filtered_threshold"),
            "suppressed_gap": sum(
                1 for c in result.candidates if c.decision == "suppressed_gap"),
            "candidates_with_review_tags": sum(
                1 for c in result.candidates if c.tags),
            "clips_exported": len(clips),
            "overlap_pairs": len(overlaps),
        },
        "outputs": {
            "candidates_csv": "candidates.csv",
            "hits_csv": "hits.csv",
            "threshold_compare_csv": "threshold_compare.csv" if compare_csv else None,
            "clips_dir": "clips",
            "report_html": "report.html" if write_html else None,
        },
        "clips": clips,
        "overlaps": overlaps,
    }
    manifest_path = out / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2),
                             encoding="utf-8")

    html_path = None
    if write_html:
        # candidate.clip_file 已含 "clips/" 相对路径；单轨报告与 HTML 同目录，
        # 因此前缀留空，JS 直接用 clip_file 作为音频地址。
        view = report_mod.build_view(result, clip_prefix="")
        title = html_title or f"snaremark 检测报告 — {Path(audio.path).name}"
        html_path = report_mod.write_html(out / "report.html", [view], title=title)

    return RunOutputs(
        out_dir=out, result=result, candidates_csv=candidates_csv, hits_csv=hits_csv,
        compare_csv=compare_csv, compare_summary=compare_summary,
        manifest=manifest_path, report_html=html_path, clips=clips, overlaps=overlaps)
