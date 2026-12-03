"""生成可复现的脉冲试听样例。

布局（写入一个全新目录，绝不覆盖已有文件）：

- pulses_left.wav      仅左声道在采样 100 处有一个单位脉冲
- pulses_right.wav     仅右声道在采样 200 处有一个单位脉冲
- pulses_both.wav      左右声道在采样 100 处同时有单位脉冲
                       （两路同时输入；右路另在采样 300 有一个，便于辨认）
- ir_ll.wav / ir_lr.wav / ir_rl.wav / ir_rr.wav
                       四条短单声道响应，各自带不同的符号、幅度与小延迟，
                       其中交叉路由 L->R 的首项与直达 R->R 的首项
                       在同一采样时刻相加
- config.json          四条路由全部启用的示例配置
- config.skip.json     演示跳过一路、延迟与增益的配置

用 pulses_both 渲染后，采样 100 处右声道的值应当等于
ir_rr 与 ir_lr 在该时刻的代数和（符号保留），报告里也能分别查到两路贡献。
"""

from __future__ import annotations

import json
import os
import struct
import wave

from .errors import ARenderError

SAMPLE_RATE = 48000
DURATION_SECONDS = 0.5
IR_LEN = 8

# 四条响应的“形状”：(文件名, 系数序列)。
# 交叉路由 L->R 的首项与直达 R->R 的首项都在各自响应的第 0 个采样，
# 对同时发生的脉冲而言它们落在输出的同一时刻 → 直接相加。
IR_SHAPES = {
    "ir_ll.wav": [0.80, -0.35, 0.20, -0.10, 0.05, -0.02, 0.01, 0.00],
    "ir_lr.wav": [0.30, 0.18, -0.12, 0.08, -0.04, 0.02, 0.00, 0.00],
    "ir_rl.wav": [-0.25, 0.15, 0.10, -0.07, 0.03, 0.00, 0.00, 0.00],
    "ir_rr.wav": [0.70, 0.30, -0.22, 0.12, -0.06, 0.03, -0.01, 0.00],
}

ROUTES = [
    ("L->L", "L", "L", "ir_ll.wav"),
    ("L->R", "L", "R", "ir_lr.wav"),
    ("R->L", "R", "L", "ir_rl.wav"),
    ("R->R", "R", "R", "ir_rr.wav"),
]


def _write_mono(path: str, samples: list[float]) -> None:
    with wave.open(path, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SAMPLE_RATE)
        frames = b"".join(
            struct.pack("<h", max(-32768, min(32767, int(round(v * 32768.0)))))
            for v in samples
        )
        wf.writeframes(frames)


def _write_stereo(path: str, left: list[float], right: list[float]) -> None:
    if len(left) != len(right):
        raise ValueError("左右长度不一致")
    with wave.open(path, "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(SAMPLE_RATE)
        buf = bytearray()
        for l, r in zip(left, right):
            buf += struct.pack(
                "<hh",
                max(-32768, min(32767, int(round(l * 32768.0)))),
                max(-32768, min(32767, int(round(r * 32768.0)))),
            )
        wf.writeframes(bytes(buf))


def _pulse_track(length: int, positions: dict[int, float]) -> list[float]:
    track = [0.0] * length
    for pos, amp in positions.items():
        track[pos] = amp
    return track


def make_samples(target_dir: str, force: bool = False) -> dict[str, str]:
    """在 target_dir 生成全套样例，返回路径表。目录须不存在或为空。"""
    target_dir = os.path.abspath(target_dir)
    if os.path.exists(target_dir):
        if not os.path.isdir(target_dir):
            raise ARenderError(f"{target_dir} 已存在且不是目录")
        existing = set(os.listdir(target_dir))
        if existing and not force:
            raise ARenderError(
                f"目录 {target_dir} 非空，拒绝写入样例（可换空目录或 force=True）"
            )
    else:
        os.makedirs(target_dir)

    n = int(SAMPLE_RATE * DURATION_SECONDS)
    paths: dict[str, str] = {}

    stereo_inputs = {
        "pulses_left.wav": ({100: 0.9}, {}),
        "pulses_right.wav": ({}, {200: 0.9}),
        # 同一时刻左右都有脉冲；右路 300 处再放一个做辨认
        "pulses_both.wav": ({100: 0.9}, {100: 0.9, 300: 0.6}),
    }
    for name, (lpos, rpos) in stereo_inputs.items():
        p = os.path.join(target_dir, name)
        _write_stereo(p, _pulse_track(n, lpos), _pulse_track(n, rpos))
        paths[name] = p

    for name, shape in IR_SHAPES.items():
        if len(shape) != IR_LEN:
            raise RuntimeError("样例响应长度常量不一致")
        p = os.path.join(target_dir, name)
        _write_mono(p, list(shape))
        paths[name] = p

    config = {
        "input": "pulses_both.wav",
        "output": "pulses_both.rendered.wav",
        "block_size": 256,
        "tail_mode": "full",
        "on_clip": "error",
        "routes": [
            {
                "name": name,
                "input_channel": inch,
                "output_channel": outch,
                "response": ir,
                "delay_samples": 0,
                "gain": 1.0,
            }
            for name, inch, outch, ir in ROUTES
        ],
    }
    cfg_path = os.path.join(target_dir, "config.json")
    with open(cfg_path, "w", encoding="utf-8") as fh:
        json.dump(config, fh, ensure_ascii=False, indent=2)
        fh.write("\n")
    paths["config.json"] = cfg_path

    # 演示跳过、延迟与增益（分贝）的第二份配置
    config_skip = {
        "input": "pulses_both.wav",
        "output": "pulses_both.skip.rendered.wav",
        "block_size": 1000,
        "tail_mode": "original",
        "on_clip": "attenuate",
        "routes": [
            {"name": "L->L", "input_channel": "L", "output_channel": "L",
             "response": "ir_ll.wav"},
            {"name": "L->R", "input_channel": "L", "output_channel": "R",
             "response": "ir_lr.wav", "delay_samples": 5, "gain_db": -2.0},
            {"name": "R->L", "enabled": False},
            {"name": "R->R", "input_channel": "R", "output_channel": "R",
             "response": "ir_rr.wav"},
        ],
    }
    skip_path = os.path.join(target_dir, "config.skip.json")
    with open(skip_path, "w", encoding="utf-8") as fh:
        json.dump(config_skip, fh, ensure_ascii=False, indent=2)
        fh.write("\n")
    paths["config.skip.json"] = skip_path
    return paths
