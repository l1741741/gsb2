"""生成“已知场序”的离线小样。

构造原理（ ground truth 由像素来源决定，不依赖编码器标记）：

- 先按 2× 源帧率（如 50fps）渲染逐时刻场景 P_k：静止条带背景 + 匀速运动方块；
- 每个 25fps 源帧 n 由两个时刻编织而成：
  * known_tff.mp4：偶数行（顶场/Top）取较早时刻 P_{2n}，奇数行（底场/Bottom）
    取较晚时刻 P_{2n+1} —— 即顶场先拍摄（TFF）；
  * known_bff.mp4：偶数行取 P_{2n+1}、奇数行取 P_{2n} —— 即底场先拍摄（BFF）。
- static_stripes.mp4：只有静止条带（无运动方块），用于验证“静止”分类；
- mixed_order.mp4：把 TFF 的 A 场景与一段 BFF 的 B 场景（不同条带配色、硬切换）
  拼接成同一文件，用于验证多区间独立判定与不一致定位。

全部为确定性渲染（无随机数），用本机 ffmpeg 编码为 H.264（yuv444p、近无损）。
"""

from __future__ import annotations

import json
import os
import subprocess
from datetime import datetime
from typing import Any

from .ffmpeg_io import run_ffmpeg_simple, start_video_encoder
from .pngfont import _fill_rect, draw_text
from .probe import find_ffmpeg


def _stripe_base(w: int, h: int, variant: str, title: str) -> bytearray:
    """渲染静止条带背景与标题，返回 RGB24 bytearray（所有时刻共享）。"""
    buf = bytearray(w * h * 3)
    if variant == "A":
        stripe_w = 16
        c1 = (22, 26, 44)
        c2 = (56, 64, 98)
        for x in range(w):
            c = c1 if (x // stripe_w) % 2 == 0 else c2
            for y in range(h):
                i = (y * w + x) * 3
                buf[i], buf[i + 1], buf[i + 2] = c
        # 静态水平参考线与边框
        for y in (h // 4, h // 2, 3 * h // 4):
            _fill_rect(buf, w, h, 0, y, w, 2, (120, 140, 190))
        _fill_rect(buf, w, h, 0, 0, w, 4, (180, 190, 220))
        _fill_rect(buf, w, h, 0, h - 4, w, 4, (180, 190, 220))
    elif variant == "B":
        stripe_h = 14
        c1 = (46, 26, 26)
        c2 = (96, 54, 38)
        for y in range(h):
            c = c1 if (y // stripe_h) % 2 == 0 else c2
            row = y * w * 3
            buf[row:row + w * 3] = bytes(c) * w
        for x in range(0, w, 64):
            _fill_rect(buf, w, h, x, 0, 2, h, (220, 170, 120))
        _fill_rect(buf, w, h, 0, 0, w, 4, (230, 200, 170))
        _fill_rect(buf, w, h, 0, h - 4, w, 4, (230, 200, 170))
    else:
        raise ValueError(f"未知场景变体 {variant!r}")

    # 标题（静态文字，修复师可在画面里直接看到“标称顺序”，但工具不读取它做判定）
    scale = max(2, min(4, w // 420))
    draw_text(buf, w, h, title, 12, 10, scale=scale,
              color=(255, 255, 255), shadow=(0, 0, 0))
    return buf


def _render_tick(base: bytearray, w: int, h: int, k: int, *,
                 block_size: int = 72, speed: float = 2.56,
                 x0: int = 16, y: int | None = None,
                 block_color: tuple[int, int, int] = (255, 205, 60),
                 moving: bool = True) -> bytearray:
    frame = bytearray(base)
    if not moving:
        return frame
    if y is None:
        y = h - 150
    max_x = w - block_size - 8
    x = int(x0 + speed * k)
    if x > max_x:
        x = max_x  # 到右端后停住，避免出画/环绕造成方向歧义
    # 方块主体 + 深色描边 + 内部高光，便于块匹配与肉眼追踪
    _fill_rect(frame, w, h, x - 3, y - 3, block_size + 6, block_size + 6, (20, 20, 20))
    _fill_rect(frame, w, h, x, y, block_size, block_size, block_color)
    _fill_rect(frame, w, h, x + 6, y + 6, block_size - 12, 10,
               (255, 235, 150))
    _fill_rect(frame, w, h, x + 6, y + block_size - 18, block_size - 12, 12,
                (190, 120, 20))
    # 方块中心标记，帮助逐场对照时定位
    cx, cy = x + block_size // 2, y + block_size // 2
    _fill_rect(frame, w, h, cx - 2, cy - 12, 4, 24, (20, 20, 20))
    _fill_rect(frame, w, h, cx - 12, cy - 2, 24, 4, (20, 20, 20))
    return frame


def _weave_frame(scene_early: bytearray, scene_late: bytearray,
                 w: int, h: int, order: str) -> bytes:
    """把两个时刻的完整场景按行编织成一个隔行源帧。

    order='tff'：偶数行(顶场)←early，奇数行(底场)←late。
    order='bff'：偶数行(顶场)←late，奇数行(底场)←early。
    """
    row_bytes = w * 3
    out = bytearray(h * row_bytes)
    for r in range(h):
        even_row = (r % 2 == 0)
        if order == "tff":
            src = scene_early if even_row else scene_late
        else:  # bff：顶场(偶数行)是较晚时刻
            src = scene_late if even_row else scene_early
        s = r * row_bytes
        out[s:s + row_bytes] = src[s:s + row_bytes]
    return bytes(out)


def _encode_raw_frames(out_path: str, w: int, h: int, fps: int,
                       frame_provider, log=print) -> None:
    """frame_provider(k)->bytes 逐帧提供 RGB24；编码为近无损 H.264 mp4。"""
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    enc = start_video_encoder(out_path, w, h, float(fps), crf=12,
                              pix_fmt="yuv444p", preset="veryfast")
    count = 0
    try:
        for frame in frame_provider():
            assert enc.stdin is not None
            enc.stdin.write(frame)
            count += 1
        assert enc.stdin is not None
        enc.stdin.close()
        rc = enc.wait()
        err = enc.stderr.read().decode("utf-8", errors="replace") if enc.stderr else ""
    except BrokenPipeError as exc:
        enc.kill()
        raise RuntimeError(f"编码器管道断裂: {exc}") from exc
    finally:
        try:
            if enc.stdin and not enc.stdin.closed:
                enc.stdin.close()
        except OSError:
            pass
    if rc != 0:
        raise RuntimeError(f"小样编码失败 {out_path} rc={rc}:\n{err[-2000:]}")
    log(f"  编码 {os.path.basename(out_path)}：{count} 源帧 @ {fps}fps")


def generate_samples(out_dir: str, *, duration: float = 4.0, fps: int = 25,
                     width: int = 640, height: int = 480, log=print) -> dict[str, Any]:
    os.makedirs(out_dir, exist_ok=True)
    n_frames = int(round(duration * fps))
    tick_rate = fps * 2  # 每场一个时刻
    speed = max(1.6, width * 0.004)  # 每时刻位移（源像素），保证分析缩放后仍可测

    log(f"生成小样到 {out_dir}：{width}x{height} {fps}fps，{n_frames} 源帧，"
        f"场时刻率 {tick_rate}fps，方块速度 {speed:.2f}px/时刻")

    base_a = _stripe_base(width, height, "A", "FIELDCHECK SAMPLE A  (LABEL ONLY)")
    base_b = _stripe_base(width, height, "B", "FIELDCHECK MIXED PART B  (LABEL ONLY)")
    base_static = _stripe_base(width, height, "A", "FIELDCHECK STATIC STRIPES")

    def tff_provider():
        for n in range(n_frames):
            early = _render_tick(base_a, width, height, 2 * n, speed=speed)
            late = _render_tick(base_a, width, height, 2 * n + 1, speed=speed)
            yield _weave_frame(early, late, width, height, "tff")

    def bff_provider():
        for n in range(n_frames):
            early = _render_tick(base_a, width, height, 2 * n, speed=speed)
            late = _render_tick(base_a, width, height, 2 * n + 1, speed=speed)
            yield _weave_frame(early, late, width, height, "bff")

    def static_provider():
        frame = bytes(base_static)
        for _ in range(n_frames):
            yield frame

    def part_b_provider():
        # 混合片第二部分：B 场景 + BFF 构造（与 A 部分形成硬切换 + 相反场序）
        for n in range(n_frames):
            early = _render_tick(base_b, width, height, 2 * n, speed=speed * 1.2,
                                 block_color=(80, 220, 160), y=height - 190)
            late = _render_tick(base_b, width, height, 2 * n + 1, speed=speed * 1.2,
                                block_color=(80, 220, 160), y=height - 190)
            yield _weave_frame(early, late, width, height, "bff")

    tff_path = os.path.join(out_dir, "known_tff.mp4")
    bff_path = os.path.join(out_dir, "known_bff.mp4")
    static_path = os.path.join(out_dir, "static_stripes.mp4")
    part_b_path = os.path.join(out_dir, "part_b_sceneB_bff.mp4")
    mixed_path = os.path.join(out_dir, "mixed_order.mp4")

    log("生成 known_tff.mp4（顶场=较早时刻，ground truth: TFF）…")
    _encode_raw_frames(tff_path, width, height, fps, tff_provider, log)
    log("生成 known_bff.mp4（底场=较早时刻，ground truth: BFF）…")
    _encode_raw_frames(bff_path, width, height, fps, bff_provider, log)
    log("生成 static_stripes.mp4（无运动，ground truth: static）…")
    _encode_raw_frames(static_path, width, height, fps, static_provider, log)
    log("生成 mixed 第二部分 part_b_sceneB_bff.mp4…")
    _encode_raw_frames(part_b_path, width, height, fps, part_b_provider, log)

    # 拼接 TFF(A) + BFF(B) 为同一文件（同编码参数，concat demuxer 直接流拷贝）
    list_path = os.path.join(out_dir, "concat_list.txt")
    with open(list_path, "w", encoding="utf-8") as fh:
        for p in (tff_path, part_b_path):
            fh.write(f"file '{os.path.basename(p)}'\n")
    run_ffmpeg_simple([
        find_ffmpeg(), "-y", "-hide_banner", "-loglevel", "error",
        "-f", "concat", "-safe", "0", "-i", list_path,
        "-c", "copy", mixed_path,
    ])
    log(f"拼接 mixed_order.mp4 = known_tff(A,0–{duration:g}s) + part_b(B,{duration:g}–{2*duration:g}s)")

    manifest = {
        "generated_at": datetime.now().isoformat(timespec="seconds"),
        "parameters": {"width": width, "height": height, "fps": fps,
                        "duration_per_part_sec": duration,
                        "source_frames_per_part": n_frames,
                        "field_tick_rate": tick_rate,
                        "block_speed_px_per_tick": speed},
        "construction": {
            "note": "场序 ground truth 由编织时的像素时刻来源决定；编码 field_order 标记不参与",
            "tff": "偶数行=顶场取自 P_{2n}（较早）；奇数行=底场取自 P_{2n+1}（较晚）",
            "bff": "偶数行=顶场取自 P_{2n+1}（较晚）；奇数行=底场取自 P_{2n}（较早）",
        },
        "files": {
            "known_tff.mp4": {"ground_truth": "recommend_tff",
                              "description": "运动方块+A配色静止竖条，已知 TFF"},
            "known_bff.mp4": {"ground_truth": "recommend_bff",
                              "description": "与 known_tff 同场景、场序对调，已知 BFF"},
            "static_stripes.mp4": {"ground_truth": "static",
                                   "description": "仅静止条带与标题，无运动方块"},
            "part_b_sceneB_bff.mp4": {"ground_truth": "recommend_bff",
                                      "description": "B配色横条+绿色方块，BFF 构造"},
            "mixed_order.mp4": {
                "ground_truth": "multi_interval_disagreement",
                "parts": [
                    {"file": "known_tff.mp4", "time_range": [0.0, duration],
                     "order": "tff", "scene": "A"},
                    {"file": "part_b_sceneB_bff.mp4", "time_range": [duration, 2 * duration],
                     "order": "bff", "scene": "B"},
                ],
                "hard_cut_at_sec": duration,
                "suggested_intervals": [
                    {"id": "part_tff", "start": 0.5, "end": max(0.6, duration - 0.5),
                     "expect": "recommend_tff"},
                    {"id": "part_bff", "start": duration + 0.5, "end": 2 * duration - 0.5,
                     "expect": "recommend_bff"},
                    {"id": "across_cut", "start": max(0.0, duration - 0.5),
                     "end": duration + 0.5, "expect": "scene_cut"},
                    {"id": "tail_beyond_eof", "start": 2 * duration + 1.0,
                     "end": 2 * duration + 2.0, "expect": "out_of_range"},
                    {"id": "empty", "start": 1.0, "end": 1.0, "expect": "empty"},
                ],
            },
        },
    }
    manifest_path = os.path.join(out_dir, "sample-manifest.json")
    with open(manifest_path, "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, ensure_ascii=False, indent=2)
    log(f"小样清单：{manifest_path}")
    return manifest
