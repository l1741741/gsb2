"""确定性合成三种“鼓组小样”及其参考与真值。

三种节奏（对应题面要求的对照小样）:
  takeA_ghost_44k   44.1k：规整军鼓 + 大量鼓手轻击(ghost) + 中等踩镲
  takeB_closepair_48k 48k：多组相隔 62~105ms 的强弱两击（前击尾音未散）
  takeC_loudhat_44k 44.1k：踩镲整体比军鼓响，含接近/硬削波的强镲点

参考（与小样同一套音色合成参数、同一会话风格）:
  refs/snare_ref_<rate>_a/b/c.wav  几枚正军鼓短参考（不同力度/微调）
  refs/hat_ref_<rate>.wav           明确“不该报”的踩镲负参考

同时写出 <take>.truth.csv（全部事件的采样号真值）与 SAMPLE_MANIFEST.json。
"""
from __future__ import annotations

import csv
import json
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

from .wavfile import float_to_int16, write_wav

# 音色内部成分增益较大，统一在 Voice 末端标定到合适的混音电平。
# 军鼓保留扎实腔体但不过响；镲在 C 小样中要明显响于军鼓，强镲点轻度削波。
SNARE_OUT_GAIN = 0.30
HAT_OUT_GAIN = 2.00

# ---------------------------------------------------------------- 合成原语


def _one_pole_lp(x: np.ndarray, cutoff: float, sr: int) -> np.ndarray:
    """一阶低通（指数核卷积实现，向量化），y[n] = a*x[n] + (1-a)*y[n-1]。"""
    a = 1.0 - np.exp(-2.0 * np.pi * max(cutoff, 1.0) / sr)
    k_len = max(1, int(np.ceil(-np.log(1e-6) / max(a, 1e-9))))
    k = np.arange(k_len)
    kernel = a * (1.0 - a) ** k
    return np.convolve(x, kernel)[: x.shape[0]]


def _highpass(x: np.ndarray, cutoff: float, sr: int, order: int = 1) -> np.ndarray:
    y = x
    for _ in range(max(1, order)):
        y = y - _one_pole_lp(y, cutoff, sr)
    return y


def _exp_decay(n: int, tau: float, sr: int) -> np.ndarray:
    t = np.arange(n, dtype=np.float64) / sr
    return np.exp(-t / max(tau, 1e-6))


def snare_voice(sr: int, velocity: float = 1.0, rng: np.random.Generator | None = None,
                ) -> np.ndarray:
    """近距军鼓：高频噪声(响弦) + 低中频腔体模态 + 棒击瞬态。"""
    rng = rng or np.random.default_rng(0)
    dur = 0.55
    n = int(dur * sr)
    t = np.arange(n) / sr
    attack = np.minimum(1.0, t / 0.002)

    # 响弦/鼓皮噪声：高通后再轻微限制超高（噪声让位给腔体，避免音色过亮）
    noise = rng.standard_normal(n)
    hp_cut = 1700.0 * rng.uniform(0.95, 1.05)
    noise_hp = _highpass(noise, hp_cut, sr)
    noise_lp = _one_pole_lp(noise_hp, 8500.0, sr)
    tau_n = 0.070 + 0.04 * float(velocity)
    noise_part = noise_lp * _exp_decay(n, tau_n, sr) * attack * (0.55 * velocity)

    # 腔体 tonal 成分（约 185Hz 基频 + 326Hz 模态）——军鼓区别于镲的关键
    f1 = 185.0 * rng.uniform(0.97, 1.03)
    f2 = 326.0 * rng.uniform(0.97, 1.03)
    ph = rng.uniform(0.0, 2.0 * np.pi)
    body = (
        0.95 * np.sin(2 * np.pi * f1 * t + ph) * _exp_decay(n, 0.20 + 0.05 * velocity, sr)
        + 0.38 * np.sin(2 * np.pi * f2 * t + ph * 1.7) * _exp_decay(n, 0.11, sr)
    ) * attack * (0.90 * velocity)

    # 鼓棒敲击的高频“嗒”瞬态（带限，避免宽带能量淹没音色）
    click_n = int(0.02 * sr)
    click_noise = _highpass(rng.standard_normal(click_n), 2600.0, sr, order=2)
    click_noise = _one_pole_lp(click_noise, 6000.0, sr)
    ct = np.arange(click_n) / sr
    click = np.zeros(n)
    click[:click_n] = click_noise * np.exp(-ct / 0.005) * (0.16 * velocity)

    return (noise_part + body + click) * SNARE_OUT_GAIN


def hat_voice(sr: int, velocity: float = 1.0, rng: np.random.Generator | None = None,
              open_hat: bool = False) -> np.ndarray:
    """踩镲：非谐和金属分音 + 7kHz 以上噪声，几乎没有低中频能量。"""
    rng = rng or np.random.default_rng(0)
    dur = 0.40 if open_hat else 0.26
    n = int(dur * sr)
    t = np.arange(n) / sr
    attack = np.minimum(1.0, t / 0.0012)

    metal = np.zeros(n)
    partials = (6300.0, 7620.0, 8950.0, 10450.0, 12600.0)
    tau_m = 0.20 if open_hat else 0.050
    for f0 in partials:
        f = f0 * rng.uniform(0.985, 1.015)
        ph = rng.uniform(0.0, 2.0 * np.pi)
        metal += (0.10 * np.sin(2 * np.pi * f * t + ph)
                  * _exp_decay(n, tau_m * rng.uniform(0.8, 1.2), sr))
    metal *= attack * (0.9 * velocity)

    hiss = rng.standard_normal(n)
    # 二阶高通，保证 4kHz 以下几乎没有能量（与军鼓腔体形成对比）
    hiss_hp = _highpass(hiss, 7000.0, sr, order=2)
    tau_h = 0.10 if open_hat else 0.034
    hiss_part = hiss_hp * _exp_decay(n, tau_h, sr) * attack * (0.50 * velocity)

    return (metal + hiss_part) * HAT_OUT_GAIN


# ---------------------------------------------------------------- 节奏编排


@dataclass
class Event:
    t: float
    kind: str          # snare_strong / snare_weak / hat
    velocity: float
    note: str = ""


@dataclass
class TakeSpec:
    stem: str
    sr: int
    duration: float
    seed: int
    events: list[Event] = field(default_factory=list)
    # 演示检测参数（demo / README 对照用）
    start: float = 0.0
    end: float | None = None
    threshold: float = 0.50
    min_gap: float = 0.05
    compare_low: float = 0.40
    compare_high: float = 0.62
    neg_ref: bool = True


def _take_a() -> TakeSpec:
    ev: list[Event] = []
    for i, t in enumerate([0.80, 2.00, 3.20, 4.40, 5.60, 6.80, 8.00, 9.20, 10.40]):
        ev.append(Event(t, "snare_strong", 0.95, f"backbeat-{i+1}"))
    for i, t in enumerate([1.40, 2.60, 3.80, 5.00, 6.20, 7.40, 8.60, 9.80, 11.00]):
        ev.append(Event(t, "snare_weak", 0.22, f"ghost-{i+1}"))
    for k in range(19):  # 0.30 .. 11.10，步长 0.60
        ev.append(Event(0.30 + 0.60 * k, "hat", 0.34 if k % 2 == 0 else 0.26,
                        f"hat-grid-{k+1}"))
    ev.sort(key=lambda e: e.t)
    return TakeSpec("takeA_ghost_44k", 44100, 12.0, seed=101, events=ev,
                    start=0.40, end=11.50, threshold=0.58, min_gap=0.12,
                    compare_low=0.45, compare_high=0.70)


def _take_b() -> TakeSpec:
    ev: list[Event] = []
    strong = [1.20, 2.40, 3.60, 4.80, 6.00, 7.20, 8.20, 9.40]
    # 每组强击后紧跟一个很轻的弱击，间隔 80~120ms（前击尾音仍在，但起音可分）
    pairs = {1.20: (1.300, 0.32), 3.60: (3.715, 0.38),
             6.00: (6.120, 0.28), 8.20: (8.280, 0.34)}
    for i, t in enumerate(strong):
        ev.append(Event(t, "snare_strong", 0.95 if i % 2 == 0 else 0.85,
                        f"pair-strong-{i+1}"))
        if t in pairs:
            wt, wv = pairs[t]
            ev.append(Event(wt, "snare_weak", wv, "close-pair-weak"))
    ev.append(Event(5.40, "snare_weak", 0.20, "isolated-ghost"))
    # 切分踩镲：刻意避开所有军鼓/弱击至少 0.25s，保证镲音色干净可被负参考拒绝；
    # 本轨的核心考点是上面的近距强弱两击。
    b_hat_times = [0.55, 0.95, 1.75, 2.05, 2.85, 3.25, 4.15, 4.55,
                   5.05, 5.75, 6.55, 6.85, 7.65, 8.75, 9.05, 9.85]
    for k, t in enumerate(b_hat_times):
        ev.append(Event(t, "hat", 0.24 if k % 2 == 0 else 0.18,
                        f"hat-syncop-{k+1}"))
    ev.sort(key=lambda e: e.t)
    return TakeSpec("takeB_closepair_48k", 48000, 10.5, seed=202, events=ev,
                    start=0.80, end=10.20, threshold=0.60, min_gap=0.05,
                    compare_low=0.42, compare_high=0.70)


def _take_c() -> TakeSpec:
    ev: list[Event] = []
    # 军鼓力度刻意中等，整体响度低于镲
    for i, t in enumerate([1.00, 2.20, 3.40, 4.60, 5.80, 7.00, 8.20, 9.40, 10.60]):
        ev.append(Event(t, "snare_strong", 0.55, f"snare-{i+1}"))
    for t in (2.80, 6.40, 8.80):
        ev.append(Event(t, "snare_weak", 0.20, "ghost"))
    # 密集踩镲网格，力度大
    vel_pattern = (0.72, 0.55, 0.85, 0.60)
    for k in range(56):  # 0.25 .. 11.25，步长 0.20
        ev.append(Event(0.25 + 0.20 * k, "hat", vel_pattern[k % 4],
                        f"hat-16th-{k+1}"))
    # 三枚更响的强镲，其中力度超过 1 -> 写 WAV 时硬削波，触发复核标签
    for i, t in enumerate((2.55, 5.15, 10.15)):
        ev.append(Event(t, "hat", 1.25, f"loud-crash-clip-{i+1}"))
    ev.sort(key=lambda e: e.t)
    return TakeSpec("takeC_loudhat_44k", 44100, 11.5, seed=303, events=ev,
                    start=0.60, end=11.0, threshold=0.55, min_gap=0.08,
                    compare_low=0.45, compare_high=0.62)


TAKE_SPECS: list[TakeSpec] = [_take_a(), _take_b(), _take_c()]


# ---------------------------------------------------------------- 渲染

def render_take(spec: TakeSpec, bed_level: float = 0.004,
                 ) -> tuple[np.ndarray, list[dict]]:
    """按编排渲染整条混音，返回 float 混音与真值记录（采样号基于本轨）。"""
    rng = np.random.default_rng(spec.seed)
    n = int(round(spec.duration * spec.sr))
    mix = np.zeros(n, dtype=np.float64)
    truth: list[dict] = []
    for ev in spec.events:
        if ev.kind.startswith("snare"):
            voice = snare_voice(spec.sr, ev.velocity, rng)
        else:
            voice = hat_voice(spec.sr, ev.velocity, rng)
        pos = int(round(ev.t * spec.sr))
        end = min(n, pos + voice.shape[0])
        if end > pos:
            mix[pos:end] += voice[: end - pos]
        truth.append({
            "event_id": f"{spec.stem}-{len(truth)+1:03d}",
            "kind": ev.kind,
            "time_s": round(ev.t, 6),
            "sample": pos,
            "velocity": ev.velocity,
            "note": ev.note,
        })
    # 极弱的房间底噪，避免绝对数字静音，也让“尾音+底噪”更像真实录音
    mix += rng.standard_normal(n) * bed_level
    truth.sort(key=lambda r: r["sample"])
    for i, row in enumerate(truth, 1):
        row["event_id"] = f"{spec.stem}-{i:03d}"
    return mix, truth


def render_reference_set(refs_dir: Path) -> dict[str, list[str]]:
    """生成每个采样率的正军鼓参考（3 枚）与负踩镲参考（1 枚）。"""
    refs_dir.mkdir(parents=True, exist_ok=True)
    written: dict[str, list[str]] = {"positive": [], "negative": []}
    lead = 0.03  # 参考开头留 30ms 静音，起音位置由工具自行检测
    for sr, seed_base in ((44100, 4100), (48000, 5100)):
        variants = [
            ("a", 0.92, seed_base + 1, False),
            ("b", 0.60, seed_base + 2, False),
            ("c", 0.80, seed_base + 3, False),
        ]
        for tag, vel, seed, _ in variants:
            rng = np.random.default_rng(seed)
            voice = snare_voice(sr, vel, rng)
            buf = np.concatenate([np.zeros(int(lead * sr)), voice])
            path = refs_dir / f"snare_ref_{sr}_{tag}.wav"
            write_wav(path, float_to_int16(buf), sr)
            written["positive"].append(str(path.relative_to(refs_dir.parent)))
        rng = np.random.default_rng(seed_base + 9)
        hat = hat_voice(sr, 0.80, rng)
        buf = np.concatenate([np.zeros(int(lead * sr)), hat])
        path = refs_dir / f"hat_ref_{sr}.wav"
        write_wav(path, float_to_int16(buf), sr)
        written["negative"].append(str(path.relative_to(refs_dir.parent)))
    return written


def _write_truth_csv(path: Path, truth: list[dict]) -> None:
    with path.open("w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=["event_id", "kind", "time_s",
                                          "sample", "velocity", "note"])
        w.writeheader()
        w.writerows(truth)


def generate_samples(out_dir: str | Path) -> dict:
    """生成全部小样、真值、参考与清单，返回 manifest 字典。"""
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    refs_rel = render_reference_set(out / "refs")

    manifest: dict = {"tool": "snaremark.synthesize", "takes": [],
                      "references": refs_rel,
                      "note": "三种节奏小样；truth CSV 为合成事件真值"}
    for spec in TAKE_SPECS:
        mix, truth = render_take(spec)
        wav_path = out / f"{spec.stem}.wav"
        write_wav(wav_path, float_to_int16(mix), spec.sr)
        truth_path = out / f"{spec.stem}.truth.csv"
        _write_truth_csv(truth_path, truth)
        peaks = np.max(np.abs(mix))
        hard = int(np.count_nonzero(float_to_int16(mix) >= 32767)
                   + np.count_nonzero(float_to_int16(mix) <= -32768))
        manifest["takes"].append({
            "stem": spec.stem,
            "wav": str(wav_path.relative_to(out)),
            "truth_csv": str(truth_path.relative_to(out)),
            "sample_rate": spec.sr,
            "duration_s": spec.duration,
            "peak_float": float(peaks),
            "hard_clipped_samples": hard,
            "n_events": len(truth),
            "suggested": {
                "start_s": spec.start, "end_s": spec.end,
                "threshold": spec.threshold, "min_gap_s": spec.min_gap,
                "compare_low": spec.compare_low, "compare_high": spec.compare_high,
                "positive_refs": [f"refs/snare_ref_{spec.sr}_{t}.wav"
                                  for t in ("a", "b", "c")],
                "negative_ref": f"refs/hat_ref_{spec.sr}.wav",
            },
        })
    (out / "SAMPLE_MANIFEST.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    return manifest
