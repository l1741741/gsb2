"""Low-resolution split-screen proxy construction.

The proxy is rendered on one fixed output frame grid spanning the selected
program range.  Every output slot is filled: real camera frames (selected by
the same time mapping as ``grab``) or a placeholder card that names the
camera, the exact missing program interval and the bounding source files.
Audio is built as an exact-length PCM bed (mixed from the chosen segments or
silence) and muxed with the video; ffprobe durations are recorded in the plan
so A/V length consistency is verifiable.
"""

from __future__ import annotations

import json
import tempfile
import wave
from array import array
from dataclasses import dataclass, field
from fractions import Fraction
from pathlib import Path
from typing import Optional

import subprocess

from . import media as media_mod
from .font import Canvas, text_size
from .timeline import Project, Segment, Match
from .timecode import ClockSpec, format_coord, parse_tc


class OverlapChoiceNeeded(RuntimeError):
    def __init__(self, choices: list[dict]):
        self.choices = choices
        super().__init__("范围内存在机位重叠，需要用 --pick 指定候选或选择重叠策略")


@dataclass
class Run:
    i0: int
    i1: int                      # exclusive output frame indices
    kind: str                    # "source" | "gap"
    segment: Optional[Segment] = None
    gap: Optional[dict] = None
    k_lo: int = 0
    k_hi: int = 0
    tiles: list[bytes] = field(default_factory=list)


@dataclass
class ProxyOptions:
    r0: Fraction
    r1: Fraction
    fps: Fraction = Fraction(25, 1)
    cameras: Optional[list[str]] = None
    picks: dict[str, str] = field(default_factory=dict)
    overlap_policy: str = "ask"   # ask | first | last
    tile_w: int = 480
    tile_h: int = 270
    audio_mode: str = "mix"       # mix | silence
    crf: int = 22


HDR_H = 36
TCBAR_H = 36
CARD_BG = (14, 18, 30)
CARD_BORDER = (240, 180, 60)
PANEL_BG = (10, 12, 20)
TEXT = (235, 240, 255)
ACCENT_SRC = (150, 215, 255)
ACCENT_GAP = (255, 205, 90)


def _label(coord: Fraction, spec: ClockSpec, origin_date) -> tuple[str, str]:
    d, tc = format_coord(coord, spec, origin_date)
    return d.isoformat(), tc


def parse_range(project: Project, from_text: str, to_text: str,
                date_override: Optional[str] = None) -> tuple[Fraction, Fraction]:
    default_date = project.manifest.program_date
    if date_override:
        from .timecode import _parse_date_token
        default_date = _parse_date_token(date_override)
    t0 = parse_tc(from_text, project.manifest.spec, project.manifest.program_date, default_date)
    t1 = parse_tc(to_text, project.manifest.spec, project.manifest.program_date, default_date)
    if t1.coord <= t0.coord:
        raise ValueError(f"代理范围结束必须晚于开始: {from_text} -> {to_text}")
    return t0.coord, t1.coord


def collect_overlap_choices(project: Project, opts: ProxyOptions) -> list[dict]:
    """Return unresolved overlap regions inside the range (policy=ask, no pick)."""
    if opts.overlap_policy != "ask":
        return []
    cam_ids = opts.cameras or project.cameras()
    choices: list[dict] = []
    for cid in cam_ids:
        if cid in opts.picks:
            continue
        analysis = next(a for a in project.analysis() if a.camera_id == cid)
        for reg in analysis.overlaps:
            if reg.end <= opts.r0 or reg.start >= opts.r1:
                continue
            candidates = []
            for fid in reg.file_ids:
                seg = next(s for s in analysis.segments if s.file_id == fid)
                d0, t0 = _label(seg.pin, project.manifest.spec, project.manifest.program_date)
                d1, t1 = _label(seg.end, project.manifest.spec, project.manifest.program_date)
                candidates.append({"file_id": fid, "path": str(seg.path),
                                    "program_start": f"{d0} {t0}", "program_end": f"{d1} {t1}"})
            rs, rt = _label(max(reg.start, opts.r0), project.manifest.spec,
                            project.manifest.program_date)
            re_, rte = _label(min(reg.end, opts.r1), project.manifest.spec,
                              project.manifest.program_date)
            choices.append({"camera_id": cid,
                            "range": f"{rs} {rt} -> {re_} {rte}",
                            "candidates": candidates})
    return choices


def _select_match(matches: list[Match], cam_id: str, opts: ProxyOptions) -> Optional[Match]:
    pick = opts.picks.get(cam_id)
    if pick:
        for m in matches:
            if m.segment.file_id == pick:
                return m
    if len(matches) == 1:
        return matches[0]
    if len(matches) > 1 and opts.overlap_policy in ("first", "last"):
        ordered = sorted(matches, key=lambda m: (m.segment.pin, m.segment.file_id))
        return ordered[0] if opts.overlap_policy == "first" else ordered[-1]
    return None


def _gap_provenance(project: Project, cam_id: str, t: Fraction) -> dict:
    segs = sorted(project.segments_of(cam_id), key=lambda s: s.pin)
    before = after = None
    for s in segs:
        if s.end <= t:
            before = s.file_id
        if s.pin > t and after is None:
            after = s.file_id
    return {"camera_id": cam_id, "before_file": before, "after_file": after}


def _plan_camera_runs(project: Project, cam_id: str, opts: ProxyOptions, n_frames: int) -> list[Run]:
    runs: list[Run] = []
    current: Optional[Run] = None

    def flush() -> None:
        nonlocal current
        if current is not None:
            runs.append(current)
        current = None

    for i in range(n_frames):
        t = opts.r0 + Fraction(i) / opts.fps
        matches = project.matches_at(cam_id, t)
        chosen = _select_match(matches, cam_id, opts)
        if chosen is not None:
            seg = chosen.segment
            k = seg.frame_index_at(t)
            if seg.frame_count:
                k = max(0, min(k, seg.frame_count - 1))
            if current is not None and current.kind == "source" and current.segment is seg:
                current.i1 = i + 1
                current.k_hi = k
            else:
                flush()
                current = Run(i0=i, i1=i + 1, kind="source", segment=seg, k_lo=k, k_hi=k)
        else:
            gap = _gap_provenance(project, cam_id, t)
            if (current is not None and current.kind == "gap"
                    and current.gap is not None
                    and current.gap.get("before_file") == gap["before_file"]
                    and current.gap.get("after_file") == gap["after_file"]):
                current.i1 = i + 1
            else:
                flush()
                current = Run(i0=i, i1=i + 1, kind="gap", gap=gap)
    flush()
    return runs


def gap_bounds(project: Project, cam_id: str, gap: Optional[dict]) -> Optional[tuple[Fraction, Fraction]]:
    if not gap:
        return None
    analysis = next(a for a in project.analysis() if a.camera_id == cam_id)
    for g in analysis.gaps:
        if g.before == gap.get("before_file") and g.after == gap.get("after_file"):
            return (g.start, g.end)
    segs = sorted(project.segments_of(cam_id), key=lambda s: s.pin)
    before = after = None
    for s in segs:
        if s.file_id == gap.get("before_file"):
            before = s.end
        if s.file_id == gap.get("after_file"):
            after = s.pin
    if before is not None and after is not None:
        return (before, after)
    return None


def render_placeholder_card(
    cam_id: str,
    now_coord: Fraction,
    gap: dict,
    spec: ClockSpec,
    origin_date,
    tile_w: int,
    tile_h: int,
    bounds: Optional[tuple[Fraction, Fraction]] = None,
) -> bytes:
    c = Canvas(tile_w, tile_h, CARD_BG)
    c.border(4, 4, tile_w - 8, tile_h - 8, CARD_BORDER, t=3)
    c.draw_text_centered(46, f"CAM {cam_id}", scale=4, color=TEXT)
    c.draw_text_centered(96, "NO COVERAGE", scale=4, color=ACCENT_GAP)
    if bounds is not None:
        d0, t0 = _label(bounds[0], spec, origin_date)
        d1, t1 = _label(bounds[1], spec, origin_date)
        # Short HH:MM:SS form keeps the line inside the tile; full TC and the
        # exact bounds are also stored in proxy.plan.json.
        c.draw_text_centered(150, f"GAP {t0[:8]} -> {t1[:8]}", scale=3, color=TEXT)
        c.draw_text_centered(182, f"{d0} TO {d1}", scale=2, color=(180, 190, 210))
    else:
        c.draw_text_centered(150, "GAP", scale=3, color=TEXT)
    prev = gap.get("before_file") or "-"
    nxt = gap.get("after_file") or "-"
    c.draw_text_centered(212, f"PREV {prev}  NEXT {nxt}", scale=2, color=ACCENT_GAP)
    dnow, tcnow = _label(now_coord, spec, origin_date)
    c.draw_text_centered(242, f"NOW {dnow} {tcnow}", scale=2, color=(200, 215, 255))
    return c.rgb()


def _mix_audio(project: Project, runs_by_cam: dict[str, list[Run]], n_frames: int,
               fps_out: Fraction, r0: Fraction, sample_rate: int = 48000) -> bytes:
    n_samples = int(Fraction(n_frames * sample_rate) / fps_out)
    pcm = array("h", [0]) * (n_samples * 2)  # interleaved stereo
    used_paths = {run.segment.path for runs in runs_by_cam.values()
                  for run in runs if run.kind == "source" and run.segment is not None}
    decoded: dict[Path, array] = {}
    for path in used_paths:
        try:
            raw = media_mod.extract_audio_s16le(path, sample_rate, 2)
            arr = array("h")
            arr.frombytes(raw[:len(raw) - (len(raw) % 4)])
            decoded[path] = arr
        except media_mod.MediaError:
            decoded[path] = array("h")
    for runs in runs_by_cam.values():
        for run in runs:
            if run.kind != "source" or run.segment is None:
                continue
            src = decoded.get(run.segment.path)
            if not src:
                continue
            offset = int(round(float(run.segment.pin - r0) * sample_rate))
            for j in range(0, len(src) - 1, 2):
                out_pos = offset + j // 2
                if out_pos < 0 or out_pos >= n_samples:
                    continue
                for ch in (0, 1):
                    idx = out_pos * 2 + ch
                    if idx >= len(pcm):
                        break
                    mix = int(pcm[idx]) + int(src[j + ch])
                    pcm[idx] = 32767 if mix > 32767 else (-32768 if mix < -32768 else mix)
    return pcm.tobytes()


def _write_wav(pcm: bytes, path: Path, sample_rate: int = 48000, channels: int = 2) -> None:
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(channels)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm)


def ffprobe_output(path: Path) -> dict:
    info = media_mod.ffprobe_json(path)
    out = {"format_duration": None, "video_duration": None, "audio_duration": None,
           "width": None, "height": None, "has_audio": False, "codec": None}
    try:
        out["format_duration"] = float(info["format"].get("duration", 0)) or None
    except (KeyError, ValueError, TypeError):
        pass
    for st in info.get("streams", []):
        if st.get("codec_type") == "video":
            out["video_duration"] = float(st.get("duration") or 0) or out["format_duration"]
            out["width"] = st.get("width")
            out["height"] = st.get("height")
            out["codec"] = st.get("codec_name")
        elif st.get("codec_type") == "audio":
            out["has_audio"] = True
            out["audio_duration"] = float(st.get("duration") or 0) or out["format_duration"]
    return out


def build_proxy(project: Project, out_path: str | Path, opts: ProxyOptions) -> dict:
    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    cam_ids = opts.cameras or project.cameras()
    for cid in cam_ids:
        if project.manifest.camera(cid) is None:
            raise ValueError(f"manifest 中没有机位 {cid}")

    choices = collect_overlap_choices(project, opts)
    if choices:
        raise OverlapChoiceNeeded(choices)

    n_frames = max(1, int((opts.r1 - opts.r0) * opts.fps))
    runs_by_cam: dict[str, list[Run]] = {
        cid: _plan_camera_runs(project, cid, opts, n_frames) for cid in cam_ids
    }

    canvas_w = len(cam_ids) * opts.tile_w
    canvas_h = HDR_H + opts.tile_h + TCBAR_H

    # Extract the exact source frame windows each source run needs.
    plan_cameras: list[dict] = []
    for cid in cam_ids:
        analysis = next(a for a in project.analysis() if a.camera_id == cid)
        cam_plan = {"camera_id": cid, "label": project.manifest.camera(cid).label,
                    "runs": [], "gaps": [], "overlaps": []}
        for reg in analysis.overlaps:
            if reg.end > opts.r0 and reg.start < opts.r1:
                rs, rt = _label(reg.start, project.manifest.spec, project.manifest.program_date)
                re_, rte = _label(reg.end, project.manifest.spec, project.manifest.program_date)
                cam_plan["overlaps"].append(
                    {"start": f"{rs} {rt}", "end": f"{re_} {rte}", "file_ids": reg.file_ids})
        for run in runs_by_cam[cid]:
            if run.kind == "source" and run.segment is not None:
                run.tiles = media_mod.extract_frames_rgb_range(
                    run.segment.path, run.k_lo, run.k_hi, opts.tile_w, opts.tile_h)
                seg = run.segment
                d0, t0 = _label(seg.pin, project.manifest.spec, project.manifest.program_date)
                d1, t1 = _label(seg.end, project.manifest.spec, project.manifest.program_date)
                cam_plan["runs"].append({
                    "kind": "source", "file_id": seg.file_id, "path": str(seg.path),
                    "output_frames": [run.i0, run.i1],
                    "source_frame_index": [run.k_lo, run.k_hi],
                    "segment_program": [f"{d0} {t0}", f"{d1} {t1}"],
                    "extracted_tiles": len(run.tiles),
                })
            else:
                bounds = gap_bounds(project, cid, run.gap)
                entry = {"kind": "gap", "output_frames": [run.i0, run.i1], "gap": run.gap}
                if bounds is not None:
                    d0, t0 = _label(bounds[0], project.manifest.spec, project.manifest.program_date)
                    d1, t1 = _label(bounds[1], project.manifest.spec, project.manifest.program_date)
                    entry["gap_bounds"] = [f"{d0} {t0}", f"{d1} {t1}"]
                    if not any(g.get("before_file") == (run.gap or {}).get("before_file")
                               and g.get("after_file") == (run.gap or {}).get("after_file")
                               for g in cam_plan["gaps"]):
                        cam_plan["gaps"].append({
                            "start": f"{d0} {t0}", "end": f"{d1} {t1}",
                            "before_file": (run.gap or {}).get("before_file"),
                            "after_file": (run.gap or {}).get("after_file")})
                cam_plan["runs"].append(entry)
        plan_cameras.append(cam_plan)

    # Exact-length audio bed.
    audio_info = {"mode": opts.audio_mode, "sample_rate": 48000, "samples": 0}
    n_audio_samples = int(Fraction(n_frames * 48000) / opts.fps)
    if opts.audio_mode == "mix":
        pcm = _mix_audio(project, runs_by_cam, n_frames, opts.fps, opts.r0)
        audio_info["samples"] = len(pcm) // 4
    else:
        pcm = b"\x00\x00\x00\x00" * n_audio_samples
        audio_info["samples"] = n_audio_samples
    tmp = tempfile.NamedTemporaryFile(suffix=".wav", delete=False, dir=str(out_path.parent))
    tmp.close()
    audio_wav_path = Path(tmp.name)
    _write_wav(pcm, audio_wav_path)

    rate_arg = f"{opts.fps.numerator}/{opts.fps.denominator}" if opts.fps.denominator != 1 \
        else str(opts.fps.numerator)
    cmd = [
        media_mod.FFMPEG, "-y", "-hide_banner", "-loglevel", "error",
        "-f", "rawvideo", "-pix_fmt", "rgb24",
        "-s", f"{canvas_w}x{canvas_h}", "-framerate", rate_arg, "-i", "-",
        "-i", str(audio_wav_path),
        "-map", "0:v:0", "-map", "1:a:0",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", str(opts.crf),
        "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k",
        "-movflags", "+faststart", str(out_path),
    ]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                            stderr=subprocess.PIPE)
    try:
        for i in range(n_frames):
            t = opts.r0 + Fraction(i) / opts.fps
            canvas = Canvas(canvas_w, canvas_h, (0, 0, 0))
            canvas.fill_rect(0, 0, canvas_w, HDR_H, PANEL_BG)
            canvas.fill_rect(0, canvas_h - TCBAR_H, canvas_w, TCBAR_H, PANEL_BG)
            d0, tc0 = _label(opts.r0, project.manifest.spec, project.manifest.program_date)
            d1, tc1 = _label(opts.r1, project.manifest.spec, project.manifest.program_date)
            header = (f"VSYNC SPLIT PROXY  {len(cam_ids)} CAM  "
                      f"{d0[5:]} {tc0} -> {d1[5:]} {tc1}")
            canvas.draw_text(12, 11, header, scale=2, color=TEXT)
            fps_txt = f"OUT FPS {rate_arg}"
            fw, _ = text_size(fps_txt, 2)
            canvas.draw_text(canvas_w - fw - 12, 11, fps_txt, scale=2, color=(150, 160, 180))

            for j, cid in enumerate(cam_ids):
                tx = j * opts.tile_w
                ty = HDR_H
                run = _run_at(runs_by_cam[cid], i)
                tile = None
                if run is not None and run.kind == "source" and run.segment is not None:
                    k = run.segment.frame_index_at(t)
                    if run.segment.frame_count:
                        k = max(0, min(k, run.segment.frame_count - 1))
                    pos = k - run.k_lo
                    if run.tiles and 0 <= pos < len(run.tiles):
                        tile = run.tiles[pos]
                    elif run.tiles:
                        tile = run.tiles[max(0, min(pos, len(run.tiles) - 1))]
                    if tile is None:
                        tile = Canvas(opts.tile_w, opts.tile_h, (20, 20, 20)).rgb()
                    label = f"{cid} / {run.segment.file_id}"
                    col = ACCENT_SRC
                elif run is not None and run.kind == "gap":
                    bounds = gap_bounds(project, cid, run.gap)
                    tile = render_placeholder_card(
                        cid, t, run.gap or {}, project.manifest.spec,
                        project.manifest.program_date, opts.tile_w, opts.tile_h, bounds)
                    label = f"{cid} / GAP"
                    col = ACCENT_GAP
                else:
                    tile = Canvas(opts.tile_w, opts.tile_h, (20, 20, 20)).rgb()
                    label = f"{cid} / -"
                    col = ACCENT_GAP
                canvas.blit_rgb(tile, tx, ty, opts.tile_w, opts.tile_h)
                canvas.fill_rect(tx + 1, ty + 1, opts.tile_w - 2, 18, (6, 8, 14))
                canvas.draw_text(tx + 8, ty + 4, label, scale=2, color=col)

            dn, tcn = _label(t, project.manifest.spec, project.manifest.program_date)
            canvas.draw_text(12, canvas_h - TCBAR_H + 10, f"PROG {dn} {tcn}",
                             scale=2, color=(180, 220, 255))
            counter = f"FRAME {i + 1:05d}/{n_frames:05d}"
            cw, _ = text_size(counter, 2)
            canvas.draw_text(canvas_w - cw - 12, canvas_h - TCBAR_H + 10, counter,
                             scale=2, color=(150, 160, 180))
            proc.stdin.write(canvas.rgb())
        proc.stdin.close()
    except BrokenPipeError:
        pass
    stderr = proc.stderr.read().decode("utf-8", "replace") if proc.stderr else ""
    rc = proc.wait()
    try:
        audio_wav_path.unlink()
    except OSError:
        pass
    if rc != 0:
        raise media_mod.MediaError(f"代理片编码失败 rc={rc}: {stderr[-800:]}")

    probe = ffprobe_output(out_path)
    plan = {
        "tool": "vsync.proxy",
        "output": str(out_path),
        "range": {"from": f"{d0} {tc0}", "to": f"{d1} {tc1}",
                  "requested_seconds": float(opts.r1 - opts.r0)},
        "output_fps": rate_arg,
        "output_frames": n_frames,
        "actual_video_seconds": n_frames / float(opts.fps),
        "layout": {"cameras": cam_ids, "tile": [opts.tile_w, opts.tile_h],
                   "canvas": [canvas_w, canvas_h]},
        "selection": {"picks": opts.picks, "overlap_policy": opts.overlap_policy},
        "audio": audio_info,
        "cameras": plan_cameras,
        "probe": probe,
    }
    plan_path = out_path.with_suffix(".plan.json")
    plan_path.write_text(json.dumps(plan, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return {"path": out_path, "plan_path": plan_path, "plan": plan, "probe": probe}


def _run_at(runs: list[Run], i: int) -> Optional[Run]:
    for r in runs:
        if r.i0 <= i < r.i1:
            return r
    return None
