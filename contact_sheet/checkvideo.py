"""把每个输出格子的单帧加上映射标注带, 编码成可播放的映射核对视频。

视频按接触表格子顺序播放 (默认每格 1 秒), 画面是实际抽出的源帧 (片中
烧录了帧编号), 下方标注带写明格子号 / 输出时刻 / 源时间 / 真实帧号,
供人工或录屏核对跨停止点、倒放、变帧率时的取帧。
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Optional

from .ffprobe import find_tool, run_command
from .gfx import Canvas
from .pngcodec import read_png

BAND_H = 96


def _labeled_frame(outdir: Path, mapping: dict, slot: dict, out_path: Path) -> None:
    src_w = int(mapping["source"]["summary"]["width"] or 640)
    src_h = int(mapping["source"]["summary"]["height"] or 360)
    if slot["status"] == "ok":
        img = read_png(outdir / slot["slot_file"])
        w, h = img.width, img.height
        canvas = Canvas(w, h + BAND_H, background=(10, 12, 18))
        canvas.blit_png(img, 0, 0)
    else:
        w, h = src_w, src_h
        canvas = Canvas(w, h + BAND_H, background=(38, 22, 26))
        canvas.draw_text_centered("NO FRAME", w // 2, h // 2 - 20, scale=5,
                                   color=(248, 113, 113))
        canvas.draw_text_centered(slot.get("missing_reason") or "UNRESOLVED",
                                  w // 2, h // 2 + 30, scale=2,
                                  color=(255, 170, 170))
    y0 = h + 10
    canvas.draw_text(f"#{slot['slot']:03d}  OUT {slot['out_time']:.3f}s",
                     16, y0, scale=2, color=(232, 235, 242))
    if slot["status"] == "ok":
        canvas.draw_text(
            f"SRC {slot['requested_src_time']:.3f}s -> F{slot['frame_index']:05d}  "
            f"EDGE [{slot['boundary_start']:.3f},{slot['boundary_end']:.3f})",
            16, y0 + 26, scale=2, color=(125, 211, 252))
        dup = f"DUP PEERS {','.join(f'#{n:03d}' for n in slot['peer_slots'])}" \
            if slot["peer_slots"] else f"SEG {slot.get('segment_id') or '-'}  " \
                                       f"RATE {slot.get('speed') or 0:+.2f}"
        color = (255, 190, 74) if slot["peer_slots"] else (158, 165, 180)
        canvas.draw_text(dup, 16, y0 + 52, scale=2, color=color)
    else:
        canvas.draw_text(f"UNRESOLVED: {slot.get('missing_reason')}  (NO NEIGHBOR FRAME)",
                         16, y0 + 26, scale=2, color=(248, 113, 113))
    canvas.to_png(out_path)


def build_check_video(outdir: Path, fps: float = 1.0,
                      ffmpeg_bin: Optional[str] = None,
                      output_name: str = "mapping_check.mp4") -> Path:
    outdir = Path(outdir)
    mapping = json.loads((outdir / "mapping.json").read_text(encoding="utf-8"))
    labeled_dir = outdir / "verification" / "labeled"
    labeled_dir.mkdir(parents=True, exist_ok=True)
    for old in labeled_dir.glob("slot_*.png"):
        old.unlink()
    for slot in mapping["slots"]:
        _labeled_frame(outdir, mapping, slot, labeled_dir / f"slot_{slot['slot']:04d}.png")
    ffmpeg = ffmpeg_bin or find_tool("ffmpeg", "FFMPEG")
    out_video = outdir / "verification" / output_name
    cmd = [
        ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
        "-framerate", str(fps),
        "-i", str(labeled_dir / "slot_%04d.png"),
        "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
        "-c:v", "libx264", "-preset", "medium", "-crf", "20",
        "-pix_fmt", "yuv420p", "-movflags", "+faststart",
        str(out_video),
    ]
    run_command(cmd, timeout=1800)
    return out_video
