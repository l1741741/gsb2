"""PCMC 缓存的块内无损编码（纯标准库）。

每个声道的每个块独立编码，互不依赖：

* ``MODE_RAW`` ：直接存小端 int16 PCM；
* ``MODE_RICE``：首采样固定 16 位存种子，其余采样做一阶差分，
  差分经 Zigzag 映射为非负整数后用 Rice/Golomb 位编码；
  Rice 参数 ``k`` 在 0..16 中按实际比特代价逐块选取。

编码时会比较 Rice 段与原始 PCM 段的字节数，只有确实更小时才用
Rice，否则回退 RAW。因此高变化块（如极值交替）自动走原样存储，
而静音/恒定/缓慢变化段能获得数倍到十几倍的压缩。

立体声的两个声道分别调用本模块，故其中一路很复杂时，另一路的
压缩与还原都不受影响。
"""

from __future__ import annotations

import struct
from dataclasses import dataclass

MODE_RAW = 0
MODE_RICE = 1

MODE_NAMES = {MODE_RAW: "raw", MODE_RICE: "rice"}

MAX_RICE_K = 16


class CodecError(ValueError):
    """块码流本身非法（区别于外层 CRC 损坏）。"""


def zigzag_encode(n: int) -> int:
    """有符号整数 -> 非负 Zigzag 整数（差分范围在 int16 差值内）。"""
    return (n << 1) ^ (n >> 31)


def zigzag_decode(u: int) -> int:
    return (u >> 1) ^ -(u & 1)


class BitWriter:
    """MSB 优先的位写入器，末尾不足 8 位时左补 0 成字节。"""

    __slots__ = ("buf", "acc", "nbits")

    def __init__(self) -> None:
        self.buf = bytearray()
        self.acc = 0
        self.nbits = 0

    def write_bits(self, value: int, n: int) -> None:
        if n < 0:
            raise CodecError("write_bits: negative bit count")
        if n == 0:
            return
        self.acc = (self.acc << n) | (value & ((1 << n) - 1))
        self.nbits += n
        while self.nbits >= 8:
            self.nbits -= 8
            self.buf.append((self.acc >> self.nbits) & 0xFF)
            self.acc &= (1 << self.nbits) - 1

    def write_unary(self, q: int) -> None:
        """写 q 个 1 再加一个 0 作为一元码终止符。"""
        if q < 0:
            raise CodecError("negative unary quotient")
        if q:
            self.write_bits((1 << q) - 1, q)
        self.write_bits(0, 1)

    def bytes(self) -> bytes:
        out = bytes(self.buf)
        if self.nbits:
            out += bytes([(self.acc << (8 - self.nbits)) & 0xFF])
        return out


class BitReader:
    """与 BitWriter 配对的 MSB 优先位读取器。"""

    __slots__ = ("data", "pos", "acc", "nbits")

    def __init__(self, data: bytes) -> None:
        self.data = data
        self.pos = 0
        self.acc = 0
        self.nbits = 0

    def read_bits(self, n: int) -> int:
        if n == 0:
            return 0
        while self.nbits < n:
            if self.pos >= len(self.data):
                raise CodecError("位流意外结束")
            self.acc = (self.acc << 8) | self.data[self.pos]
            self.pos += 1
            self.nbits += 8
        self.nbits -= n
        value = (self.acc >> self.nbits) & ((1 << n) - 1)
        self.acc &= (1 << self.nbits) - 1
        return value

    def read_unary(self, max_q: int = 1_000_000) -> int:
        q = 0
        while self.read_bits(1) == 1:
            q += 1
            if q > max_q:
                raise CodecError("一元码过长，码流可能损坏")
        return q


@dataclass(frozen=True)
class ChannelSegment:
    mode: int
    data: bytes
    raw_bytes: int  # 该声道该块原始 int16 PCM 的字节数


def _rice_bit_cost(uz: list[int], k: int) -> int:
    # Rice 码字长度 = 商的一元码 (q+1 位) + k 位余数
    return sum((u >> k) + 1 + k for u in uz)


def encode_channel(samples) -> ChannelSegment:
    """编码一个声道的一个块（samples 为长度 n 的 int 序列）。"""
    n = len(samples)
    raw = struct.pack("<%dh" % n, *samples) if n else b""
    if n <= 1:
        # 单采样块没有差分可压，RAW 最省且最简单。
        return ChannelSegment(MODE_RAW, raw, len(raw))

    deltas = [samples[i] - samples[i - 1] for i in range(1, n)]
    uz = [zigzag_encode(d) for d in deltas]

    best_k = 0
    best_cost = None
    for k in range(MAX_RICE_K + 1):
        cost = _rice_bit_cost(uz, k)
        if best_cost is None or cost < best_cost:  # 平局取更小的 k
            best_cost = cost
            best_k = k

    writer = BitWriter()
    kmask = (1 << best_k) - 1
    for u in uz:
        writer.write_unary(u >> best_k)
        if best_k:
            writer.write_bits(u & kmask, best_k)
    stream = writer.bytes()

    # 段布局：u8 k | i16 种子(LE) | Rice 位流
    rice_seg = bytes([best_k]) + struct.pack("<h", samples[0]) + stream
    if len(rice_seg) < len(raw):
        return ChannelSegment(MODE_RICE, rice_seg, len(raw))
    return ChannelSegment(MODE_RAW, raw, len(raw))


def decode_channel(mode: int, seg: bytes, nframes: int) -> list[int]:
    """还原一个声道的一个块，返回长度 nframes 的 int16 采样列表。"""
    if nframes == 0:
        return []
    if mode == MODE_RAW:
        need = 2 * nframes
        if len(seg) < need:
            raise CodecError(f"RAW 段长度不足: {len(seg)} < {need}")
        return list(struct.unpack("<%dh" % nframes, seg[:need]))

    if mode == MODE_RICE:
        if len(seg) < 3:
            raise CodecError("RICE 段过短，缺少 k/种子")
        k = seg[0]
        if k > MAX_RICE_K:
            raise CodecError(f"非法 Rice 参数 k={k}")
        seed = struct.unpack_from("<h", seg, 1)[0]
        reader = BitReader(seg[3:])
        kmask = (1 << k) - 1
        out = [seed]
        prev = seed
        for _ in range(nframes - 1):
            q = reader.read_unary()
            remainder = reader.read_bits(k) if k else 0
            u = (q << k) | remainder
            cur = prev + zigzag_decode(u)
            if cur < -32768 or cur > 32767:
                raise CodecError(f"还原采样超出 int16 范围: {cur}")
            out.append(cur)
            prev = cur
        return out

    raise CodecError(f"未知声道编码模式: {mode}")
