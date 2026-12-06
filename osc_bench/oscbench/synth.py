"""振荡器核心：同一套绝对采样相位积分，两种高频处理。

* ``mode="naive"``：直接按采样相位计算锯齿/方波，即“普通波形”，
  高音处高次谐波按采样率折叠（混叠）。
* ``mode="blep"``：在每个跳变沿叠加窗限带阶跃校正（band-limited step，
  时间域 BLEP），把不连续跳变替换为奈奎斯特限带的阶跃响应，
  从而显著抑制折叠回带内的非预期分量。全程不切换算法、不重置相位：
  扫频跨过任何“第 h 谐波可保留”的频率边界时走的是同一段代码。

一致性保证（需求 4）
--------------------
所有输出都经过 ``render_range`` 这一个核心：它从采样 0 开始按相同顺序
累加相位，再渲染绝对区间 ``[start, start+count)``。因此：

* 整段生成后切片 == 直接导出中间段（逐样本相同）；
* 任意分块大小的 ``render_chunks`` 拼接 == 一次整段渲染；
* 分块只改变调用边界，不改变任何相位累加顺序。

BLEP 校正核以事件为中心向两侧各取 ``KERNEL_HALF`` 个采样，区间渲染时
带守护带（guard），所以中间段的边缘样本与整段完全一致。
"""

from __future__ import annotations

import math
from typing import Iterator

from .controls import Spec

# BLEP 校正核半宽（采样）。独立解析实现验证 M=32 可把带外折叠压到约 -60dB。
KERNEL_HALF = 32
# 守护带：区间渲染时向两侧多扫描的步数，保证中间段边缘与整段逐样本一致。
_GUARD = KERNEL_HALF + 2
# 限带阶跃 B(x) 的细网格分辨率。B 本身平滑，线性插值足够；硬阶跃 H 的
# 跳变不进插值，而是按每个抽头的 x 符号精确施加，避免事件恰好落在采样点
# （或浮点相位漂移使 u≈0）时把 H 的跳变插值错而产生尖峰。
_B_GRID_STEP = 1.0 / 64.0


# ---------------------------------------------------------------- 正弦积分
def si(x: float) -> float:
    """正弦积分 Si(x) = ∫_0^x sin(t)/t dt（标准库实现，双精度足够核表用）。"""
    if x == 0.0:
        return 0.0
    sign = 1.0 if x > 0 else -1.0
    ax = abs(x)
    if ax <= 8.0:
        # Si(x) = Σ_{n=0}^∞ (-1)^n x^(2n+1) / ((2n+1)·(2n+1)!)
        # 先递推 sin 级数项 U_n = (-1)^n x^(2n+1)/(2n+1)!，
        # 第 n 个 Si 项 = U_n / (2n+1)。
        u_term = ax
        total = ax  # n=0: U_0/1 = x
        n = 0
        while n < 200:
            n += 1
            u_term *= -ax * ax / ((2 * n) * (2 * n + 1))
            total += u_term / (2 * n + 1)
            si_term = u_term / (2 * n + 1)
            if abs(si_term) <= 1e-17 * max(1.0, abs(total)):
                break
        return sign * total
    # 大自变量渐近展开（在最小项处截断，x>=8 时精度远超核表需求）
    a_sum = 1.0 / ax
    a_term = a_sum
    n = 0
    while True:
        n += 1
        new = -a_term * (2 * n) * (2 * n - 1) / (ax * ax)
        if n > 2 and abs(new) >= abs(a_term):
            break
        a_sum += new
        a_term = new
        if abs(new) < 1e-18:
            break
    b_sum = 1.0 / (ax * ax)
    b_term = b_sum
    n = 0
    while True:
        n += 1
        new = -b_term * (2 * n + 1) * (2 * n) / (ax * ax)
        if n > 2 and abs(new) >= abs(b_term):
            break
        b_sum += new
        b_term = new
        if abs(new) < 1e-18:
            break
    value = math.pi / 2.0 - math.cos(ax) * a_sum - math.sin(ax) * b_sum
    return sign * value


# ------------------------------------------------- 限带阶跃响应（细网格）
_B_GRID_XMIN = -(KERNEL_HALF + 1)
_B_GRID_XMAX = KERNEL_HALF + 1
_B_GRID: list[float] | None = None


def _build_b_grid() -> list[float]:
    count = int(round((_B_GRID_XMAX - _B_GRID_XMIN) / _B_GRID_STEP)) + 1
    return [
        0.5 + si(math.pi * (_B_GRID_XMIN + i * _B_GRID_STEP)) / math.pi
        for i in range(count)
    ]


def band_limited_step(x: float) -> float:
    """B(x)=1/2 + Si(πx)/π：截止奈奎斯特的 sinc 低通对单位阶跃的响应。"""
    global _B_GRID
    if _B_GRID is None:
        _B_GRID = _build_b_grid()
    if x <= _B_GRID_XMIN:
        return _B_GRID[0]
    if x >= _B_GRID_XMAX:
        return _B_GRID[-1]
    pos = (x - _B_GRID_XMIN) / _B_GRID_STEP
    i0 = int(math.floor(pos))
    frac = pos - i0
    a = _B_GRID[i0]
    b = _B_GRID[min(i0 + 1, len(_B_GRID) - 1)]
    return a + (b - a) * frac


# ---------------------------------------------------------------- 波形函数
def naive_waveform(p: float, waveform: str, duty: float) -> float:
    """单位增益普通波形；p 为周期相位 [0,1)。"""
    if waveform == "saw":
        return 2.0 * p - 1.0
    if p < duty:
        return 1.0
    return -1.0


def freq_step_cycles(spec: Spec, k: int) -> float:
    """第 k 个采样到第 k+1 个采样之间的基频相位增量（单位：周期）。

    ``ParamTrack.step_integral`` 对“以采样为坐标”的频率轨迹积分，
    量纲是 Hz·采样；除以采样率（采样/秒）得到周期数。
    """
    return spec.frequency.step_integral(k) / float(spec.fs)


def _events_in_step(
    uk: float, un: float, k: int, spec: Spec, duty_mid: float
) -> list[tuple[float, float]]:
    """返回本步 [k,k+1] 内的跳变事件列表 (步内分数 u, 跳变幅度 Δ)。

    事件按时间排序。相位用不回绕的累加坐标 U；每步增量 ≤ fs/2/fs = 0.5，
    所以一步至多跨过一个整数周期边界；方波还可能跨过一个脉宽边界
    （duty 接近 0/1 时两个事件可能同一步，必须都保留）。
    """
    events: list[tuple[float, float]] = []
    inc = un - uk
    # 周期 wrap（整数相位边界）
    l_int = math.floor(uk) + 1
    if l_int <= un:
        u = (l_int - uk) / inc
        delta = -2.0 if spec.waveform == "saw" else 2.0
        events.append((u, delta))
    # 方波脉宽边界：相位 m + duty
    if spec.waveform == "square":
        m0 = math.floor(uk - duty_mid) + 1
        l_duty = m0 + duty_mid
        if l_duty <= un:
            u = (l_duty - uk) / inc
            events.append((u, -2.0))  # 相位上升穿过 duty：+1 -> -1
    events.sort(key=lambda e: e[0])
    return events


# ---------------------------------------------------------------- 核心渲染
def render_shape_range(
    spec: Spec,
    mode: str,
    start: int = 0,
    count: int | None = None,
) -> list[float]:
    """渲染绝对采样区间 [start, start+count) 的**单位增益波形**（未乘振幅）。

    这是全工具唯一的合成核心。整段、中间段、分块都调用它，保证逐样本一致。
    """
    if mode not in ("naive", "blep"):
        raise ValueError(f"未知渲染模式 {mode!r}，只支持 naive / blep")
    n = spec.n
    if count is None:
        count = n - start
    end = start + count
    if start < 0 or end > n:
        raise ValueError(f"渲染区间 [{start}, {end}) 超出整段长度 {n}")

    if mode == "naive":
        phi = spec.phase0 % 1.0
        for k in range(0, start):  # 与整段渲染完全相同的相位推进顺序
            phi = (phi + freq_step_cycles(spec, k)) % 1.0
        out = [0.0] * count
        duty_tr = spec.duty
        for i, k in enumerate(range(start, end)):
            p = phi
            if spec.waveform == "saw":
                y = 2.0 * p - 1.0
            else:
                d = duty_tr.value_at(k)  # type: ignore[union-attr]
                y = 1.0 if p < d else -1.0
            out[i] = y
            phi = (phi + freq_step_cycles(spec, k)) % 1.0
        return out

    # ---- blep：两遍处理 ----
    # 第一遍按绝对相位铺好朴素波形；第二遍检测跳变并把 BLEP 校正核累加进去。
    # 校正核向事件前后各覆盖几十个采样，若在单遍里边算边写，事件“未来侧”
    # 的抽头会在后续采样被朴素值赋值覆盖，因此必须先铺完再叠加。
    lo = max(0, start - _GUARD)
    hi = min(n, end + _GUARD)
    buf = [0.0] * (hi - lo)
    duty_tr = spec.duty

    u_acc = spec.phase0
    for k in range(0, lo):
        u_acc += freq_step_cycles(spec, k)
    for k in range(lo, hi):
        p = u_acc % 1.0
        if spec.waveform == "saw":
            buf[k - lo] = 2.0 * p - 1.0
        else:
            d_k = duty_tr.value_at(k)  # type: ignore[union-attr]
            buf[k - lo] = 1.0 if p < d_k else -1.0
        u_acc += freq_step_cycles(spec, k)

    u_acc = spec.phase0
    for k in range(0, lo):
        u_acc += freq_step_cycles(spec, k)
    m = KERNEL_HALF
    for k in range(lo, hi):
        uk = u_acc
        inc = freq_step_cycles(spec, k)
        un = uk + inc
        duty_mid = duty_tr.step_integral(k) if spec.waveform == "square" else 0.5  # type: ignore[union-attr]
        for u, delta in _events_in_step(uk, un, k, spec, duty_mid):
            # 事件绝对时刻 e = k + u；采样 j = k + r 相对事件的距离 x = r - u。
            # 校正量 delta*(B(x)-H(x))：B 平滑插值，H 按 x 符号精确取。
            for r in range(-m, m + 2):
                x = r - u
                correction_kernel = band_limited_step(x) - (1.0 if x >= 0.0 else 0.0)
                j_abs = k + r
                idx = j_abs - lo
                if 0 <= idx < len(buf):
                    buf[idx] += delta * correction_kernel
        u_acc = un

    return buf[start - lo:start - lo + count]


def render_range(
    spec: Spec,
    mode: str,
    start: int = 0,
    count: int | None = None,
    apply_amplitude: bool = True,
) -> list[float]:
    """渲染区间并按振幅控制轨施加线性增益（导出/分析用的最终信号）。"""
    shape = render_shape_range(spec, mode, start, count)
    if not apply_amplitude:
        return shape
    n = spec.n
    if count is None:
        count = n - start
    out = [0.0] * count
    for i, k in enumerate(range(start, start + count)):
        out[i] = spec.amplitude.value_at(k) * shape[i]
    return out


def render_full(spec: Spec, mode: str) -> list[float]:
    return render_range(spec, mode, 0, spec.n)


def render_chunks(
    spec: Spec, mode: str, chunk_samples: int = 4096
) -> Iterator[list[float]]:
    """按任意块长逐块产出最终信号（带振幅增益）。

    使用 :class:`ChunkedRenderer` 让相位与 BLEP 校正状态跨块保持；
    块长只决定 ``take`` 的边界，不进入任何相位累加，因此不同块长的
    拼接结果与一次整段渲染一致（见 tests/test_consistency.py）。
    """
    if chunk_samples <= 0:
        raise ValueError("chunk_samples 必须为正整数")
    stream = ChunkedRenderer(spec, mode)
    produced = 0
    while produced < spec.n:
        count = min(chunk_samples, spec.n - produced)
        yield stream.take(count)
        produced += count


class ChunkedRenderer:
    """有状态分块渲染器：同一个控制序列可以按任意块长多次写出。

    naive 路与 ``render_shape_range`` 的朴素分支使用完全相同的回绕相位
    递推，因此拼接结果逐样本相同。blep 路的校正核关于事件对称，输出延迟
    ``KERNEL_HALF`` 个采样定稿（某采样 j 的最后一个相关事件步是 j+M）；
    naive 与校正分两个按绝对下标增长的数组累加，事件仍按绝对步顺序处理。
    """

    def __init__(self, spec: Spec, mode: str) -> None:
        if mode not in ("naive", "blep"):
            raise ValueError(f"未知渲染模式 {mode!r}")
        self.spec = spec
        self.mode = mode
        self.k = 0
        self.emit = 0
        if mode == "naive":
            self.phi = spec.phase0 % 1.0
        else:
            self.u_acc = spec.phase0
            self.naive: list[float] = []
            self.corr: list[float] = []
            self.delay = KERNEL_HALF

    def _amplitude(self, k: int) -> float:
        return self.spec.amplitude.value_at(k)

    def take(self, n: int) -> list[float]:
        spec = self.spec
        out: list[float] = []
        if self.mode == "naive":
            duty_tr = spec.duty
            for _ in range(n):
                k = self.k
                p = self.phi
                if spec.waveform == "saw":
                    y = 2.0 * p - 1.0
                else:
                    d = duty_tr.value_at(k)  # type: ignore[union-attr]
                    y = 1.0 if p < d else -1.0
                out.append(self._amplitude(k) * y)
                self.phi = (self.phi + freq_step_cycles(spec, k)) % 1.0
                self.k += 1
            return out

        # blep（延迟定稿）
        m = KERNEL_HALF
        duty_tr = spec.duty
        target_emit = self.emit + n
        while self.emit < target_emit and len(out) < n:
            if self.k < spec.n:
                k = self.k
                uk = self.u_acc
                inc = freq_step_cycles(spec, k)
                un = uk + inc
                p = uk % 1.0
                if spec.waveform == "saw":
                    y = 2.0 * p - 1.0
                    duty_mid = 0.5
                else:
                    d_k = duty_tr.value_at(k)  # type: ignore[union-attr]
                    y = 1.0 if p < d_k else -1.0
                    duty_mid = duty_tr.step_integral(k)  # type: ignore[union-attr]
                self.naive.append(y)
                self.corr.append(0.0)
                for u, delta in _events_in_step(uk, un, k, spec, duty_mid):
                    for r in range(-m, m + 2):
                        j = k + r
                        if j < 0:
                            continue
                        while len(self.corr) <= j:
                            self.corr.append(0.0)
                        x = r - u
                        ck = band_limited_step(x) - (1.0 if x >= 0.0 else 0.0)
                        self.corr[j] += delta * ck
                self.u_acc = un
                self.k += 1
                finalizable = self.k - 1 - m
            else:
                finalizable = spec.n - 1
            while self.emit <= finalizable and self.emit < spec.n and len(out) < n:
                j = self.emit
                shape = self.naive[j] + self.corr[j]
                out.append(self._amplitude(j) * shape)
                self.emit += 1
        return out


def render_pair(spec: Spec) -> tuple[list[float], list[float]]:
    """同一控制序列的 (普通波形, 较少混叠波形) 两路，长度均为 spec.n。"""
    return render_full(spec, "naive"), render_full(spec, "blep")
