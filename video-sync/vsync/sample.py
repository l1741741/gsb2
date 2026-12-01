"""Generate the self-contained verification dataset.

All footage is drawn pixel-by-pixel with the built-in bitmap font and encoded
with ffmpeg.  Every frame burns its camera/file id and its exact decode frame
number, so boundary and cross-midnight behaviour can be checked by reading the
pixels back instead of trusting nominal frame counts.

The canonical scenario is a 20-second window straddling midnight
(2026-11-30 23:59:58 -> 2026-12-01 00:00:18) with two camera positions:

* CAM A (拍摄一组主机位), 25 fps: A1/A2 overlap around midnight, A1+A2 end at
  00:00:02, A3 starts 00:00:12  -> a 10 s gap on A.
* CAM B (拍摄二组副机位), 29.97 fps (30000/1001): B1 crosses midnight, B1/B2
  overlap, B2/B3 overlap, and B has a sub-second tail gap.
"""

from __future__ import annotations

import json
import subprocess
from dataclasses import dataclass, field
from datetime import date
from fractions import Fraction
from pathlib import Path
from typing import Callable, Optional

from . import media as media_mod
from .font import Canvas, text_size
from .timecode import ClockSpec, format_coord, spec_for

SAMPLE_PROGRAM_DATE = date(2026, 11, 30)
SAMPLE_PROGRAM_FPS = "25"
W, H = 480, 270

# Timeline coordinates are seconds from 2026-11-30 00:00; >= 86400 is next day.
MIDNIGHT = 86400
RANGE_START = MIDNIGHT - 2          # 23:59:58
RANGE_END = MIDNIGHT + 18           # 00:00:18 next day


@dataclass(frozen=True)
class ClipSpec:
    camera_id: str
    camera_label: str
    file_id: str
    pin: int                 # program coordinate of frame 0
    frame_count: int
    fps: Fraction
    bg: tuple[int, int, int]
    accent: tuple[int, int, int]
    audio_freq: int
    notes: str = ""

    @property
    def duration(self) -> Fraction:
        return Fraction(self.frame_count) / self.fps

    @property
    def end(self) -> Fraction:
        return Fraction(self.pin) + self.duration


def canonical_clips() -> list[ClipSpec]:
    return [
        ClipSpec("A", "拍摄一组 · 主机位", "A1", MIDNIGHT - 4, 150, Fraction(25, 1),
                 (24, 56, 92), (96, 184, 255), 440, "A1: 23:59:56 起，6 秒"),
        ClipSpec("A", "拍摄一组 · 主机位", "A2", MIDNIGHT - 2, 100, Fraction(25, 1),
                 (14, 82, 82), (84, 232, 214), 523, "A2: 23:59:58 起，与 A1 重叠"),
        ClipSpec("A", "拍摄一组 · 主机位", "A3", MIDNIGHT + 12, 150, Fraction(25, 1),
                 (56, 38, 96), (192, 152, 255), 587, "A3: 00:00:12 起，补 A 的缺口"),
        ClipSpec("B", "拍摄二组 · 副机位", "B1", MIDNIGHT - 5, 240, Fraction(30000, 1001),
                 (96, 32, 34), (255, 122, 112), 330, "B1: 23:59:55 起，29.97fps 跨午夜"),
        ClipSpec("B", "拍摄二组 · 副机位", "B2", MIDNIGHT + 1, 210, Fraction(30000, 1001),
                 (96, 64, 18), (255, 192, 96), 392, "B2: 00:00:01 起，与 B1/B3 重叠"),
        ClipSpec("B", "拍摄二组 · 副机位", "B3", MIDNIGHT + 7, 270, Fraction(30000, 1001),
                 (22, 72, 44), (112, 232, 152), 262, "B3: 00:00:07 起，与 B2 重叠"),
    ]


def render_number_frame(
    *,
    cam_tag: str,
    file_tag: str,
    frame_k: int,
    total_frames: int,
    pin_coord: Fraction | int,
    file_fps: Fraction,
    program_spec: ClockSpec,
    program_date: date,
    bg: tuple[int, int, int],
    accent: tuple[int, int, int],
    width: int = W,
    height: int = H,
    show_program_tc: bool = True,
) -> bytes:
    """Render one verification frame with burned ids and frame number."""
    c = Canvas(width, height, bg)
    c.border(5, 5, width - 10, height - 10, accent, t=3)
    # Top id bar.
    c.fill_rect(8, 8, width - 16, 32, (8, 10, 18))
    c.draw_text(16, 15, f"CAM {cam_tag} / {file_tag}", scale=2, color=accent)
    # Big file id.
    c.draw_text_centered(66, file_tag, scale=5, color=(255, 255, 255))
    # Big decode frame number (the verification anchor).
    num_text = f"{frame_k:06d}"
    nw, nh = text_size(num_text, 7)
    num_x = (width - nw) // 2
    num_y = 104
    c.draw_text(num_x, num_y, num_text, scale=7, color=(255, 255, 255))
    # Progress bar.
    pb_x, pb_y, pb_w, pb_h = 60, 186, width - 120, 8
    c.fill_rect(pb_x, pb_y, pb_w, pb_h, (0, 0, 0))
    fill_w = int(pb_w * min(1.0, frame_k / max(1, total_frames - 1)))
    c.fill_rect(pb_x, pb_y, max(2, fill_w), pb_h, accent)
    # Bottom program timecode bar.
    c.fill_rect(8, height - 42, width - 16, 34, (8, 10, 18))
    if show_program_tc:
        prog_coord = Fraction(pin_coord) + Fraction(frame_k) / file_fps
        d, tc = format_coord(prog_coord, program_spec, program_date)
        c.draw_text(16, height - 34, f"P {d.isoformat()} {tc}", scale=2, color=(210, 230, 255))
    else:
        c.draw_text(16, height - 34, f"FRAME {frame_k:06d} / {total_frames:06d}",
                    scale=2, color=(210, 230, 255))
    return c.rgb()


def encode_numbered_clip(
    out_path: Path,
    *,
    width: int,
    height: int,
    fps: Fraction,
    frame_count: int,
    render: Callable[[int], bytes],
    audio_freq: Optional[int] = None,
    crf: int = 18,
) -> None:
    """Encode raw RGB frames produced by ``render(k)`` into an MP4."""
    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    rate_arg = f"{fps.numerator}/{fps.denominator}" if fps.denominator != 1 else str(fps.numerator)
    duration = float(Fraction(frame_count) / fps)
    cmd = [
        media_mod.FFMPEG, "-y", "-hide_banner", "-loglevel", "error",
        "-f", "rawvideo", "-pix_fmt", "rgb24",
        "-s", f"{width}x{height}", "-framerate", rate_arg, "-i", "-",
    ]
    if audio_freq is not None:
        cmd += [
            "-f", "lavfi",
            "-i", f"sine=frequency={audio_freq}:sample_rate=48000:duration={duration:.6f}",
        ]
    cmd += [
        "-map", "0:v:0",
    ]
    if audio_freq is not None:
        cmd += ["-map", "1:a:0", "-c:a", "aac", "-b:a", "96k"]
    cmd += [
        "-c:v", "libx264", "-preset", "veryfast", "-crf", str(crf),
        "-pix_fmt", "yuv420p", "-movflags", "+faststart",
        str(out_path),
    ]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                            stderr=subprocess.PIPE)
    try:
        for k in range(frame_count):
            frame = render(k)
            if len(frame) != width * height * 3:
                raise RuntimeError(f"渲染帧 {k} 尺寸错误: {len(frame)}")
            proc.stdin.write(frame)
        proc.stdin.close()
    except BrokenPipeError:
        pass
    stderr = proc.stderr.read().decode("utf-8", "replace") if proc.stderr else ""
    rc = proc.wait()
    if rc != 0:
        raise RuntimeError(f"生成视频失败 {out_path} (rc={rc}): {stderr[-800:]}")
    if not out_path.exists() or out_path.stat().st_size == 0:
        raise RuntimeError(f"输出视频为空: {out_path}")


def tc_at(coord_seconds: int, spec: ClockSpec) -> str:
    d, label = format_coord(Fraction(coord_seconds), spec, SAMPLE_PROGRAM_DATE)
    return f"{d.isoformat()} {label}"


def generate_sample_dataset(root: str | Path, *, write_manifest_files: bool = True) -> dict:
    """Create media + manifest.json + annotation.csv under ``root``."""
    root = Path(root)
    media_dir = root / "media"
    media_dir.mkdir(parents=True, exist_ok=True)
    spec = spec_for(SAMPLE_PROGRAM_FPS, False)
    clips = canonical_clips()
    written: list[dict] = []
    for clip in clips:
        out = media_dir / f"{clip.file_id}.mp4"

        def render(k: int, clip: ClipSpec = clip) -> bytes:
            return render_number_frame(
                cam_tag=clip.camera_id, file_tag=clip.file_id, frame_k=k,
                total_frames=clip.frame_count, pin_coord=Fraction(clip.pin),
                file_fps=clip.fps, program_spec=spec, program_date=SAMPLE_PROGRAM_DATE,
                bg=clip.bg, accent=clip.accent,
            )

        encode_numbered_clip(
            out, width=W, height=H, fps=clip.fps, frame_count=clip.frame_count,
            render=render, audio_freq=clip.audio_freq,
        )
        written.append({
            "camera_id": clip.camera_id, "camera_label": clip.camera_label,
            "file_id": clip.file_id, "path": f"media/{clip.file_id}.mp4",
            "program_start": tc_at(clip.pin, spec),
            "fps": f"{clip.fps.numerator}/{clip.fps.denominator}" if clip.fps.denominator != 1
                   else str(clip.fps.numerator),
            "notes": clip.notes,
        })

    manifest = {
        "project": "剪室双组机位节目时钟对齐样例（自生成带帧号画面）",
        "program": {"date": SAMPLE_PROGRAM_DATE.isoformat(), "fps": SAMPLE_PROGRAM_FPS,
                    "drop_frame": False},
        "range_demo": {"from": tc_at(RANGE_START, spec), "to": tc_at(RANGE_END, spec)},
        "cameras": [
            {"id": "A", "label": "拍摄一组 · 主机位", "files": [
                {"id": f["file_id"], "path": f["path"], "program_start": f["program_start"],
                 "fps": f["fps"], "notes": f["notes"]}
                for f in written if f["camera_id"] == "A"
            ]},
            {"id": "B", "label": "拍摄二组 · 副机位", "files": [
                {"id": f["file_id"], "path": f["path"], "program_start": f["program_start"],
                 "fps": f["fps"], "notes": f["notes"]}
                for f in written if f["camera_id"] == "B"
            ]},
        ],
    }
    if write_manifest_files:
        (root / "manifest.json").write_text(
            json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        import csv
        with (root / "annotation.csv").open("w", encoding="utf-8-sig", newline="") as fh:
            w = csv.writer(fh)
            w.writerow(["camera_id", "camera_label", "file_id", "path", "program_start",
                        "fps", "program_date", "program_fps", "notes"])
            for f in written:
                w.writerow([f["camera_id"], f["camera_label"], f["file_id"], f["path"],
                            f["program_start"], f["fps"], SAMPLE_PROGRAM_DATE.isoformat(),
                            SAMPLE_PROGRAM_FPS, f["notes"]])
        readme = root / "README.md"
        if not readme.exists():
            readme.write_text(
                "# 自生成样例数据集\n\n"
                "由 `vsync demo` / `tools/selftest.py` 生成，所有画面均为程序绘制并烧录了\n"
                "机位、文件 id 与实际解码帧号；A 组 25fps，B 组 29.97fps，窗口跨午夜。\n"
                "可直接运行：\n\n"
                "```sh\n"
                "python3 -m vsync validate samples/manifest.json\n"
                "python3 -m vsync find samples/manifest.json --tc 2026-12-01T00:00:00:00\n"
                "python3 -m vsync grab samples/manifest.json --tc 2026-12-01T00:00:00:00 "
                "--outdir samples/frames-midnight\n"
                "```\n",
                encoding="utf-8")
    return {"root": root, "manifest": root / "manifest.json", "csv": root / "annotation.csv",
            "clips": written, "range_start": RANGE_START, "range_end": RANGE_END}
