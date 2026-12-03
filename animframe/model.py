"""核心数据模型。

时间内部一律用 :class:`fractions.Fraction` 表示毫秒，避免 APNG 分数延迟
（如 1/30 秒 = 100/3 毫秒）在累计与边界比较时产生浮点误差。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import IntEnum
from fractions import Fraction


class Disposal(IntEnum):
    """帧结束后的画布处置方式。

    数值刻意与 GIF 的 disposal code 对齐（0/1 留驻、2 恢复背景、3 恢复上一状态）；
    APNG 的 dispose_op（0/1/2）在解码时映射到本枚举（APNG 的 BACKGROUND=1 映射到
    这里的 ``BACKGROUND=2``，PREVIOUS=2 映射到 ``PREVIOUS=3``）。
    """

    LEAVE = 0
    BACKGROUND = 2
    PREVIOUS = 3

    @property
    def label(self) -> str:
        return {
            Disposal.LEAVE: "leave",
            Disposal.BACKGROUND: "background_restore",
            Disposal.PREVIOUS: "previous_restore",
        }[self]


class Blend(IntEnum):
    """帧像素与画布的混合方式（APNG blend_op；GIF 只有 1-bit 透明，等价于 OVER）。"""

    SOURCE = 0  # 整区域替换（含 alpha）
    OVER = 1  # 标准 source-over alpha 合成

    @property
    def label(self) -> str:
        return "source_replace" if self is Blend.SOURCE else "source_over"


@dataclass(frozen=True)
class RawFrame:
    """容器中第 ``index`` 个原始帧（按文件中出现顺序，0 起）。

    ``rgba`` 是该帧**局部矩形** ``(x, y, w, h)`` 自身的 RGBA 位图（长度 w*h*4），
    尚未与画布合成。透明像素 alpha=0。
    """

    index: int
    x: int
    y: int
    w: int
    h: int
    rgba: bytes
    #: 经零延时规则处理后的有效显示时长（毫秒，精确分数）
    delay_ms: Fraction
    #: 容器原始延迟换算成毫秒后的值（未做零延时替换）
    raw_delay_ms: Fraction
    #: 是否触发了零延时固定规则
    zero_delay: bool
    disposal: Disposal
    blend: Blend
    #: 容器里的原始 disposal / blend 码，供时间表追溯
    disposal_code: int
    blend_code: int
    #: 原始延迟的人类可读描述，如 "delay_cs=10" / "delay_num=1,delay_den=30"
    delay_raw_desc: str = ""
    #: DISPOSE_BACKGROUND 时该帧矩形恢复成的颜色；None 表示恢复为透明黑 (0,0,0,0)。
    #: 仅「全文件无透明信息的 GIF」会填成 GIF 逻辑屏幕背景色（不透明）。
    background_fill: tuple[int, int, int, int] | None = None

    @property
    def rect(self) -> tuple[int, int, int, int]:
        return self.x, self.y, self.x + self.w, self.y + self.h


@dataclass
class Source:
    """一个输入文件解码后的全部信息。"""

    path: str
    fmt: str  # 'gif' | 'apng' | 'png'
    width: int
    height: int
    frames: list[RawFrame]
    #: 容器循环次数（GIF NETSCAPE / APNG acTL）；None 表示未声明；0 通常表示无限循环
    loop_count: int | None = None
    #: GIF 逻辑屏幕背景色索引（LSD Background Color Index）
    background_index: int | None = None
    #: 全文件是否出现过透明色/alpha
    has_transparency: bool = False
    sha256: str = ""
    #: 零延时规则实际使用的默认毫秒数
    zero_delay_ms: Fraction = Fraction(100)
    parser: str = "animframe.stdlib"

    @property
    def total_duration_ms(self) -> Fraction:
        """单遍播放的累计有效时长（毫秒）。"""
        return sum((f.delay_ms for f in self.frames), Fraction(0))


@dataclass
class Slot:
    """展开后的一个「显示片段」：某一轮播放中的某个源帧在截取区间内的实际占用。"""

    slot_index: int  # 展开序列中的 1-based 序号（含轮次与截切）
    loop: int  # 第几轮播放，0 起
    source_index: int  # 对应 Source.frames 的原始帧号（0 起）
    keep_ms: Fraction  # 该片段保留的显示时长（首尾被切时为交集长度）
    src_lo_ms: Fraction  # 交集在单遍源时间轴上的起点
    src_hi_ms: Fraction  # 交集在单遍源时间轴上的终点
    t0_ms: Fraction  # 在展开输出时间轴上的起点
    t1_ms: Fraction  # 在展开输出时间轴上的终点

    @property
    def source_frame_number(self) -> int:
        return self.source_index + 1


@dataclass
class OutputRow:
    """一张输出 PNG 对应时间表中的一行（合并模式下一行可含多个 Slot）。"""

    index: int  # 1-based，与文件名 0001.png 的编号一致
    file: str
    rgba: bytes  # 完整画布 RGBA
    sha256: str
    t0_ms: Fraction
    t1_ms: Fraction
    sources: list[Slot] = field(default_factory=list)

    @property
    def duration_ms(self) -> Fraction:
        return self.t1_ms - self.t0_ms
