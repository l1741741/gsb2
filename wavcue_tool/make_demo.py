#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""make_demo.py —— 自行生成 wavcue 演示用的双声道 WAV 样例（纯标准库）。

生成的样例包含：
  * 44.1 kHz / 16-bit / 双声道整数 PCM，时长 2 秒（88200 个采样帧）；
  * ``fmt `` PCM 块与 ``data`` 音频块（正弦测试音，左 440Hz / 右 660Hz）；
  * ``bext`` 广播扩展块，其中 OriginatorReference 写入素材编号
    ``MAT-47430-DEMO-0001``（广播扩展/素材编号信息会被 wavcue 逐字节保留）；
  * 一个奇数长度（5 字节载荷）的顶层无关块 ``XUNK``，带 1 字节填充；
  * 一个 ``LIST/INFO`` 块（证明工具不会把 INFO 列表误当成 adtl）；
  * ``cue `` 块：两个 ID 不同但位置相同的标记，都在第 44100 帧（1.0s）：
      - ID=1：单点，名称「剪辑点 A」（labl，UTF-8）；
      - ID=2：选段，长度 22050 帧（0.5s，ltxt purpose='rgn '），名称「选段 B」；
  * ``LIST/adtl`` 内除 labl/ltxt 外，还有两个未知子块 ``z9u1``（3 字节奇数
    载荷+填充）和 ``z9u2``（4 字节），用于验证奇数填充后后续子块不错位、
    未知子块被原样保留。

用法：
    python3 make_demo.py [输出路径] [--seconds 2.0]
默认输出到脚本目录下 demo_work/demo_sample.wav。
"""

from __future__ import annotations

import argparse
import array
import math
import os
import struct
import sys
import tempfile

SAMPLE_RATE = 44100
CHANNELS = 2
BITS = 16
FRAME_SIZE = CHANNELS * BITS // 8  # 4 字节/帧（立体声一帧 = 一个时间位置）

MATERIAL_NUMBER = "MAT-47430-DEMO-0001"


def riff_chunk(cid: bytes, payload: bytes) -> bytes:
    """构造一个完整 RIFF 块（含奇数填充）。"""
    pad = b"\x00" if len(payload) & 1 else b""
    return cid + struct.pack("<I", len(payload)) + payload + pad


def build_bext() -> bytes:
    """构造 602 字节定长广播音频扩展块数据（Broadcast Audio Extension）。"""
    description = "WavCue demo stereo sample".encode("utf-8")
    originator = b"wavcue-make-demo"
    reference = MATERIAL_NUMBER.encode("ascii")
    date = b"2026-12-03"          # 10 字节 YYYY-MM-DD
    time = b"12:00:00"             # 8 字节 HH:MM:SS

    def fixed(field: bytes, width: int) -> bytes:
        if len(field) > width:
            raise ValueError(f"bext 字段超长: {field!r} > {width}")
        return field + b"\x00" * (width - len(field))

    payload = b""
    payload += fixed(description, 256)   # Description
    payload += fixed(originator, 32)       # Originator
    payload += fixed(reference, 32)         # OriginatorReference = 素材编号
    payload += fixed(date, 10)             # OriginationDate
    payload += fixed(time, 8)              # OriginationTime
    payload += struct.pack("<Q", 0)        # TimeReference（采样数）
    payload += struct.pack("<H", 1)         # Version
    payload += b"\x00" * 64                 # UMID
    payload += b"\x00" * 190                # Reserved
    assert len(payload) == 602, len(payload)
    return riff_chunk(b"bext", payload)


def build_info_list() -> bytes:
    """构造 LIST/INFO（INAM + IART），内部子块均为偶长度。"""
    def info_sub(cid: bytes, text: str) -> bytes:
        return riff_chunk(cid, text.encode("utf-8") + b"\x00")

    body = b"INFO"
    body += info_sub(b"INAM", "WavCue 演示样例")
    body += info_sub(b"IART", "wavcue make_demo")
    return riff_chunk(b"LIST", body)


def build_adtl(data_offset: int, cue_position: int) -> bytes:
    """构造 LIST/adtl：两个同位置标记的名称/选段描述 + 两个未知子块。"""
    def labl(cue_id: int, text: str) -> bytes:
        return riff_chunk(b"labl", struct.pack("<I", cue_id)
                         + text.encode("utf-8") + b"\x00")

    def ltxt(cue_id: int, length: int, purpose: bytes = b"rgn ") -> bytes:
        # dwCuePointID, dwLength, dwPurpose, wCountry, wLanguage,
        # wDialect, wCodePage —— 固定 20 字节
        payload = struct.pack("<II4sHHHH", cue_id, length, purpose, 0, 0, 0, 0)
        return riff_chunk(b"ltxt", payload)

    body = b"adtl"
    body += labl(1, "剪辑点 A")
    body += ltxt(2, 22050)                 # 选段长度 0.5s = 22050 帧
    body += labl(2, "选段 B")
    # 奇数长度未知子块（3 字节载荷 -> 1 字节填充），后面紧跟一个偶数未知子块，
    # 用来验证填充跳过后子块定位仍然正确。
    body += riff_chunk(b"z9u1", b"\x01\x02\x03")
    body += riff_chunk(b"z9u2", b"OK!!")
    return riff_chunk(b"LIST", body)


def build_cue(cue_position: int, data_offset: int) -> bytes:
    """构造 cue 块：两个 ID 不同、位置相同（cue_position 帧）的点。"""
    def record(cue_id: int) -> bytes:
        return struct.pack(
            "<II4sIII",
            cue_id,          # dwName（cue ID）
            cue_position,    # dwPosition（采样帧）
            b"data",         # fccChunk
            data_offset,     # dwChunkStart：输出中 'data' FourCC 的文件偏移
            0,               # dwBlockStart
            cue_position,    # dwSampleOffset（PCM 下与 dwPosition 一致）
        )

    payload = struct.pack("<I", 2) + record(1) + record(2)
    return riff_chunk(b"cue ", payload)


def _write_pcm_blocks(fout, nframes: int, seconds: float) -> None:
    """分块生成交错立体声 16-bit PCM 并写出，内存只占一个块。"""
    block_frames = 4096
    written = 0
    while written < nframes:
        count = min(block_frames, nframes - written)
        samples = array.array("h")
        # 用每帧的全局时间相位，保证跨块波形连续
        for i in range(count):
            frame_index = written + i
            t = frame_index / SAMPLE_RATE
            left = int(0.25 * 32767 * math.sin(2.0 * math.pi * 440.0 * t))
            right = int(0.25 * 32767 * math.sin(2.0 * math.pi * 660.0 * t))
            samples.append(left)
            samples.append(right)
        if sys.byteorder != "little":
            samples.byteswap()
        fout.write(samples.tobytes())
        written += count


def build_sample(out_path: str, seconds: float = 2.0) -> str:
    nframes = int(round(SAMPLE_RATE * seconds))
    data_payload_size = nframes * FRAME_SIZE

    fmt_payload = struct.pack(
        "<HHIIHH",
        1,                            # wFormatTag = WAVE_FORMAT_PCM
        CHANNELS,                     # nChannels
        SAMPLE_RATE,                  # nSamplesPerSec
        SAMPLE_RATE * FRAME_SIZE,     # nAvgBytesPerSec
        FRAME_SIZE,                   # nBlockAlign
        BITS,                         # wBitsPerSample
    )
    fmt_chunk = riff_chunk(b"fmt ", fmt_payload)
    bext_chunk = build_bext()
    # 奇数长度的顶层无关块：5 字节载荷
    odd_unknown_chunk = riff_chunk(b"XUNK", b"\xDE\xAD\xBE\xEF\x00")
    info_chunk = build_info_list()

    # data 块在所有元数据块之后；先按占位 offset 构造 cue/adtl 以确定它们的长度，
    # 再算出 data 头偏移，最后用正确偏移重建 cue。
    adtl_chunk_placeholder = build_adtl(0, SAMPLE_RATE)
    cue_placeholder = build_cue(SAMPLE_RATE, 0)
    data_offset = (12
                   + len(fmt_chunk) + len(bext_chunk) + len(odd_unknown_chunk)
                   + len(info_chunk) + len(cue_placeholder)
                   + len(adtl_chunk_placeholder))
    cue_chunk = build_cue(SAMPLE_RATE, data_offset)
    adtl_chunk = build_adtl(data_offset, SAMPLE_RATE)
    # cue/adtl 内容长度不依赖 data_offset 数值，重建后长度应与占位一致
    assert len(cue_chunk) == len(cue_placeholder)
    assert len(adtl_chunk) == len(adtl_chunk_placeholder)

    data_chunk_header = (b"data" + struct.pack("<I", data_payload_size)
                         + (b"\x00" if data_payload_size & 1 else b""))
    data_span_len = 8 + data_payload_size + (data_payload_size & 1)

    riff_body_len = (4  # WAVE
                     + len(fmt_chunk) + len(bext_chunk) + len(odd_unknown_chunk)
                     + len(info_chunk) + len(cue_chunk) + len(adtl_chunk)
                     + data_span_len)
    total_size = 8 + riff_body_len

    out_dir = os.path.dirname(os.path.abspath(out_path))
    os.makedirs(out_dir, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".make-demo-", suffix=".wav.tmp",
                                    dir=out_dir)
    os.close(fd)
    try:
        os.chmod(tmp_path, 0o644)
    except OSError:
        pass
    try:
        with open(tmp_path, "wb") as f:
            f.write(b"RIFF")
            f.write(struct.pack("<I", riff_body_len))
            f.write(b"WAVE")
            f.write(fmt_chunk)
            f.write(bext_chunk)
            f.write(odd_unknown_chunk)
            f.write(info_chunk)
            f.write(cue_chunk)
            f.write(adtl_chunk)
            f.write(data_chunk_header)
            _write_pcm_blocks(f, nframes, seconds)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, out_path)
    except BaseException:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise

    assert os.path.getsize(out_path) == total_size, (
        os.path.getsize(out_path), total_size)
    return os.path.abspath(out_path)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="生成 wavcue 演示用双声道 WAV 样例")
    default_out = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                               "demo_work", "demo_sample.wav")
    parser.add_argument("output", nargs="?", default=default_out,
                        help=f"输出路径（默认 {default_out}）")
    parser.add_argument("--seconds", type=float, default=2.0,
                        help="音频时长秒数（默认 2.0）")
    args = parser.parse_args(argv)
    path = build_sample(args.output, seconds=args.seconds)
    print(f"已生成演示样例: {path}")
    print(f"  立体声 {SAMPLE_RATE}Hz/{BITS}-bit，{int(round(SAMPLE_RATE * args.seconds))} 帧；"
          f"含 bext 素材编号 {MATERIAL_NUMBER}、奇数块 XUNK、"
          f"两个同位置(44100 帧)标记 ID=1(单点) 与 ID=2(选段 22050 帧)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
