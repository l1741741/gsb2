#!/usr/bin/env python3
"""Generate small deterministic verification videos with Python + local ffmpeg.

Produces a fixture tree under --out (default build/fixtures) covering the five
required/display-coordinate scenarios:

  const/        恒定 2.35:1 边框 + 片头全黑/淡入淡出 + 黑边上的少量文字；
                母版 640x360 与转码交付版 480x270 同构图 -> 应判一致。
  switch/        片中 16:9 -> 2.35:1 持续画幅切换；交付版把第二段裁成满屏 16:9
                -> 应检出片内切换 + 跨片确认差异 + 并排截图。
  black/        一个全黑时间窗 + 一个正常对照窗 -> 全黑窗不得判为画幅错误。
  display_rot/  母版 320x240 带 90° Display Matrix；交付版烘焙 transpose=2 成
                240x320 -> 显示坐标边界应一致。
  display_sar/  母版 720x576 SAR=16:15（显示 768x576）；交付版 768x576 方形像素
                -> 归一化边界一致，画幅比必须按 SAR 校正为 16:9。

All pixels are generated here; the script never reads or modifies any original
material outside the output directory.
"""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO))

from aspect_audit.imaging import draw_text, draw_rect_px, text_width  # noqa: E402

FPS = 24


# ---------------------------------------------------------------------------
# Low-level frame drawing
# ---------------------------------------------------------------------------
def new_buf(w: int, h: int, color=(0, 0, 0)) -> bytearray:
    buf = bytearray(w * h * 3)
    row = bytes(color) * w
    for y in range(h):
        buf[y * w * 3:(y + 1) * w * 3] = row
    return buf


def fill_rect(buf: bytearray, w: int, h: int, x0: int, y0: int,
              x1: int, y1: int, color) -> None:
    x0, y0 = max(0, x0), max(0, y0)
    x1, y1 = min(w, x1), min(h, y1)
    if x1 <= x0 or y1 <= y0:
        return
    row = bytes(color) * (x1 - x0)
    for y in range(y0, y1):
        off = (y * w + x0) * 3
        buf[off:off + len(row)] = row


def draw_test_markers(buf: bytearray, w: int, h: int, rect, scale: float = 1.0) -> None:
    """The shared 'same test markers' language: corner squares, crosshair,
    and a row of color blocks inside the picture rectangle."""
    x0, y0, x1, y1 = rect
    m = max(8, int(14 * scale))
    inset = max(6, int(10 * scale))
    # four white corner marker squares
    for cx, cy in ((x0 + inset, y0 + inset),
                   (x1 - inset - m, y0 + inset),
                   (x0 + inset, y1 - inset - m),
                   (x1 - inset - m, y1 - inset - m)):
        fill_rect(buf, w, h, cx, cy, cx + m, cy + m, (255, 255, 255))
        fill_rect(buf, w, h, cx + 3, cy + 3, cx + m - 3, cy + m - 3, (20, 20, 20))
    # center crosshair
    cx, cy = (x0 + x1) // 2, (y0 + y1) // 2
    arm = max(10, int(26 * scale))
    thick = max(2, int(2 * scale))
    fill_rect(buf, w, h, cx - thick // 2, cy - arm, cx + thick, cy + arm, (255, 255, 255))
    fill_rect(buf, w, h, cx - arm, cy - thick // 2, cx + arm, cy + thick, (255, 255, 255))
    # row of color test blocks near the bottom
    block_w = max(10, int(22 * scale))
    block_h = max(8, int(14 * scale))
    gap = max(3, int(5 * scale))
    colors = [(255, 60, 60), (255, 220, 0), (60, 220, 90), (0, 200, 230),
              (90, 90, 255), (230, 60, 230), (240, 240, 240), (30, 30, 30)]
    total = len(colors) * block_w + (len(colors) - 1) * gap
    bx = x0 + max(8, (x1 - x0 - total) // 2)
    by = y1 - inset - block_h
    for c in colors:
        fill_rect(buf, w, h, bx, by, bx + block_w, by + block_h, c)
        draw_rect_px(buf, w, h, bx, by, bx + block_w - 1, by + block_h - 1,
                     (255, 255, 255), thick=1)
        bx += block_w + gap


def draw_card(buf: bytearray, w: int, h: int, rect, theme, label: str,
              label_scale: int = 2) -> None:
    x0, y0, x1, y1 = rect
    fill_rect(buf, w, h, x0, y0, x1, y1, theme)
    scale = min((x1 - x0) / 640.0, (y1 - y0) / 272.0)
    draw_test_markers(buf, w, h, rect, scale=max(0.6, scale))
    border_t = max(2, min(5, int(4 * max(0.7, scale))))
    draw_rect_px(buf, w, h, x0, y0, x1 - 1, y1 - 1, (255, 255, 255), thick=border_t)
    # label with a dark backing strip for readability
    tw = text_width(label, label_scale)
    lx = x0 + max(10, int(18 * scale))
    ly = y0 + max(8, int(14 * scale))
    fill_rect(buf, w, h, lx - 6, ly - 4, lx + tw + 8, ly + 7 * label_scale + 6,
              (0, 0, 0))
    draw_text(buf, w, h, label, lx, ly, (255, 255, 255), scale=label_scale)


def draw_bar_text(buf: bytearray, w: int, h: int, text: str, y: int | None = None,
                  color=(195, 195, 195), scale: int = 1) -> None:
    tw = text_width(text, scale)
    x = max(0, (w - tw) // 2)
    if y is None:
        y = 8
    draw_text(buf, w, h, text, x, y, color, scale=scale)


def fade_scene(scene: bytes | bytearray, alpha: float) -> bytes:
    """Alpha-blend a full-frame scene over black via a per-byte LUT (C-level)."""
    if alpha >= 0.999:
        return bytes(scene)
    if alpha <= 0.001:
        return bytes(len(scene))
    lut = bytes(min(255, int(v * alpha + 0.5)) for v in range(256))
    return bytes(scene).translate(lut)


def blit_scaled_nearest(src: bytearray, sw: int, sh: int, src_rect,
                        dst: bytearray, dw: int, dh: int, dst_rect) -> None:
    sx0, sy0, sx1, sy1 = src_rect
    dx0, dy0, dx1, dy1 = dst_rect
    rw, rh = sx1 - sx0, sy1 - sy0
    ow, oh = dx1 - dx0, dy1 - dy0
    for oy in range(oh):
        sy = sy0 + min(rh - 1, int(oy * rh / oh))
        for ox in range(ow):
            sx = sx0 + min(rw - 1, int(ox * rw / ow))
            si = (sy * sw + sx) * 3
            di = ((dy0 + oy) * dw + dx0 + ox) * 3
            dst[di] = src[si]
            dst[di + 1] = src[si + 1]
            dst[di + 2] = src[si + 2]


# ---------------------------------------------------------------------------
# ffmpeg writer
# ---------------------------------------------------------------------------
class RawVideoWriter:
    def __init__(self, path: Path, w: int, h: int, fps: int = FPS,
                 crf: int = 20, vf: str | None = None):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        cmd = ["ffmpeg", "-v", "error", "-y", "-nostdin",
               "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{w}x{h}",
               "-r", str(fps), "-i", "-",
               "-c:v", "libx264", "-crf", str(crf), "-preset", "veryfast",
               "-pix_fmt", "yuv420p"]
        if vf:
            cmd += ["-vf", vf]
        cmd += [str(self.path)]
        self.proc = subprocess.Popen(cmd, stdin=subprocess.PIPE,
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE)

    def write(self, frame: bytes | bytearray) -> None:
        assert self.proc.stdin is not None
        self.proc.stdin.write(bytes(frame))

    def close(self) -> None:
        assert self.proc.stdin is not None
        self.proc.stdin.close()
        err = self.proc.stderr.read().decode(errors="replace") if self.proc.stderr else ""
        rc = self.proc.wait()
        if rc != 0:
            raise RuntimeError(f"ffmpeg 编码失败 {self.path}: {err[:600]}")

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()


def generate_video(path: Path, w: int, h: int, duration: float,
                   frame_at, crf: int = 20, vf: str | None = None,
                   fps: int = FPS) -> None:
    with RawVideoWriter(path, w, h, fps=fps, crf=crf, vf=vf) as wr:
        n = int(round(duration * fps))
        for i in range(n):
            wr.write(frame_at(i / fps))


def tag_rotation_copy(src: Path, dst: Path, angle: int = 90) -> None:
    """Re-mux with an input display-rotation override; ffmpeg writes a real
    Display Matrix side data into the MP4 (proven with ffmpeg 9)."""
    dst.parent.mkdir(parents=True, exist_ok=True)
    proc = subprocess.run(
        ["ffmpeg", "-v", "error", "-y", "-display_rotation", str(angle),
         "-i", str(src), "-c", "copy", str(dst)],
        capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f"旋转标记写入失败 {dst}: {proc.stderr[:500]}")


def write_windows(d: Path, windows: list[dict]) -> None:
    (d / "windows.json").write_text(
        json.dumps({"windows": windows}, ensure_ascii=False, indent=2), encoding="utf-8")


# ---------------------------------------------------------------------------
# Scenario builders
# ---------------------------------------------------------------------------
def build_const_pair(root: Path) -> dict:
    d = root / "const"
    d.mkdir(parents=True, exist_ok=True)
    DUR = 12.0

    def scenes(w: int, h: int, rect, label_scale: int):
        no_text = new_buf(w, h)
        draw_card(no_text, w, h, rect, (28, 96, 190), "MASTER-235", label_scale)
        with_text = bytearray(no_text)
        bar_y = max(6, (rect[1] - 12) // 2)
        draw_bar_text(with_text, w, h, "SAMPLE BAR LABEL 01", y=bar_y, scale=1)
        return bytes(no_text), bytes(with_text)

    def frame_factory(w, h, rect, label_scale):
        card_plain, card_text = scenes(w, h, rect, label_scale)

        def frame_at(t: float) -> bytes:
            if t < 0.8:
                return bytes(w * h * 3)
            if t < 1.6:
                return fade_scene(card_plain, (t - 0.8) / 0.8)
            if t < 2.0:
                return card_plain
            if t < 9.0:
                return card_text
            if t < 10.4:
                return card_plain
            if t < 11.2:
                return fade_scene(card_plain, 1.0 - (t - 10.4) / 0.8)
            return bytes(w * h * 3)
        return frame_at

    # master: 640x360, 2.3529 card = 640x272 centered (bars 44/44)
    generate_video(d / "master.mp4", 640, 360, DUR,
                   frame_factory(640, 360, (0, 44, 640, 316), 2), crf=18)
    # deliverable: transcoded to 480x270, same fractional framing (card 480x204)
    generate_video(d / "deliver.mp4", 480, 270, DUR,
                   frame_factory(480, 270, (0, 33, 480, 237), 2), crf=27)
    write_windows(d, [
        {"id": "w_open", "start": 0.0, "end": 4.0, "label": "片头黑场与淡入"},
        {"id": "w_main", "start": 3.0, "end": 9.5, "label": "恒定2.35边框(含条上文字)"},
        {"id": "w_tail", "start": 9.6, "end": 12.0, "label": "片尾淡出与黑场"},
    ])
    return {"id": "const", "dir": "const",
            "ground_truth": {"card_aspect": 640 / 272, "card_bounds_master": [0, 44 / 360, 1, 316 / 360]}}


def build_switch_pair(root: Path) -> dict:
    d = root / "switch"
    d.mkdir(parents=True, exist_ok=True)
    DUR = 12.0

    # Master scenes at 640x360.
    a_full = new_buf(640, 360)
    draw_card(a_full, 640, 360, (0, 0, 640, 360), (24, 132, 96), "CARD-A 16:9", 3)

    b_letter = new_buf(640, 360)
    draw_card(b_letter, 640, 360, (0, 44, 640, 316), (196, 96, 18), "CARD-B 2.35", 3)
    b_letter_text = bytearray(b_letter)
    draw_bar_text(b_letter_text, 640, 360, "SWITCH-BAR LABEL", y=17, scale=1)

    def master_frame(t: float) -> bytes:
        if t < 0.5:
            return bytes(640 * 360 * 3)
        if t < 4.0:
            return bytes(a_full)
        if t < 5.0:
            return bytes(b_letter)
        if t < 10.0:
            return bytes(b_letter_text)
        if t < 10.5:
            return bytes(b_letter)
        if t < 11.3:
            return fade_scene(b_letter, 1.0 - (t - 10.5) / 0.8)
        return bytes(640 * 360 * 3)

    generate_video(d / "master.mp4", 640, 360, DUR, master_frame, crf=18)

    # Deliverable: same A; B is the 2.35 design center-cropped to 16:9 and
    # scaled to fill the whole frame (a real framing defect from auto-crop).
    design_b = new_buf(640, 272)
    draw_card(design_b, 640, 272, (0, 0, 640, 272), (196, 96, 18), "CARD-B 2.35", 3)
    b_cropped = new_buf(640, 360)
    # crop source x in [78,562) (484 wide -> 484/272 = 1.779 ~ 16:9)
    blit_scaled_nearest(design_b, 640, 272, (78, 0, 562, 272),
                        b_cropped, 640, 360, (0, 0, 640, 360))

    def deliver_frame(t: float) -> bytes:
        if t < 0.5:
            return bytes(640 * 360 * 3)
        if t < 4.0:
            return bytes(a_full)
        if t < 10.5:
            return bytes(b_cropped)
        if t < 11.3:
            return fade_scene(b_cropped, 1.0 - (t - 10.5) / 0.8)
        return bytes(640 * 360 * 3)

    generate_video(d / "deliver.mp4", 640, 360, DUR, deliver_frame, crf=23)
    write_windows(d, [
        {"id": "w_switch", "start": 1.0, "end": 10.0, "label": "片中画幅切换16:9到2.35"},
        {"id": "w_a", "start": 1.0, "end": 3.5, "label": "切换前16:9段"},
        {"id": "w_b", "start": 4.5, "end": 10.0, "label": "切换后2.35段(交付版被裁切)"},
    ])
    return {"id": "switch", "dir": "switch",
            "ground_truth": {"switch_time": 4.0, "a_aspect": 16 / 9,
                             "b_master_aspect": 640 / 272, "b_deliver_aspect": 16 / 9,
                             "crop_src_rect": [78, 0, 562, 272]}}


def build_black_pair(root: Path) -> dict:
    d = root / "black"
    d.mkdir(parents=True, exist_ok=True)
    DUR = 8.0
    card = new_buf(640, 360)
    draw_card(card, 640, 360, (0, 0, 640, 360), (58, 92, 140), "CARD-NORMAL", 3)

    def frame_at(t: float) -> bytes:
        if t < 3.0:
            return bytes(640 * 360 * 3)
        if t < 3.3:
            return fade_scene(card, (t - 3.0) / 0.3)
        if t < 6.0:
            return bytes(card)
        if t < 6.3:
            return fade_scene(card, 1.0 - (t - 6.0) / 0.3)
        return bytes(640 * 360 * 3)

    generate_video(d / "master.mp4", 640, 360, DUR, frame_at, crf=18)
    generate_video(d / "deliver.mp4", 640, 360, DUR, frame_at, crf=28)
    write_windows(d, [
        {"id": "w_black", "start": 0.5, "end": 2.5, "label": "全黑窗"},
        {"id": "w_normal", "start": 3.4, "end": 5.8, "label": "正常对照窗"},
    ])
    return {"id": "black", "dir": "black",
            "ground_truth": {"black_window": [0.0, 3.0], "normal_window": [3.0, 6.0]}}


def build_display_rot_pair(root: Path) -> dict:
    d = root / "display_rot"
    d.mkdir(parents=True, exist_ok=True)
    DUR = 5.0
    # Coded 320x240 frame; card coded rect (20,60,300,180) maps under
    # rotation=90 (display map (fx,fy)->(fy,1-fx)) to display rect
    # (60,20,180,300) in the 240x320 display raster -> fractions
    # [0.25, 0.0625, 0.75, 0.9375], display aspect 120/280 = 0.4286.
    scene = new_buf(320, 240)
    draw_card(scene, 320, 240, (20, 60, 300, 180), (122, 62, 182), "ROT90", 2)

    def frame_at(t: float) -> bytes:
        if t < 0.5:
            return fade_scene(scene, t / 0.5)
        if t > 4.5:
            return fade_scene(scene, max(0.0, 1.0 - (t - 4.5) / 0.5))
        return bytes(scene)

    base = d / "master_base.mp4"
    generate_video(base, 320, 240, DUR, frame_at, crf=18)
    tag_rotation_copy(base, d / "master_rot.mp4", angle=90)
    base.unlink(missing_ok=True)
    # Deliverable: same coded frames with rotation baked by transpose=2.
    generate_video(d / "rot_baked.mp4", 320, 240, DUR, frame_at, crf=20,
                    vf="transpose=2")
    write_windows(d, [
        {"id": "w_rot", "start": 0.6, "end": 4.4, "label": "旋转90度显示坐标"},
    ])
    return {"id": "display_rot", "dir": "display_rot",
            "ground_truth": {"rotation": 90, "display_bounds": [0.25, 0.0625, 0.75, 0.9375],
                             "display_aspect": 120 / 280}}


def build_display_sar_pair(root: Path) -> dict:
    d = root / "display_sar"
    d.mkdir(parents=True, exist_ok=True)
    DUR = 5.0
    # Master: 720x576 coded, SAR 16:15 -> display 768x576 (4:3 canvas).
    # Card coded rect (0,72,720,504): coded aspect 720/432=1.667, SAR-corrected
    # display aspect = 1.667*16/15 = 1.778 (16:9), normalized bounds
    # [0, 0.125, 1, 0.875].
    scene_sar = new_buf(720, 576)
    draw_card(scene_sar, 720, 576, (0, 72, 720, 504), (16, 150, 162), "SAR 16:15", 3)

    def frame_sar(t: float) -> bytes:
        if t < 0.5:
            return fade_scene(scene_sar, t / 0.5)
        if t > 4.5:
            return fade_scene(scene_sar, max(0.0, 1.0 - (t - 4.5) / 0.5))
        return bytes(scene_sar)

    generate_video(d / "sar_master.mp4", 720, 576, DUR, frame_sar, crf=18,
                   vf="setsar=16/15")

    # Deliverable: square-pixel 768x576 with the same display geometry.
    scene_sq = new_buf(768, 576)
    draw_card(scene_sq, 768, 576, (0, 72, 768, 504), (16, 150, 162), "SAR 1:1", 3)

    def frame_sq(t: float) -> bytes:
        if t < 0.5:
            return fade_scene(scene_sq, t / 0.5)
        if t > 4.5:
            return fade_scene(scene_sq, max(0.0, 1.0 - (t - 4.5) / 0.5))
        return bytes(scene_sq)

    generate_video(d / "sar_square.mp4", 768, 576, DUR, frame_sq, crf=20)
    write_windows(d, [
        {"id": "w_sar", "start": 0.6, "end": 4.4, "label": "非方形像素SAR校正"},
    ])
    return {"id": "display_sar", "dir": "display_sar",
            "ground_truth": {"master_sar": "16:15", "bounds": [0, 0.125, 1, 0.875],
                             "display_aspect": 16 / 9}}


def generate_all(out_dir: str | Path) -> dict:
    root = Path(out_dir)
    root.mkdir(parents=True, exist_ok=True)
    manifest = {"tool": "aspect_audit fixture generator", "fps": FPS,
                "pairs": [
                    build_const_pair(root),
                    build_switch_pair(root),
                    build_black_pair(root),
                    build_display_rot_pair(root),
                    build_display_sar_pair(root),
                ]}
    (root / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    readme = root / "README.md"
    readme.write_text(
        "# 自生成验证视频（由 tools/make_fixtures.py 生成）\n\n"
        "全部画面为 Python 绘制的测试卡 + 本机 ffmpeg 编码，不依赖任何外部素材，"
        "也不会修改仓库中的原素材。各子目录含 master/deliver（或等价两版）与 "
        "windows.json；ground truth 见 manifest.json。\n", encoding="utf-8")
    return manifest


def main() -> int:
    out = sys.argv[1] if len(sys.argv) > 1 else str(REPO / "build" / "fixtures")
    manifest = generate_all(out)
    print(f"[make_fixtures] 已生成 {len(manifest['pairs'])} 组验证视频到 {Path(out).resolve()}")
    for p in manifest["pairs"]:
        print(f"  - {p['id']}: {Path(out) / p['dir']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
