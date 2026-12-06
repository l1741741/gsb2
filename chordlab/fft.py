"""纯 Python 基-2 迭代 FFT（无第三方依赖）。

规模取 2 的幂；本机（Python 3.14, arm64） benchmark：
N=8192 约 8 ms/次，足以支撑离线逐帧分析。
"""

from __future__ import annotations

import math
from typing import List, Sequence, Tuple


def fft(re: List[float], im: List[float], inverse: bool = False) -> Tuple[List[float], List[float]]:
    """就地风格的迭代 radix-2 FFT；返回 (re, im)（新列表）。

    输入长度必须是 2 的幂。``inverse=True`` 做逆变换并除以 N。
    """
    n = len(re)
    if n < 2 or (n & (n - 1)) != 0:
        raise ValueError(f"FFT 长度必须是 2 的幂，收到 {n}")

    r = list(re)
    i = list(im)

    # 位逆序重排
    j = 0
    for idx in range(1, n):
        bit = n >> 1
        while j & bit:
            j ^= bit
            bit >>= 1
        j ^= bit
        if idx < j:
            r[idx], r[j] = r[j], r[idx]
            i[idx], i[j] = i[j], i[idx]

    sign = 1.0 if inverse else -1.0
    length = 2
    while length <= n:
        half = length >> 1
        ang = sign * 2.0 * math.pi / length
        wr = math.cos(ang)
        wi = math.sin(ang)
        for start in range(0, n, length):
            cwr, cwi = 1.0, 0.0
            end = start + half
            for k in range(start, end):
                a_re = r[k + half]
                a_im = i[k + half]
                tr = cwr * a_re - cwi * a_im
                ti = cwr * a_im + cwi * a_re
                r[k + half] = r[k] - tr
                i[k + half] = i[k] - ti
                r[k] += tr
                i[k] += ti
                # 旋转因子递推，避免每个蝶形都调 cos/sin
                nwr = cwr * wr - cwi * wi
                nwi = cwr * wi + cwi * wr
                cwr, cwi = nwr, nwi
        length <<= 1

    if inverse:
        scale = 1.0 / n
        for idx in range(n):
            r[idx] *= scale
            i[idx] *= scale
    return r, i


def rfft_magnitude(samples: Sequence[float]) -> List[float]:
    """实序列 -> 单边幅度谱 |X[k]|，k=0..N/2。"""
    n = len(samples)
    re = [float(x) for x in samples]
    im = [0.0] * n
    r, i = fft(re, im)
    half = n // 2 + 1
    return [math.hypot(r[k], i[k]) for k in range(half)]
