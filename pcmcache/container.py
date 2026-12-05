"""PCMC —— 面向剪辑随机读取的分块无损缓存容器。

文件布局（全部小端）::

    头部（40 字节，HEADER_STRUCT）
    块记录 0 .. block_count-1（每条记录自描述、独立 CRC）
    块索引表（每条 INDEX_ENTRY_STRUCT = 24 字节）
    索引表 CRC32（u32）

头部字段::

    4s   magic        = b"PCMC"
    B    version      = 1
    B    channels     = 1 | 2
    H    reserved     = 0
    I    sample_rate
    I    block_frames （每块标称帧数；最后一块可更短）
    Q    total_frames （原始素材的采样帧数，每声道）
    I    block_count
    I    flags        = 0
    Q    index_offset

每条块记录::

    u32  body_len            （其后 body 的字节数）
    body:
      u32  block_index
      u32  start_frame       （该块在原素材中的起始帧，半开区间左端）
      u32  frame_count       （本块帧数；末块可能小于 block_frames）
      u32  payload_len
      payload:
        对每个声道重复: u8 mode | u32 seg_len | seg_bytes
        （mode 见 rice.MODE_RAW / MODE_RICE）
      u32  crc32             （对 block_index..payload 末尾求 CRC32）

索引项::

    Q record_offset   （块记录在文件中的字节偏移）
    I record_len      （整条记录含 body_len 前缀的总字节数）
    I start_frame
    I frame_count
    I payload_crc32   （payload 字节的 CRC32，便于快速比对）

关键性质：

* 块与块之间没有任何编码依赖（Rice 种子在每声道段内），
  区间解码只 seek 到索引指出的相交块，不需要先解码前面的块；
* 单块字节损坏只会让该块 CRC 失败并被定位到块号 + 原采样范围，
  不影响其它块的读取与还原。
"""

from __future__ import annotations

import os
import struct
import zlib
from dataclasses import dataclass, field

from .rice import MODE_NAMES, CodecError, decode_channel, encode_channel

MAGIC = b"PCMC"
VERSION = 1

HEADER_STRUCT = struct.Struct("<4sBBHIIQIIQ")
HEADER_SIZE = HEADER_STRUCT.size  # 40

INDEX_ENTRY_STRUCT = struct.Struct("<QIIII")
INDEX_ENTRY_SIZE = INDEX_ENTRY_STRUCT.size  # 24

RECORD_PREFIX_FIELDS = struct.Struct("<IIII")  # index, start, count, payload_len
CRC_STRUCT = struct.Struct("<I")
LENGTH_PREFIX_STRUCT = struct.Struct("<I")


class CacheError(Exception):
    """缓存文件级错误（魔数/版本/索引等无法继续的问题）。"""


class BlockCorrupt(CacheError):
    """某个块内容损坏或码流非法。"""

    def __init__(
        self,
        index: int,
        start: int,
        count: int,
        reason: str,
        *,
        stored_crc: int | None = None,
        computed_crc: int | None = None,
    ) -> None:
        self.index = index
        self.start = start
        self.count = count
        self.reason = reason
        self.stored_crc = stored_crc
        self.computed_crc = computed_crc
        span = f"[{start}, {start + count})"
        super().__init__(
            f"块 #{index} 损坏，原采样帧范围 {span}（{count} 帧）：{reason}"
        )


@dataclass(frozen=True)
class BlockInfo:
    index: int
    start: int
    count: int
    offset: int
    record_len: int
    payload_len: int
    payload_crc: int


@dataclass
class LoadedBlock:
    info: BlockInfo
    segments: list[tuple[int, bytes]]  # 每声道 (mode, segment bytes)


@dataclass
class BlockStatus:
    index: int
    start: int
    count: int
    ok: bool
    reason: str | None = None
    record_bytes: int = 0
    payload_bytes: int = 0
    modes: list[str] = field(default_factory=list)
    segment_bytes: list[int] = field(default_factory=list)


@dataclass
class VerifyReport:
    path: str
    sample_rate: int = 0
    channels: int = 0
    total_frames: int = 0
    block_frames: int = 0
    block_count: int = 0
    index_crc_ok: bool = True
    fatal: str | None = None
    blocks: list[BlockStatus] = field(default_factory=list)

    @property
    def bad_count(self) -> int:
        return sum(1 for b in self.blocks if not b.ok)

    @property
    def ok(self) -> bool:
        return self.fatal is None and self.index_crc_ok and self.bad_count == 0

    def to_dict(self) -> dict:
        return {
            "path": self.path,
            "format": "PCMC",
            "version": VERSION,
            "sample_rate": self.sample_rate,
            "channels": self.channels,
            "total_frames": self.total_frames,
            "block_frames": self.block_frames,
            "block_count": self.block_count,
            "index_crc_ok": self.index_crc_ok,
            "fatal": self.fatal,
            "bad_count": self.bad_count,
            "ok": self.ok,
            "blocks": [
                {
                    "index": b.index,
                    "start_frame": b.start,
                    "end_frame": b.start + b.count,
                    "frame_count": b.count,
                    "ok": b.ok,
                    "reason": b.reason,
                    "record_bytes": b.record_bytes,
                    "payload_bytes": b.payload_bytes,
                    "channel_modes": b.modes,
                    "channel_segment_bytes": b.segment_bytes,
                }
                for b in self.blocks
            ],
        }


@dataclass
class RangeResult:
    sample_rate: int
    channels: int
    total_frames: int
    start: int
    end: int
    frames: list[list[int]]  # 每声道、区间内的采样
    touched: list[BlockInfo]


def expected_block_span(index: int, block_frames: int, total_frames: int) -> tuple[int, int]:
    start = index * block_frames
    count = min(block_frames, total_frames - start)
    return start, count


def build_payload(channel_segments: list[tuple[int, bytes]]) -> bytes:
    out = bytearray()
    for mode, seg in channel_segments:
        out += struct.pack("<BI", mode, len(seg))
        out += seg
    return bytes(out)


def parse_payload(payload: bytes, channels: int, block_index: int, start: int, count: int) -> list[tuple[int, bytes]]:
    segments: list[tuple[int, bytes]] = []
    pos = 0
    for _c in range(channels):
        if pos + 5 > len(payload):
            raise BlockCorrupt(block_index, start, count, "声道段描述符被截断")
        mode = payload[pos]
        (seg_len,) = struct.unpack_from("<I", payload, pos + 1)
        pos += 5
        seg = payload[pos : pos + seg_len]
        if len(seg) != seg_len:
            raise BlockCorrupt(block_index, start, count, f"声道段数据被截断（{len(seg)}/{seg_len}）")
        segments.append((mode, seg))
        pos += seg_len
    if pos != len(payload):
        raise BlockCorrupt(block_index, start, count, f"payload 末尾有 {len(payload) - pos} 个多余字节")
    return segments


class CacheWriter:
    """顺序写缓存；调用方按块顺序 add_block，最后 close。"""

    def __init__(self, path: str, sample_rate: int, channels: int, total_frames: int, block_frames: int):
        if channels not in (1, 2):
            raise CacheError(f"仅支持单声道/立体声，得到 {channels}")
        if sample_rate <= 0:
            raise CacheError("采样率必须为正数")
        if block_frames < 1:
            raise CacheError("block_frames 必须 >= 1")
        if total_frames < 0:
            raise CacheError("total_frames 不能为负")
        self.path = path
        self.sample_rate = sample_rate
        self.channels = channels
        self.total_frames = total_frames
        self.block_frames = block_frames
        self.block_count = (total_frames + block_frames - 1) // block_frames if total_frames else 0
        self._f = open(path, "wb")
        # 头部先占位，close 时回填 index_offset。
        self._f.write(b"\0" * HEADER_SIZE)
        self._entries: list[tuple[int, int, int, int, int]] = []
        self.block_stats: list[dict] = []

    def __enter__(self) -> "CacheWriter":
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        if exc_type is None:
            self.close()
        else:
            self._f.close()

    def add_block(self, index: int, start: int, count: int, channel_samples: list[list[int]]) -> dict:
        if index != len(self._entries):
            raise CacheError(f"块必须按顺序写入：期望 #{len(self._entries)}，得到 #{index}")
        exp_start, exp_count = expected_block_span(index, self.block_frames, self.total_frames)
        if (start, count) != (exp_start, exp_count):
            raise CacheError(
                f"块 #{index} 范围应为 [{exp_start},{exp_start + exp_count})，"
                f"实际 [{start},{start + count})"
            )
        if len(channel_samples) != self.channels:
            raise CacheError("声道采样数与头部声道数不一致")
        for c, samples in enumerate(channel_samples):
            if len(samples) != count:
                raise CacheError(f"块 #{index} 声道 {c} 采样数 {len(samples)} != {count}")

        offset = self._f.tell()
        segments = [(seg.mode, seg.data) for seg in (encode_channel(s) for s in channel_samples)]
        payload = build_payload(segments)
        payload_crc = zlib.crc32(payload) & 0xFFFFFFFF

        prefix = RECORD_PREFIX_FIELDS.pack(index, start, count, len(payload))
        record_crc = zlib.crc32(prefix + payload) & 0xFFFFFFFF
        body = prefix + payload + CRC_STRUCT.pack(record_crc)
        record = LENGTH_PREFIX_STRUCT.pack(len(body)) + body
        self._f.write(record)

        self._entries.append((offset, len(record), start, count, payload_crc))
        stats = {
            "index": index,
            "start_frame": start,
            "end_frame": start + count,
            "frame_count": count,
            "record_bytes": len(record),
            "payload_bytes": len(payload),
            "channel_modes": [MODE_NAMES[m] for m, _ in segments],
            "channel_segment_bytes": [len(seg) for _, seg in segments],
        }
        self.block_stats.append(stats)
        return stats

    def close(self) -> None:
        if self._f.closed:
            return
        index_offset = self._f.tell()
        table = b"".join(INDEX_ENTRY_STRUCT.pack(*e) for e in self._entries)
        self._f.write(table)
        index_crc = zlib.crc32(table) & 0xFFFFFFFF
        self._f.write(CRC_STRUCT.pack(index_crc))

        header = HEADER_STRUCT.pack(
            MAGIC,
            VERSION,
            self.channels,
            0,  # reserved
            self.sample_rate,
            self.block_frames,
            self.total_frames,
            self.block_count,
            0,  # flags
            index_offset,
        )
        self._f.seek(0)
        self._f.write(header)
        self._f.close()


class CacheReader:
    """只读缓存；所有块读取都经过 CRC 校验。"""

    def __init__(self, path: str, *, check_index_crc: bool = True):
        self.path = path
        self._f = open(path, "rb")
        try:
            self._read_header()
            self._read_index(check_index_crc)
        except Exception:
            self._f.close()
            raise

    def __enter__(self) -> "CacheReader":
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.close()

    def close(self) -> None:
        if not self._f.closed:
            self._f.close()

    def _read_header(self) -> None:
        raw = self._f.read(HEADER_SIZE)
        if len(raw) < HEADER_SIZE:
            raise CacheError(f"{self.path}: 文件不足 {HEADER_SIZE} 字节，不是完整 PCMC 缓存")
        (
            magic,
            version,
            channels,
            _reserved,
            sample_rate,
            block_frames,
            total_frames,
            block_count,
            _flags,
            index_offset,
        ) = HEADER_STRUCT.unpack(raw)
        if magic != MAGIC:
            raise CacheError(f"{self.path}: 魔数错误 {magic!r}（期望 {MAGIC!r}），不是 PCMC 缓存")
        if version != VERSION:
            raise CacheError(f"{self.path}: 不支持的 PCMC 版本 {version}（本工具支持 {VERSION}）")
        if channels not in (1, 2):
            raise CacheError(f"{self.path}: 非法声道数 {channels}")
        if sample_rate <= 0 or block_frames < 1:
            raise CacheError(f"{self.path}: 头部采样率/块长非法")
        expected_count = (total_frames + block_frames - 1) // block_frames if total_frames else 0
        if block_count != expected_count:
            raise CacheError(
                f"{self.path}: 块数 {block_count} 与 total_frames={total_frames}/block_frames={block_frames} "
                f"推算的 {expected_count} 不一致"
            )
        self.version = version
        self.channels = channels
        self.sample_rate = sample_rate
        self.block_frames = block_frames
        self.total_frames = total_frames
        self.block_count = block_count
        self.index_offset = index_offset
        self.index_crc_ok = True

    def _read_index(self, check_crc: bool) -> None:
        self._f.seek(self.index_offset)
        table_size = self.block_count * INDEX_ENTRY_SIZE
        table = self._f.read(table_size)
        if len(table) != table_size:
            raise CacheError(f"{self.path}: 索引表被截断（{len(table)}/{table_size}）")
        self._f.seek(self.index_offset + table_size)
        crc_raw = self._f.read(CRC_STRUCT.size)
        if len(crc_raw) < CRC_STRUCT.size:
            raise CacheError(f"{self.path}: 缺少索引 CRC")
        (index_crc_stored,) = CRC_STRUCT.unpack(crc_raw)
        index_crc_computed = zlib.crc32(table) & 0xFFFFFFFF
        self.index_crc_ok = index_crc_stored == index_crc_computed
        if check_crc and not self.index_crc_ok:
            raise CacheError(
                f"{self.path}: 块索引表 CRC 不匹配（存储 0x{index_crc_stored:08x} / "
                f"计算 0x{index_crc_computed:08x}），索引可能已损坏"
            )

        self.blocks: list[BlockInfo] = []
        for i in range(self.block_count):
            (offset, record_len, start, count, payload_crc) = INDEX_ENTRY_STRUCT.unpack_from(
                table, i * INDEX_ENTRY_SIZE
            )
            exp_start, exp_count = expected_block_span(i, self.block_frames, self.total_frames)
            if (start, count) != (exp_start, exp_count):
                raise CacheError(
                    f"{self.path}: 索引项 #{i} 范围 [{start},{start + count}) 与推算 "
                    f"[{exp_start},{exp_start + exp_count}) 不符"
                )
            if offset < HEADER_SIZE or record_len < LENGTH_PREFIX_STRUCT.size + RECORD_PREFIX_FIELDS.size + CRC_STRUCT.size:
                raise CacheError(f"{self.path}: 索引项 #{i} 的偏移/长度非法")
            self.blocks.append(BlockInfo(i, start, count, offset, record_len, 0, payload_crc))

    def load_block(self, index: int) -> LoadedBlock:
        if not 0 <= index < self.block_count:
            raise CacheError(f"块号 {index} 超出范围 [0,{self.block_count})")
        info = self.blocks[index]
        self._f.seek(info.offset)
        length_prefix = self._f.read(LENGTH_PREFIX_STRUCT.size)
        if len(length_prefix) < LENGTH_PREFIX_STRUCT.size:
            raise BlockCorrupt(index, info.start, info.count, "记录长度前缀被截断")
        (body_len,) = LENGTH_PREFIX_STRUCT.unpack(length_prefix)
        body = self._f.read(body_len)
        if len(body) != body_len:
            raise BlockCorrupt(
                index, info.start, info.count, f"记录体被截断（读到 {len(body)}/{body_len} 字节）"
            )
        min_body = RECORD_PREFIX_FIELDS.size + CRC_STRUCT.size
        if body_len < min_body:
            raise BlockCorrupt(index, info.start, info.count, f"记录体长度 {body_len} 过小")

        block_index, start, count, payload_len = RECORD_PREFIX_FIELDS.unpack_from(body, 0)
        if block_index != index:
            raise BlockCorrupt(
                index, info.start, info.count, f"记录内块号 {block_index} 与索引块号 {index} 不符"
            )
        if (start, count) != (info.start, info.count):
            raise BlockCorrupt(
                index, info.start, info.count,
                f"记录内范围 [{start},{start + count}) 与索引 [{info.start},{info.start + info.count}) 不符",
            )
        expected_body_len = RECORD_PREFIX_FIELDS.size + payload_len + CRC_STRUCT.size
        if body_len != expected_body_len:
            raise BlockCorrupt(
                index, start, count,
                f"记录长度字段 {body_len} 与 payload_len={payload_len} 推算的 {expected_body_len} 不符",
            )

        payload = body[RECORD_PREFIX_FIELDS.size : RECORD_PREFIX_FIELDS.size + payload_len]
        (stored_crc,) = CRC_STRUCT.unpack_from(
            body, RECORD_PREFIX_FIELDS.size + payload_len
        )
        computed_crc = zlib.crc32(body[: RECORD_PREFIX_FIELDS.size + payload_len]) & 0xFFFFFFFF
        if stored_crc != computed_crc:
            raise BlockCorrupt(
                index, start, count,
                "记录 CRC32 校验失败，块内容已损坏或被改动",
                stored_crc=stored_crc,
                computed_crc=computed_crc,
            )

        payload_crc = zlib.crc32(payload) & 0xFFFFFFFF
        if payload_crc != info.payload_crc:
            # 记录 CRC 已覆盖 payload；此处仅作双保险。
            raise BlockCorrupt(
                index, start, count, "payload CRC 与索引项不一致",
                stored_crc=info.payload_crc, computed_crc=payload_crc,
            )

        segments = parse_payload(payload, self.channels, index, start, count)
        return LoadedBlock(
            info=BlockInfo(index, start, count, info.offset, info.record_len, payload_len, payload_crc),
            segments=segments,
        )

    def decode_block_samples(self, index: int) -> list[list[int]]:
        loaded = self.load_block(index)
        result: list[list[int]] = []
        for c, (mode, seg) in enumerate(loaded.segments):
            try:
                result.append(decode_channel(mode, seg, loaded.info.count))
            except CodecError as e:
                raise BlockCorrupt(
                    index, loaded.info.start, loaded.info.count, f"声道 {c} 码流还原失败：{e}"
                ) from e
        return result

    def decode_range(self, start: int, end: int) -> RangeResult:
        """解码半开帧区间 [start, end)，只读取相交的块。"""
        if not isinstance(start, int) or not isinstance(end, int):
            raise CacheError("区间端点必须是整数帧号")
        if start < 0 or end > self.total_frames or start > end:
            raise CacheError(
                f"非法区间 [{start}, {end})：缓存总帧数为 {self.total_frames}，要求 0 <= start <= end <= total"
            )
        if start == end:
            return RangeResult(
                self.sample_rate, self.channels, self.total_frames, start, end,
                [[] for _ in range(self.channels)], [],
            )

        first_block = start // self.block_frames
        last_block = (end - 1) // self.block_frames
        channels_out: list[list[int]] = [[] for _ in range(self.channels)]
        touched: list[BlockInfo] = []

        for bi in range(first_block, last_block + 1):
            info = self.blocks[bi]
            block_end = info.start + info.count
            samples = self.decode_block_samples(bi)  # 坏块在此抛 BlockCorrupt
            cut_lo = max(start, info.start) - info.start
            cut_hi = min(end, block_end) - info.start
            touched.append(info)
            for c in range(self.channels):
                channels_out[c].extend(samples[c][cut_lo:cut_hi])

        got = sum(len(ch) for ch in channels_out) // self.channels
        if got != end - start:
            raise CacheError(f"区间解码帧数不符：期望 {end - start}，得到 {got}")
        return RangeResult(
            self.sample_rate, self.channels, self.total_frames,
            start, end, channels_out, touched,
        )

    def verify_all(self) -> VerifyReport:
        report = VerifyReport(
            path=self.path,
            sample_rate=self.sample_rate,
            channels=self.channels,
            total_frames=self.total_frames,
            block_frames=self.block_frames,
            block_count=self.block_count,
            index_crc_ok=self.index_crc_ok,
        )
        for info in self.blocks:
            status = BlockStatus(
                index=info.index, start=info.start, count=info.count,
                ok=False, record_bytes=info.record_len,
            )
            try:
                loaded = self.load_block(info.index)
            except BlockCorrupt as e:
                status.reason = e.reason
                report.blocks.append(status)
                continue
            status.ok = True
            status.payload_bytes = loaded.info.payload_len
            status.modes = [MODE_NAMES[m] for m, _ in loaded.segments]
            status.segment_bytes = [len(seg) for _, seg in loaded.segments]
            report.blocks.append(status)
        return report


def verify_cache_file(path: str) -> VerifyReport:
    """供 CLI/自测使用：打开失败也返回报告而不是抛栈。"""
    try:
        reader = CacheReader(path)
    except CacheError as e:
        return VerifyReport(path=path, fatal=str(e), index_crc_ok=False)
    try:
        report = reader.verify_all()
    finally:
        reader.close()
    return report


def file_size(path: str) -> int:
    return os.path.getsize(path)
