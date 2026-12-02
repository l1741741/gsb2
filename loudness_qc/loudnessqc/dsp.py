"""纯标准库实现的 BS.1770-4 响度测量与真峰值估计。

不依赖 numpy/scipy，全部使用 Python 标准库（math/array）。
采样率固定 48 kHz（由 ffmpeg 重采样后送入本模块）。

参考：
- ITU-R BS.1770-4（K 加权、通道权重、双门限积分响度）
- EBU Tech 3342（响度范围 LRA）
- ITU-R BS.1770-4 附件 1（4 倍过采样真峰值测量思路）
"""

from __future__ import annotations

import math
from array import array

FS = 48000

# BS.1770-4 表 2，48 kHz 下的 K 加权双二阶级联系数（a0 = 1）
# 第一级：前置高通（高架）滤波器
PRE_B = (1.53512485958697, -2.69169618940638, 1.19839281085285)
PRE_A = (-1.69065929318241, 0.73248077421585)
# 第二级：RLB 加权高通滤波器
RLB_B = (1.0, -2.0, 1.0)
RLB_A = (-1.99004745483398, 0.99007225036621)

# BS.1770 表 3 通道权重（按 ffmpeg 常规声道顺序索引）
# L, R, C, LFE, BL, BR ...（5.1 布局）
_CHANNEL_WEIGHTS_51 = (1.0, 1.0, 1.0, 0.0, 1.41, 1.41)
DEFAULT_CHANNEL_WEIGHT = 1.0

MOMENTARY_S = 0.4
SHORT_TERM_S = 3.0
HOP_S = 0.1
ABS_GATE_LUFS = -70.0
REL_GATE_OFFSET_LU = -10.0
LRA_GATE_OFFSET_LU = -20.0
SILENCE_DBFS = -70.0


def channel_weights(n_channels: int) -> list[float]:
    if n_channels == 6:
        return list(_CHANNEL_WEIGHTS_51)
    if n_channels == 2:
        return [1.0, 1.0]
    return [DEFAULT_CHANNEL_WEIGHT] * n_channels


def _biquad(samples: array, b: tuple[float, float, float],
            a: tuple[float, float, float]) -> array:
    """直接 II 型转置结构的二阶级联单级，原地风格返回新数组。"""
    b0, b1, b2 = b
    a1, a2 = a
    out = array('f', [0.0]) * len(samples)
    z1 = 0.0
    z2 = 0.0
    for i in range(len(samples)):
        x = samples[i]
        y = b0 * x + z1
        z1 = b1 * x - a1 * y + z2
        z2 = b2 * x - a2 * y
        out[i] = y
    return out


def k_weight(samples: array) -> array:
    """对单声道样本做 K 加权（前置滤波 + RLB）。"""
    y = _biquad(samples, PRE_B, PRE_A)
    return _biquad(y, RLB_B, RLB_A)


def block_mean_squares(weighted: list[array], weights: list[float],
                       block_s: float, hop_s: float):
    """滑窗平均功率序列。

    返回 [(窗口结束时间秒, 加权均方值), ...]，不足一个完整窗口的部分不产出。
    """
    block = int(round(block_s * FS))
    hop = int(round(hop_s * FS))
    n = len(weighted[0])
    if n < block:
        return []
    # 预计算每通道平方（array('d') 精度足够）
    squares = [array('d', (x * x for x in ch)) for ch in weighted]
    results = []
    for end in range(block, n + 1, hop):
        start = end - block
        ms = 0.0
        for sq, w in zip(squares, weights):
            if w == 0.0:
                continue
            s = 0.0
            for i in range(start, end):
                s += sq[i]
            ms += w * (s / block)
        results.append((end / FS, ms))
    return results


def lufs_from_ms(ms: float) -> float:
    if ms <= 0.0:
        return float("-inf")
    return -0.691 + 10.0 * math.log10(ms)


def integrated_loudness(blocks: list[tuple[float, float]]) -> float:
    """BS.1770-4 双门限积分响度，输入 (时间, 均方) 块序列。"""
    if not blocks:
        return float("-inf")
    # 绝对门限 -70 LUFS
    abs_gate_ms = 10.0 ** ((ABS_GATE_LUFS + 0.691) / 10.0)
    above_abs = [ms for _, ms in blocks if ms > abs_gate_ms]
    if not above_abs:
        return float("-inf")
    mean_abs = sum(above_abs) / len(above_abs)
    # 相对门限 = 绝对门限上均值 -10 LU
    rel_gate_lufs = lufs_from_ms(mean_abs) + REL_GATE_OFFSET_LU
    rel_gate_ms = 10.0 ** ((rel_gate_lufs + 0.691) / 10.0)
    above_rel = [ms for ms in above_abs if ms > rel_gate_ms]
    if not above_rel:
        return float("-inf")
    return lufs_from_ms(sum(above_rel) / len(above_rel))


def _percentile(sorted_vals: list[float], pct: float) -> float:
    """线性插值百分位（pct 取 0..100）。"""
    if not sorted_vals:
        return float("-inf")
    if len(sorted_vals) == 1:
        return sorted_vals[0]
    pos = (pct / 100.0) * (len(sorted_vals) - 1)
    lo = int(math.floor(pos))
    hi = min(lo + 1, len(sorted_vals) - 1)
    frac = pos - lo
    return sorted_vals[lo] * (1.0 - frac) + sorted_vals[hi] * frac


def loudness_range(st_blocks: list[tuple[float, float]]) -> float:
    """EBU Tech 3342 LRA，基于 3 秒短时块与 -20 LU 相对门限。"""
    if not st_blocks:
        return float("-inf")
    abs_gate_ms = 10.0 ** ((ABS_GATE_LUFS + 0.691) / 10.0)
    above_abs = [ms for _, ms in st_blocks if ms > abs_gate_ms]
    if not above_abs:
        return float("-inf")
    gate_lufs = lufs_from_ms(sum(above_abs) / len(above_abs)) + LRA_GATE_OFFSET_LU
    gate_ms = 10.0 ** ((gate_lufs + 0.691) / 10.0)
    gated = [lufs_from_ms(ms) for ms in above_abs if ms > gate_ms]
    if len(gated) < 2:
        return 0.0
    gated.sort()
    return _percentile(gated, 95.0) - _percentile(gated, 10.0)


def sample_peak_dbfs(channel: array) -> float:
    peak = 0.0
    for x in channel:
        ax = -x if x < 0.0 else x
        if ax > peak:
            peak = ax
    if peak <= 0.0:
        return float("-inf")
    return 20.0 * math.log10(peak)


def _kaiser_window(length: int, beta: float) -> list[float]:
    # I0 贝塞尔函数（级数展开）
    def i0(z: float) -> float:
        term = 1.0
        total = 1.0
        z2 = (z / 2.0) ** 2
        for k in range(1, 32):
            term *= z2 / (k * k)
            total += term
            if term < 1e-14 * total:
                break
        return total

    if length == 1:
        return [1.0]
    den = i0(beta)
    m = length - 1
    out = []
    for n in range(length):
        r = 2.0 * n / m - 1.0
        arg = beta * math.sqrt(max(0.0, 1.0 - r * r))
        out.append(i0(arg) / den)
    return out


# 4 倍过采样多相低通：原型滤波器在 192 kHz 上设计，每相 12 个抽头
_TP_FACTOR = 4
_TP_TAPS_PER_PHASE = 12
_TP_PROTOTYPE_LEN = _TP_FACTOR * _TP_TAPS_PER_PHASE  # 48
_TP_CUTOFF_HZ = 20000.0
_TP_KAISER_BETA = 9.2


def _polyphase_filters():
    """构造 4 个相位的子滤波器系数（在 48 kHz 速率上工作）。"""
    length = _TP_PROTOTYPE_LEN
    fc = _TP_CUTOFF_HZ / (FS * _TP_FACTOR)  # 相对 192 kHz 的归一化截止
    window = _kaiser_window(length, _TP_KAISER_BETA)
    mid = (length - 1) / 2.0
    prototype = []
    for n in range(length):
        d = n - mid
        if d == 0.0:
            h = 2.0 * fc
        else:
            h = math.sin(2.0 * math.pi * fc * d) / (math.pi * d)
        prototype.append(_TP_FACTOR * h * window[n])
    phases = []
    for m in range(_TP_FACTOR):
        # 原型索引 m, m+4, ...；多相卷积时按倒序取抽头
        phases.append([prototype[m + j * _TP_FACTOR]
                       for j in range(_TP_TAPS_PER_PHASE)])
    return phases


_TP_PHASES = _polyphase_filters()


def true_peak_dbfs(channel: array) -> float:
    """4 倍过采样真峰值估计（ITU BS.1770 思路，Kaiser 窗 sinc 多相实现）。"""
    n = len(channel)
    if n == 0:
        return float("-inf")
    peak = 0.0
    phases = _TP_PHASES
    taps = _TP_TAPS_PER_PHASE
    # 输出索引 q = 4*k + m；边界外样本按 0 处理
    for k in range(n):
        for m in range(_TP_FACTOR):
            coef = phases[m]
            acc = 0.0
            # y[k,m] = sum_j coef[j] * x[k - j]
            kmin = k - taps + 1
            if kmin >= 0:
                for j in range(taps):
                    acc += coef[j] * channel[k - j]
            else:
                for j in range(taps):
                    idx = k - j
                    if idx >= 0:
                        acc += coef[j] * channel[idx]
            if acc < 0.0:
                acc = -acc
            if acc > peak:
                peak = acc
    if peak <= 0.0:
        return float("-inf")
    return 20.0 * math.log10(peak)


def _median(values: list[float]) -> float:
    s = sorted(values)
    half = len(s) // 2
    if len(s) % 2:
        return s[half]
    return (s[half - 1] + s[half]) / 2.0


def detect_events(momentary: list[tuple[float, float]],
                  spike_threshold_lu: float = 8.0,
                  step_threshold_lu: float = 6.0,
                  context_windows: int = 5,
                  max_spike_windows: int = 2):
    """在片内 400ms 瞬态响度序列上检测尖峰与阶跃。

    - spike：局部基线（前后各 context_windows 窗的中位数）之上突增
      ≥ spike_threshold_lu，且持续不超过 max_spike_windows 个窗后回落。
    - step：以某窗为界，两侧各 context_windows 窗均值之差
      ≥ step_threshold_lu，且新水平持续（与尖峰互斥）。

    返回 [{"type": "spike"/"step", "time": 秒（窗口结束时间，可定位原视频）,
           "loudness_lufs": ..., "baseline_lufs": ..., "delta_lu": ...}, ...]
    """
    events = []
    vals = [lufs_from_ms(ms) for _, ms in momentary]
    times = [t for t, _ in momentary]
    n = len(vals)
    used = set()
    spike_times = []

    # 先找尖峰
    i = 0
    while i < n:
        lo = max(0, i - context_windows - 1)
        hi = min(n, i + context_windows + 2)
        neighbors = [vals[j] for j in range(lo, hi)
                     if abs(j - i) > 1 and math.isfinite(vals[j])]
        if len(neighbors) >= 3 and math.isfinite(vals[i]):
            baseline = _median(neighbors)
            delta = vals[i] - baseline
            if delta >= spike_threshold_lu:
                # 确认是短脉冲：后续 1..max_spike_windows 窗内回落到基线 +3 LU 内
                end = i
                while (end + 1 < n and end - i + 1 < max_spike_windows
                       and vals[end + 1] - baseline >= spike_threshold_lu):
                    end += 1
                after = end + 1
                if after < n and math.isfinite(vals[after]) and \
                        vals[after] - baseline < 3.0:
                    events.append({
                        "type": "spike",
                        "time": round(times[i], 3),
                        "loudness_lufs": round(vals[i], 2),
                        "baseline_lufs": round(baseline, 2),
                        "delta_lu": round(delta, 2),
                    })
                    for j in range(i, end + 1):
                        used.add(j)
                    spike_times.append(times[i])
                    i = end + 1
                    continue
        i += 1

    def _near_spike(i: int) -> bool:
        # 阶跃判定横跨 [i-context, i+context) 的窗口，整段落在尖峰
        # 前后 0.6s 内即视为尖峰沿，不再报阶跃
        span = (times[max(0, i - context_windows)],
                times[min(n - 1, i + context_windows)])
        return any(span[0] - 0.6 <= st <= span[1] + 0.6
                   for st in spike_times)

    # 再找阶跃（跳过被尖峰占用的窗及其边沿）
    for i in range(context_windows, n - context_windows):
        if i in used or _near_spike(i):
            continue
        left = [vals[j] for j in range(i - context_windows, i)
                if math.isfinite(vals[j]) and j not in used]
        right = [vals[j] for j in range(i, i + context_windows)
                 if math.isfinite(vals[j]) and j not in used]
        if len(left) < context_windows or len(right) < context_windows:
            continue
        left_mean = sum(left) / len(left)
        right_mean = sum(right) / len(right)
        delta = right_mean - left_mean
        if abs(delta) >= step_threshold_lu:
            # 合并相邻同方向阶跃：与上一事件间隔小于上下文窗口则跳过
            if events and events[-1]["type"] == "step" and \
                    times[i] - events[-1]["time"] < context_windows * HOP_S:
                continue
            events.append({
                "type": "step",
                "time": round(times[i], 3),
                "loudness_lufs": round(right_mean, 2),
                "baseline_lufs": round(left_mean, 2),
                "delta_lu": round(delta, 2),
            })

    events.sort(key=lambda e: e["time"])
    return events
