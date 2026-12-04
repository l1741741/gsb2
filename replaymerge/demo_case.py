"""生成需求 6 要求的可对照小案例。

三个来源 (都是本机 ffmpeg 可直接读取的固定帧率 MP4):

* 来源 A —— 红色画面 + 523.25Hz 周期短音, 5.0s / 150 帧;
* 来源 B —— 蓝色画面 + 659.25Hz 周期短音, 5.0s / 150 帧;
* 来源 C —— 绿色画面, **无音轨**, 4.0s / 120 帧。

清单时间线 (输出帧率 30、采样率 48000) 刻意安排为:

* A 采集起点 ``0ms``, 选用文件区间 ``[0, 4s]``        -> 采集轴 [0, 4];
* B 采集起点 ``3000ms`` (毫秒), 选用 ``[0, 4]``       -> 采集轴 [3, 7],
  与 A 在 [3, 4] 重叠 1s(30 帧); 按规则 A 保留重叠, B 实际采用文件 [1, 4]
  接到目标 [4, 7];
* B 结束于 7, C 起点 ``17/2`` (=8.5s, 精确分数秒), 选用 ``[0, 7/2]``
  -> 采集轴 [8.5, 12]; 中间留下 [7, 8.5] 共 1.5s = 45 帧的跨多帧缺口;
* C 无音轨, 其 3.5s 画面由等长静音填充。

成片总时长 12s = 360 帧 = 576000 样点, 全部边界都落在整数网格上。
"""

from __future__ import annotations

import json
import math
import shutil
import struct
import subprocess
import tempfile
import wave
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

from .pngfont import Canvas, RGB

CASE_MANIFEST_NAME = "manifest.json"

# 时间线设计常量 (秒, 精确)
A_DURATION = 5.0
B_DURATION = 5.0
C_DURATION = 4.0
A_RANGE_OUT = 4.0
B_ORIGIN = 3.0
B_RANGE_OUT = 4.0
C_ORIGIN = 17 / 2          # 8.5 精确分数
C_RANGE_OUT = 7 / 2        # 3.5 精确分数
GAP_DURATION = C_ORIGIN - (B_ORIGIN + B_RANGE_OUT)  # 1.5s


@dataclass(frozen=True)
class SourceSpec:
    sid: str
    color_name: str
    color: RGB
    freq: Optional[float]
    duration: float
    file_name: str


SOURCES: list[SourceSpec] = [
    SourceSpec("A", "RED", (192, 57, 43), 523.25, A_DURATION, "source_a.mp4"),
    SourceSpec("B", "BLUE", (36, 113, 163), 659.25, B_DURATION, "source_b.mp4"),
    SourceSpec("C", "GREEN", (39, 174, 96), None, C_DURATION, "source_c.mp4"),
]


def _shade(color: RGB, factor: float) -> RGB:
    return tuple(max(0, min(255, int(c * factor))) for c in color)  # type: ignore[return-value]


def _write_tone_wav(path: Path, duration: float, sample_rate: int, freq: float,
                    *, beep_every: float = 1.0, beep_len: float = 0.20,
                    amp: float = 0.28) -> Path:
    """写一段立体声 16bit PCM WAV: 每 ``beep_every`` 秒一个带淡入淡出的短音。"""
    n_samples = int(round(duration * sample_rate))
    frames = bytearray()
    fade = 0.008
    for i in range(n_samples):
        t = i / sample_rate
        phase = t % beep_every
        if phase < beep_len:
            env = min(1.0, phase / fade, (beep_len - phase) / fade)
            env = max(0.0, env)
            v = amp * env * math.sin(2.0 * math.pi * freq * t)
        else:
            v = 0.0
        s = int(round(max(-1.0, min(1.0, v)) * 32767))
        frames += struct.pack("<hh", s, s)
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(bytes(frames))
    return path


def _render_frame(path: Path, spec: SourceSpec, frame: int, total: int,
                  width: int, height: int, fps: int) -> None:
    c = Canvas(width, height, bg=spec.color)
    dark = _shade(spec.color, 0.55)
    light = tuple(min(255, int(x + (255 - x) * 0.55)) for x in spec.color)  # type: ignore[assignment]
    white: RGB = (245, 245, 245)
    yellow: RGB = (255, 214, 0)

    compact = width < 640
    label_scale = max(2, height // 150)
    band_h = 10 + 7 * label_scale + 12

    # 顶部信息带
    c.fill_rect(0, 0, width, band_h, dark)
    label = f"SRC-{spec.sid} {spec.color_name}" if not compact else f"SRC-{spec.sid}"
    ly = (band_h - 7 * label_scale) // 2
    c.draw_text(16, ly, label, label_scale, white, shadow=(0, 0, 0))

    counter = f"F {frame:05d}/{total:03d}" if not compact else f"F{frame:04d}"
    cw = c.text_width(counter, label_scale)
    c.draw_text(width - 16 - cw, ly, counter, label_scale, white, shadow=(0, 0, 0))

    # 中央大字母 (来源一眼可辨)
    big_scale = max(6, min(width, height) // 22)
    letter_w = 5 * big_scale
    letter_h = 7 * big_scale
    lx = (width - letter_w) // 2
    ly0 = int(height * 0.30) - letter_h // 2
    c.draw_text(lx + max(2, big_scale // 6), ly0 + max(2, big_scale // 6),
                spec.sid, big_scale, (0, 0, 0))
    c.draw_text(lx, ly0, spec.sid, big_scale, white)

    # 跳动圆点 (证明画面在动、帧率可核对)
    cycle = 60
    phase = (frame % cycle) / cycle
    if (frame // cycle) % 2 == 1:
        phase = 1.0 - phase
    cx = int(width * 0.12 + width * 0.76 * phase)
    cy = int(height * 0.24)
    radius = max(8, height // 36)
    c.fill_circle(cx, cy, radius + 3, dark)
    c.fill_circle(cx, cy, radius, yellow)

    # 底部进度轨 + 当前位置方块
    track_y = int(height * 0.86)
    track_x0 = int(width * 0.08)
    track_w = width - 2 * track_x0
    track_h = max(8, height // 60)
    c.fill_rect(track_x0 - 5, track_y - 5, track_w + 10, track_h + 10, dark)
    progress = frame / (total - 1) if total > 1 else 1.0
    c.fill_rect(track_x0, track_y, max(0, int(track_w * progress)), track_h, light)
    marker = track_h * 3
    mx = track_x0 + int(track_w * progress) - marker // 2
    my = track_y + track_h // 2 - marker // 2
    c.fill_rect(mx - 2, my - 2, marker + 4, marker + 4, (0, 0, 0))
    c.fill_rect(mx, my, marker, marker, yellow)

    # 外边框
    border = max(4, width // 240)
    c.fill_rect(0, 0, width, border, dark)
    c.fill_rect(0, height - border, width, border, dark)
    c.fill_rect(0, 0, border, height, dark)
    c.fill_rect(width - border, 0, border, height, dark)

    c.write_png(path)


def _run(cmd: list[str]) -> None:
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f"命令失败 ({proc.returncode}): {' '.join(cmd[:4])}...\n{proc.stderr[-2000:]}")


def generate_case(
    out_dir: str | Path = "examples/case",
    *,
    ffmpeg_bin: str = "ffmpeg",
    ffprobe_bin: str = "ffprobe",
    width: int = 1280,
    height: int = 720,
    fps: int = 30,
    sample_rate: int = 48000,
) -> dict:
    """生成完整案例目录并返回关键路径。"""
    if shutil.which(ffmpeg_bin) is None:
        raise RuntimeError(f"找不到 ffmpeg ({ffmpeg_bin}), 无法生成案例")
    if width <= 0 or height <= 0 or fps <= 0:
        raise ValueError("width/height/fps 必须为正数")

    out = Path(out_dir).expanduser().resolve()
    sources_dir = out / "sources"
    out_mp4_dir = out / "out"
    sources_dir.mkdir(parents=True, exist_ok=True)
    out_mp4_dir.mkdir(parents=True, exist_ok=True)

    work = Path(tempfile.mkdtemp(prefix="replaymerge-demo-"))
    files: dict[str, str] = {}
    try:
        for spec in SOURCES:
            total_frames = int(round(spec.duration * fps))
            frame_dir = work / f"frames_{spec.sid}"
            frame_dir.mkdir()
            for n in range(total_frames):
                _render_frame(frame_dir / f"f_{n:05d}.png", spec, n, total_frames,
                              width, height, fps)

            mp4_path = sources_dir / spec.file_name
            cmd = [
                ffmpeg_bin, "-y", "-hide_banner", "-loglevel", "error",
                "-framerate", str(fps), "-start_number", "0",
                "-i", str(frame_dir / "f_%05d.png"),
            ]
            tone_path: Optional[Path] = None
            if spec.freq is not None:
                tone_path = work / f"tone_{spec.sid}.wav"
                _write_tone_wav(tone_path, spec.duration, sample_rate, spec.freq)
                cmd += ["-i", str(tone_path)]

            cmd += ["-map", "0:v:0"]
            if spec.freq is not None:
                cmd += ["-map", "1:a:0",
                        "-c:v", "libx264", "-preset", "veryfast", "-crf", "18",
                        "-pix_fmt", "yuv420p", "-r", str(fps),
                        "-c:a", "aac", "-b:a", "128k", "-ar", str(sample_rate), "-ac", "2"]
            else:
                cmd += ["-an",
                        "-c:v", "libx264", "-preset", "veryfast", "-crf", "18",
                        "-pix_fmt", "yuv420p", "-r", str(fps)]
            cmd.append(str(mp4_path))
            _run(cmd)
            files[spec.sid] = str(mp4_path)
            shutil.rmtree(frame_dir, ignore_errors=True)

        manifest = {
            "tool": "replaymerge-demo-case",
            "description": "三来源对照案例: A 红/523Hz, B 蓝/659Hz 与 A 重叠 1s, "
                           "C 绿/无音轨; B 与 C 之间有 1.5s(45 帧) 缺口。",
            "options": {
                "fps": fps,
                "audio_sample_rate": sample_rate,
                "audio_channels": 2,
                "gap_mode": "black",
            },
            "segments": [
                {
                    "id": "A",
                    "label": "来源 A: 红色画面 + 523.25Hz 短音",
                    "file": f"sources/{SOURCES[0].file_name}",
                    "origin": "0ms",
                    "range": {"in": "0ms", "out": "4s"},
                },
                {
                    "id": "B",
                    "label": "来源 B: 蓝色画面 + 659.25Hz 短音 (与 A 重叠 3..4s)",
                    "file": f"sources/{SOURCES[1].file_name}",
                    "origin": "3000ms",
                    "range": {"in": "0", "out": "4"},
                },
                {
                    "id": "C",
                    "label": "来源 C: 绿色画面 + 无音轨 (静音填充)",
                    "file": f"sources/{SOURCES[2].file_name}",
                    "origin": "17/2",
                    "range": {"in": "0", "out": "7/2"},
                },
            ],
        }
        manifest_path = out / CASE_MANIFEST_NAME
        manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
                                 encoding="utf-8")
        files["manifest"] = str(manifest_path)
        files["out_dir"] = str(out_mp4_dir)
        return {"dir": str(out), "manifest": manifest_path, "files": files}
    finally:
        shutil.rmtree(work, ignore_errors=True)
