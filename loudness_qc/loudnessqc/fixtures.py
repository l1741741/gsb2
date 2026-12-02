"""可重复生成的合成测试素材：阶跃、尖峰、静音、单声道偏置、常规片段。

全部走 ffmpeg 生成 48kHz 立体声音频 + 24fps 测试视频，
画面带秒级时间码，方便人工核对报告中的时间定位。
"""

from __future__ import annotations

import os
import subprocess
from array import array

from .dsp import FS
from .mediaio import MediaError


def _tone(frames: int, freq: float, amp: float, phase: float = 0.0) -> array:
    import math
    out = array("f", [0.0]) * frames
    step = 2.0 * math.pi * freq / FS
    for i in range(frames):
        out[i] = amp * math.sin(step * i + phase)
    return out


def _mix_at(dst: array, src: array, start: int) -> None:
    end = min(len(dst), start + len(src))
    for i in range(max(0, start), end):
        dst[i] += src[i - start]


def _stereo_arrays(left: array, right: array) -> list[array]:
    n = max(len(left), len(right))
    l = array("f", [0.0]) * n
    r = array("f", [0.0]) * n
    l[: len(left)] = left
    r[: len(right)] = right
    return [l, r]


def build_step(duration_s: float = 6.0, split_s: float = 3.0,
               low_amp: float = 0.1, high_amp: float = 0.5) -> list[array]:
    """前半段低电平、后半段高电平的阶跃素材（双声道对称）。"""
    frames = int(duration_s * FS)
    split = int(split_s * FS)
    left = array("f", [0.0]) * frames
    right = array("f", [0.0]) * frames
    for dst, amp in ((left, low_amp), (right, low_amp)):
        part = _tone(split, 440.0, amp)
        dst[:split] = part
    for dst, amp in ((left, high_amp), (right, high_amp)):
        part = _tone(frames - split, 440.0, amp)
        dst[split:] = part
    return [left, right]


def build_spike(duration_s: float = 6.0, spike_at_s: float = 3.0,
                spike_len_s: float = 0.3, base_amp: float = 0.1,
                spike_amp: float = 0.85) -> list[array]:
    """平稳底噪上叠一个短促尖峰（400ms 内可被瞬态窗捕捉）。"""
    frames = int(duration_s * FS)
    left = _tone(frames, 440.0, base_amp)
    right = _tone(frames, 440.0, base_amp)
    start = int(spike_at_s * FS)
    spike_frames = int(spike_len_s * FS)
    pulse_l = _tone(spike_frames, 880.0, spike_amp)
    pulse_r = _tone(spike_frames, 880.0, spike_amp)
    _mix_at(left, pulse_l, start)
    _mix_at(right, pulse_r, start)
    return [left, right]


def build_silence(duration_s: float = 4.0) -> list[array]:
    frames = int(duration_s * FS)
    return [array("f", [0.0]) * frames, array("f", [0.0]) * frames]


def build_asymmetric(duration_s: float = 5.0,
                     left_amp: float = 0.9, right_amp: float = 0.2) -> list[array]:
    """左右声道电平悬殊：左声道逼近满度，右声道很轻。"""
    frames = int(duration_s * FS)
    return [_tone(frames, 440.0, left_amp),
            _tone(frames, 660.0, right_amp)]


def build_tone(duration_s: float = 5.0, amp: float = 0.3) -> list[array]:
    """常规平稳素材。"""
    frames = int(duration_s * FS)
    return [_tone(frames, 440.0, amp), _tone(frames, 440.0, amp)]


def write_media(channels: list[array], out_path: str,
                with_video: bool = True) -> str:
    """把浮点声道写成立体声 WAV；可选再封装一个带时间码画面的 MOV。

    视频部分用 testsrc2 + drawtext 时间码，音频走 24-bit PCM，
    不改变音频样本与时长。
    """
    from .mediaio import encode_wav

    wav_path = os.path.splitext(out_path)[0] + ".wav"
    encode_wav(channels, wav_path)
    if not with_video:
        return wav_path

    vf = ("testsrc2=size=640x360:rate=24,"
          "drawtext=text='%{pts\\:hms}':x=20:y=20:fontsize=36:"
          "fontcolor=white:box=1:boxcolor=black@0.6")
    cmd = [
        "ffmpeg", "-v", "error", "-y",
        "-f", "lavfi", "-i", vf,
        "-i", wav_path,
        "-map", "0:v:0", "-map", "1:a:0",
        "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
        "-c:a", "pcm_s24le",
        "-shortest", out_path,
    ]
    proc = subprocess.run(cmd, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, check=False)
    if proc.returncode != 0:
        # 无 drawtext 字体等环境下降级为无字幕画面
        cmd_fallback = [
            "ffmpeg", "-v", "error", "-y",
            "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=24",
            "-i", wav_path,
            "-map", "0:v:0", "-map", "1:a:0",
            "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
            "-c:a", "pcm_s24le", "-shortest", out_path,
        ]
        proc = subprocess.run(cmd_fallback, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, check=False)
        if proc.returncode != 0:
            raise MediaError(
                "生成带视频素材失败: "
                + proc.stderr.decode("utf-8", "replace")[:300]
            )
    os.remove(wav_path)
    return out_path


FIXTURE_BUILDERS = {
    "step": lambda: build_step(),
    "spike": lambda: build_spike(),
    "silence": lambda: build_silence(),
    "asymmetric": lambda: build_asymmetric(),
    "tone": lambda: build_tone(),
}


def generate_all(out_dir: str, with_video: bool = True) -> dict:
    """生成整套演示素材，返回 {名称: 文件路径}。"""
    os.makedirs(out_dir, exist_ok=True)
    paths = {}
    for name, builder in FIXTURE_BUILDERS.items():
        ext = ".mov" if with_video else ".wav"
        out_path = os.path.join(out_dir, f"fixture_{name}{ext}")
        write_media(builder(), out_path, with_video=with_video)
        paths[name] = out_path
    return paths
