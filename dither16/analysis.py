"""量化误差统计：峰值、RMS、分频段能量与左右声道相关性。

分频段能量用 Welch 风格的 Hann 窗周期图平均：
- 帧长 N 为 2 的幂（按分析窗长度自适应，上限 4096），非重叠分帧；
- 周期 Hann 窗 ``w[k] = 0.5*(1-cos(2πk/N))``，``Σw² = 3N/8``；
- 单边 PSD：``P[k] = |X[k]|² / (fs·Σw²)``（直流与 Nyquist  bin 不乘 2）；
- 频段能量 ``E_b = Σ_{k∈b} P[k]·Δf``，单位是码域均方值，
  ``RMS_b = sqrt(E_b)``（单位：16 位 LSB）。
"""
from __future__ import annotations

import math

# 固定频段划分（Hz）；最高频段上界取 Nyquist。
BAND_DEFS = (
    (0.0, 100.0, "0–100 Hz"),
    (100.0, 500.0, "100–500 Hz"),
    (500.0, 1000.0, "500–1k Hz"),
    (1000.0, 4000.0, "1k–4k Hz"),
    (4000.0, 8000.0, "4k–8k Hz"),
    (8000.0, 16000.0, "8k–16k Hz"),
    (16000.0, None, "16k–Nyquist"),
)


def build_bands(sample_rate: int) -> list[dict]:
    nyquist = sample_rate / 2.0
    bands: list[dict] = []
    for lo, hi, label in BAND_DEFS:
        if lo >= nyquist:
            continue
        hi_eff = nyquist if hi is None else min(float(hi), nyquist)
        if hi_eff <= lo:
            continue
        if hi is None:
            label = f"{lo:g}–{nyquist:g} Hz"
        bands.append({"label": label, "lo_hz": lo, "hi_hz": hi_eff})
    return bands


def choose_fft_size(window_frames: int, cap: int = 4096) -> int:
    """取不超过 cap、且不超过窗长的最大 2 的幂（至少 64）。"""
    n = 1 << max(0, window_frames - 1).bit_length()
    return max(64, min(cap, n))


def fft_inplace(re: list[float], im: list[float]) -> None:
    """迭代 radix-2 复数 FFT（原地，长度须为 2 的幂）。"""
    n = len(re)
    # 位逆序排列
    j = 0
    for i in range(1, n):
        bit = n >> 1
        while j & bit:
            j ^= bit
            bit >>= 1
        j ^= bit
        if i < j:
            re[i], re[j] = re[j], re[i]
            im[i], im[j] = im[j], im[i]

    length = 2
    while length <= n:
        half = length >> 1
        angle = -2.0 * math.pi / length
        wr = math.cos(angle)
        wi = math.sin(angle)
        for start in range(0, n, length):
            cwr, cwi = 1.0, 0.0
            for k in range(start, start + half):
                ur, ui = re[k], im[k]
                br = re[k + half]
                bi = im[k + half]
                vr = br * cwr - bi * cwi
                vi = br * cwi + bi * cwr
                re[k] = ur + vr
                im[k] = ui + vi
                re[k + half] = ur - vr
                im[k + half] = ui - vi
                ncwr = cwr * wr - cwi * wi
                ncwi = cwr * wi + cwi * wr
                cwr, cwi = ncwr, ncwi
        length <<= 1


class BandEnergyAnalyzer:
    """流式接收单声道误差样本，累计 Welch 周期图，结束时输出频段能量。"""

    def __init__(self, sample_rate: int, bands: list[dict], nfft: int):
        self.fs = float(sample_rate)
        self.bands = bands
        self.n = nfft
        self.df = self.fs / nfft
        self.window = [
            0.5 * (1.0 - math.cos(2.0 * math.pi * k / nfft)) for k in range(nfft)
        ]
        self.window_sq_sum = sum(w * w for w in self.window)
        self.power_sum = [0.0] * (nfft // 2 + 1)
        self.frame_count = 0
        self._buf: list[float] = []

    def add_sample(self, value: float) -> None:
        self._buf.append(value)
        if len(self._buf) >= self.n:
            frame = self._buf[: self.n]
            del self._buf[: self.n]
            self._process_frame(frame)

    def _process_frame(self, frame: list[float]) -> None:
        re = [frame[k] * self.window[k] for k in range(self.n)]
        im = [0.0] * self.n
        fft_inplace(re, im)
        ps = self.power_sum
        for k in range(self.n // 2 + 1):
            ps[k] += re[k] * re[k] + im[k] * im[k]
        self.frame_count += 1

    def finish(self) -> list[dict]:
        """返回每个频段的能量/RMS/占比；不足一个完整帧时返回零能量。"""
        # 非重叠分帧：不足一帧的尾部忽略（< N 样本，默认 ≤4096）
        m = self.frame_count
        if m == 0:
            return [
                {
                    "label": b["label"],
                    "lo_hz": b["lo_hz"],
                    "hi_hz": b["hi_hz"],
                    "rms_code": 0.0,
                    "power_code2": 0.0,
                    "energy_share": 0.0,
                    "fft_frames": 0,
                }
                for b in self.bands
            ]

        psd = [0.0] * (self.n // 2 + 1)
        norm = self.fs * self.window_sq_sum
        for k in range(len(psd)):
            factor = 1.0 / norm if k == 0 or k == self.n // 2 else 2.0 / norm
            psd[k] = (self.power_sum[k] / m) * factor

        total_power = sum(p * self.df for p in psd)
        result = []
        for b in self.bands:
            k0 = max(0, math.ceil(b["lo_hz"] / self.df - 1e-9))
            k1 = min(self.n // 2, math.floor(b["hi_hz"] / self.df + 1e-9))
            power = 0.0
            if k1 >= k0:
                power = sum(psd[k] * self.df for k in range(k0, k1 + 1))
            rms = math.sqrt(max(power, 0.0))
            result.append(
                {
                    "label": b["label"],
                    "lo_hz": b["lo_hz"],
                    "hi_hz": b["hi_hz"],
                    "power_code2": power,
                    "rms_code": rms,
                    "rms_dbfs": _dbfs(rms),
                    "energy_share": (power / total_power if total_power > 0 else 0.0),
                    "fft_frames": m,
                    "fft_size": self.n,
                }
            )
        return result


class ChannelStats:
    """单声道误差的峰值/RMS/均值在线累积。"""

    def __init__(self) -> None:
        self.n = 0
        self.sum = 0.0
        self.sum_sq = 0.0
        self.peak = 0.0

    def add(self, e: float) -> None:
        self.n += 1
        self.sum += e
        self.sum_sq += e * e
        a = abs(e)
        if a > self.peak:
            self.peak = a

    def report(self) -> dict:
        if self.n == 0:
            rms = mean = peak = 0.0
        else:
            mean = self.sum / self.n
            rms = math.sqrt(self.sum_sq / self.n)
            peak = self.peak
        return {
            "samples": self.n,
            "mean_code": mean,
            "peak_code": peak,
            "peak_dbfs": _dbfs(peak),
            "rms_code": rms,
            "rms_dbfs": _dbfs(rms),
            "rms_db_vs_1lsb": (20.0 * math.log10(rms) if rms > 0 else None),
        }


class CorrelationAccumulator:
    """在线累积两声道误差的 Pearson 相关系数。"""

    def __init__(self) -> None:
        self.n = 0
        self.sx = self.sy = 0.0
        self.sxx = self.syy = self.sxy = 0.0

    def add(self, x: float, y: float) -> None:
        self.n += 1
        self.sx += x
        self.sy += y
        self.sxx += x * x
        self.syy += y * y
        self.sxy += x * y

    def pearson(self) -> float | None:
        if self.n == 0:
            return None
        cov = self.sxy - self.sx * self.sy / self.n
        vx = self.sxx - self.sx * self.sx / self.n
        vy = self.syy - self.sy * self.sy / self.n
        if vx <= 0.0 or vy <= 0.0:
            return None  # 至少一个声道误差恒为零（如纯静音窗口）
        return cov / math.sqrt(vx * vy)


def _dbfs(code_value: float, full_scale: float = 32768.0) -> float | None:
    """码域幅度 → 相对于 16 位满幅（2^15）的 dBFS；0 返回 None。"""
    if code_value <= 0.0:
        return None
    return 20.0 * math.log10(code_value / full_scale)
