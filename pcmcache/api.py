"""pcmcache 高层接口：WAV <-> PCMC 缓存、区间导出、校验与检视。"""

from __future__ import annotations

import os
from dataclasses import dataclass, field

from .container import (
    CacheReader,
    CacheWriter,
    VerifyReport,
    verify_cache_file,
)
from .wav import WavData, read_wav, write_wav

DEFAULT_BLOCK_FRAMES = 1024


@dataclass
class EncodeStats:
    input_path: str
    cache_path: str
    sample_rate: int
    channels: int
    total_frames: int
    block_frames: int
    block_count: int
    raw_pcm_bytes: int
    cache_bytes: int
    blocks: list[dict] = field(default_factory=list)

    @property
    def ratio(self) -> float:
        return self.cache_bytes / self.raw_pcm_bytes if self.raw_pcm_bytes else 0.0

    @property
    def saved_fraction(self) -> float:
        return 1.0 - self.ratio

    def mode_counts(self) -> dict[str, int]:
        counts: dict[str, int] = {}
        for b in self.blocks:
            for mode in b["channel_modes"]:
                counts[mode] = counts.get(mode, 0) + 1
        return counts

    def to_dict(self) -> dict:
        return {
            "input": self.input_path,
            "cache": self.cache_path,
            "sample_rate": self.sample_rate,
            "channels": self.channels,
            "total_frames": self.total_frames,
            "block_frames": self.block_frames,
            "block_count": self.block_count,
            "raw_pcm_bytes": self.raw_pcm_bytes,
            "cache_bytes": self.cache_bytes,
            "ratio": round(self.ratio, 4),
            "saved_fraction": round(self.saved_fraction, 4),
            "channel_segment_mode_counts": self.mode_counts(),
            "blocks": self.blocks,
        }


@dataclass
class DecodeReport:
    cache_path: str
    output_path: str | None
    sample_rate: int
    channels: int
    total_frames: int
    start: int
    end: int
    frames: int
    first: list[int]
    last: list[int]
    blocks: list[dict]

    def to_dict(self) -> dict:
        return {
            "cache": self.cache_path,
            "output": self.output_path,
            "sample_rate": self.sample_rate,
            "channels": self.channels,
            "total_frames": self.total_frames,
            "start_frame": self.start,
            "end_frame": self.end,
            "frame_count": self.frames,
            "first_sample": self.first,
            "last_sample": self.last,
            "touched_blocks": self.blocks,
        }


def encode_wav(
    wav_path: str,
    cache_path: str,
    block_frames: int = DEFAULT_BLOCK_FRAMES,
) -> EncodeStats:
    """把 16 位 PCM WAV 编码为 PCMC 缓存。"""
    wav: WavData = read_wav(wav_path)
    total = wav.nframes
    block_count = (total + block_frames - 1) // block_frames if total else 0

    try:
        with CacheWriter(
            cache_path,
            sample_rate=wav.sample_rate,
            channels=wav.channels,
            total_frames=total,
            block_frames=block_frames,
        ) as writer:
            for i in range(block_count):
                start = i * block_frames
                count = min(block_frames, total - start)
                block_samples = [wav.frames[c][start : start + count] for c in range(wav.channels)]
                writer.add_block(i, start, count, block_samples)
            block_stats = list(writer.block_stats)
    except BaseException:
        # 编码失败时不留下半成品缓存误导后续流程。
        try:
            os.remove(cache_path)
        except OSError:
            pass
        raise

    raw_pcm_bytes = total * wav.channels * 2
    cache_bytes = os.path.getsize(cache_path)
    return EncodeStats(
        input_path=wav_path,
        cache_path=cache_path,
        sample_rate=wav.sample_rate,
        channels=wav.channels,
        total_frames=total,
        block_frames=block_frames,
        block_count=block_count,
        raw_pcm_bytes=raw_pcm_bytes,
        cache_bytes=cache_bytes,
        blocks=block_stats,
    )


def decode_cache(
    cache_path: str,
    output_path: str | None = None,
    start: int | None = None,
    end: int | None = None,
) -> DecodeReport:
    """解码整个缓存或半开区间 [start, end)；给出 output 时写 WAV。

    区间解码只读取与 [start, end) 相交的块，不依赖、也不解码其之前的块。
    相交块若 CRC/码流损坏，抛出 BlockCorrupt（由调用方决定如何报告）。
    """
    with CacheReader(cache_path) as reader:
        lo = 0 if start is None else start
        hi = reader.total_frames if end is None else end
        result = reader.decode_range(lo, hi)
        touched = [
            {"index": b.index, "start_frame": b.start, "end_frame": b.start + b.count, "frame_count": b.count}
            for b in result.touched
        ]
        if output_path is not None:
            write_wav(output_path, result.sample_rate, result.channels, result.frames)
        first = [result.frames[c][0] for c in range(result.channels)] if result.frames and result.frames[0] else []
        last = [result.frames[c][-1] for c in range(result.channels)] if result.frames and result.frames[0] else []

    return DecodeReport(
        cache_path=cache_path,
        output_path=output_path,
        sample_rate=result.sample_rate,
        channels=result.channels,
        total_frames=result.total_frames,
        start=result.start,
        end=result.end,
        frames=result.end - result.start,
        first=first,
        last=last,
        blocks=touched,
    )


def verify_cache(cache_path: str) -> VerifyReport:
    """校验索引 CRC 与所有块的记录 CRC / 码流，返回结构化报告。"""
    return verify_cache_file(cache_path)
