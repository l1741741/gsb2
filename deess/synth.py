"""可重建的合成短录音。

basic 剖面（对应需求第 5 条）：
  1. 全程持续的高频背景声（带限噪声 6.2k–10.8k，低电平）——不应被当成齿声；
  2. 一次短促宽带脉冲（160Hz–13kHz 噪声 burst）——相邻频带一起升高，
     靠相邻频带相对变化应判为“宽带瞬态”而非齿声；
  3. 一次短高频事件（5.6k–8.6k 噪声 burst）叠在低频元音样长音（175Hz）上
     ——真正应处理的疑似齿声，且低频必须保留。

merge 剖面额外提供两个相距很近的高频短斑（应合并为一个候选）和一个远处
孤立短斑（不应被合并），用于核对合并逻辑。

每次生成写出 WAV 与 ground_truth.json；所有随机数来自固定种子，重复运行
逐样本一致（WAV 16-bit 量化除外的写入过程也是确定的）。
"""

from __future__ import annotations

import json
import math
import random
from pathlib import Path

from . import dsp
from .wavio import write_wav

DEFAULT_SR = 44100
DEFAULT_SEED = 48971


def _cosine_envelope(n: int, attack_s: float, release_s: float, sr: int) -> list[float]:
    atk = max(1, int(round(attack_s * sr)))
    rel = max(1, int(round(release_s * sr)))
    atk = min(atk, n)
    rel = min(rel, max(0, n - atk))
    env = [1.0] * n
    for i in range(n):
        if i < atk:
            env[i] = dsp.cosine_ramp(i / atk)
        elif i >= n - rel:
            u = (n - 1 - i) / rel if rel else 0.0
            env[i] = dsp.cosine_ramp(u)
    return env


def _noise_burst(
    n: int,
    seed: int,
    sr: int,
    lo: float,
    hi: float,
    rms_dbfs: float,
    attack_s: float,
    release_s: float,
    sections: int = 1,
) -> list[float]:
    rng = random.Random(seed)
    noise = [rng.uniform(-1.0, 1.0) for _ in range(n)]
    shaped = dsp.bandpass(noise, lo, hi, sr, sections=sections)
    env = _cosine_envelope(n, attack_s, release_s, sr)
    seg = [shaped[i] * env[i] for i in range(n)]
    rms = dsp.rms_range(seg)
    target = 10.0 ** (rms_dbfs / 20.0)
    if rms > 1e-9:
        g = target / rms
        seg = [v * g for v in seg]
    return seg


def _add(mix: list[float], seg: list[float], start: int) -> None:
    for i, v in enumerate(seg):
        idx = start + i
        if 0 <= idx < len(mix):
            mix[idx] += v


def _sine(n: int, sr: int, freq: float, amp: float, attack_s: float, release_s: float) -> list[float]:
    env = _cosine_envelope(n, attack_s, release_s, sr)
    return [
        amp * math.sin(2.0 * math.pi * freq * i / sr) * env[i]
        for i in range(n)
    ]


def generate_basic(sr: int = DEFAULT_SR, duration_s: float = 6.0, seed: int = DEFAULT_SEED):
    n_total = int(round(duration_s * sr))
    mix = [0.0] * n_total
    rng = random.Random(seed)

    # 1) 持续高频背景：全程存在的带限噪声
    bed_lo, bed_hi = 6200.0, 10800.0
    bed_rms_db = -37.0
    bed_noise = [rng.uniform(-1.0, 1.0) for _ in range(n_total)]
    bed = dsp.bandpass(bed_noise, bed_lo, bed_hi, sr, sections=2)
    bed_rms = dsp.rms_range(bed)
    bed_gain = (10.0 ** (bed_rms_db / 20.0)) / max(bed_rms, 1e-9)
    bed = [v * bed_gain for v in bed]
    _add(mix, bed, 0)

    components = [
        {
            "id": "bed",
            "kind": "persistent_hf_bed",
            "start_sample": 0,
            "end_sample": n_total,
            "start_s": 0.0,
            "end_s": duration_s,
            "bands_hz": [bed_lo, bed_hi],
            "rms_dbfs": bed_rms_db,
            "description": "全程持续的高频背景声，慢基线应已包含它，不得判为齿声",
        }
    ]

    # 2) 短宽带脉冲（诱饵）：相邻频带同步升高
    bb_start_s, bb_dur = 1.70, 0.060
    bb_start = int(round(bb_start_s * sr))
    bb_n = int(round(bb_dur * sr))
    broadband = _noise_burst(
        bb_n, seed + 11, sr, 160.0, 13000.0, -15.0,
        attack_s=0.004, release_s=0.018, sections=1,
    )
    _add(mix, broadband, bb_start)
    components.append(
        {
            "id": "broadband",
            "kind": "broadband_transient",
            "start_sample": bb_start,
            "end_sample": bb_start + bb_n,
            "start_s": bb_start / sr,
            "end_s": (bb_start + bb_n) / sr,
            "duration_ms": bb_dur * 1000,
            "bands_hz": [160.0, 13000.0],
            "rms_dbfs": -15.0,
            "seed": seed + 11,
            "description": "短宽带脉冲：目标带与相邻带一起升高，相对变化不突出，应拒绝处理",
        }
    )

    # 3a) 低频长音（元音样），与高频齿声叠在同一时间窗
    low_start_s, low_dur = 3.80, 0.30
    low_start = int(round(low_start_s * sr))
    low_n = int(round(low_dur * sr))
    low_tone = _sine(low_n, sr, 175.0, 0.22, attack_s=0.020, release_s=0.080)
    _add(mix, low_tone, low_start)

    # 3b) 短高频齿声样事件（落在目标带内，不碰上下相邻带核心）
    hf_start_s, hf_dur = 3.86, 0.090
    hf_start = int(round(hf_start_s * sr))
    hf_n = int(round(hf_dur * sr))
    hf_burst = _noise_burst(
        hf_n, seed + 23, sr, 5600.0, 8600.0, -16.0,
        attack_s=0.006, release_s=0.025, sections=2,
    )
    _add(mix, hf_burst, hf_start)
    components.append(
        {
            "id": "hf_low",
            "kind": "short_hf_over_low",
            "start_sample": low_start,
            "end_sample": low_start + low_n,
            "start_s": low_start / sr,
            "end_s": (low_start + low_n) / sr,
            "low": {
                "kind": "voiced_tone",
                "freq_hz": 175.0,
                "start_sample": low_start,
                "end_sample": low_start + low_n,
                "start_s": low_start / sr,
                "end_s": (low_start + low_n) / sr,
                "amplitude": 0.22,
            },
            "hf": {
                "kind": "sibilance_like_burst",
                "start_sample": hf_start,
                "end_sample": hf_start + hf_n,
                "start_s": hf_start / sr,
                "end_s": (hf_start + hf_n) / sr,
                "duration_ms": hf_dur * 1000,
                "bands_hz": [5600.0, 8600.0],
                "rms_dbfs": -16.0,
                "seed": seed + 23,
            },
            "description": "短高频齿声叠 175Hz 低音：应只压高频，低频变化应≈0",
        }
    )

    gt = {
        "schema": "deess-ground-truth/1",
        "profile": "basic",
        "seed": seed,
        "sample_rate": sr,
        "duration_s": duration_s,
        "generator": "deess.synth.generate_basic",
        "components": components,
        "expectations": {
            "processed_candidates": [
                {
                    "match_component": "hf_low.hf",
                    "id": "cand-hf",
                    "center_tol_ms": 90.0,
                    "min_overlap_ratio": 0.4,
                    "min_high_reduction_db": 2.5,
                    "min_high_audio_reduction_db": 1.0,
                    "max_low_change_db": 1.0,
                }
            ],
            "rejected": [
                {"match_component": "bed", "reason_contains": "persistent"},
                {"match_component": "broadband", "reason_contains": "broadband"},
            ],
            "candidate_count": 1,
        },
    }
    return mix, gt


def generate_merge(sr: int = DEFAULT_SR, duration_s: float = 5.0, seed: int = DEFAULT_SEED + 100) -> tuple[list[float], dict]:
    """bed + 两个很近的高频短斑（合并）+ 一个远处孤立短斑（不合并）。"""
    n_total = int(round(duration_s * sr))
    mix = [0.0] * n_total
    rng = random.Random(seed)

    bed_lo, bed_hi = 6200.0, 10800.0
    bed = dsp.bandpass([rng.uniform(-1, 1) for _ in range(n_total)], bed_lo, bed_hi, sr, sections=2)
    bed_rms = dsp.rms_range(bed)
    bed = [v * ((10.0 ** (-37.0 / 20.0)) / max(bed_rms, 1e-9)) for v in bed]
    _add(mix, bed, 0)

    def blip(cid: str, t0: float, dur: float, seed_off: int) -> dict:
        st = int(round(t0 * sr))
        nn = int(round(dur * sr))
        seg = _noise_burst(nn, seed + seed_off, sr, 5600.0, 8600.0, -16.0,
                           attack_s=0.004, release_s=0.012, sections=2)
        _add(mix, seg, st)
        return {
            "id": cid, "kind": "hf_blip",
            "start_sample": st, "end_sample": st + nn,
            "start_s": st / sr, "end_s": (st + nn) / sr,
            "duration_ms": dur * 1000, "bands_hz": [5600.0, 8600.0],
        }

    b1 = blip("pair-1", 2.000, 0.045, 1)
    b2 = blip("pair-2", 2.100, 0.045, 2)  # 与 b1 物理间隔 55ms
    b3 = blip("isolated", 3.550, 0.060, 3)

    # 一对下面垫的低频长音
    low_st = int(round(1.97 * sr))
    low = _sine(int(round(0.26 * sr)), sr, 175.0, 0.20, 0.02, 0.07)
    _add(mix, low, low_st)

    components = [
        {"id": "bed", "kind": "persistent_hf_bed", "start_sample": 0, "end_sample": n_total,
         "bands_hz": [6200.0, 10800.0], "rms_dbfs": -37.0},
        {"id": "pair", "kind": "close_hf_pair", "start_sample": b1["start_sample"],
         "end_sample": b2["end_sample"], "blips": [b1, b2]},
        {"id": "isolated", "kind": "hf_blip", **b3},
    ]
    gt = {
        "schema": "deess-ground-truth/1",
        "profile": "merge",
        "seed": seed,
        "sample_rate": sr,
        "duration_s": duration_s,
        "generator": "deess.synth.generate_merge",
        "components": components,
        "expectations": {
            "candidate_count": 2,
            "processed_candidates": [
                {
                    "match_component": "pair",
                    "id": "cand-pair",
                    "center_tol_ms": 120.0,
                    "min_overlap_ratio": 0.5,
                    "merged_count": 2,
                    "min_high_reduction_db": 2.0,
                    "min_high_audio_reduction_db": 0.8,
                    "max_low_change_db": 1.0,
                },
                {
                    "match_component": "isolated",
                    "id": "cand-isolated",
                    "center_tol_ms": 90.0,
                    "min_overlap_ratio": 0.4,
                    "min_high_reduction_db": 2.0,
                },
            ],
            "rejected": [{"match_component": "bed", "reason_contains": "persistent"}],
        },
    }
    return mix, gt


def render(outdir: str | Path, profile: str = "basic", seed: int = DEFAULT_SEED,
           sr: int = DEFAULT_SR, name: str | None = None) -> tuple[Path, Path, dict]:
    outdir = Path(outdir)
    outdir.mkdir(parents=True, exist_ok=True)
    if profile == "basic":
        mix, gt = generate_basic(sr=sr, seed=seed)
        name = name or "synthetic_basic"
    elif profile == "merge":
        mix, gt = generate_merge(sr=sr, seed=seed)
        name = name or "synthetic_merge"
    else:
        raise ValueError(f"unknown profile: {profile}")

    # 统一把峰值放到 0.92，保证 16-bit 写入不削波；记录该增益便于复现核对
    peak = max((abs(v) for v in mix), default=0.0)
    mix_gain = 0.92 / peak if peak > 0.92 else 1.0
    if mix_gain != 1.0:
        mix = [v * mix_gain for v in mix]
    gt["mix_peak_before_gain"] = peak
    gt["mix_gain"] = mix_gain

    wav_path = outdir / f"{name}.wav"
    gt_path = outdir / "ground_truth.json"
    write_wav(wav_path, mix, sr)
    gt["input"] = wav_path.name
    gt_path.write_text(json.dumps(gt, ensure_ascii=False, indent=2), encoding="utf-8")
    return wav_path, gt_path, gt
