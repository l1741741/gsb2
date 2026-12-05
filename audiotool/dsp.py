"""立体声分析与宽度处理（纯 Python，float64）。

约定：
- 中/边信号  m = (L+R)/2，s = (L-R)/2
- 宽度 w 下  L' = m + w*s，R' = m - w*s
  * w=1 原样；w=0 折叠为单声道（L'=R'=m）；0<w<1 收窄；w>1 展宽
  * 中央信号（L==R）在任何 w 下幅度不变
  * 折叠 L'+R' = 2m = L+R，宽度不改变折叠能量
"""
from __future__ import annotations

import math
from array import array
from dataclasses import dataclass

from .wavio import WavData


# ---------------------------------------------------------------- 加窗分析

@dataclass
class WindowStat:
    index: int
    start: int          # 起始样本号（含）
    end: int            # 结束样本号（不含）
    rms_db: float       # 两路合计 RMS，dBFS；静音时为 -inf（JSON 中为 null）
    corr: float         # L/R 皮尔逊相关系数 [-1, 1]；静音/常量时为 0.0
    side_ratio: float   # 边能量占比 s²/(m²+s²)，[0,1]
    fold_db: float      # 折叠信号 m 的 RMS，dBFS
    fold_loss_db: float # 立体声总能量 -> 折叠能量的差值 dB（正数=折叠后变小）
    silent: bool        # 低于静音阈值
    one_sided: bool     # 仅一侧有能量
    near_inverse: bool  # 接近全反相（静音窗不参与此判定）
    fold_collapsed: bool  # 折叠后低于静音阈值（宽度无法挽救的段）


def _rms_db(vals, start: int, end: int) -> float:
    total = 0.0
    for i in range(start, end):
        v = vals[i]
        total += v * v
    n = end - start
    if n <= 0 or total <= 0.0:
        return -math.inf
    return 10.0 * math.log10(total / n)


def analyze_windows(wav: WavData, window: int, hop: int,
                    silence_dbfs: float = -60.0) -> list[WindowStat]:
    """按滑动窗计算左右相关程度与折叠能量变化。

    静音窗（合计 RMS 低于阈值）单独标注 silent=True，
    corr 记 0、near_inverse 强制为 False —— 静音不能报成反相。
    """
    wav.require_stereo()
    left, right = wav.channels
    n = wav.num_frames
    if window <= 0 or hop <= 0:
        raise ValueError("window/hop 必须为正整数")
    stats: list[WindowStat] = []
    idx = 0
    for start in range(0, n, hop):
        end = min(start + window, n)
        if start >= end:
            break

        sum_l = sum_r = sum_l2 = sum_r2 = sum_lr = 0.0
        for i in range(start, end):
            l = left[i]
            r = right[i]
            sum_l += l
            sum_r += r
            sum_l2 += l * l
            sum_r2 += r * r
            sum_lr += l * r
        nwin = end - start
        # 两路合计 RMS（对声道数取均值，量纲与单路相同）
        total_power = (sum_l2 + sum_r2) / (2.0 * nwin)
        rms_db = -math.inf if total_power <= 0.0 else 10.0 * math.log10(total_power)
        silent = total_power <= 0.0 or rms_db < silence_dbfs

        # 皮尔逊相关：分母为 0（静音或常量）时记 0，而不是反相
        var_l = sum_l2 - sum_l * sum_l / nwin
        var_r = sum_r2 - sum_r * sum_r / nwin
        cov = sum_lr - sum_l * sum_r / nwin
        denom = math.sqrt(max(var_l, 0.0) * max(var_r, 0.0))
        corr = cov / denom if denom > 1e-20 else 0.0
        if corr > 1.0:
            corr = 1.0
        elif corr < -1.0:
            corr = -1.0

        # 中/边能量
        e_m = e_s = 0.0
        for i in range(start, end):
            m = 0.5 * (left[i] + right[i])
            s = 0.5 * (left[i] - right[i])
            e_m += m * m
            e_s += s * s
        side_ratio = e_s / (e_m + e_s) if (e_m + e_s) > 0.0 else 0.0
        fold_db = -math.inf if e_m <= 0.0 else 10.0 * math.log10(e_m / nwin)
        # fold_loss：立体声本身能量 vs 折叠能量。纯中置 0 dB，全反相约为 +inf。
        stereo_energy = (sum_l2 + sum_r2) / 2.0  # = e_m + e_s
        if e_m <= 0.0:
            fold_loss_db = math.inf if stereo_energy > 0.0 else 0.0
        else:
            fold_loss_db = 10.0 * math.log10(stereo_energy / e_m) if stereo_energy > 0.0 else 0.0

        one_sided = False
        if not silent:
            l_db = _rms_db(left, start, end)
            r_db = _rms_db(right, start, end)
            one_sided = (l_db - r_db > 20.0) if math.isfinite(l_db) and math.isfinite(r_db) \
                else (math.isfinite(l_db) or math.isfinite(r_db))

        # 反相判定只对非静音窗生效
        near_inverse = (not silent) and (corr <= -0.8) and (side_ratio >= 0.9)
        # 折叠后掉到静音阈值以下：单声道里已经听不到，调宽度（不动 m）无法找回
        fold_collapsed = (not silent) and (
            not math.isfinite(fold_db) or fold_db < silence_dbfs
        )

        stats.append(WindowStat(
            index=idx, start=start, end=end, rms_db=rms_db, corr=corr,
            side_ratio=side_ratio, fold_db=fold_db, fold_loss_db=fold_loss_db,
            silent=silent, one_sided=one_sided,
            near_inverse=near_inverse, fold_collapsed=fold_collapsed,
        ))
        idx += 1
    return stats


def merge_flagged_ranges(stats: list[WindowStat], attr: str) -> list[dict]:
    """把连续命中某标记的窗合并为样本范围。"""
    ranges: list[dict] = []
    cur = None
    for st in stats:
        if getattr(st, attr):
            if cur is None:
                cur = {"start": st.start, "end": st.end, "windows": [st.index]}
            else:
                cur["end"] = st.end
                cur["windows"].append(st.index)
        elif cur is not None:
            ranges.append(cur)
            cur = None
    if cur is not None:
        ranges.append(cur)
    return ranges


# ---------------------------------------------------------------- 宽度处理

@dataclass
class WidthSegment:
    start: int           # 样本号（含）
    end: int             # 样本号（不含）
    width: float         # 目标宽度，>= 0
    fade_in: int = 0     # 从段起点向目标宽度过渡的样本数
    fade_out: int = 0    # 从目标宽度退回 1.0 的样本数（段末端）

    def validate(self, nframes: int) -> None:
        if not (0 <= self.start < self.end <= nframes):
            raise ValueError(f"段范围非法: [{self.start},{self.end})，总长 {nframes}")
        if self.width < 0.0:
            raise ValueError("宽度不能为负（0=单声道，1=原样，>1=展宽）")
        if self.fade_in < 0 or self.fade_out < 0:
            raise ValueError("过渡长度不能为负")
        if self.fade_in + self.fade_out > (self.end - self.start):
            raise ValueError(
                f"段 [{self.start},{self.end}) 过渡总长 {self.fade_in + self.fade_out} "
                f"超过段长 {self.end - self.start}")


def build_width_curve(nframes: int, segments: list[WidthSegment]) -> array:
    """生成逐样本宽度曲线。段外恒为 1.0；重叠段直接报错，不做静默取舍。"""
    ordered = sorted(segments, key=lambda s: s.start)
    for i, seg in enumerate(ordered):
        seg.validate(nframes)
        if i > 0 and seg.start < ordered[i - 1].end:
            raise ValueError(
                f"宽度段重叠: [{ordered[i-1].start},{ordered[i-1].end}) 与 "
                f"[{seg.start},{seg.end})")

    curve = array("d", [1.0]) * nframes
    for seg in ordered:
        length = seg.end - seg.start
        plateau = length - seg.fade_in - seg.fade_out
        for i in range(seg.start, seg.end):
            rel = i - seg.start
            if rel < seg.fade_in:
                w = 1.0 + (seg.width - 1.0) * (rel / seg.fade_in) if seg.fade_in else seg.width
            elif rel < seg.fade_in + plateau:
                w = seg.width
            else:
                k = i - (seg.end - seg.fade_out)
                w = seg.width + (1.0 - seg.width) * (k / seg.fade_out) if seg.fade_out else 1.0
            curve[i] = w
    return curve


def apply_width(wav: WavData, segments: list[WidthSegment]) -> WavData:
    """按段调节立体声宽度，返回新 WavData（采样率/长度不变）。

    单侧声源在淡入淡出里只是逐渐向中央靠拢再回到原位，不会在段边界跳变。
    """
    wav.require_stereo()
    left, right = wav.channels
    n = wav.num_frames
    curve = build_width_curve(n, segments)
    out_l = array("d", [0.0]) * n
    out_r = array("d", [0.0]) * n
    for i in range(n):
        l = left[i]
        r = right[i]
        m = 0.5 * (l + r)
        s = 0.5 * (l - r)
        ws = curve[i] * s
        out_l[i] = m + ws
        out_r[i] = m - ws
    return WavData(channels=[out_l, out_r], sample_rate=wav.sample_rate,
                   sample_width=wav.sample_width, is_float=wav.is_float)


def fold_mono(wav: WavData) -> WavData:
    """等功率无关的简单等幅折叠 m=(L+R)/2，单声道 WavData。"""
    wav.require_stereo()
    left, right = wav.channels
    n = wav.num_frames
    mono = array("d", [0.0]) * n
    for i in range(n):
        mono[i] = 0.5 * (left[i] + right[i])
    return WavData(channels=[mono], sample_rate=wav.sample_rate,
                   sample_width=wav.sample_width, is_float=wav.is_float)


# ---------------------------------------------------------------- 增益与削波

def peak_amplitude(wav: WavData) -> float:
    peak = 0.0
    for ch in wav.channels:
        for v in ch:
            a = abs(v)
            if a > peak:
                peak = a
    return peak


def apply_gain(wav: WavData, gain_linear: float) -> WavData:
    """对所有声道施加同一增益（保证左右同值，不改变声像/宽度）。"""
    if gain_linear <= 0.0:
        raise ValueError("增益必须为正数")
    new_ch = []
    for ch in wav.channels:
        col = array("d", [0.0]) * len(ch)
        for i, v in enumerate(ch):
            col[i] = v * gain_linear
        new_ch.append(col)
    return WavData(channels=new_ch, sample_rate=wav.sample_rate,
                   sample_width=wav.sample_width, is_float=wav.is_float)


def gain_db_to_linear(gain_db: float) -> float:
    return 10.0 ** (gain_db / 20.0)


def clipping_headroom_db(wav: WavData) -> float:
    """距离满刻度还剩多少 dB；返回负数表示已经超 1.0。"""
    p = peak_amplitude(wav)
    if p <= 0.0:
        return math.inf
    return -20.0 * math.log10(p)
