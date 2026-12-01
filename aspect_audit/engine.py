"""End-to-end inspection orchestration."""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path

from . import __version__
from .compare import CompareSettings, compare_window
from .detect import DetectSettings, analyze_window
from .imaging import GREEN, RED, compose_pair_screenshot
from .media import ffmpeg_version, grab_frame_rgb, probe
from .report import write_json, write_markdown


@dataclass
class AuditConfig:
    master: str
    deliverable: str
    windows: list[dict]
    out_dir: str = "aspect-report"
    sample_fps: float = 4.0
    max_samples: int = 120
    analysis_width: int = 384
    black_threshold: int = 26
    support_cut: float | None = None
    aspect_tol: float = 0.04
    iou_tol: float = 0.90
    edge_tol: float = 0.03
    screenshot_width: int = 560
    screenshots: bool = True
    strict: bool = False


def sanitize(name: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]+", "_", str(name)).strip("_") or "x"


def _render_difference_screenshot(finding: dict, mp, dp, cfg: AuditConfig,
                                 shot_dir: Path, seq: int) -> str | None:
    ev = finding.get("evidence") or {}
    me, de = ev.get("master") or {}, ev.get("deliverable") or {}
    if not me or not de:
        return None
    t_m = float(me["time_sec"])
    t_d = float(de["time_sec"])
    pw = int(cfg.screenshot_width)
    m_w, m_h, m_rgb = grab_frame_rgb(mp, t_m, pw)
    d_w, d_h, d_rgb = grab_frame_rgb(dp, t_d, pw)

    wid = sanitize(finding.get("window_id", "w"))
    t_tag = f"{(t_m + t_d) / 2:.2f}".replace(".", "p")
    fname = f"DIFF{seq:02d}_{wid}_{finding.get('subtype', 'diff')}_t{t_tag}.png"
    out_path = shot_dir / fname

    m_bounds = tuple(me["bounds"])
    d_bounds = tuple(de["bounds"])
    m_title = f"MASTER {wid} {me.get('segment_id', '')}"
    d_title = f"DELIVERABLE {wid} {de.get('segment_id', '')}"
    m_sub = (f"T={t_m:.2f}S A={me.get('aspect'):.3f} "
             f"L{m_bounds[0]:.2f} T{m_bounds[1]:.2f} R{m_bounds[2]:.2f} B{m_bounds[3]:.2f}")
    d_sub = (f"T={t_d:.2f}S A={de.get('aspect'):.3f} "
             f"L{d_bounds[0]:.2f} T{d_bounds[1]:.2f} R{d_bounds[2]:.2f} B{d_bounds[3]:.2f}")

    panels = [
        {"rgb": bytearray(m_rgb), "w": m_w, "h": m_h,
         "rect": m_bounds, "ghost": d_bounds, "color": GREEN,
         "title": m_title, "subtitle": m_sub},
        {"rgb": bytearray(d_rgb), "w": d_w, "h": d_h,
         "rect": d_bounds, "ghost": m_bounds, "color": RED,
         "title": d_title, "subtitle": d_sub},
    ]
    footer = "SOLID GREEN=MASTER BOUNDS   SOLID RED=DELIVERABLE BOUNDS   YELLOW DASH=COUNTERPART"
    compose_pair_screenshot(panels, out_path, footer=footer)
    return f"screenshots/{fname}"


def run_inspection(cfg: AuditConfig) -> dict:
    out_dir = Path(cfg.out_dir)
    shot_dir = out_dir / "screenshots"
    shot_dir.mkdir(parents=True, exist_ok=True)

    detect_settings = DetectSettings(
        sample_fps=cfg.sample_fps, max_samples=cfg.max_samples,
        analysis_width=cfg.analysis_width, black_threshold=cfg.black_threshold,
        support_cut=cfg.support_cut)
    compare_settings = CompareSettings(
        aspect_tol=cfg.aspect_tol, iou_tol=cfg.iou_tol, edge_tol=cfg.edge_tol)

    mp = probe(cfg.master)
    dp = probe(cfg.deliverable)

    report: dict = {
        "meta": {
            "tool": "aspect_audit",
            "tool_version": __version__,
            "generated_at": datetime.now().isoformat(timespec="seconds"),
            "ffmpeg": ffmpeg_version(),
            "python": __import__("sys").version.split()[0],
            "offline": True,
        },
        "params": {
            "sample_fps": cfg.sample_fps,
            "max_samples": cfg.max_samples,
            "analysis_width": cfg.analysis_width,
            "black_threshold": cfg.black_threshold,
            "support_cut": cfg.support_cut,
            "aspect_tol": cfg.aspect_tol,
            "iou_tol": cfg.iou_tol,
            "edge_tol": cfg.edge_tol,
            "screenshot_width": cfg.screenshot_width,
        },
        "master": {"path": mp.path, "display_transform": mp.to_dict()},
        "deliverable": {"path": dp.path, "display_transform": dp.to_dict()},
        "windows": [],
        "findings": [],
        "screenshots": [],
    }

    all_findings: list[dict] = []
    diff_seq = 0
    switch_seq = 0
    review_seq = 0
    black_seq = 0

    for w in cfg.windows:
        wid = str(w.get("id") or "w")
        m_analysis = analyze_window(mp, w, "master", detect_settings)
        d_analysis = analyze_window(dp, w, "deliverable", detect_settings)
        cmp_result = compare_window(w, m_analysis, d_analysis, compare_settings)

        window_record = {
            "id": wid,
            "label": str(w.get("label") or wid),
            "start_sec": float(w["start"]),
            "end_sec": float(w["end"]),
            "master": m_analysis.to_dict(),
            "deliverable": d_analysis.to_dict(),
            "comparison": {
                "verdict": cmp_result["verdict"],
                "pairs": cmp_result["pairs"],
            },
        }
        report["windows"].append(window_record)

        for f in cmp_result["findings"]:
            f["window_id"] = wid
            f["window_label"] = window_record["label"]
            if f["type"] == "cross_file_difference":
                diff_seq += 1
                f["id"] = f"DIFF-{diff_seq:02d}"
                if cfg.screenshots:
                    try:
                        rel = _render_difference_screenshot(
                            f, mp, dp, cfg, shot_dir, diff_seq)
                        if rel:
                            f["screenshot"] = rel
                            report["screenshots"].append(rel)
                    except Exception as exc:  # screenshot must not kill the report
                        f["screenshot"] = None
                        f["screenshot_error"] = f"{type(exc).__name__}: {exc}"
            elif f["type"] == "internal_switch":
                switch_seq += 1
                f["id"] = f"SW-{switch_seq:02d}"
            elif f["type"] == "black_window":
                black_seq += 1
                f["id"] = f"BLK-{black_seq:02d}"
            elif f["type"] == "needs_review":
                review_seq += 1
                f["id"] = f"REV-{review_seq:02d}"
            all_findings.append(f)

    report["findings"] = all_findings

    json_path = write_json(report, out_dir / "report.json")
    md_path = write_markdown(report, out_dir / "report.md")
    report["_report_paths"] = {"json": str(json_path), "markdown": str(md_path),
                               "dir": str(out_dir.resolve())}
    # Rewrite JSON once more so it carries the report paths too.
    write_json(report, json_path)
    return report
