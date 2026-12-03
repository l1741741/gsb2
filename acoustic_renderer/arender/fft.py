"""纯 Python radix-2 FFT 与分块卷积原语。

设计要点：
- 只用标准库（cmath/math），不依赖 numpy；
- 旋转因子按长度缓存，长素材重复分块时不重复计算；
- rfft/irfft 用半复数打包（长度 N/2+1），实数卷积只需要两次复 FFT
  而不是三次；
- 卷积 FFT 长度由响应长度唯一决定，与外部 I/O 块长完全解耦，
  因此更换块长时浮点结果逐采样相同（见 tests 中的块长不变性测试）。

OverlapAdd 本身不保存跨块叠加状态：每次 push 一个 hop 块就返回完整的
N 点线性卷积（带零填充），跨块的 overlap-save 叠加由调用方
（arender.engine）在固定 N 点块缓冲上完成。这样引擎里多条路由
共用同一个 N/hop 时，叠加关系一目了然。
"""

from __future__ import annotations

import cmath
import math

_TWIDDLE_CACHE: dict[tuple[int, bool], list[complex]] = {}


def _twiddles(length: int, invert: bool) -> list[complex]:
    key = (length, invert)
    cached = _TWIDDLE_CACHE.get(key)
    if cached is None:
        sign = 2.0 if invert else -2.0
        cached = [
            cmath.exp(1j * sign * math.pi * k / length)
            for k in range(length >> 1)
        ]
        _TWIDDLE_CACHE[key] = cached
    return cached


def fft(a: list[complex], invert: bool = False) -> list[complex]:
    """迭代 radix-2 DFT（返回新列表；长度必须是 2 的幂）。"""
    n = len(a)
    if n & (n - 1):
        raise ValueError(f"FFT 长度必须是 2 的幂，收到 {n}")
    out = list(a)

    # 位反转置换
    j = 0
    for i in range(1, n):
        bit = n >> 1
        while j & bit:
            j ^= bit
            bit >>= 1
        j ^= bit
        if i < j:
            out[i], out[j] = out[j], out[i]

    length = 2
    while length <= n:
        half = length >> 1
        tw = _twiddles(length, invert)
        for start in range(0, n, length):
            for k in range(half):
                u = out[start + k]
                v = out[start + k + half] * tw[k]
                out[start + k] = u + v
                out[start + k + half] = u - v
        length <<= 1

    if invert:
        inv_n = 1.0 / n
        for i in range(n):
            out[i] *= inv_n
    return out


def rfft(real: list[float]) -> list[complex]:
    """实数序列的 N 点 FFT，返回 N/2+1 个半复数频点。"""
    n = len(real)
    if n < 2 or n & (n - 1):
        raise ValueError(f"rfft 长度必须是 >=2 的 2 的幂，收到 {n}")
    half = n >> 1
    packed = [complex(real[2 * k], real[2 * k + 1]) for k in range(half)]
    z = fft(packed, invert=False)

    spec = [0j] * (half + 1)
    for k in range(half):
        zk = z[k]
        zm = z[-k if k else 0]  # k=0 时取 z[0]
        even = 0.5 * (zk + zm.conjugate())
        odd = 0.5j * (zm.conjugate() - zk)
        spec[k] = even + cmath.exp(-2j * math.pi * k / n) * odd
    # 奈奎斯特频点：z 反折叠后虚部取负即得
    spec[half] = complex(z[0].real - z[0].imag, 0.0)
    return spec


def irfft(spec: list[complex], n: int) -> list[float]:
    """rfft 的逆变换；spec 长度为 N/2+1，返回 N 个实数（取实部）。"""
    if n < 2 or n & (n - 1):
        raise ValueError(f"irfft 长度必须是 >=2 的 2 的幂，收到 {n}")
    half = n >> 1
    if len(spec) != half + 1:
        raise ValueError(
            f"irfft 谱长度应为 {half + 1}（N={n}），收到 {len(spec)}"
        )

    z = [0j] * half
    for k in range(half):
        xk = spec[k]
        xm = spec[half - k].conjugate()  # X[N/2-k]，奈奎斯特点为实数
        even = 0.5 * (xk + xm)
        odd = 0.5j * (xk - xm)
        # 消去 rfft 中乘的 W_N^k（逆变换用共轭旋转因子）
        z[k] = even + cmath.exp(2j * math.pi * k / n) * odd

    packed = fft(z, invert=True)
    out = [0.0] * n
    for k in range(half):
        out[2 * k] = packed[k].real
        out[2 * k + 1] = packed[k].imag
    return out


def next_power_of_two(value: int) -> int:
    if value <= 1:
        return 1
    return 1 << (value - 1).bit_length()


class OverlapAdd:
    """单条脉冲响应的分块卷积原语。

    - 构造时固定 FFT 长度 N 与 hop（引擎按最长响应对齐后统一注入）；
    - push(block): block 长度 <= hop，返回该块与响应的完整 N 点线性
      卷积（短块在内部零填充），不保留任何跨块状态；
    - 调用方负责把相邻块的卷积结果在时间轴上按 hop 偏移叠加
      （overlap-save 的“相加”一半）。
    """

    def __init__(self, impulse: list[float], fft_size: int | None = None,
                 hop: int | None = None):
        if not impulse:
            raise ValueError("脉冲响应为空")
        self.ir_len = len(impulse)
        n = fft_size or max(2, next_power_of_two(len(impulse) * 2))
        if n < 2 or n & (n - 1):
            raise ValueError(f"FFT 长度必须是 >=2 的 2 的幂，收到 {n}")
        if n < len(impulse):
            raise ValueError("FFT 长度小于响应长度，必然发生循环混叠")
        self.n = n
        self.hop = hop if hop is not None else n - len(impulse) + 1
        if self.hop <= 0 or n < self.hop + len(impulse) - 1:
            raise ValueError(
                f"hop={self.hop} 与 N={n}、响应长度 {len(impulse)} 不兼容"
            )
        spec = rfft(impulse + [0.0] * (n - len(impulse)))
        self._ir_spec = spec

    def convolve_block(self, block: list[float]) -> list[float]:
        """对长度 <= hop 的输入块做一次 FFT 卷积，返回 N 点原始结果。"""
        if len(block) > self.hop:
            raise ValueError(f"内部块长度 {len(block)} 超过 hop {self.hop}")
        padded = block + [0.0] * (self.n - len(block))
        spec = rfft(padded)
        prod = [a * b for a, b in zip(spec, self._ir_spec)]
        return irfft(prod, self.n)

    # 兼容测试与外部按“流式”理解的命名：push 就是单块卷积
    def push(self, block: list[float]) -> list[float]:
        return self.convolve_block(block)
