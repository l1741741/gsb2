"""Window-level inspection orchestration and master/delivery comparison."""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Dict, List, Optional, Sequence, Tuple

from .analyze import AnalysisConfig, WindowReport, analyze_window
from .evidence import render_evidence
from .ffmpeg_io import analysis_dimensions, extract_window_frames
from .ffmpeg_probe import VideoInfo, probe


@dataclass
class WindowSpec:
    name: str
    start: float
    end: float

    @classmethod
    def parse(cls, raw: str) -> "WindowSpec":
        """``name:start-end`` or ``start-end`` (seconds, e.g. 0:0.0-3.0)."""
        name, _, span = raw.partition(":")
        if not span:
            span = name
            name = ""
        start_s, sep, end_s = span.partition("-")
        if not sep:
            raise ValueError(f"window needs start-end, got {raw!r}")
        start, end = float(start_s), float(end_s)
        if end <= start:
            raise ValueError(f"window end must be greater than start: {raw!r}")
        return cls(name or f"W{start:g}-{end:g}", start, end)


@dataclass
class FileWindowResult:
    file: str
    window: str
    start: float
    end: float
    duration: float
    status: str
    reason: str
    frame_count: int
    black_frame_count: int
    analysis_size: Tuple[int, int]
    display_box: Optional[Dict]
    display_box_norm: Optional[List[float]]
    segments: List[Dict]
    sample_pts: List[float] = field(default_factory=list)
    clamped: bool = False
    clamp_note: str = ""


@dataclass
class Difference:
    window: str
    pts: float
    kind: str            # "box_mismatch" | "unconfirmed" | "all_black"
    severity: str        # "confirmed" | "unconfirmed"
    master_norm: Optional[List[float]]
    delivery_norm: Optional[List[float]]
    deviation: Optional[float]
    detail: str
    screenshot: Optional[str] = None


@dataclass
class InspectionResult:
    master: Dict
    delivery: Dict
    windows: List[Dict]
    differences: List[Dict]
    config: Dict


class Inspector:
    def __init__(self, config: Optional[AnalysisConfig] = None,
                 fps: float = 4.0, analysis_width: int = 480,
                 box_tol: float = 0.03, evidence_dir: Optional[Path] = None):
        self.cfg = config or AnalysisConfig()
        self.fps = fps
        self.analysis_width = analysis_width
        self.box_tol = box_tol
        self.evidence_dir = Path(evidence_dir) if evidence_dir else None

    # ------------------------------------------------------------------ #
    def inspect_file(self, info: VideoInfo, windows: Sequence[WindowSpec]) -> Tuple[List[FileWindowResult], Dict]:
        aw, ah = analysis_dimensions(info, self.analysis_width)
        results: List[FileWindowResult] = []
        for win in windows:
            clamped = win.end > info.duration or win.start >= info.duration
            end = min(win.end, info.duration)
            start = min(win.start, max(0.0, end - 0.01))
            frames = extract_window_frames(info, start, end, self.fps, self.analysis_width)
            report = analyze_window(frames, start, end, self.cfg)
            result = self._to_file_result(info, win, report, (aw, ah), frames)
            if clamped:
                result.clamped = True
                result.clamp_note = (
                    f"requested window {win.start:.3f}-{win.end:.3f}s exceeds "
                    f"duration {info.duration:.3f}s; sampled {start:.3f}-{end:.3f}s"
                )
            results.append(result)
        meta = {
            "path": str(info.path),
            "codec": info.codec,
            "coded_width": info.width,
            "coded_height": info.height,
            "sar": round(info.sar, 6),
            "rotation": info.rotation,
            "display_width": round(info.display_width, 3),
            "display_height": round(info.display_height, 3),
            "display_aspect": round(info.display_aspect, 4),
            "duration": round(info.duration, 3),
        }
        return results, meta

    def _to_file_result(self, info: VideoInfo, win: WindowSpec,
                        report: WindowReport, analysis_size: Tuple[int, int],
                        frames) -> FileWindowResult:
        display_box = None
        norm_box = None
        if report.content_box is not None:
            rect = self._analysis_box_to_rect(info, report.content_box, analysis_size)
            display_box = rect.to_dict()
            norm_box = [round(v, 5) for v in rect.norm]
        seg_dicts = []
        for seg in report.segments:
            entry = {
                "start": round(seg.start, 3),
                "end": round(seg.end, 3),
                "duration": round(seg.end - seg.start, 3),
                "status": seg.status,
                "note": seg.note,
            }
            if seg.content_box is not None:
                rect = self._analysis_box_to_rect(info, seg.content_box, analysis_size)
                entry["display_box"] = rect.to_dict()
                entry["display_box_norm"] = [round(v, 5) for v in rect.norm]
            else:
                entry["display_box"] = None
                entry["display_box_norm"] = None
            seg_dicts.append(entry)
        return FileWindowResult(
            file=str(info.path),
            window=win.name,
            start=round(win.start, 3),
            end=round(win.end, 3),
            duration=round(win.end - win.start, 3),
            status=report.status,
            reason=report.reason,
            frame_count=report.frame_count,
            black_frame_count=report.black_frame_count,
            analysis_size=analysis_size,
            display_box=display_box,
            display_box_norm=norm_box,
            segments=seg_dicts,
            sample_pts=[round(f.pts, 3) for f in frames],
        )

    def _analysis_box_to_rect(self, info: VideoInfo, box, analysis_size):
        from .evidence import analysis_box_to_display_rect

        return analysis_box_to_display_rect(box, analysis_size[0], analysis_size[1], info)

    # ------------------------------------------------------------------ #
    def compare(
        self,
        master_path: Path,
        delivery_path: Path,
        windows: Sequence[WindowSpec],
    ) -> InspectionResult:
        master_info = probe(Path(master_path))
        delivery_info = probe(Path(delivery_path))
        master_results, master_meta = self.inspect_file(master_info, windows)
        delivery_results, delivery_meta = self.inspect_file(delivery_info, windows)

        differences: List[Difference] = []
        m_by_win = {r.window: r for r in master_results}
        d_by_win = {r.window: r for r in delivery_results}
        for win in windows:
            m = m_by_win[win.name]
            d = d_by_win[win.name]
            diff = self._compare_window(win, m, d, master_info, delivery_info)
            differences.extend(diff)

        return InspectionResult(
            master=master_meta,
            delivery=delivery_meta,
            windows=[
                {
                    "window": w.name,
                    "start": w.start,
                    "end": w.end,
                    "master": asdict(m_by_win[w.name]),
                    "delivery": asdict(d_by_win[w.name]),
                }
                for w in windows
            ],
            differences=[asdict(x) for x in differences],
            config={
                "fps": self.fps,
                "analysis_width": self.analysis_width,
                "box_tolerance": self.box_tol,
                "luma_black": self.cfg.luma_black,
                "luma_active": self.cfg.luma_active,
                "content_vote_ratio": self.cfg.content_vote_ratio,
                "min_segment_frames": self.cfg.min_segment_frames,
            },
        )

    def _compare_window(self, win: WindowSpec, m: FileWindowResult,
                        d: FileWindowResult, master_info: VideoInfo,
                        delivery_info: VideoInfo) -> List[Difference]:
        diffs: List[Difference] = []
        pts = (win.start + win.end) / 2.0

        if m.status == "all_black" and d.status == "all_black":
            diffs.append(Difference(
                window=win.name, pts=round(pts, 3), kind="all_black",
                severity="unconfirmed", master_norm=None, delivery_norm=None,
                deviation=None,
                detail="both files are all black across the window; no boundary evidence",
            ))
            return diffs

        if m.status == "unconfirmed" or d.status == "unconfirmed":
            who = "master" if m.status == "unconfirmed" else "delivery"
            diffs.append(Difference(
                window=win.name, pts=round(pts, 3), kind="unconfirmed",
                severity="unconfirmed",
                master_norm=m.display_box_norm, delivery_norm=d.display_box_norm,
                deviation=None,
                detail=f"insufficient sampling evidence on {who}: "
                       f"{m.reason or d.reason}",
            ))
            shot = self._maybe_screenshot(win, pts, m, d, master_info, delivery_info)
            if shot:
                diffs[-1].screenshot = shot
            return diffs

        if m.display_box_norm and d.display_box_norm:
            deviation = _box_deviation(m.display_box_norm, d.display_box_norm)
            if deviation > self.box_tol:
                diffs.append(Difference(
                    window=win.name, pts=round(pts, 3), kind="box_mismatch",
                    severity="confirmed",
                    master_norm=m.display_box_norm, delivery_norm=d.display_box_norm,
                    deviation=round(deviation, 4),
                    detail=(
                        f"display content boxes differ by {deviation:.3f} of canvas "
                        f"(tolerance {self.box_tol:.3f})"
                    ),
                ))
                shot = self._maybe_screenshot(win, pts, m, d, master_info, delivery_info)
                if shot:
                    diffs[-1].screenshot = shot

        # Within-file aspect switches. A switch present at the same time with
        # the same box shape in BOTH files is a property of the source
        # material, not a delivery defect, so it is reported as information
        # only; a one-sided switch is a confirmed difference.
        m_switch = self._detect_internal_switch(m)
        d_switch = self._detect_internal_switch(d)
        common = (
            m_switch and d_switch
            and abs(m_switch[0] - d_switch[0]) <= self._switch_time_slack(win)
            and abs(m_switch[1] - d_switch[1]) <= self.box_tol
        )
        if common:
            diffs.append(Difference(
                window=win.name, pts=round(m_switch[0], 3),
                kind="aspect_switch", severity="info",
                master_norm=m.display_box_norm, delivery_norm=d.display_box_norm,
                deviation=round(m_switch[1], 4),
                detail=f"aspect switch at t={m_switch[0]:.3f}s appears in both "
                       f"master and delivery (source-level framing change)",
            ))
            shot = self._maybe_screenshot(
                win, m_switch[0], m, d, master_info, delivery_info
            )
            if shot:
                diffs[-1].screenshot = shot
        else:
            for res, role, switch in (
                (m, "master", m_switch), (d, "delivery", d_switch)
            ):
                if not switch:
                    continue
                diffs.append(Difference(
                    window=win.name, pts=round(switch[0], 3),
                    kind="aspect_switch",
                    severity="confirmed" if not common else "info",
                    master_norm=m.display_box_norm,
                    delivery_norm=d.display_box_norm,
                    deviation=round(switch[1], 4),
                    detail=f"sustained aspect/framing change inside {role} at "
                           f"t={switch[0]:.3f}s with no matching switch in the "
                           f"other file (box shift {switch[1]:.3f} of canvas)",
                ))
                shot = self._maybe_screenshot(
                    win, switch[0], m, d, master_info, delivery_info
                )
                if shot:
                    diffs[-1].screenshot = shot
        return diffs

    def _switch_time_slack(self, win: WindowSpec) -> float:
        """Two switches count as the same event within one sample step."""
        return max(2.0 / self.fps, 0.35)

    def _detect_internal_switch(self, res: FileWindowResult) -> Optional[Tuple[float, float]]:
        """Return ``(switch_time, box_shift)`` for the first sustained switch."""
        ok = [s for s in res.segments if s["status"] == "ok" and s["display_box_norm"]]
        if len(ok) < 2:
            return None
        base = ok[0]["display_box_norm"]
        for seg in ok[1:]:
            dev = _box_deviation(base, seg["display_box_norm"])
            if dev > self.box_tol:
                # Backdate to the boundary between the previous segment and
                # this one rather than the first sample inside it.
                switch_time = max(seg["start"] - 1.0 / self.fps, res.start)
                return switch_time, dev
        return None

    def _maybe_screenshot(self, win, pts, m: FileWindowResult, d: FileWindowResult,
                          master_info: VideoInfo, delivery_info: VideoInfo) -> Optional[str]:
        if not self.evidence_dir:
            return None
        safe = "".join(c if c.isalnum() or c in "-_." else "_" for c in win.name)
        out = self.evidence_dir / f"{safe}_t{pts:07.3f}.png"
        render_evidence(
            master_info, delivery_info, pts,
            m.display_box_norm, d.display_box_norm,
            out,
            caption=f"WINDOW {win.name}  T={pts:.3f}S  {win.start:.3f}-{win.end:.3f}S",
        )
        return str(out)


def _box_deviation(a: Sequence[float], b: Sequence[float]) -> float:
    """Max edge distance between two display-normalized boxes."""
    return max(abs(x - y) for x, y in zip(a, b))
