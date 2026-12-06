"""量化、抖动与误差反馈的核心算法。

约定（报告与 README 中同样说明）：
- 所有量化运算在「16 位码域」进行：24 位整数码 ``x24`` 对应
  ``t = x24 / 256 * gain_linear``（因为 2^23 / 2^15 = 256）。
  一个 16 位 LSB 就是码域的 1.0。
- ``round`` 为普通四舍五入，半数远离零（round half away from zero）。
- ``trunc`` 为直接截位：等价于对 24 位补码算术右移 8 位，即 ``floor(t)``，
  用于复现题述「直接舍位 → 衰减尾音出现阶梯」的基线。
- ``tpdf``：三角分布抖动，每个样本由两个独立均匀数相加再减 1 得到
  ``d = u0 + u1 - 1 ∈ [-1, 1]``（峰峰值 2 LSB），加入量化前。
- ``efb``：一阶误差反馈 + 同样的 TPDF 抖动。状态 ``fb`` 按声道各自维护、
  跨块连续；每样本 ``z = t + fb + d``，量化 ``q = round(z)``，写出
  ``y = clamp(q)``，反馈只取量化残差 ``fb = z - q``（恒在 ±0.5 LSB 内）。
  这样反馈环路只整形量化残差；削顶由 16 位范围钳位单独处理并计数，
  削顶误差不并入反馈，避免大增益下积分风积（windup）导致输出长期贴轨。
  无削顶时实际误差 ``y - t = fb_prev + d - fb_new``，量化残差被一阶
  高通整形。

可重现与分块无关性：
- 抖动随机数是 ``(seed, channel, 全局帧号, lane)`` 的纯函数（splitmix64
  计数器哈希），不依赖块划分或 RNG 消费顺序；因此任意块长下同一输入的
  输出逐样本一致。
- 左右声道用不同的 channel 键派生出完全独立的序列；EFB 状态也是
  每声道一份，绝不跨声道、不在块边界重置。
"""
from __future__ import annotations

import math
from dataclasses import dataclass

UINT64_MASK = (1 << 64) - 1
DEFAULT_SEED = 20261207

MODE_TRUNC = "trunc"
MODE_ROUND = "round"
MODE_TPDF = "tpdf"
MODE_EFB = "efb"
MODES = (MODE_TRUNC, MODE_ROUND, MODE_TPDF, MODE_EFB)
DEFAULT_MODES = (MODE_ROUND, MODE_TPDF, MODE_EFB)

MODE_LABELS_ZH = {
    MODE_TRUNC: "直接截位(丢低8位, 阶梯基线)",
    MODE_ROUND: "普通四舍五入",
    MODE_TPDF: "三角分布抖动 TPDF",
    MODE_EFB: "一阶误差反馈 + TPDF 抖动",
}


def splitmix64(x: int) -> int:
    """SplitMix64 最终混合函数（输入输出均为 64 位无符号整数）。"""
    x = (x + 0x9E3779B97F4A7C15) & UINT64_MASK
    x = ((x ^ (x >> 30)) * 0xBF58476D1CE4E5B9) & UINT64_MASK
    x = ((x ^ (x >> 27)) * 0x94D049BB133111EB) & UINT64_MASK
    return x ^ (x >> 31)


def uniform01(seed: int, channel: int, frame_index: int, lane: int) -> float:
    """返回 [0, 1) 均匀伪随机数；同一 (seed, channel, frame, lane) 恒定。"""
    key = int(seed) & UINT64_MASK
    key = (key ^ ((int(channel) & 0xFFFFFFFF) * 0x9E3779B97F4A7C15)) & UINT64_MASK
    key = (key + ((int(frame_index) & UINT64_MASK) * 0x9E3779B97F4A7C15)) & UINT64_MASK
    key = (key + ((int(lane) & 0xFFFFFFFF) * 0xBF58476D1CE4E5B9)) & UINT64_MASK
    h = splitmix64(key)
    # 取高 53 位作为双精度尾数，结果均匀且确定
    return (h >> 11) * (1.0 / (1 << 53))


def tpdf_dither(seed: int, channel: int, frame_index: int) -> float:
    """三角分布抖动值，范围 [-1, 1]（单位：16 位 LSB）。"""
    u0 = uniform01(seed, channel, frame_index, 0)
    u1 = uniform01(seed, channel, frame_index, 1)
    return u0 + u1 - 1.0


def round_half_away(x: float) -> int:
    """四舍五入到最近整数，恰好 0.5 时远离零。"""
    if x >= 0.0:
        return math.floor(x + 0.5)
    return math.ceil(x - 0.5)


def clamp_s16(q: int) -> int:
    if q < -32768:
        return -32768
    if q > 32767:
        return 32767
    return q


def gain_linear_from_db(gain_db: float) -> float:
    return 10.0 ** (float(gain_db) / 20.0)


def gain_tag(gain_db: float) -> str:
    """文件名安全的增益标签，如 g+0.00db / g+6.00db / g-3.50db。"""
    return f"g{float(gain_db):+.2f}db".replace("+", "p").replace("-", "m")


def parse_window(spec: str | None, total_frames: int, sample_rate: int) -> tuple[int, int]:
    """解析分析/回查采样窗。

    形式 ``"起:止"``（半开区间，帧号）；两侧数字可加 ``s``（秒）或
    ``ms``（毫秒）后缀，例如 ``"1.0s:2.5s"``、``"0:96000"``、
    ``"100ms:500ms"``。``None`` 表示整段。
    """
    if spec is None:
        return 0, total_frames
    if ":" not in spec:
        raise ValueError(f"窗口规格应为 '起:止'，收到 {spec!r}")
    left, right = spec.split(":", 1)

    def _one(token: str) -> int:
        token = token.strip()
        if not token:
            raise ValueError("窗口边界不能为空")
        if token.endswith("ms"):
            return int(round(float(token[:-2]) / 1000.0 * sample_rate))
        if token.endswith("s"):
            return int(round(float(token[:-1]) * sample_rate))
        return int(token)

    start, end = _one(left), _one(right)
    if start < 0 or end > total_frames or start >= end:
        raise ValueError(
            f"窗口 [{start}, {end}) 超出样本范围 [0, {total_frames})"
        )
    return start, end


@dataclass
class _ChannelState:
    feedback: float = 0.0


class Quantizer:
    """逐样本量化器；每个声道独立状态，可按任意块长驱动。"""

    def __init__(
        self,
        channels: int,
        mode: str = MODE_ROUND,
        seed: int = DEFAULT_SEED,
        gain_db: float = 0.0,
    ):
        if mode not in MODES:
            raise ValueError(f"未知量化模式 {mode!r}，可选：{', '.join(MODES)}")
        if channels not in (1, 2):
            raise ValueError(f"仅支持 1/2 声道，收到 {channels}")
        self.channels = channels
        self.mode = mode
        self.seed = int(seed) & UINT64_MASK
        # t = x24 * scale；scale 已包含 24→16 的 /256 与前置增益
        self.scale = gain_linear_from_db(gain_db) / 256.0
        self.states = [_ChannelState() for _ in range(channels)]
        self.clipped = [0] * channels

    def process(self, x24: int, channel: int, frame_index: int) -> tuple[int, float, bool]:
        """处理一个样本，返回 ``(16 位输出码, 实际误差 y-t, 是否饱和)``。"""
        t = x24 * self.scale
        mode = self.mode
        efb_z: float | None = None

        if mode == MODE_TRUNC:
            q = math.floor(t)
        elif mode == MODE_ROUND:
            q = round_half_away(t)
        else:
            d = tpdf_dither(self.seed, channel, frame_index)
            if mode == MODE_TPDF:
                q = round_half_away(t + d)
            else:  # MODE_EFB
                st = self.states[channel]
                efb_z = t + st.feedback + d
                q = round_half_away(efb_z)

        y = clamp_s16(q)
        is_clipped = q != y
        if is_clipped:
            self.clipped[channel] += 1

        if mode == MODE_EFB:
            # 反馈量化残差 z-q（有界）；削顶钳位误差不进入反馈，防止风积
            self.states[channel].feedback = efb_z - q

        error = y - t
        return y, error, is_clipped
