#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""wavcue —— 本地 RIFF/WAVE cue 标记检查与更新工具（纯标准库）。

设计要点
--------
1. 只解析小端 RIFF/WAVE 的整数 PCM；采样位置与长度一律以「采样帧」计
   （立体声一帧 = 左右各一个采样，对应时间轴上的一个位置）。
2. 顶层块按 ``FourCC + size + data + 奇数字节填充`` 顺序流式遍历，
   所有不相关块（data / bext / INFO / 未知块……）在写出时按源文件字节区间
   原样复制，音频正文永不读入内存（固定 1 MiB 缓冲分块拷贝/比对）。
3. cue 与 LIST/adtl 是唯一会重建的块：
   - cue 记录按 ID 合并：清单 markers 按 ID upsert，remove 按 ID 删除；
   - adtl 内的 labl / ltxt / note 按 cue ID 关联，删除 ID 时清掉全部引用；
   - adtl 内不认识的子块（以及奇数长度子块的填充）按原始字节区间保留，
     遍历严格跳过 ``size + (size & 1)``，不会让后续子块错位。
4. 所有校验（结构边界、越界、ID 冲突、清单重复）都在创建临时文件之前完成；
   写出先落同目录临时文件 -> 回读校验 + 逐区间比对保留字节 -> os.replace
   原子替换，失败只删临时文件，源文件与已有成品不会被半截写入覆盖。
5. 同一清单重复应用是幂等的：合并以 ID 为键，重建结果确定，二次应用产物
   与首次产物逐字节一致。

命令
----
    python3 wavcue.py inspect <file.wav> [--json|--text]
    python3 wavcue.py update  <file.wav> <manifest.json> [-o out.wav]
                             [--dry-run] [--json|--text]

不带子命令且第一个参数是已存在的 .wav 路径时，等价于 inspect。
"""

from __future__ import annotations

import argparse
import json
import os
import stat
import struct
import sys
import tempfile
from dataclasses import dataclass, field
from typing import Any

# ---------------------------------------------------------------------------
# 常量
# ---------------------------------------------------------------------------

RIFF_MAGIC = b"RIFF"
WAVE_MAGIC = b"WAVE"
RIFX_MAGIC = b"RIFX"  # 大端，明确不支持

FMT_CHUNK = b"fmt "
DATA_CHUNK = b"data"
CUE_CHUNK = b"cue "
LIST_CHUNK = b"LIST"
ADTL_TYPE = b"adtl"
LABL_SUB = b"labl"
LTXT_SUB = b"ltxt"
NOTE_SUB = b"note"

PCM_FORMAT_TAG = 0x0001
EXTENSIBLE_FORMAT_TAG = 0xFFFE
# KSDATAFORMAT_SUBTYPE_PCM = {00000001-0000-0010-8000-00AA00389B71} 的线序字节
PCM_SUBTYPE_GUID = bytes(
    [0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00,
     0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71]
)

U32_MAX = 0xFFFFFFFF
COPY_BUFFER = 1 << 20  # 1 MiB，内存占用与音频时长无关

# 清单字段别名（规范名在前），方便不同来源的清单直接使用
ID_KEYS = ("id", "cue_id", "marker_id", "cuepoint_id", "dw_name")
POS_KEYS = ("position", "pos", "frame", "frame_position", "sample_position",
            "dw_position", "sample_offset")
LEN_KEYS = ("length", "len", "duration", "segment_length", "dw_length")
LABEL_KEYS = ("label", "name", "text", "title", "label_text")
MARKERS_KEYS = ("markers", "marker", "cue_points", "cuepoints", "points",
                "updates", "entries", "items")
REMOVE_KEYS = ("remove", "remove_ids", "removed", "delete", "deletions",
               "deleted")
REMOVE_ACTIONS = {"remove", "removed", "delete", "deleted", "drop"}

INSPECT_ALIASES = ("check", "list", "info", "read")
UPDATE_ALIASES = ("apply", "edit", "write", "modify")
ALL_COMMANDS = ("inspect",) + INSPECT_ALIASES + ("update",) + UPDATE_ALIASES


class WavCueError(Exception):
    """所有面向用户的可预期错误；消息里带块/清单位置。"""


# ---------------------------------------------------------------------------
# 基础小工具
# ---------------------------------------------------------------------------

def u16(b: bytes) -> int:
    return struct.unpack("<H", b)[0]


def u32(b: bytes) -> int:
    return struct.unpack("<I", b)[0]


def cid_str(cid: bytes) -> str:
    """把 FourCC 转成可打印表示，不可打印字符用 \\xNN 形式。"""
    try:
        s = cid.decode("latin-1")
    except Exception:  # pragma: no cover - latin-1 不会失败
        return cid.hex()
    out = []
    for ch in s:
        code = ord(ch)
        if 32 <= code < 127:
            out.append(ch)
        else:
            out.append(f"\\x{code:02x}")
    return "".join(out)


def read_exact(f, n: int, offset: int | None = None, what: str = "数据") -> bytes:
    if offset is not None:
        f.seek(offset)
    chunk = f.read(n)
    if len(chunk) != n:
        pos = f.tell() if offset is None else offset
        raise WavCueError(f"读取{what}失败：需要 {n} 字节，仅读到 {len(chunk)} 字节（offset={pos}）")
    return chunk


def read_chunk_payload(f, ch: "Chunk") -> bytes:
    f.seek(ch.data_offset)
    data = f.read(ch.size)
    if len(data) != ch.size:
        raise WavCueError(
            f"块 {cid_str(ch.cid)} @ 文件 offset {ch.offset} 的数据读取不完整："
            f"声明 {ch.size} 字节，实际读到 {len(data)} 字节")
    return data


def decode_text(raw: bytes) -> str:
    """解码 labl/note 文本：WAV 传统上是 NUL 结尾的 ANSI/UTF-8，本工具写出 UTF-8。"""
    b = raw.rstrip(b"\x00")
    try:
        return b.decode("utf-8")
    except UnicodeDecodeError:
        try:
            return b.decode("cp1252")
        except UnicodeDecodeError:
            return b.decode("latin-1")


def copy_range(fin, fout, offset: int, length: int) -> None:
    """分块复制源文件 [offset, offset+length)，缓冲固定 1MiB。"""
    fin.seek(offset)
    remaining = length
    while remaining > 0:
        buf = fin.read(min(COPY_BUFFER, remaining))
        if not buf:
            raise WavCueError(
                f"复制字节区间时意外 EOF：offset={offset} length={length}，剩余 {remaining}")
        fout.write(buf)
        remaining -= len(buf)


def compare_ranges(f1, off1: int, f2, off2: int, length: int,
                   label: str = "保留字节区间") -> None:
    """逐块比较两个文件的等长区间，不一致即报错（用于写出后校验）。"""
    f1.seek(off1)
    f2.seek(off2)
    remaining = length
    while remaining > 0:
        n = min(COPY_BUFFER, remaining)
        b1 = f1.read(n)
        b2 = f2.read(n)
        if b1 != b2:
            raise WavCueError(
                f"写出校验失败：{label} 不一致（源 offset={off1}，成品 offset={off2}，"
                f"区间长度 {length}）；为避免破坏原文件，成品不会替换目标路径")
        remaining -= len(b1)
        if len(b1) < n:
            raise WavCueError(f"写出校验失败：{label} 读取提前结束")


# ---------------------------------------------------------------------------
# 文件布局解析（只看块头，不读音频正文）
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class Chunk:
    cid: bytes
    offset: int        # FourCC 在文件中的起始偏移
    size: int          # 声明的数据长度（不含填充）
    data_offset: int   # 数据起始偏移
    pad: int           # 奇数 size 时的填充字节数（0 或 1）
    end: int           # 含填充在内的块结束偏移


@dataclass
class Layout:
    file_size: int
    riff_size: int
    riff_end: int      # 8 + riff_size
    chunks: list[Chunk]
    trailing: int      # riff_end 之后的游离字节数（通常为 0）


def parse_layout(path: str) -> Layout:
    try:
        file_size = os.path.getsize(path)
    except OSError as exc:
        raise WavCueError(f"无法访问 WAV 文件 {path}: {exc}") from exc

    with open(path, "rb") as f:
        head = read_exact(f, 12, 0, "RIFF 文件头")
        if head[:4] == RIFX_MAGIC:
            raise WavCueError("遇到大端 RIFX/WAVE；本工具仅支持小端 RIFF/WAVE")
        if head[:4] != RIFF_MAGIC:
            raise WavCueError(
                f"文件头不是 RIFF（offset=0，实际 FourCC={cid_str(head[:4])}）")
        riff_size = u32(head[4:8])
        if head[8:12] != WAVE_MAGIC:
            raise WavCueError(
                f"RIFF 类型不是 WAVE（offset=8，实际={cid_str(head[8:12])}）")

        riff_end = 8 + riff_size
        if riff_size > file_size - 8:
            raise WavCueError(
                f"RIFF size 字段（offset=4）声明 {riff_size} 字节，超出文件在该字段之后的"
                f"实际长度 {file_size - 8} 字节；块声明比剩余文件还长，已停止")

        chunks: list[Chunk] = []
        pos = 12
        idx = 0
        while pos < riff_end:
            if riff_end - pos < 8:
                raise WavCueError(
                    f"顶层块 #{idx} 的块头不完整：offset={pos}，RIFF 范围内只剩 "
                    f"{riff_end - pos} 字节（需要 8）；结构损坏，已停止")
            hdr = read_exact(f, 8, pos, f"块 #{idx} 头部")
            cid = hdr[:4]
            csize = u32(hdr[4:8])
            data_offset = pos + 8
            pad = csize & 1
            end = data_offset + csize + pad
            if end > riff_end:
                raise WavCueError(
                    f"顶层块 {cid_str(cid)} @ offset {pos}（块 #{idx}）声明数据长度 "
                    f"{csize}，含 {pad} 字节填充后结束于 {end}，超出 RIFF 结束位置 "
                    f"{riff_end}（文件大小 {file_size}）；块声明比剩余文件还长，已停止写出")
            chunks.append(Chunk(cid, pos, csize, data_offset, pad, end))
            pos = end
            idx += 1

        trailing = file_size - riff_end

    return Layout(file_size, riff_size, riff_end, chunks, trailing)


# ---------------------------------------------------------------------------
# fmt / cue / adtl 模型
# ---------------------------------------------------------------------------

@dataclass
class AudioInfo:
    tag: int
    channels: int
    sample_rate: int
    avg_bytes_per_sec: int
    block_align: int
    bits_per_sample: int
    frame_size: int          # 每个采样帧的字节数 = block_align（PCM）
    data_bytes: int
    total_frames: int        # data_bytes // frame_size，立体声按一帧计


@dataclass
class CuePoint:
    id: int
    position: int            # dwPosition，采样帧
    fcc_chunk: bytes
    chunk_start: int
    block_start: int
    sample_offset: int
    raw: bytes               # 原始 24 字节记录（仅供需要时参考）


@dataclass
class LtxtInfo:
    length: int              # dwLength，采样帧
    purpose: bytes
    suffix: bytes            # 原始 ltxt 数据的 [8:20]（purpose/country/language/...），更新时保留


@dataclass
class AdtlSub:
    cid: bytes
    file_offset: int         # 子块 FourCC 在源文件中的偏移
    size: int
    data: bytes
    span_len: int            # 8 + size + (size&1)，含填充的完整磁盘跨度


@dataclass
class AdtlModel:
    chunk: Chunk
    subs: list[AdtlSub]


@dataclass
class WavModel:
    path: str
    layout: Layout
    audio: AudioInfo
    data_chunk: Chunk
    cue_chunk: Chunk | None
    cues: list[CuePoint]
    adtl: AdtlModel | None
    labels: dict[int, str]
    segments: dict[int, LtxtInfo]
    notes: dict[int, str]


def parse_fmt(ch: Chunk, data: bytes) -> AudioInfo:
    loc = f"fmt 块 @ offset {ch.offset}"
    if len(data) < 16:
        raise WavCueError(f"{loc} 数据不足 16 字节（实际 {len(data)}）")
    tag, channels, rate, avg_bps, block_align, bits = struct.unpack("<HHIIHH", data[:16])

    is_pcm = tag == PCM_FORMAT_TAG
    if tag == EXTENSIBLE_FORMAT_TAG:
        # WAVEFORMATEXTENSIBLE: 16 字节 WAVEFORMAT + cbSize(2) + 22 字节扩展
        if len(data) >= 18:
            cb_size = u16(data[16:18])
            if cb_size >= 22 and len(data) >= 40 and data[24:40] == PCM_SUBTYPE_GUID:
                is_pcm = True
        if not is_pcm:
            guid = data[24:40].hex() if len(data) >= 40 else "(数据不足)"
            raise WavCueError(
                f"{loc} 是 WAVE_FORMAT_EXTENSIBLE(0xFFFE) 但 SubFormat 不是整数 PCM "
                f"GUID={guid}；本工具仅支持整数 PCM")
    elif tag != PCM_FORMAT_TAG:
        raise WavCueError(
            f"{loc} wFormatTag=0x{tag:04x} 不是整数 PCM（例如 3=IEEE float、"
            f"0x0011=IMA ADPCM、0x0055=MP3）；本工具仅支持小端 RIFF/WAVE 整数 PCM")

    if channels < 1:
        raise WavCueError(f"{loc} 声道数为 {channels}，非法")
    if rate < 1:
        raise WavCueError(f"{loc} 采样率为 {rate}，非法")

    frame_size = block_align
    if frame_size <= 0:
        frame_size = channels * ((bits + 7) // 8)
    if frame_size <= 0:
        raise WavCueError(f"{loc} nBlockAlign={block_align} 且位深={bits}，无法确定帧大小")

    return AudioInfo(
        tag=tag, channels=channels, sample_rate=rate,
        avg_bytes_per_sec=avg_bps, block_align=block_align,
        bits_per_sample=bits, frame_size=frame_size,
        data_bytes=0, total_frames=0,
    )


def parse_cue(f, ch: Chunk) -> list[CuePoint]:
    data = read_chunk_payload(f, ch)
    loc = f"cue 块 @ offset {ch.offset}"
    if len(data) < 4:
        raise WavCueError(f"{loc} 数据长度 {len(data)} < 4（缺少 cue 点数），结构损坏")
    count = u32(data[:4])
    needed = 4 + count * 24
    if len(data) != needed:
        raise WavCueError(
            f"{loc} 的 cue 点数={count}，按每条 24 字节应共 {needed} 字节，"
            f"但块实际数据为 {len(data)} 字节（chunk size={ch.size}）；结构损坏，已停止")
    points: list[CuePoint] = []
    for i in range(count):
        rec = data[4 + i * 24: 4 + (i + 1) * 24]
        cid, position, fcc, chunk_start, block_start, sample_offset = \
            struct.unpack("<II4sIII", rec)
        points.append(CuePoint(
            id=cid, position=position, fcc_chunk=fcc,
            chunk_start=chunk_start, block_start=block_start,
            sample_offset=sample_offset, raw=rec))
    return points


def parse_adtl(f, ch: Chunk) -> AdtlModel:
    data = read_chunk_payload(f, ch)
    loc = f"LIST/adtl 块 @ offset {ch.offset}"
    if len(data) < 4 or data[:4] != ADTL_TYPE:
        actual = cid_str(data[:4]) if len(data) >= 4 else "(不足 4 字节)"
        raise WavCueError(f"{loc} 的列表类型是 {actual!r}，不是 'adtl'")

    subs: list[AdtlSub] = []
    p = 4  # 跳过 listType
    idx = 0
    while p < len(data):
        if len(data) - p < 8:
            raise WavCueError(
                f"{loc} 第 {idx} 个子块头不完整：列表内 offset={p}，剩余 "
                f"{len(data) - p} 字节（需要 8）；奇数填充/声明可能错位，已停止")
        scid = data[p:p + 4]
        sub_size = u32(data[p + 4:p + 8])
        data_start = p + 8
        data_end = data_start + sub_size
        span_len = 8 + sub_size + (sub_size & 1)
        if data_end > len(data) or p + span_len > len(data):
            raise WavCueError(
                f"{loc} 子块 {cid_str(scid)} @ 列表内 offset {p}"
                f"（文件 offset {ch.data_offset + p}）声明 size={sub_size}，"
                f"含填充跨度 {span_len} 超出 LIST 数据长度 {len(data)}；"
                f"块声明比剩余容器还长，已停止")
        subs.append(AdtlSub(
            cid=scid,
            file_offset=ch.data_offset + p,
            size=sub_size,
            data=bytes(data[data_start:data_end]),
            span_len=span_len,
        ))
        p += span_len
        idx += 1
    return AdtlModel(chunk=ch, subs=subs)


def load_model(path: str) -> WavModel:
    """完整解析一个 WAV 的元数据布局；不读取 data 音频正文。"""
    layout = parse_layout(path)

    with open(path, "rb") as f:
        fmt_chunks = [c for c in layout.chunks if c.cid == FMT_CHUNK]
        if not fmt_chunks:
            raise WavCueError("文件中缺少 'fmt ' 块，无法确认 PCM 格式与采样帧大小")
        fmt_ch = fmt_chunks[0]
        audio = parse_fmt(fmt_ch, read_chunk_payload(f, fmt_ch))

        data_chunks = [c for c in layout.chunks if c.cid == DATA_CHUNK]
        if not data_chunks:
            raise WavCueError("文件中缺少 'data' 块，无法确定音频帧数与校验标记边界")
        data_ch = data_chunks[0]
        audio.data_bytes = data_ch.size
        audio.total_frames = data_ch.size // audio.frame_size
        # data 大小若不是帧大小整数倍，末尾残字节不计入帧位置（不影响块复制）
        if audio.total_frames == 0:
            raise WavCueError(
                f"data 块 {data_ch.size} 字节按帧大小 {audio.frame_size} 计算为 0 帧，"
                f"音频正文为空或格式参数异常")

        cue_ch = next((c for c in layout.chunks if c.cid == CUE_CHUNK), None)
        cues = parse_cue(f, cue_ch) if cue_ch is not None else []

        # 找 LIST/adtl：先只读每个 LIST 的前 4 字节列表类型，避免读入大 LIST
        adtl: AdtlModel | None = None
        adtl_count = 0
        for ch in layout.chunks:
            if ch.cid != LIST_CHUNK or ch.size < 4:
                continue
            list_type = read_exact(f, 4, ch.data_offset, "LIST 列表类型")
            if list_type == ADTL_TYPE:
                adtl_count += 1
                if adtl_count == 1:
                    adtl = parse_adtl(f, ch)
        if adtl_count > 1:
            raise WavCueError(
                f"文件中存在 {adtl_count} 个 LIST/adtl 块；本工具按单一 adtl 标签列表"
                f"处理，为避免丢失标记请先合并后再运行")

    labels: dict[int, str] = {}
    segments: dict[int, LtxtInfo] = {}
    notes: dict[int, str] = {}
    if adtl is not None:
        for sub in adtl.subs:
            if sub.size < 4:
                continue
            ref_id = u32(sub.data[:4])
            if sub.cid == LABL_SUB:
                labels[ref_id] = decode_text(sub.data[4:])
            elif sub.cid == LTXT_SUB and sub.size >= 20:
                seg_len = u32(sub.data[4:8])
                purpose = sub.data[8:12]
                segments[ref_id] = LtxtInfo(
                    length=seg_len, purpose=purpose, suffix=sub.data[8:20])
            elif sub.cid == NOTE_SUB:
                notes[ref_id] = decode_text(sub.data[4:])

    return WavModel(
        path=path, layout=layout, audio=audio, data_chunk=data_ch,
        cue_chunk=cue_ch, cues=cues, adtl=adtl,
        labels=labels, segments=segments, notes=notes)


# ---------------------------------------------------------------------------
# 清单解析
# ---------------------------------------------------------------------------

@dataclass
class MarkerOp:
    id: int
    position: int
    label: str | None = None
    label_set: bool = False
    length: int | None = None
    length_set: bool = False
    loc: str = ""


@dataclass
class Manifest:
    markers: list[MarkerOp]
    remove: list[int]


def _pick_key(entry: dict[str, Any], keys: tuple[str, ...]) -> tuple[Any, str | None]:
    for k in keys:
        if k in entry:
            return entry[k], k
    return None, None


def _validate_id(value: Any, loc: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise WavCueError(f"{loc}：ID 必须是整数，实际为 {value!r}")
    if not 0 <= value <= U32_MAX:
        raise WavCueError(f"{loc}：ID={value} 超出 uint32 范围 0..{U32_MAX}")
    return value


def _parse_marker_entry(entry: Any, loc: str) -> MarkerOp:
    if not isinstance(entry, dict):
        raise WavCueError(f"{loc}：标记项必须是 JSON 对象，实际为 {type(entry).__name__}")

    id_val, id_key = _pick_key(entry, ID_KEYS)
    if id_key is None:
        raise WavCueError(f"{loc}：缺少 ID 字段（接受 {', '.join(ID_KEYS)}）")
    marker_id = _validate_id(id_val, f"{loc}.{id_key}")

    pos_val, pos_key = _pick_key(entry, POS_KEYS)
    if pos_key is None or pos_val is None:
        raise WavCueError(
            f"{loc}（id={marker_id}）：缺少 position 采样帧位置字段"
            f"（接受 {', '.join(POS_KEYS)}）")
    if isinstance(pos_val, bool) or not isinstance(pos_val, int):
        raise WavCueError(f"{loc}.{pos_key}：位置必须是整数采样帧，实际为 {pos_val!r}")
    if not 0 <= pos_val <= U32_MAX:
        raise WavCueError(f"{loc}.{pos_key}={pos_val} 超出 uint32 范围")

    op = MarkerOp(id=marker_id, position=pos_val, loc=loc)

    len_val, len_key = _pick_key(entry, LEN_KEYS)
    if len_key is not None and len_val is not None:
        if isinstance(len_val, bool) or not isinstance(len_val, int):
            raise WavCueError(f"{loc}.{len_key}：选段长度必须是整数采样帧，实际为 {len_val!r}")
        if not 0 <= len_val <= U32_MAX:
            raise WavCueError(f"{loc}.{len_key}={len_val} 超出 uint32 范围")
        op.length = len_val
        op.length_set = True

    label_val, label_key = _pick_key(entry, LABEL_KEYS)
    if label_key is not None and label_val is not None:
        if not isinstance(label_val, str):
            raise WavCueError(f"{loc}.{label_key}：名称必须是字符串，实际为 {label_val!r}")
        if "\x00" in label_val:
            raise WavCueError(f"{loc}.{label_key}（id={marker_id}）：名称不能包含 NUL 字符")
        op.label = label_val
        op.label_set = True

    return op


def _parse_remove_list(raw: Any, loc: str) -> list[int]:
    if isinstance(raw, bool):
        raise WavCueError(f"{loc}：remove 必须是 ID 整数或 ID 数组")
    if isinstance(raw, int):
        return [_validate_id(raw, loc)]
    if isinstance(raw, list):
        ids: list[int] = []
        for i, item in enumerate(raw):
            item_loc = f"{loc}[{i}]"
            if isinstance(item, dict):
                val, key = _pick_key(item, ID_KEYS)
                if key is None:
                    raise WavCueError(f"{item_loc}：移除项缺少 ID 字段")
                ids.append(_validate_id(val, f"{item_loc}.{key}"))
            else:
                ids.append(_validate_id(item, item_loc))
        return ids
    raise WavCueError(f"{loc}：remove 必须是 ID 整数或数组，实际为 {type(raw).__name__}")


def parse_manifest_obj(obj: Any) -> Manifest:
    """解析清单 JSON 对象/数组为 Manifest，并做 ID 冲突检查。"""
    if isinstance(obj, list):
        entries: list[tuple[str, Any]] = [
            (f"manifest.markers[{i}]", e) for i, e in enumerate(obj)]
        remove_raw: Any = []
        remove_loc = "manifest.remove"
    elif isinstance(obj, dict):
        markers_raw = None
        used_key = None
        for k in MARKERS_KEYS:
            if k in obj:
                markers_raw = obj[k]
                used_key = k
                break
        if markers_raw is None:
            markers_raw = []
            used_key = "markers"

        remove_raw = []
        remove_key = None
        for k in REMOVE_KEYS:
            if k in obj:
                remove_raw = obj[k]
                remove_key = k
                break
        remove_loc = f"manifest.{remove_key}" if remove_key else "manifest.remove"

        if isinstance(markers_raw, dict):
            entries = [(f"manifest.{used_key}{{{key}}}", val)
                       for key, val in markers_raw.items()]
        elif isinstance(markers_raw, list):
            entries = [(f"manifest.{used_key}[{i}]", e)
                       for i, e in enumerate(markers_raw)]
        else:
            raise WavCueError(
                f"manifest.{used_key} 必须是数组（或 id->标记 的对象），"
                f"实际为 {type(markers_raw).__name__}")
    else:
        raise WavCueError("清单顶层必须是 JSON 对象（含 markers/remove）或标记数组")

    markers: list[MarkerOp] = []
    seen: set[int] = set()
    remove_ids: list[int] = []

    for loc, entry in entries:
        if isinstance(entry, dict):
            action = str(entry.get("action", entry.get("op", ""))).strip().lower()
            if action in REMOVE_ACTIONS:
                id_val, key = _pick_key(entry, ID_KEYS)
                if key is None:
                    raise WavCueError(f"{loc}：action=remove 的项缺少 ID 字段")
                remove_ids.append(_validate_id(id_val, f"{loc}.{key}"))
                continue
        op = _parse_marker_entry(entry, loc)
        if op.id in seen:
            prior = next(m.loc for m in markers if m.id == op.id)
            raise WavCueError(
                f"清单 ID 冲突：{op.loc} 引用的 id={op.id} 与 {prior} 重复；"
                f"同一份清单不能两次引用同一个 ID（请合并为一条）")
        seen.add(op.id)
        markers.append(op)

    if remove_raw:
        remove_ids.extend(_parse_remove_list(remove_raw, remove_loc))

    # 去重保持顺序
    remove: list[int] = []
    rseen: set[int] = set()
    for rid in remove_ids:
        if rid not in rseen:
            rseen.add(rid)
            remove.append(rid)

    marker_ids = {m.id for m in markers}
    for rid in remove:
        if rid in marker_ids:
            raise WavCueError(
                f"清单 ID 冲突：id={rid} 同时出现在 markers 更新项与 remove 移除列表中；"
                f"同一份清单对同一 ID 的操作必须唯一")

    return Manifest(markers=markers, remove=remove)


def load_manifest(path: str) -> Manifest:
    try:
        with open(path, "r", encoding="utf-8-sig") as f:
            text = f.read()
    except OSError as exc:
        raise WavCueError(f"无法读取清单 {path}: {exc}") from exc
    try:
        obj = json.loads(text)
    except json.JSONDecodeError as exc:
        raise WavCueError(
            f"清单 {path} 不是合法 JSON：{exc.msg}（第 {exc.lineno} 行第 {exc.colno} 列）") \
            from exc
    return parse_manifest_obj(obj)


# ---------------------------------------------------------------------------
# 输出计划：把「合并后的标记」编译成有序写出操作
# ---------------------------------------------------------------------------

@dataclass
class RawSpan:
    """从源文件逐字节复制的区间（顶层块整体或文件尾部）。"""
    off: int
    length: int
    out_off: int = 0
    tag: str = ""

    @property
    def span_len(self) -> int:
        return self.length


@dataclass
class BytesOp:
    data: bytes


@dataclass
class RangeOp:
    offset: int
    length: int


@dataclass
class BuiltChunk:
    """新构造的块：cid + size + 由 ops 组成的 payload + 奇数填充。"""
    cid: bytes
    payload_size: int
    ops: list[Any] = field(default_factory=list)
    out_off: int = 0

    @property
    def span_len(self) -> int:
        return 8 + self.payload_size + (self.payload_size & 1)


@dataclass
class Plan:
    items: list[Any]                 # RawSpan | BuiltChunk，按输出顺序
    tail: RawSpan | None
    riff_size: int
    total_size: int
    cue_specs: list[tuple[int, int]]  # (id, position)，最终 cue 记录顺序
    cue_item: BuiltChunk
    data_span: RawSpan


def make_subchunk_span(cid: bytes, data: bytes) -> bytes:
    """构造一个完整子块字节（含头、size、奇数填充）。"""
    pad = b"\x00" if len(data) & 1 else b""
    return cid + struct.pack("<I", len(data)) + data + pad


def make_labl_span(marker_id: int, text: str) -> bytes:
    payload = struct.pack("<I", marker_id) + text.encode("utf-8") + b"\x00"
    return make_subchunk_span(LABL_SUB, payload)


def make_ltxt_span(marker_id: int, length: int, suffix: bytes) -> bytes:
    if len(suffix) != 12:
        # suffix = purpose(4) + country(2)+language(2)+dialect(2)+codepage(2)
        suffix = b"rgn " + b"\x00" * 8
    payload = struct.pack("<II", marker_id, length) + suffix
    return make_subchunk_span(LTXT_SUB, payload)


DEFAULT_LTXT_SUFFIX = b"rgn " + b"\x00" * 8


def build_adtl_item(model: WavModel, manifest: Manifest,
                     upsert: dict[int, MarkerOp], remove_set: set[int]) -> BuiltChunk:
    ops: list[Any] = [BytesOp(ADTL_TYPE)]
    payload_size = 4
    have_labl: set[int] = set()
    have_ltxt: set[int] = set()

    if model.adtl is not None:
        for sub in model.adtl.subs:
            ref_id = u32(sub.data[:4]) if sub.size >= 4 else None

            if sub.cid == LABL_SUB and ref_id is not None:
                if ref_id in remove_set:
                    continue  # 删除 ID：名称子块一并清除
                m = upsert.get(ref_id)
                if m is not None and m.label_set:
                    if ref_id not in have_labl:
                        span = make_labl_span(ref_id, m.label or "")
                        ops.append(BytesOp(span))
                        payload_size += len(span)
                        have_labl.add(ref_id)
                    # 同一 ID 的重复 labl：第一条已替换，其余丢弃
                else:
                    # 不修改名称：原始 labl 字节区间原样保留
                    ops.append(RangeOp(sub.file_offset, sub.span_len))
                    payload_size += sub.span_len
                    have_labl.add(ref_id)

            elif sub.cid == LTXT_SUB and ref_id is not None:
                if ref_id in remove_set:
                    continue  # 删除 ID：选段描述一并清除
                m = upsert.get(ref_id)
                if m is not None and m.length_set:
                    if m.length > 0:
                        if ref_id not in have_ltxt:
                            suffix = sub.data[8:20] if sub.size >= 20 else DEFAULT_LTXT_SUFFIX
                            span = make_ltxt_span(ref_id, m.length, suffix)
                            ops.append(BytesOp(span))
                            payload_size += len(span)
                            have_ltxt.add(ref_id)
                        # 重复 ltxt 丢弃
                    else:
                        # length=0：选段降级为单点，移除 ltxt
                        continue
                else:
                    ops.append(RangeOp(sub.file_offset, sub.span_len))
                    payload_size += sub.span_len
                    have_ltxt.add(ref_id)

            elif sub.cid == NOTE_SUB and ref_id is not None:
                if ref_id in remove_set:
                    continue  # 删除 ID：备注也清掉，避免孤儿引用
                ops.append(RangeOp(sub.file_offset, sub.span_len))
                payload_size += sub.span_len

            else:
                # 不认识的子块（或无法解析 ID 的已知子块）：逐字节保留，
                # 其奇数填充已包含在 span_len 内，不会影响后续子块定位
                ops.append(RangeOp(sub.file_offset, sub.span_len))
                payload_size += sub.span_len

    # 为清单中新增/缺少对应描述的标记补 labl / ltxt（按清单顺序）
    for m in manifest.markers:
        if m.id in remove_set:
            continue
        if m.label_set and m.id not in have_labl:
            span = make_labl_span(m.id, m.label or "")
            ops.append(BytesOp(span))
            payload_size += len(span)
            have_labl.add(m.id)
        if m.length_set and m.length is not None and m.length > 0 \
                and m.id not in have_ltxt:
            span = make_ltxt_span(m.id, m.length, DEFAULT_LTXT_SUFFIX)
            ops.append(BytesOp(span))
            payload_size += len(span)
            have_ltxt.add(m.id)

    return BuiltChunk(LIST_CHUNK, payload_size, ops)


def build_plan(model: WavModel, manifest: Manifest) -> Plan:
    frames = model.audio.total_frames

    # ---- 边界校验（在任何写出动作之前）----
    for m in manifest.markers:
        if m.position > frames:
            raise WavCueError(
                f"清单 {m.loc}（id={m.id}）position={m.position} 越界："
                f"data 块 {model.audio.data_bytes} 字节 / 帧大小 "
                f"{model.audio.frame_size} = 共 {frames} 个采样帧，"
                f"合法位置范围为 0..{frames}；已停止写出")
        if m.length_set and m.length is not None and m.length > 0:
            end = m.position + m.length
            if end > frames:
                raise WavCueError(
                    f"清单 {m.loc}（id={m.id}）选段越界：position={m.position} + "
                    f"length={m.length} = 结束帧 {end}，超过音频总帧数 {frames}；"
                    f"已停止写出")

    upsert = {m.id: m for m in manifest.markers}
    remove_set = set(manifest.remove)
    existing_ids = [cp.id for cp in model.cues]
    existing_id_set = set(existing_ids)

    # ---- 最终 cue 记录顺序与 (id, position) ----
    cue_specs: list[tuple[int, int]] = []
    upsert_done: set[int] = set()
    for cp in model.cues:
        if cp.id in remove_set:
            continue
        m = upsert.get(cp.id)
        if m is not None:
            if cp.id in upsert_done:
                continue  # 源文件里的重复 ID 记录：更新只生效一次
            cue_specs.append((cp.id, m.position))
            upsert_done.add(cp.id)
        else:
            # 未提及的既有标记：ID/位置原样保留（记录随后统一规范化写出）
            cue_specs.append((cp.id, cp.position))
    for m in manifest.markers:
        if m.id not in existing_id_set:
            cue_specs.append((m.id, m.position))

    cue_payload_size = 4 + 24 * len(cue_specs)
    cue_item = BuiltChunk(CUE_CHUNK, cue_payload_size, ops=[])

    adtl_item: BuiltChunk | None = None
    items: list[Any] = []
    data_span: RawSpan | None = None

    for ch in model.layout.chunks:
        if ch.cid == CUE_CHUNK and model.cue_chunk is ch:
            items.append(cue_item)
        elif ch.cid == LIST_CHUNK and model.adtl is not None and model.adtl.chunk is ch:
            adtl_item = build_adtl_item(model, manifest, upsert, remove_set)
            items.append(adtl_item)
        elif ch is model.data_chunk:
            span = RawSpan(ch.offset, ch.end - ch.offset, tag="data")
            data_span = span
            items.append(span)
        else:
            # 其余所有顶层块（fmt / bext / INFO / 未知块……）整体逐字节复制
            items.append(RawSpan(ch.offset, ch.end - ch.offset,
                                 tag=cid_str(ch.cid)))

    if model.cue_chunk is None:
        # 源文件没有 cue 块：在末尾新增
        items.append(cue_item)
    if model.adtl is None:
        # 源文件没有 adtl 列表：新建（只包含本次清单需要的名称/选段）
        adtl_item = build_adtl_item(model, manifest, upsert, remove_set)
        items.append(adtl_item)

    if data_span is None:  # 理论上 load_model 已保证
        raise WavCueError("内部错误：未找到 data 块输出项")

    tail = RawSpan(model.layout.riff_end, model.layout.trailing, tag="tail") \
        if model.layout.trailing > 0 else None

    # ---- 计算输出布局与各块偏移 ----
    out_pos = 12  # RIFF(4)+size(4)+WAVE(4)
    for item in items:
        item.out_off = out_pos
        out_pos += item.span_len
    chunks_span = out_pos - 12
    riff_size = 4 + chunks_span  # WAVE FourCC + 全部顶层块
    if tail is not None:
        tail.out_off = out_pos
        total_size = out_pos + tail.length
    else:
        total_size = out_pos

    # ---- 用输出文件里 data 块头的实际偏移规范化 cue 记录 ----
    data_out_off = data_span.out_off
    recs = bytearray()
    for marker_id, position in cue_specs:
        recs += struct.pack(
            "<II4sIII",
            marker_id, position, DATA_CHUNK,
            data_out_off,   # dwChunkStart：输出中 'data' FourCC 的文件偏移
            0,              # dwBlockStart：PCM 下以整段 data 为块基准
            position,       # dwSampleOffset：帧位置（与 dwPosition 一致）
        )
    cue_item.ops = [BytesOp(struct.pack("<I", len(cue_specs)) + bytes(recs))]

    return Plan(items=items, tail=tail, riff_size=riff_size,
                total_size=total_size, cue_specs=cue_specs,
                cue_item=cue_item, data_span=data_span)


# ---------------------------------------------------------------------------
# 写出 + 校验 + 原子替换
# ---------------------------------------------------------------------------

def write_plan(src_path: str, tmp_path: str, plan: Plan) -> None:
    with open(src_path, "rb") as fin, open(tmp_path, "wb") as fout:
        fout.write(RIFF_MAGIC)
        fout.write(struct.pack("<I", plan.riff_size))
        fout.write(WAVE_MAGIC)
        for item in plan.items:
            if isinstance(item, RawSpan):
                copy_range(fin, fout, item.off, item.length)
            elif isinstance(item, BuiltChunk):
                if sum(_op_len(op) for op in item.ops) != item.payload_size:
                    raise WavCueError("内部错误：构造块 payload 长度与声明不一致")
                fout.write(item.cid)
                fout.write(struct.pack("<I", item.payload_size))
                for op in item.ops:
                    if isinstance(op, BytesOp):
                        fout.write(op.data)
                    elif isinstance(op, RangeOp):
                        copy_range(fin, fout, op.offset, op.length)
                    else:  # pragma: no cover
                        raise WavCueError("内部错误：未知写出操作")
                if item.payload_size & 1:
                    fout.write(b"\x00")  # RIFF 奇数填充字节（规范要求为 0）
            else:  # pragma: no cover
                raise WavCueError("内部错误：未知计划项")
        if plan.tail is not None:
            copy_range(fin, fout, plan.tail.off, plan.tail.length)
        fout.flush()
        os.fsync(fout.fileno())


def _op_len(op: Any) -> int:
    if isinstance(op, BytesOp):
        return len(op.data)
    if isinstance(op, RangeOp):
        return op.length
    raise WavCueError("内部错误：未知写出操作")


def verify_output(src_path: str, tmp_path: str, plan: Plan,
                  manifest: Manifest) -> None:
    """回读临时成品：结构可解析、标记合并结果正确、保留区间逐字节一致。"""
    if os.path.getsize(tmp_path) != plan.total_size:
        raise WavCueError(
            f"写出校验失败：临时文件大小 {os.path.getsize(tmp_path)} 与计划 "
            f"{plan.total_size} 不一致")

    m2 = load_model(tmp_path)
    spec_pos = dict(plan.cue_specs)
    got_pos = {cp.id: cp.position for cp in m2.cues}
    if set(got_pos) != set(spec_pos) or any(
            got_pos.get(i) != p for i, p in spec_pos.items()):
        raise WavCueError(
            "写出校验失败：回读 cue 标记的 ID/位置与清单合并结果不一致")

    upsert = {m.id: m for m in manifest.markers}
    for m in manifest.markers:
        if m.label_set and m2.labels.get(m.id) != (m.label or ""):
            raise WavCueError(f"写出校验失败：ID={m.id} 的名称回读不一致")
        if m.length_set:
            if m.length is not None and m.length > 0:
                seg = m2.segments.get(m.id)
                if seg is None or seg.length != m.length:
                    raise WavCueError(
                        f"写出校验失败：ID={m.id} 的选段长度回读不一致")
            elif m.id in m2.segments:
                raise WavCueError(
                    f"写出校验失败：ID={m.id} 应为单点，但仍存在 ltxt 选段描述")

    for rid in manifest.remove:
        if rid in got_pos or rid in m2.labels or rid in m2.segments or rid in m2.notes:
            raise WavCueError(
                f"写出校验失败：被移除的 ID={rid} 在 cue/labl/ltxt/note 中仍有残留")

    # 所有逐字节保留的顶层块与尾部区间，与源文件逐一比对
    with open(src_path, "rb") as fs, open(tmp_path, "rb") as ft:
        for item in plan.items:
            if isinstance(item, RawSpan):
                compare_ranges(fs, item.off, ft, item.out_off, item.length,
                               label=f"保留块 {item.tag or '?'}")
        if plan.tail is not None:
            compare_ranges(fs, plan.tail.off, ft, plan.tail.out_off,
                           plan.tail.length, label="RIFF 尾部游离字节")


def update_wav(src: str, manifest: Manifest | str,
               dst: str | None = None, dry_run: bool = False) -> dict[str, Any]:
    """应用清单；返回结果摘要。dst 为 None 时原子替换源文件。

    manifest 可以是清单文件路径、已解析的 Manifest，或直接是清单
    JSON 对应的 dict/list（便于作为库调用与测试）。
    """
    model = load_model(src)
    if isinstance(manifest, str):
        manifest = load_manifest(manifest)
    elif isinstance(manifest, (dict, list)):
        manifest = parse_manifest_obj(manifest)

    plan = build_plan(model, manifest)

    src_abs = os.path.abspath(src)
    dst_abs = os.path.abspath(dst) if dst else src_abs
    dst_dir = os.path.dirname(dst_abs) or "."
    if not os.path.isdir(dst_dir):
        raise WavCueError(f"输出目录不存在: {dst_dir}")

    present_ids = {cp.id for cp in model.cues}
    adtl_ids = set(model.labels) | set(model.segments) | set(model.notes)
    source_known_ids = present_ids | adtl_ids
    added = [m.id for m in manifest.markers if m.id not in present_ids]
    updated = [m.id for m in manifest.markers if m.id in present_ids]
    removed_applied = [rid for rid in manifest.remove if rid in source_known_ids]
    removed_missing = [rid for rid in manifest.remove if rid not in source_known_ids]

    summary = {
        "ok": True,
        "source": src_abs,
        "output": dst_abs,
        "dry_run": dry_run,
        "added": added,
        "updated": updated,
        "removed": removed_applied,
        "remove_not_present": removed_missing,
        "markers_total": len(plan.cue_specs),
        "output_bytes": plan.total_size,
    }

    if dry_run:
        return summary

    # 同目录临时文件：保证 os.replace 是同一文件系统内的原子操作
    fd, tmp_path = tempfile.mkstemp(prefix=".wavcue-", suffix=".tmp", dir=dst_dir)
    os.close(fd)
    # 权限沿用目标（源文件或既有成品）；新文件给常规 0644，便于素材交接
    try:
        if os.path.exists(dst_abs):
            tmp_mode = stat.S_IMODE(os.stat(dst_abs).st_mode)
        else:
            tmp_mode = 0o644
        os.chmod(tmp_path, tmp_mode)
    except OSError:
        pass
    try:
        write_plan(src_abs, tmp_path, plan)
        verify_output(src_abs, tmp_path, plan, manifest)
        os.replace(tmp_path, dst_abs)
        # 尽量落盘目录项（失败不影响正确性）
        try:
            dfd = os.open(dst_dir, os.O_RDONLY)
            try:
                os.fsync(dfd)
            finally:
                os.close(dfd)
        except OSError:
            pass
    except BaseException:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise

    return summary


# ---------------------------------------------------------------------------
# 检查输出
# ---------------------------------------------------------------------------

def inspect_wav(path: str) -> dict[str, Any]:
    m = load_model(path)
    a = m.audio
    markers: list[dict[str, Any]] = []
    for cp in m.cues:
        seg = m.segments.get(cp.id)
        is_segment = seg is not None and seg.length > 0
        length = seg.length if is_segment else None
        markers.append({
            "id": cp.id,
            "type": "segment" if is_segment else "point",
            "position": cp.position,
            "position_seconds": round(cp.position / a.sample_rate, 6),
            "length": length,
            "length_seconds": round(length / a.sample_rate, 6) if length is not None else None,
            "label": m.labels.get(cp.id),
            "note": m.notes.get(cp.id),
        })

    cue_ids = {cp.id for cp in m.cues}
    adtl_only: list[dict[str, Any]] = []
    for rid in sorted(set(m.labels) | set(m.segments) | set(m.notes)):
        if rid in cue_ids:
            continue
        seg = m.segments.get(rid)
        adtl_only.append({
            "id": rid,
            "label": m.labels.get(rid),
            "length": seg.length if seg is not None else None,
            "note": m.notes.get(rid),
        })

    return {
        "file": path,
        "riff_size": m.layout.riff_size,
        "audio": {
            "codec": "pcm",
            "format_tag": a.tag,
            "channels": a.channels,
            "sample_rate": a.sample_rate,
            "bits_per_sample": a.bits_per_sample,
            "block_align": a.block_align,
            "frame_size": a.frame_size,
            "data_bytes": a.data_bytes,
            "total_frames": a.total_frames,
            "duration_seconds": round(a.total_frames / a.sample_rate, 6),
        },
        "markers": markers,
        "adtl_only": adtl_only,
    }


def render_inspect_text(info: dict[str, Any]) -> str:
    a = info["audio"]
    lines = [
        f"文件: {info['file']}",
        f"音频: 整数 PCM {a['bits_per_sample']}-bit / {a['channels']} 声道 / "
        f"{a['sample_rate']} Hz；{a['total_frames']} 帧 "
        f"（{a['duration_seconds']:.3f} 秒，立体声一帧为一个位置）；"
        f"data={a['data_bytes']} 字节，frame_size={a['frame_size']}",
        f"标记共 {len(info['markers'])} 个（type=point 单点 / segment 选段）:",
    ]
    for mk in info["markers"]:
        if mk["type"] == "segment":
            kind = "选段"
            span = (f"长度 {mk['length']} 帧（{mk['length_seconds']:.3f}s），"
                    f"结束帧 {mk['position'] + mk['length']}")
        else:
            kind = "单点"
            span = "无长度"
        name = f"，名称={mk['label']!r}" if mk.get("label") is not None else ""
        note = f"，备注={mk['note']!r}" if mk.get("note") is not None else ""
        lines.append(
            f"  [{mk['id']:>6}] {kind} @ 帧 {mk['position']} "
            f"（{mk['position_seconds']:.3f}s） | {span}{name}{note}")
    for extra in info.get("adtl_only", []):
        lines.append(
            f"  [adtl 孤立项 id={extra['id']}] label={extra['label']!r} "
            f"length={extra['length']} note={extra['note']!r}（cue 中无对应 ID）")
    return "\n".join(lines)


def render_update_text(s: dict[str, Any]) -> str:
    lines = [
        "WAV 标记更新完成" + ("（dry-run，未写出）" if s["dry_run"] else ""),
        f"  源文件: {s['source']}",
        f"  输出  : {s['output']}",
        f"  新增 ID: {s['added'] or '（无）'}",
        f"  更新 ID: {s['updated'] or '（无）'}",
        f"  移除 ID: {s['removed'] or '（无）'}",
    ]
    if s["remove_not_present"]:
        lines.append(f"  清单要求移除但文件中不存在（幂等忽略）: {s['remove_not_present']}")
    lines.append(f"  成品标记总数: {s['markers_total']}；输出大小: {s['output_bytes']} 字节")
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="wavcue",
        description="检查/更新小端 RIFF/WAVE 整数 PCM 中的 cue 标记、名称(labl)与选段(ltxt)，"
                    "音频与无关块逐字节保留，清单按 ID 幂等合并。")
    sub = parser.add_subparsers(dest="command")

    p_ins = sub.add_parser(
        "inspect", aliases=INSPECT_ALIASES,
        help="读取并列出 cue 标记（区分单点/选段）")
    p_ins.add_argument("wav", help="待检查的 WAV 文件")
    p_ins.add_argument("--json", action="store_true",
                       help="以 JSON 输出（默认）")
    p_ins.add_argument("--text", action="store_true",
                       help="以人类可读文本输出")

    p_upd = sub.add_parser(
        "update", aliases=UPDATE_ALIASES,
        help="按 JSON 清单更新标记（按 ID upsert / remove 删除）")
    p_upd.add_argument("wav", help="源 WAV 文件")
    p_upd.add_argument("manifest", help="JSON 更新清单路径")
    p_upd.add_argument("-o", "--output", default=None,
                       help="输出 WAV 路径；缺省时在同目录写临时文件并原子替换源文件")
    p_upd.add_argument("--dry-run", action="store_true",
                      help="只校验并报告将要发生的变更，不写文件")
    p_upd.add_argument("--json", action="store_true",
                       help="以 JSON 输出结果摘要（默认）")
    p_upd.add_argument("--text", action="store_true",
                       help="以人类可读文本输出结果摘要")
    return parser


def main(argv: list[str] | None = None) -> int:
    if argv is None:
        argv = sys.argv[1:]
    # 便捷用法：wavcue.py <file.wav>  => inspect
    if argv and argv[0] not in ALL_COMMANDS and not argv[0].startswith("-"):
        argv = ["inspect"] + argv

    parser = _build_parser()
    args = parser.parse_args(argv)
    if args.command is None:
        parser.print_help()
        return 0

    try:
        if args.command in ("inspect",) + INSPECT_ALIASES:
            info = inspect_wav(args.wav)
            if args.text and not args.json:
                print(render_inspect_text(info))
            else:
                print(json.dumps(info, ensure_ascii=False, indent=2))
            return 0

        if args.command in ("update",) + UPDATE_ALIASES:
            summary = update_wav(args.wav, args.manifest,
                                 dst=args.output, dry_run=args.dry_run)
            if args.text and not args.json:
                print(render_update_text(summary))
            else:
                print(json.dumps(summary, ensure_ascii=False, indent=2))
            return 0

        parser.error(f"未知子命令: {args.command}")  # pragma: no cover
    except WavCueError as exc:
        print(f"错误: {exc}", file=sys.stderr)
        return 1
    except OSError as exc:
        print(f"错误: 操作系统失败: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
