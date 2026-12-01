"""Program timeline model: camera file segments, lookup, gaps, overlaps.

Every file is a segment anchored at its *first decoded frame*: the manual
annotation ``program_start`` is the program coordinate of that frame.  Within
a segment, frame ``k`` (0-based decode order) sits at program coordinate
``pin + k / fps`` where ``fps`` is the file's own probed (or declared) frame
cadence.  Mapping is done in continuous seconds — the program timecode's
nominal frame number is never used as a file frame index.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from fractions import Fraction
from pathlib import Path
from typing import Optional

from .manifest import Manifest, FileEntry
from .media import MediaInfo, probe_media
from .timecode import ClockSpec, TCValue, parse_tc


@dataclass
class Segment:
    """One camera file placed on the program timeline."""

    camera_id: str
    camera_label: str
    file_id: str
    path: Path
    pin: Fraction                 # program coordinate of the first frame
    fps: Fraction                 # actual file frame cadence
    duration: Fraction            # covered program duration (== frame grid span)
    media: Optional[MediaInfo] = None
    notes: str = ""
    source_text: str = ""

    @property
    def end(self) -> Fraction:
        return self.pin + self.duration

    @property
    def frame_count(self) -> int:
        return int(round(float(self.duration * self.fps)))

    def frame_index_at(self, coord: Fraction) -> int:
        """Decode-frame index shown at program instant ``coord`` (floor grid)."""
        return int((coord - self.pin) * self.fps)  # Fraction -> exact floor via int()


@dataclass
class Match:
    segment: Segment
    coord: Fraction
    media_time: Fraction          # absolute media PTS target (incl. stream start)
    frame_index: int              # actual decode frame index to extract
    pts_of_frame: Fraction        # PTS of the chosen frame on the media timeline

    def to_dict(self, spec: ClockSpec, origin_date) -> dict:
        from .timecode import format_coord
        d0, tc0 = format_coord(self.coord, spec, origin_date)
        dp, tcp = format_coord(self.segment.pin, spec, origin_date)
        de, tce = format_coord(self.segment.end, spec, origin_date)
        frame_program_coord = self.segment.pin + Fraction(self.frame_index) / self.segment.fps
        dm, tcm = format_coord(frame_program_coord, spec, origin_date)
        return {
            "camera_id": self.segment.camera_id,
            "camera_label": self.segment.camera_label,
            "file_id": self.segment.file_id,
            "path": str(self.segment.path),
            "program_time": f"{d0.isoformat()} {tc0}",
            "segment_start": f"{dp.isoformat()} {tcp}",
            "segment_end": f"{de.isoformat()} {tce}",
            "frame_program_time": f"{dm.isoformat()} {tcm}",
            "media_time_seconds": float(self.media_time),
            "frame_index": self.frame_index,
            "frame_pts_seconds": float(self.pts_of_frame),
            "file_fps": f"{self.segment.fps.numerator}/{self.segment.fps.denominator}",
            "note": self.segment.notes,
        }


def _origin_seconds(seg: Segment) -> Fraction:
    return seg.media.start_time if seg.media else Fraction(0)


@dataclass
class Gap:
    camera_id: str
    start: Fraction
    end: Fraction
    before: Optional[str] = None   # file id covering up to start
    after: Optional[str] = None    # file id covering from end

    def length(self) -> Fraction:
        return self.end - self.start


@dataclass
class OverlapRegion:
    camera_id: str
    start: Fraction
    end: Fraction
    file_ids: list[str] = field(default_factory=list)


@dataclass
class CameraAnalysis:
    camera_id: str
    label: str
    segments: list[Segment]
    gaps: list[Gap]
    overlaps: list[OverlapRegion]


@dataclass
class Project:
    manifest: Manifest
    segments: list[Segment]

    def segments_of(self, camera_id: str) -> list[Segment]:
        return [s for s in self.segments if s.camera_id == camera_id]

    def cameras(self) -> list[str]:
        return [c.id for c in self.manifest.cameras]

    def analysis(self) -> list[CameraAnalysis]:
        result: list[CameraAnalysis] = []
        for cam in self.manifest.cameras:
            segs = sorted(self.segments_of(cam.id), key=lambda s: (s.pin, s.file_id))
            gaps: list[Gap] = []
            overlaps: list[OverlapRegion] = []
            for prev, nxt in zip(segs, segs[1:]):
                if nxt.pin >= prev.end:
                    if nxt.pin > prev.end:
                        gaps.append(Gap(
                            camera_id=cam.id, start=prev.end, end=nxt.pin,
                            before=prev.file_id, after=nxt.file_id,
                        ))
                else:
                    # Overlap of the two intervals; merge with any region whose
                    # interval touches this one.
                    ov_start = max(prev.pin, nxt.pin)
                    ov_end = min(prev.end, nxt.end)
                    existing = None
                    for reg in overlaps:
                        if reg.camera_id == cam.id and reg.start <= ov_end and reg.end >= ov_start:
                            existing = reg
                            break
                    if existing is None:
                        overlaps.append(OverlapRegion(
                            camera_id=cam.id, start=ov_start, end=ov_end,
                            file_ids=[prev.file_id, nxt.file_id],
                        ))
                    else:
                        existing.start = min(existing.start, ov_start)
                        existing.end = max(existing.end, ov_end)
                        for fid in (prev.file_id, nxt.file_id):
                            if fid not in existing.file_ids:
                                existing.file_ids.append(fid)
            # A segment may overlap several others; sweep to collect all files
            # covering each overlap region for accurate candidate listing.
            for reg in overlaps:
                covering = [s.file_id for s in segs
                            if s.pin < reg.end and s.end > reg.start]
                reg.file_ids = covering
            result.append(CameraAnalysis(cam.id, cam.label, segs, gaps, overlaps))
        return result

    def matches_at(self, camera_id: str, coord: Fraction) -> list[Match]:
        """All segments of a camera covering ``coord`` (overlaps -> several)."""
        out: list[Match] = []
        for seg in self.segments_of(camera_id):
            if seg.pin <= coord < seg.end:
                k = seg.frame_index_at(coord)
                k = max(0, min(k, seg.frame_count - 1 if seg.frame_count else k))
                p0 = seg.media.start_time if seg.media else Fraction(0)
                pts = p0 + Fraction(k) / seg.fps
                media_time = p0 + (coord - seg.pin)
                out.append(Match(
                    segment=seg, coord=coord, media_time=media_time,
                    frame_index=k, pts_of_frame=pts,
                ))
        out.sort(key=lambda m: (m.segment.pin, m.segment.file_id))
        return out

    def find(self, tc_text: str, date_override: Optional[str] = None) -> "FindResult":
        default_date = self.manifest.program_date
        if date_override:
            from .timecode import _parse_date_token
            default_date = _parse_date_token(date_override)
        tv = parse_tc(tc_text, self.manifest.spec, self.manifest.program_date, default_date)
        cameras: list[dict] = []
        missing: list[str] = []
        for cam in self.manifest.cameras:
            matches = self.matches_at(cam.id, tv.coord)
            if not matches:
                missing.append(cam.id)
            cameras.append({
                "camera_id": cam.id,
                "camera_label": cam.label,
                "matches": [m.to_dict(self.manifest.spec, self.manifest.program_date) for m in matches],
            })
        return FindResult(query=tv, cameras=cameras, missing=missing, project=self)


@dataclass
class FindResult:
    query: TCValue
    cameras: list[dict]
    missing: list[str]
    project: Project

    @property
    def coord(self) -> Fraction:
        return self.query.coord


def build_project(manifest: Manifest, *, probe: bool = True,
                  media_cache: Optional[dict[Path, MediaInfo]] = None) -> Project:
    """Build segments, probing files for real cadence/duration."""
    cache = media_cache if media_cache is not None else {}
    segments: list[Segment] = []
    for cam in manifest.cameras:
        for fe in cam.files:
            media: Optional[MediaInfo] = None
            if probe:
                if fe.path in cache:
                    media = cache[fe.path]
                else:
                    media = probe_media(fe.path)
                    cache[fe.path] = media
            fps = fe.fps_override or (media.fps if media else Fraction(25))
            if media is not None and fe.fps_override is None:
                # Duration from real frame count / cadence when available so
                # boundary math uses the actual decoded grid.
                if media.nb_frames:
                    duration = Fraction(media.nb_frames) / fps
                else:
                    duration = media.duration_seconds
            else:
                duration = (media.duration_seconds if media else Fraction(0))
                if fe.fps_override is not None and media is not None and media.nb_frames:
                    duration = Fraction(media.nb_frames) / fps
            pin = fe.anchor_coord if fe.anchor_coord is not None else Fraction(0)
            segments.append(Segment(
                camera_id=cam.id, camera_label=cam.label, file_id=fe.id,
                path=fe.path, pin=pin, fps=fps, duration=duration,
                media=media, notes=fe.notes, source_text=fe.program_start_text,
            ))
    return Project(manifest=manifest, segments=segments)
