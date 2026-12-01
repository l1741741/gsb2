"""生成带帧编号的离线测试原片 (任务要求 5 的校验基准)。

产物 (默认在 ``<outdir>``):

- ``masters/frame_000000.png ...``: 每一源帧的纯 Python 渲染母版 (RGB PNG);
- ``numbered_cfr.mp4``: 30fps 恒定帧率 H.264 (贴近真实交付片, 用于 OCR/条码核对);
- ``numbered_vfr.mkv``: FFV1 lossless + 分段变帧率时间戳
  (前 1/3 段 30fps, 中段 15fps, 后段 10fps; 用 setpts 分段斜率表达式
  生成真实 VFR, 不是丢帧模拟), 用于母版逐像素精确校验;
- ``layout.json``: 帧编号文字与条码的位置/字号规格, 供 verify 识别;
- ``manifest.json``: 帧数、帧率与 VFR 期望 PTS 表。

帧内烧录: 大号十进制帧号 (人眼可读) + 12-bit 帧号条码 (机器核对) +
运动标记点 (直观看倒放/停格)。不依赖 drawtext / Pillow。
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

from .gfx import Canvas
from .pngcodec import write_png
from .ffprobe import find_tool, run_command

DEFAULT_W, DEFAULT_H, DEFAULT_FPS, DEFAULT_N = 640, 360, 30, 150

# ---- 画面版式常量 (渲染与 OCR 共用, 改动需同步 layout.json) ----
NUM_X, NUM_Y, NUM_SCALE, NUM_DIGITS = 28, 104, 7, 4
BARCODE_X, BARCODE_Y, BARCODE_CELL, BARCODE_COLS, BARCODE_ROWS, BARCODE_BITS = (
    510, 33, 18, 4, 3, 12)


def vfr_setpts_expression(sections: Sequence[Tuple[int, int]]) -> str:
    """生成分段线性 PTS 重定时表达式。

    ``sections`` 为 ``(起始帧序号, 每帧 PTS  tick 数)``, 第 0 段斜率即
    输入时间基下的每帧 tick 数 (``-framerate 30`` 时 1 tick = 1/30s)。
    用 ``q(N) = s0*N + Σ (sk-s{k-1}) * gt(N,bk)*(N-bk)`` 保证分段点连续、
    段内等间隔、段间帧率不同。表达式内逗号必须转义为 ``\\,`` 以通过
    ffmpeg filtergraph 解析。
    """
    if not sections:
        return "setpts=N"
    expr = f"setpts={sections[0][1]}*N"
    for k in range(1, len(sections)):
        b, slope = sections[k]
        prev_slope = sections[k - 1][1]
        delta = slope - prev_slope
        if delta != 0:
            expr += f"+{delta}*gt(N\\,{b})*(N-{b})"
    return expr


def expected_vfr_pts(n: int, sections: Sequence[Tuple[int, int]],
                     fps: int) -> List[float]:
    """按同一公式计算每帧期望 PTS (秒), 写入 manifest 供独立核对。"""
    slopes = sections
    pts: List[float] = []
    for i in range(n):
        q = slopes[0][1] * i
        for k in range(1, len(slopes)):
            b, slope = slopes[k]
            delta = slope - slopes[k - 1][1]
            if i > b:  # gt(N,b)
                q += delta * (i - b)
            elif i == b:
                q += 0
        pts.append(q / fps)
    return pts


def _draw_barcode(c: Canvas, index: int) -> None:
    # 面板
    panel_x, panel_y = 468, 16
    panel_w, panel_h = 156, 88
    c.fill_rect(panel_x, panel_y, panel_w, panel_h, (0, 0, 0))
    c.outline_rect(panel_x, panel_y, panel_w, panel_h, (230, 235, 245), thickness=2)
    code = index & ((1 << BARCODE_BITS) - 1)
    for k in range(BARCODE_BITS):
        r, col = divmod(k, BARCODE_COLS)
        bit = (code >> (BARCODE_BITS - 1 - k)) & 1  # 行优先 MSB
        x = BARCODE_X + col * BARCODE_CELL
        y = BARCODE_Y + r * BARCODE_CELL
        color = (245, 248, 255) if bit else (58, 62, 78)
        c.fill_rect(x, y, BARCODE_CELL, BARCODE_CELL, color)
        c.outline_rect(x, y, BARCODE_CELL, BARCODE_CELL, (20, 22, 30), thickness=1)


def render_frame(index: int, n: int, w: int, h: int) -> Canvas:
    c = Canvas(w, h, background=(18, 22, 40))
    # 垂直暗色渐变背景
    top = (16, 20, 42)
    bottom = (38, 20, 50)
    for y in range(h):
        t = y / max(1, h - 1)
        col = tuple(int(top[i] + (bottom[i] - top[i]) * t) for i in range(3))
        c.buf[y * w * 3:(y + 1) * w * 3] = bytes(col) * w

    # 边框
    c.outline_rect(6, 6, w - 12, h - 12, (90, 200, 235), thickness=3)
    # 标题
    c.draw_text("GSB2-45218 VFX PLATE", 24, 22, scale=3, color=(125, 220, 255),
               shadow=(0, 0, 0), shadow_offset=(2, 2))
    c.draw_text("FRAME", NUM_X, 62, scale=2, color=(255, 200, 90),
                shadow=(0, 0, 0), shadow_offset=(1, 1))

    # 大号帧编号 (深色底条 + 白字黑阴影, 保证 H.264 后仍可 OCR)
    num = str(index).zfill(NUM_DIGITS)
    nw = 6 * NUM_SCALE * NUM_DIGITS - NUM_SCALE
    c.fill_rect(NUM_X - 8, NUM_Y - 8, nw + 16, 7 * NUM_SCALE + 16,
                (0, 0, 0), alpha=0.55)
    c.draw_text(num, NUM_X, NUM_Y, scale=NUM_SCALE, color=(255, 255, 255),
                shadow=(0, 0, 0), shadow_offset=(3, 3))

    c.draw_text("MONTHLY LIBRARY - CONTACT SHEET TEST", 28, 172, scale=2,
                 color=(190, 198, 215))

    # 运动轨道与标记点 (位置随帧号变化, 倒放/停格时一目了然)
    track_y = int(h * 0.74)
    c.draw_line(40, track_y, w - 40, track_y, (72, 82, 112), thickness=2)
    cx = 60 + (index * 11) % (w - 120)
    marker_color = (255, 120 + (index * 13) % 120, 90)
    c.fill_disc(cx, track_y, 16, (20, 22, 34))
    c.fill_disc(cx, track_y, 12, marker_color)
    c.fill_disc(cx - 3, track_y - 3, 4, (255, 230, 220))

    # 底注 (长度需适配 640 宽 scale=2: 约 48 字符以内)
    c.draw_text("FRAME NUMBER + BARCODE CHECK PLATE",
                28, h - 40, scale=2, color=(140, 150, 175))

    _draw_barcode(c, index)
    return c


def render_master_frames(master_dir: Path, n: int = DEFAULT_N,
                         w: int = DEFAULT_W, h: int = DEFAULT_H) -> Dict[str, Any]:
    master_dir.mkdir(parents=True, exist_ok=True)
    for old in master_dir.glob("frame_*.png"):
        old.unlink()
    for i in range(n):
        canvas = render_frame(i, n, w, h)
        write_png(master_dir / f"frame_{i:06d}.png", w, h, canvas.rgb_bytes())
    return {
        "width": w, "height": h, "frame_count": n,
        "number": {"x": NUM_X, "y": NUM_Y, "scale": NUM_SCALE,
                   "digits": NUM_DIGITS, "format": "{index:04d}"},
        "barcode": {"x": BARCODE_X, "y": BARCODE_Y, "cell": BARCODE_CELL,
                    "cols": BARCODE_COLS, "rows": BARCODE_ROWS, "bits": BARCODE_BITS},
        "master_pattern": "frame_{index:06d}.png",
    }


def encode_video(master_dir: Path, out_path: Path, fps: int = DEFAULT_FPS,
                 setpts: Optional[str] = None, codec: str = "h264",
                 ffmpeg_bin: Optional[str] = None) -> Path:
    ffmpeg = ffmpeg_bin or find_tool("ffmpeg", "FFMPEG")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    cmd: List[str] = [ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
                      "-framerate", str(fps), "-start_number", "0",
                      "-i", str(master_dir / "frame_%06d.png")]
    if setpts:
        cmd += ["-vf", setpts, "-fps_mode", "passthrough"]
    if codec == "h264":
        cmd += ["-c:v", "libx264", "-preset", "medium", "-crf", "12",
                "-pix_fmt", "yuv420p", "-movflags", "+faststart"]
    elif codec == "ffv1":
        cmd += ["-c:v", "ffv1", "-pix_fmt", "rgb24"]
    else:
        raise ValueError(f"未知 codec: {codec}")
    cmd.append(str(out_path))
    run_command(cmd, timeout=1800)
    return out_path


def generate(outdir: Path, n: int = DEFAULT_N, w: int = DEFAULT_W,
             h: int = DEFAULT_H, fps: int = DEFAULT_FPS,
             ffmpeg_bin: Optional[str] = None) -> Dict[str, Any]:
    outdir = Path(outdir)
    outdir.mkdir(parents=True, exist_ok=True)
    master_dir = outdir / "masters"
    layout = render_master_frames(master_dir, n, w, h)

    cfr_path = encode_video(master_dir, outdir / "numbered_cfr.mp4",
                            fps=fps, codec="h264", ffmpeg_bin=ffmpeg_bin)
    # VFR 三段: 30 / 15 / 10 fps (tick 斜率 1 / 2 / 3), 断点按帧数三等分
    b1, b2 = n // 3, 2 * n // 3
    sections = [(0, 1), (b1, 2), (b2, 3)]
    setpts = vfr_setpts_expression(sections)
    vfr_path = encode_video(master_dir, outdir / "numbered_vfr.mkv",
                            fps=fps, setpts=setpts, codec="ffv1",
                            ffmpeg_bin=ffmpeg_bin)
    vfr_pts = expected_vfr_pts(n, sections, fps)
    layout["cfr"] = {"file": cfr_path.name, "fps": fps, "frame_count": n}
    layout["vfr"] = {"file": vfr_path.name, "sections": sections,
                     "setpts": setpts, "expected_pts": vfr_pts}
    (outdir / "layout.json").write_text(
        json.dumps(layout, ensure_ascii=False, indent=2), encoding="utf-8")
    manifest = {"outdir": str(outdir), "cfr": str(cfr_path), "vfr": str(vfr_path),
                "masters": str(master_dir), "layout": str(outdir / "layout.json"),
                "n": n, "width": w, "height": h, "fps": fps}
    (outdir / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    return manifest


def main(argv: Optional[Sequence[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="生成带帧编号的接触表校验测试片")
    ap.add_argument("--outdir", default="work/fixture", help="输出目录")
    ap.add_argument("--frames", type=int, default=DEFAULT_N)
    ap.add_argument("--width", type=int, default=DEFAULT_W)
    ap.add_argument("--height", type=int, default=DEFAULT_H)
    ap.add_argument("--fps", type=int, default=DEFAULT_FPS)
    args = ap.parse_args(argv)
    manifest = generate(Path(args.outdir), n=args.frames, w=args.width,
                       h=args.height, fps=args.fps)
    print("[fixture] 母版帧:", manifest["masters"])
    print("[fixture] CFR H.264:", manifest["cfr"])
    print("[fixture] VFR lossless:", manifest["vfr"])
    print("[fixture] 版式规格:", manifest["layout"])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
