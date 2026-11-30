"""Self-generated synthetic test clips (no source material is touched).

Every clip is built from ffmpeg lavfi sources + drawbox/drawgrid/pad/crop
filters, so the suite runs fully offline.  The generator deliberately
creates the failure modes the detector must survive:

* persistent letterbox/pillarbox bars (constant framing);
* a mid-clip aspect switch (bar thickness changes);
* a fully black window;
* fade in/out ramps;
* small bright marker blocks sitting *inside* a black bar (burnt-in
  timecode / watermark stand-in);
* rotation metadata (Matroska ROTATION tag) and non-square SAR.
"""

from __future__ import annotations

import subprocess
from dataclasses import dataclass
from pathlib import Path

from .ffmpeg_probe import ensure_ffmpeg


class ClipBuildError(RuntimeError):
    pass


@dataclass(frozen=True)
class Clip:
    path: Path
    kind: str
    duration: float
    # Expected display-normalized content boxes per time range (start, end, box).
    expected_boxes: tuple
    rotation: int = 0
    sar: float = 1.0


def _run(cmd: list[str], label: str) -> None:
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise ClipBuildError(
            f"failed to build {label}: {' '.join(cmd)}\n"
            f"{proc.stderr[-1200:]}"
        )


# --------------------------------------------------------------------------- #
# Master clip: 320x240 @15fps, 8 s, letterboxed content with a mid-clip switch.
# --------------------------------------------------------------------------- #

def build_master(out: Path) -> Clip:
    """Letterboxed content with a real mid-clip framing switch at t=4s.

    The content plate is a full-bleed testsrc2 (no internal margins) padded
    onto a 320x240 canvas:

    * t<4s: plate 240x136 -> bars of 52px top/bottom, 40px sides;
    * t>=4s: plate 240x180 -> bars of 30px top/bottom, 40px sides.

    A yellow block moves inside the plate so the picture is never static,
    and a thin white line sits inside the top bar to emulate burnt-in
    timecode text that the detector must ignore.
    """
    ffmpeg, _ = ensure_ffmpeg()
    vf = (
        # Segment A: 240x136 plate centred on the 320x240 canvas.
        "testsrc2=size=240x136:rate=15:duration=4,"
        "drawbox=x='100+40*sin(t)':y=10:w=18:h=18:color=yellow:t=fill,"
        "pad=320:240:40:52:black[segA];"
        # Segment B: taller 240x180 plate -> visibly thinner letterbox bars.
        "testsrc2=size=240x180:rate=15:duration=4,"
        "drawbox=x='100+40*sin(t)':y=10:w=18:h=18:color=yellow:t=fill,"
        "pad=320:240:40:30:black[segB];"
        "[segA][segB]concat=n=2:v=1[v0];"
        # Thin watermark/timecode line inside the top bar during segment A,
        # kept clear of the content plate (x=40..280, y=52..188).
        "[v0]drawbox=enable='lt(t,4)':x=8:y=20:w=26:h=2:color=white:t=fill,"
        "drawbox=enable='lt(t,4)':x=10:y=24:w=16:h=2:color=white:t=fill,"
        "format=yuv420p[v]"
    )
    _run(
        [ffmpeg, "-hide_banner", "-loglevel", "error", "-filter_complex", vf,
         "-map", "[v]", "-t", "8", "-r", "15",
         "-c:v", "libx264", "-preset", "veryfast",
         "-pix_fmt", "yuv420p", "-y", str(out)],
        "master",
    )
    box_a = (40 / 320, 52 / 240, 280 / 320, 188 / 240)
    box_b = (40 / 320, 30 / 240, 280 / 320, 210 / 240)
    return Clip(out, "master", 8.0, ((0, 4, box_a), (4, 8, box_b)))


def build_good_delivery(master: Path, out: Path) -> Clip:
    """Re-encode at a different coded size; framing must stay identical."""
    ffmpeg, _ = ensure_ffmpeg()
    _run(
        [ffmpeg, "-hide_banner", "-loglevel", "error", "-i", str(master),
         "-vf", "scale=480:360", "-c:v", "libx264", "-preset", "veryfast",
         "-pix_fmt", "yuv420p", "-y", str(out)],
        "good delivery",
    )
    m = build_master_clip_ref()
    return Clip(out, "good_delivery", 8.0, m.expected_boxes)


def build_bad_delivery(master: Path, out: Path) -> Clip:
    """Crop into the picture and re-pad asymmetrically.

    The master content plate spans x=40..280.  Cropping 30px off the *left
    edge of the plate* and padding black on the right shifts every content
    edge relative to the canvas, so display-normalized boxes cannot match.
    """
    ffmpeg, _ = ensure_ffmpeg()
    vf = "crop=290:240:30:0,pad=320:240:0:0:black,scale=480:360"
    _run(
        [ffmpeg, "-hide_banner", "-loglevel", "error", "-i", str(master),
         "-vf", vf, "-c:v", "libx264", "-preset", "veryfast",
         "-pix_fmt", "yuv420p", "-y", str(out)],
        "bad delivery",
    )
    return Clip(out, "bad_delivery", 8.0, ())


def build_black_clip(out: Path, duration: float = 3.0) -> Clip:
    ffmpeg, _ = ensure_ffmpeg()
    _run(
        [ffmpeg, "-hide_banner", "-loglevel", "error", "-f", "lavfi",
         "-i", f"color=c=black:size=320x240:rate=15:duration={duration}",
         "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
         "-y", str(out)],
        "black clip",
    )
    return Clip(out, "black", duration, ())


def build_fade_clip(out: Path) -> Clip:
    """Full-bleed content plate with 1s fade in and a 1s fade to black."""
    ffmpeg, _ = ensure_ffmpeg()
    vf = (
        "testsrc2=size=240x136:rate=15,"
        "pad=320:240:40:52:black,"
        "fade=t=in:st=0:d=1,fade=t=out:st=3:d=1,format=yuv420p"
    )
    _run(
        [ffmpeg, "-hide_banner", "-loglevel", "error", "-f", "lavfi",
         "-i", vf, "-t", "4", "-c:v", "libx264", "-preset", "veryfast",
         "-pix_fmt", "yuv420p", "-y", str(out)],
        "fade clip",
    )
    box = (40 / 320, 52 / 240, 280 / 320, 188 / 240)
    return Clip(out, "fade", 4.0, ((0, 4, box),))


def build_rotated_clip(master: Path, out: Path, rotation: int = 90) -> Clip:
    """Wrap the master with display rotation metadata (pixels stay coded).

    The Matroska ``ROTATION`` tag is the only rotation channel available in
    minimal ffmpeg builds; the probe normalises it to CCW degrees.
    """
    ffmpeg, _ = ensure_ffmpeg()
    _run(
        [ffmpeg, "-hide_banner", "-loglevel", "error", "-i", str(master),
         "-c", "copy", "-metadata:s:v:0", f"ROTATION={rotation}",
         "-y", str(out)],
        "rotated clip",
    )
    ref = build_master_clip_ref()
    return Clip(out, "rotated", 8.0, ref.expected_boxes, rotation=rotation)


def build_anamorphic_clip(master: Path, out: Path, sar: str = "40/33") -> Clip:
    """Same coded pixels, non-square sample aspect ratio."""
    ffmpeg, _ = ensure_ffmpeg()
    _run(
        [ffmpeg, "-hide_banner", "-loglevel", "error", "-i", str(master),
         "-vf", f"setsar=r={sar}", "-c:v", "libx264", "-preset", "veryfast",
         "-pix_fmt", "yuv420p", "-y", str(out)],
        "anamorphic clip",
    )
    from fractions import Fraction

    num, den = sar.split("/")
    sar_value = float(Fraction(int(num), int(den)))
    return Clip(out, "anamorphic", 8.0, build_master_clip_ref().expected_boxes,
                sar=sar_value)


def build_master_clip_ref() -> Clip:
    box_a = (40 / 320, 52 / 240, 280 / 320, 188 / 240)
    box_b = (40 / 320, 30 / 240, 280 / 320, 210 / 240)
    return Clip(Path(""), "master-ref", 8.0, ((0, 4, box_a), (4, 8, box_b)))
