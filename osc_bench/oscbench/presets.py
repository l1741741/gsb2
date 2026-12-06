"""三枚可直接生成的内置输入。

1. ``fixed-high``   固定高音锯齿（8 kHz @44.1k）：稳定段频谱可核对
                     真谐波 8k/16k 与折叠回 3.9k/4.1k 等位置的非预期分量。
2. ``sweep-boundary`` 48k 上扫 220→12.5k，中途在 8k 保持（第 3 谐波
                     恰在 Nyquist 边界），并穿过 h=2..10 的保留边界。
3. ``duty-square``  440Hz 方波，脉宽 0.5 保持段（可核对只剩奇次谐波），
                     随后扫到 0.02、跨过中点、再到 0.995 近两端。
"""

from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any

SCHEMA = "oscbench-control/1"

PRESETS: list[dict[str, Any]] = [
    {
        "id": "fixed-high",
        "filename": "01_fixed_high_saw.json",
        "title": "固定高音锯齿（8 kHz / 44.1 kHz）",
        "about": (
            "2 秒恒定 8000 Hz 锯齿。带内真谐波只有 8000、16000 Hz；"
            "更高次谐波（如 h=5→折叠 4100 Hz、h=6→3900 Hz）在普通波形里"
            "以明显幅度落回可听范围，BLEP 路应只保留真谐波。"
        ),
        "data": {
            "schema": SCHEMA,
            "name": "fixed-high-saw-8k",
            "description": "固定高音锯齿：8000 Hz，44.1 kHz，2 秒，用于核对折叠回带内的谐波",
            "sample_rate": 44100,
            "duration_samples": 88200,
            "initial_phase_cycles": 0.0,
            "waveform": "saw",
            "controls": {
                "frequency": [
                    {"t": 0, "v": 8000.0, "shape": "hold"},
                    {"t": 88200, "v": 8000.0},
                ],
                "amplitude": [
                    {"t": 0, "v": 0.0, "shape": "linear"},
                    {"t": 2205, "v": 0.8, "shape": "hold"},
                    {"t": 85995, "v": 0.8, "shape": "linear"},
                    {"t": 88200, "v": 0.0},
                ],
            },
            "analysis": {"window_samples": 32768, "center_sample": 44100},
        },
    },
    {
        "id": "sweep-boundary",
        "filename": "02_up_sweep_boundary.json",
        "title": "穿过谐波保留边界的上扫锯齿（220→12500 Hz / 48 kHz）",
        "about": (
            "4 秒上扫，0–2s 从 220 线性升到 8000，在 8000 保持 0.3s"
            "（此时第 3 谐波恰在 Nyquist=24000），再升到 12500（穿过 "
            "f_b(h=2)=12000 边界）。报告给出每个边界的绝对采样位置。"
        ),
        "data": {
            "schema": SCHEMA,
            "name": "up-sweep-boundary",
            "description": "上扫跨过谐波可保留频率边界：220Hz→8000Hz 保持→12500Hz",
            "sample_rate": 48000,
            "duration_samples": 192000,
            "initial_phase_cycles": 0.0,
            "waveform": "saw",
            "controls": {
                "frequency": [
                    {"t": 0, "v": 220.0, "shape": "linear"},
                    {"t": 96000, "v": 8000.0, "shape": "hold"},
                    {"t": 110400, "v": 8000.0, "shape": "linear"},
                    {"t": 192000, "v": 12500.0},
                ],
                "amplitude": [
                    {"t": 0, "v": 0.0, "shape": "linear"},
                    {"t": 1200, "v": 0.85, "shape": "hold"},
                    {"t": 189600, "v": 0.85, "shape": "linear"},
                    {"t": 192000, "v": 0.0},
                ],
            },
            "analysis": {
                "window_samples": 8192,
                "center_sample": 103200,
                "alias_comparison": False,
                "snapshot_note": (
                    "该窗口位于 8000Hz 保持段，而 8000=48000/6 与采样率整比，"
                    "高次谐波的折叠位置与 8k/16k 真谐波同 bin，单音衰减对照会退化；"
                    "扫频全程的异常位置以 preset.svg / peak_tracks.csv / 第 3 节边界表为准，"
                    "定量折叠衰减对照见 01 固定高音预设（44.1kHz 非整比）。"
                ),
            },
        },
    },
    {
        "id": "duty-square",
        "filename": "03_variable_duty_square.json",
        "title": "变脉宽方波（440 Hz / 48 kHz，duty 0.5→0.02→0.98→0.995）",
        "about": (
            "3 秒 440Hz 方波。前 0.5s 脉宽 0.5（频谱应只有奇次谐波）；"
            "随后脉宽降到 0.02 并保持，再扫过 0.5 到 0.98、收于 0.995，"
            "覆盖两端近界有效设置。超范围 duty（如 1.05/-0.01）由校验拒绝。"
        ),
        "data": {
            "schema": SCHEMA,
            "name": "variable-duty-square",
            "description": "变化脉宽方波：0.5 保持段 + 近低端 0.02 + 扫过中点 + 近高端 0.995",
            "sample_rate": 48000,
            "duration_samples": 144000,
            "initial_phase_cycles": 0.0,
            "waveform": "square",
            "controls": {
                "frequency": [
                    {"t": 0, "v": 440.0, "shape": "hold"},
                    {"t": 144000, "v": 440.0},
                ],
                "amplitude": [
                    {"t": 0, "v": 0.0, "shape": "linear"},
                    {"t": 1200, "v": 0.8, "shape": "hold"},
                    {"t": 142500, "v": 0.8, "shape": "linear"},
                    {"t": 144000, "v": 0.0},
                ],
                "duty": [
                    {"t": 0, "v": 0.5, "shape": "hold"},
                    {"t": 24000, "v": 0.5, "shape": "linear"},
                    {"t": 72000, "v": 0.02, "shape": "hold"},
                    {"t": 84000, "v": 0.02, "shape": "linear"},
                    {"t": 120000, "v": 0.98, "shape": "hold"},
                    {"t": 132000, "v": 0.98, "shape": "linear"},
                    {"t": 144000, "v": 0.995},
                ],
            },
            "analysis": {"window_samples": 16384, "center_sample": 12000},
        },
    },
]

PRESET_BY_ID: dict[str, dict[str, Any]] = {p["id"]: p for p in PRESETS}


def preset_dict(preset_id: str) -> dict[str, Any]:
    if preset_id not in PRESET_BY_ID:
        raise KeyError(f"未知内置输入 {preset_id!r}，可选：{[p['id'] for p in PRESETS]}")
    return copy.deepcopy(PRESET_BY_ID[preset_id]["data"])


def write_inputs(directory: str | Path) -> list[Path]:
    d = Path(directory)
    d.mkdir(parents=True, exist_ok=True)
    written = []
    for p in PRESETS:
        path = d / p["filename"]
        path.write_text(
            json.dumps(p["data"], ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
        written.append(path)
    return written
