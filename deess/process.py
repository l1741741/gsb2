"""处理：候选衰减规划 -> 余弦启动/释放包络 -> 零相位目标带提取 -> 减去被压成分。

信号关系（B 为目标齿声带 [sib_lo, sib_hi] 的零相位带通分量，
g(t)=10^(-red_db/20) 为逐样本增益包络）：
    diff = (1 - g(t)) * B      差值信号，即“到底压掉了什么”
    y    = x - diff            处理后信号
red 全为 0 时 y 与 x 逐样本相等；处理只作用于目标带附近，
同一窗口里的低频有声部分不在 B 中，因而原样保留。
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any

from . import dsp
from .config import Config
from .detect import Detection, analyze, merge_candidates


@dataclass
class ClipSpec:
    clip_id: str
    label: str
    start_sample: int
    end_sample: int
    source: str          # 原始命令行描述
    related_cid: str | None = None


def plan_candidates(merged: list[dict[str, Any]], cfg: Config) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """把检测评分映射为衰减深度，并在达到最大允许衰减时产生封顶告警。"""
    planned: list[dict[str, Any]] = []
    warnings: list[dict[str, Any]] = []
    margin = max(1e-6, cfg.strong_margin_db)
    for m in merged:
        # 刚过阈值给 min_strength 的底量，达到 threshold+margin 拿满名义衰减
        ratio = dsp.clamp((m["peak_score_db"] - cfg.sensitivity_db) / margin, 0.0, 1.0)
        strength = dsp.clamp(
            cfg.min_strength + (1.0 - cfg.min_strength) * ratio,
            cfg.min_strength, 1.0,
        )
        wanted_db = cfg.reduction_db * strength
        at_cap = wanted_db > cfg.max_reduction_db + 1e-9
        applied_peak_db = min(wanted_db, cfg.max_reduction_db)
        c = dict(m)
        c.update(
            strength=round(strength, 4),
            wanted_reduction_db=round(wanted_db, 3),
            applied_peak_reduction_db=round(applied_peak_db, 3),
            max_reduction_db=cfg.max_reduction_db,
            at_cap=at_cap,
        )
        planned.append(c)
        if at_cap:
            warnings.append(
                {
                    "code": "max_reduction_reached",
                    "level": "warning",
                    "cid": m["cid"],
                    "message": (
                        f"候选 {m['cid']} 按灵敏度本应衰减 {wanted_db:.1f}dB，"
                        f"已达到最大允许衰减 {cfg.max_reduction_db:.1f}dB 上限；"
                        f"实际峰点衰减被钳到 {applied_peak_db:.1f}dB。"
                        f"请试听确认该段是否仍偏重，或调大 --max-reduction-db。"
                    ),
                    "wanted_db": round(wanted_db, 3),
                    "allowed_db": cfg.max_reduction_db,
                    "applied_db": round(applied_peak_db, 3),
                }
            )
    return planned, warnings


def build_reduction_curve(
    n: int, planned: list[dict[str, Any]], sr: int, cfg: Config
) -> list[float]:
    """生成每样本的衰减量曲线 red_db[k]（dB，>=0），含启动/保持/释放余弦包络。"""
    red = [0.0] * n
    a_full = int(round(cfg.attack_ms / 1000.0 * sr))
    r_full = int(round(cfg.release_ms / 1000.0 * sr))
    for c in planned:
        s = max(0, int(c["start_sample"]))
        e = min(n, int(c["end_sample"]))
        dur = e - s
        if dur <= 0:
            continue
        depth = float(c["applied_peak_reduction_db"])
        # 段太短时按比例压缩启动/释放，保证包络形状完整且端点为 0
        a = min(a_full, max(1, dur // 3))
        r = min(r_full, max(1, dur - a))
        r = min(r, dur - a)
        for k in range(s, e):
            u = k - s
            if u < a:
                shape = dsp.cosine_ramp(u / a)          # 0 -> 1
            elif u >= dur - r:
                shape = dsp.cosine_ramp((dur - 1 - u) / r)  # 1 -> 0
            else:
                shape = 1.0
            val = depth * shape
            if val > red[k]:
                red[k] = val
        c["_attack_samples"] = a
        c["_release_samples"] = r
    return red


def target_band_component(x: list[float], sr: int, cfg: Config) -> list[float]:
    """取出目标齿声带的零相位、平坦通带带通分量 B（与原信号时间对齐）。"""
    f1, f2 = cfg.bands(sr)["sib"]
    return dsp.zero_phase_bandpass(x, f1, f2, sr, order=4)


def apply_reduction(
    x: list[float], sr: int, cfg: Config, red_db: list[float],
    branches: dict[str, list[float]] | None = None,
) -> tuple[list[float], list[float]]:
    """对目标带分量 B 施加时变增益 g(t)=10^(-red/20)，从原声中减去被压掉的部分。

        diff = (1 - g(t)) * B      即“到底压掉了什么”
        y    = x - diff = x - (1-g)B

    red 全为 0 时 k=0、diff=0、y 与 x 逐样本相等；处理只改动目标带附近成分，
    低频有声部分不在 B 中，因此原样保留。返回 (processed, diff=orig-processed)。
    """
    if branches is None or "B" not in branches:
        B = target_band_component(x, sr, cfg)
        branches = {"B": B}
    else:
        B = branches["B"]
    n = len(x)
    y = [0.0] * n
    diff = [0.0] * n
    for i in range(n):
        g = 10.0 ** (-red_db[i] / 20.0)
        removed = (1.0 - g) * B[i]
        diff[i] = removed
        y[i] = x[i] - removed
    return y, diff


def _stft_band_power(x: list[float], sr: int, lo: float, hi: float,
                     n_fft: int, hop: int) -> tuple[list[int], list[float]]:
    """返回 STFT 各帧该频带的平均频点功率（线性，未归一化 FFT 尺度）。"""
    centers, band_db, _ = dsp.stft_band_db(
        x, sr, {"b": (lo, hi)}, n_fft=n_fft, hop=hop
    )
    return centers, [10.0 ** (v / 10.0) for v in band_db["b"]]


def measure_band_changes(
    x: list[float], y: list[float], sr: int,
    ranges: list[tuple[int, int]], cfg: Config,
    branches: dict[str, list[float]] | None = None,
    red_db: list[float] | None = None,
) -> dict[int, dict[str, float]]:
    """每个区间的低频/高频变化量（dB，负值=被压低）。

    - 低频：对实际原声/处理后音频做 [low_lo, low_hi] 频带滤波后比 RMS，
      回答“叠在同窗口的低频有声部分有没有被动到”；若该窗口低频能量极低
      （本就没有低频有声部分），标记 low_band_active=False，变化量记 0；
    - 高频（处理器账）：分频目标支 B 与施加增益 g(t) 后的 g*B 的能量比，
      含启动/释放包络的能量加权，是“实际减了多少”的精确值；
    - 高频（成品音频交叉验证）：对 x/y 做 STFT 目标带功率比，
      确认最终音频里的高频确实变少。
    """
    bands = cfg.bands(sr)
    lo_lo, lo_hi = bands["low"]
    sib_lo, sib_hi = bands["sib"]
    low_x = dsp.bandpass(x, lo_lo, lo_hi, sr, sections=2)
    low_y = dsp.bandpass(y, lo_lo, lo_hi, sr, sections=2)

    hop = max(1, int(round(cfg.hop_ms / 1000.0 * sr)))
    ctr_x, pw_sib_x = _stft_band_power(x, sr, sib_lo, sib_hi, cfg.fft_size, hop)
    _ctr_y, pw_sib_y = _stft_band_power(y, sr, sib_lo, sib_hi, cfg.fft_size, hop)

    LOW_ACTIVE_RMS = 0.01  # 低频带 RMS 高于 -40dBFS 才认为窗口内有低频有声部分

    B = branches["B"] if branches is not None else None
    out: dict[int, dict[str, float]] = {}
    for idx, (a, b) in enumerate(ranges):
        lx = dsp.rms_range(low_x, a, b)
        ly = dsp.rms_range(low_y, a, b)
        low_raw_change = (20.0 * math.log10(ly / lx) if lx > 1e-12 and ly > 1e-12 else 0.0)
        low_active = lx >= LOW_ACTIVE_RMS

        sel = [k for k, c in enumerate(ctr_x) if a <= c <= b]
        px = sum(pw_sib_x[k] for k in sel) / max(1, len(sel))
        py = sum(pw_sib_y[k] for k in sel) / max(1, len(sel))
        high_audio_change = (10.0 * math.log10(py / px) if px > 1e-12 and py > 1e-12 else 0.0)

        rec: dict[str, float] = {
            "low_rms_orig": lx,
            "low_rms_processed": ly,
            "low_band_active": 1.0 if low_active else 0.0,
            "low_change_db_raw": low_raw_change,
            "low_change_db": low_raw_change if low_active else 0.0,
            "high_audio_change_db": high_audio_change,
        }
        if B is not None and red_db is not None:
            s0 = 0.0
            s1 = 0.0
            cnt = 0
            for i in range(max(0, a), min(len(B), b)):
                bi = B[i]
                g = 10.0 ** (-red_db[i] / 20.0)
                s0 += bi * bi
                gb = g * bi
                s1 += gb * gb
                cnt += 1
            rms_b = math.sqrt(s0 / max(1, cnt))
            rms_bg = math.sqrt(s1 / max(1, cnt))
            rec["high_branch_rms_orig"] = rms_b
            rec["high_branch_rms_processed"] = rms_bg
            rec["high_change_db"] = (
                20.0 * math.log10(rms_bg / rms_b) if rms_b > 1e-12 and rms_bg > 1e-12 else 0.0
            )
        else:
            rec["high_change_db"] = high_audio_change
        out[idx] = rec
    return out


def parse_clip_specs(
    specs: list[str],
    planned: list[dict[str, Any]],
    sr: int,
    n: int,
    cfg: Config,
) -> list[ClipSpec]:
    """解析 --clip 参数。

    支持：
      "1.55-2.15"      秒区间（也可用 "1.55:2.15"）
      "cand:C01"       某个候选边界（自动加 clip_pad_ms 余量）
      "cand:auto"      所有候选（未显式给 --clip 时的默认行为由调用方处理）
    """
    clips: list[ClipSpec] = []
    pad = int(round(cfg.clip_pad_ms / 1000.0 * sr))
    by_cid = {c["cid"]: c for c in planned}

    def add(a: int, b: int, label: str, source: str, cid: str | None = None) -> None:
        a = max(0, min(n, a))
        b = max(0, min(n, b))
        if b <= a:
            return
        clips.append(
            ClipSpec(
                clip_id=f"K{len(clips) + 1:02d}",
                label=label,
                start_sample=a,
                end_sample=b,
                source=source,
                related_cid=cid,
            )
        )

    if not specs:
        for c in planned:
            add(c["start_sample"] - pad, c["end_sample"] + pad,
                f"候选 {c['cid']} 选段（含 {cfg.clip_pad_ms:.0f}ms 余量）",
                f"cand:{c['cid']} (default)", c["cid"])
        return clips

    for spec in specs:
        s = spec.strip()
        if s.startswith("cand:"):
            cid = s[len("cand:"):].strip()
            if cid == "auto":
                for c in planned:
                    add(c["start_sample"] - pad, c["end_sample"] + pad,
                        f"候选 {c['cid']} 选段（含 {cfg.clip_pad_ms:.0f}ms 余量）",
                        f"cand:{c['cid']}", c["cid"])
                continue
            if cid not in by_cid:
                raise ValueError(f"--clip 引用了不存在的候选 {cid}；现有：{sorted(by_cid)}")
            c = by_cid[cid]
            add(c["start_sample"] - pad, c["end_sample"] + pad,
                f"候选 {cid} 选段（含 {cfg.clip_pad_ms:.0f}ms 余量）", s, cid)
            continue
        # 秒区间：支持 "1.55-2.15" 与 "1.55:2.15"
        if ":" in s:
            left, right = s.split(":", 1)
        else:
            left, right = s.split("-", 1)
        t0 = float(left)
        t1 = float(right)
        if t1 <= t0:
            raise ValueError(f"--clip 区间终点必须大于起点：{spec}")
        add(int(round(t0 * sr)), int(round(t1 * sr)),
            f"手动选段 {t0:.3f}s–{t1:.3f}s", spec, None)
    return clips


def run_pipeline(
    x: list[float], sr: int, cfg: Config, clip_specs: list[str] | None = None
) -> dict[str, Any]:
    """完整分析+规划+处理+测量，返回结果包（不含文件写出）。"""
    det: Detection = analyze(x, sr, cfg)
    merged = merge_candidates(det.raw_events, sr, cfg)
    planned, warnings = plan_candidates(merged, cfg)
    red_db = build_reduction_curve(len(x), planned, sr, cfg)
    branches = {"B": target_band_component(x, sr, cfg)}
    y, diff = apply_reduction(x, sr, cfg, red_db, branches)

    ranges = [(c["start_sample"], c["end_sample"]) for c in planned]
    changes = measure_band_changes(
        x, y, sr, ranges, cfg, branches=branches, red_db=red_db
    )
    for i, c in enumerate(planned):
        c["measurements"] = changes.get(i, {})

    clips = parse_clip_specs(clip_specs or [], planned, sr, len(x), cfg)

    return {
        "detection": det,
        "candidates": planned,
        "warnings": warnings,
        "red_db": red_db,
        "processed": y,
        "diff": diff,
        "branches": branches,
        "clips": clips,
    }
