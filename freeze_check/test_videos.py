"""生成覆盖各类判定场景的测试视频（只用标准库造帧 + ffmpeg 合成）。

场景清单：
  01_noisy_freeze   带压缩噪声的静止段（噪声不能导致漏报）
  02_slow_pan       持续低速横移（相邻差很小但不得整段误报）
  03_outside_roi    变化只发生在检查区外角标（配置 ROI 后应忽略）
  04_vfr_durations  长短交替帧时长的可变帧率 + 一次真实卡顿
  05_edge_segments  从第一帧开始 / 到最后一帧结束的静止段
另外 selftest 会额外写入一个损坏文件验证批处理容错。
"""

from __future__ import annotations

import os
import subprocess
import tempfile

from .ffmpeg_wrap import FFMPEG


# --------------------------------------------------------------------------
# 帧绘制：RGB24 字节，确定性伪随机（不依赖 Math.random 类熵源，可复现）
# --------------------------------------------------------------------------

class Lcg:
    """固定种子的线性同余随机数，保证测试视频逐字节可复现。"""

    def __init__(self, seed: int = 20261204):
        self.state = seed & 0xFFFFFFFF

    def next_u(self) -> int:
        self.state = (self.state * 1103515245 + 12345) & 0x7FFFFFFF
        return self.state

    def noise(self, amplitude: int) -> int:
        return (self.next_u() % (2 * amplitude + 1)) - amplitude


def _put(buf: bytearray, w: int, x: int, y: int, color) -> None:
    if 0 <= x < w and 0 <= y < len(buf) // (w * 3):
        i = (y * w + x) * 3
        buf[i:i + 3] = bytes(color)


def _fill_rect(buf, w, h, x0, y0, x1, y1, color) -> None:
    for y in range(max(0, y0), min(h, y1)):
        for x in range(max(0, x0), min(w, x1)):
            _put(buf, w, x, y, color)


def _frame(w: int, h: int, base=(32, 48, 72)) -> bytearray:
    return bytearray(bytes(base) * (w * h))


def _draw_grid(buf, w, h, offset=0) -> None:
    """竖条网格：横移时每帧都有可测的像素变化。"""
    for x in range(w):
        if (x + offset) % 12 < 2:
            for y in range(h):
                i = (y * w + x) * 3
                buf[i:i + 3] = bytes((90, 120, 170))


def _add_noise(buf: bytearray, rng: Lcg, amplitude: int) -> None:
    for i in range(0, len(buf), 3):
        n = rng.noise(amplitude)
        buf[i] = max(0, min(255, buf[i] + n))
        buf[i + 1] = max(0, min(255, buf[i + 1] + n))
        buf[i + 2] = max(0, min(255, buf[i + 2] + n))


def _write_ppm(path: str, buf: bytearray, w: int, h: int) -> None:
    with open(path, "wb") as fh:
        fh.write(f"P6\n{w} {h}\n255\n".encode())
        fh.write(bytes(buf))


def _encode_cfr(frame_bufs, fps: int, out_path: str) -> None:
    with tempfile.TemporaryDirectory() as tmp:
        for i, buf in enumerate(frame_bufs):
            _write_ppm(os.path.join(tmp, f"f{i:05d}.ppm"),
                       buf, _W, _H)
        cmd = [
            FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
            "-framerate", str(fps), "-i", os.path.join(tmp, "f%05d.ppm"),
            "-an", "-c:v", "libx264", "-preset", "veryfast",
            "-crf", "23", "-pix_fmt", "yuv420p", out_path,
        ]
        subprocess.run(cmd, check=True, capture_output=True)


def _encode_vfr(frame_durations, out_path: str) -> None:
    """concat demuxer：每帧带独立 duration，真实写入不等长帧时长。"""
    with tempfile.TemporaryDirectory() as tmp:
        names = []
        for i, (buf, _dur) in enumerate(frame_durations):
            name = f"f{i:05d}.ppm"
            _write_ppm(os.path.join(tmp, name), buf, _W, _H)
            names.append(name)
        concat = os.path.join(tmp, "list.ffconcat")
        lines = []
        for i, (_buf, dur) in enumerate(frame_durations):
            lines.append(f"file '{names[i]}'")
            lines.append(f"duration {dur:.4f}")
        # 末帧重复技巧，保证最后一个 duration 生效
        lines.append(f"file '{names[-1]}'")
        with open(concat, "w") as fh:
            fh.write("\n".join(lines) + "\n")
        cmd = [
            FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
            "-f", "concat", "-safe", "0", "-i", concat,
            "-an", "-c:v", "libx264", "-preset", "veryfast",
            "-crf", "23", "-fps_mode", "passthrough",
            # 关闭场景切换检测与周期性关键帧，避免在卡顿起点插入 I 帧，
            # 保证测试素材里的“冻结帧”只有可忽略的 P 帧级压缩差异
            "-x264-params", "scenecut=0:keyint=10000",
            "-pix_fmt", "yuv420p", out_path,
        ]
        subprocess.run(cmd, check=True, capture_output=True)


# 尺寸在 generate_all 时写入这两个模块级变量
_W, _H = 176, 144


# --------------------------------------------------------------------------
# 各场景帧序列
# --------------------------------------------------------------------------

def _scene_noisy_freeze(w, h):
    """10 帧正常运动 → 20 帧静止但每帧加 ±4 噪声 → 10 帧运动。"""
    rng = Lcg(1)
    bufs = []
    frozen = _frame(w, h)
    _fill_rect(frozen, w, h, 30, 30, w - 30, h - 30, (180, 90, 60))
    for i in range(10):
        buf = _frame(w, h)
        _draw_grid(buf, w, h, offset=i)
        bufs.append(buf)
    for i in range(20):
        buf = bytearray(frozen)
        _add_noise(buf, rng, 4)
        bufs.append(buf)
    for i in range(10):
        buf = _frame(w, h)
        _draw_grid(buf, w, h, offset=20 + i * 2)
        bufs.append(buf)
    return bufs


def _scene_slow_pan(w, h):
    """40 帧持续横移，每帧只挪 1 像素：相邻差很小但必须能打断静止判定。"""
    bufs = []
    for i in range(40):
        buf = _frame(w, h)
        _draw_grid(buf, w, h, offset=i)
        _fill_rect(buf, w, h, 20 + i, 50, 40 + i, 80, (210, 200, 90))
        bufs.append(buf)
    return bufs


def _scene_outside_roi(w, h):
    """ROI 内画面始终静止；角标（ROI 外）每帧剧烈闪烁。

    角标足够大、对比足够强：全画面检查时缩小后 MAD 仍明显高于默认容忍值，
    而把 ROI 限定在画面中部后，角标完全不参与判定。
    """
    base = _frame(w, h)
    _fill_rect(base, w, h, 20, 20, w - 20, h - 20, (70, 110, 80))
    bufs = []
    for i in range(30):
        buf = bytearray(base)
        # 左上角标落在 ROI(0.2~0.8) 之外，亮白/深红交替闪烁
        color = (245, 245, 245) if i % 2 == 0 else (150, 20, 20)
        _fill_rect(buf, w, h, 2, 2, 26, 26, color)
        bufs.append(buf)
    return bufs


def _scene_vfr(w, h):
    """长短帧时长交替（0.08s/0.40s），中段插入一次 1.6s 真实卡顿。"""
    frames = []
    for i in range(8):
        buf = _frame(w, h)
        _draw_grid(buf, w, h, offset=i)
        dur = 0.08 if i % 2 == 0 else 0.40
        frames.append((buf, dur))
    # 卡顿：同一画面 4 帧，每帧 0.40s（共 1.6s，VFR 真实时长）
    frozen = _frame(w, h)
    _fill_rect(frozen, w, h, 40, 40, w - 40, h - 40, (170, 70, 120))
    for _ in range(4):
        frames.append((frozen, 0.40))
    for i in range(8):
        buf = _frame(w, h)
        _draw_grid(buf, w, h, offset=100 + i)
        dur = 0.40 if i % 2 == 0 else 0.08
        frames.append((buf, dur))
    return frames


def _scene_edges(w, h):
    """前 15 帧完全静止（始于第一帧）→ 10 帧运动 → 后 15 帧静止（止于末帧）。"""
    bufs = []
    head = _frame(w, h)
    _fill_rect(head, w, h, 25, 25, w - 25, h - 25, (90, 150, 160))
    bufs.extend([bytearray(head) for _ in range(15)])
    for i in range(10):
        buf = _frame(w, h)
        _draw_grid(buf, w, h, offset=i * 3)
        bufs.append(buf)
    tail = _frame(w, h)
    _fill_rect(tail, w, h, 35, 35, w - 35, h - 35, (150, 110, 200))
    bufs.extend([bytearray(tail) for _ in range(15)])
    return bufs


def generate_all(out_dir: str, w: int = 176, h: int = 144) -> dict[str, str]:
    global _W, _H
    _W, _H = w, h
    os.makedirs(out_dir, exist_ok=True)
    paths: dict[str, str] = {}

    cfr_specs = [
        ("01_noisy_freeze", _scene_noisy_freeze(w, h), 10),
        ("02_slow_pan", _scene_slow_pan(w, h), 10),
        ("03_outside_roi", _scene_outside_roi(w, h), 10),
        ("05_edge_segments", _scene_edges(w, h), 10),
    ]
    for name, bufs, fps in cfr_specs:
        out = os.path.join(out_dir, f"{name}.mp4")
        _encode_cfr(bufs, fps, out)
        paths[name] = out

    vfr_out = os.path.join(out_dir, "04_vfr_durations.mp4")
    _encode_vfr(_scene_vfr(w, h), vfr_out)
    paths["04_vfr_durations"] = vfr_out
    return paths
