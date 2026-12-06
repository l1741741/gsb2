#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
mp4_sample_report.py — 普通(非分片) MP4 单视频轨逐样本查验命令(纯标准库)。

用途
----
展映机器上的短 MP4 片头画面与剪辑表帧号差几格时, 用本命令直接解析 MP4 容器
盒子(sample table / chunk offset / composition offset / edit list), 产出可与
剪辑表逐格对照的整数刻度报告与 CSV:

  * 样本序号(解码/表顺序)、文件偏移、字节数、关键样本标记;
    偏移落在媒体数据(mdat)范围之外时点名对应样本;
  * 轨道时间刻度(mdhd timescale)下的解码时间 DTS 与显示时间 PTS,
    支持无 ctts、ctts v0(无符号正偏移)、ctts v1(带符号偏移);
  * elst 中速率为 1.0 的剪辑段到影片时钟(mvhd timescale)的映射,
    覆盖片头空段(empty edit)、裁掉轨道前几帧、同一源区间多次出现;
    未被选入成片的样本在报告/CSV 中仍可追踪;
  * 按影片时间区间 [A, B)(右端开) 查询实际展示到的样本,
    样本只露出半段时同时给出可见部分与原始样本范围;
  * 生成 CSV 供后期筛选并打印摘要;
    截断表 / 分片 MP4 / 不支持的剪辑速率 / 多视频轨等情况给出明确原因,
    且不写出看似完整的 CSV。

用法示例
--------
  python3 mp4_sample_report.py inspect clip.mp4
  python3 mp4_sample_report.py inspect clip.mp4 --view present --csv clip.samples.csv
  python3 mp4_sample_report.py inspect clip.mp4 --query 3000:13000
  python3 mp4_sample_report.py inspect a.mp4 b.mp4 --csv ./csv_dir/

时间区间参数 --query A:B 的数字默认是影片时钟整数刻度(mvhd timescale);
带 s 后缀(或小数)按秒解释, 例如 --query 0:0.5s。

退出码
------
  0  报告正常生成
  1  用法 / IO 错误
  2  不支持的文件形态(分片、多视频轨、不支持的编辑速率等)
  3  盒子/表截断或结构损坏
  4  报告已生成, 但发现样本偏移超出媒体数据范围等数据异常
"""

from __future__ import annotations

import argparse
import csv
import dataclasses
import fractions
import os
import sys
import unicodedata
from pathlib import Path
from typing import Iterator, Optional

__version__ = "1.0.0"

# ---------------------------------------------------------------------------
# 错误与原因码
# ---------------------------------------------------------------------------

REASON_USAGE = "USAGE_ERROR"
REASON_IO = "IO_ERROR"
REASON_FRAGMENTED = "FRAGMENTED_MP4"
REASON_MULTI_VIDEO = "MULTIPLE_VIDEO_TRACKS"
REASON_NO_VIDEO = "NO_VIDEO_TRACK"
REASON_BAD_RATE = "UNSUPPORTED_EDIT_RATE"
REASON_TRUNCATED = "TRUNCATED_TABLE"
REASON_MALFORMED = "MALFORMED_BOX"
REASON_NO_MOOV = "MISSING_MOOV"


class AuditError(Exception):
    """所有可预期的查验失败; code 用于机器判读, exit_code 决定进程退出码。"""

    def __init__(self, message: str, code: str = REASON_MALFORMED, exit_code: int = 3):
        super().__init__(message)
        self.code = code
        self.exit_code = exit_code


Fraction = fractions.Fraction


def fmt_tick(v) -> str:
    """把整数或 Fraction 刻度格式化为可回算的字符串: 整数直接输出, 分数输出 n/d。"""
    if isinstance(v, int):
        return str(v)
    if isinstance(v, Fraction):
        if v.denominator == 1:
            return str(v.numerator)
        return f"{v.numerator}/{v.denominator}"
    return str(v)


def tick_float(v, timescale: int) -> str:
    """刻度 -> 秒(9 位小数), 仅为阅读方便; 回算请用整数刻度列。"""
    return f"{float(Fraction(v) / timescale):.9f}"


# ---------------------------------------------------------------------------
# 盒子(Box)底层读取
# ---------------------------------------------------------------------------

CONTAINER_TYPES = {
    b"moov", b"trak", b"edts", b"mdia", b"minf", b"stbl", b"dinf",
    b"mvex", b"moof", b"traf", b"mfra", b"udta", b"ilst", b"sinf",
    b"schi", b"dref", b"edts",
}


@dataclasses.dataclass
class BoxRef:
    type: bytes
    start: int          # 盒头起始偏移
    header_size: int    # 8 或 16(largesize)
    size: int           # 声明的盒总字节数(可能超出文件末尾)
    data_off: int       # 载荷起始
    end: int            # start + size

    @property
    def fourcc(self) -> str:
        return self.type.decode("latin1", errors="replace")


class MP4File:
    """按偏移读取 MP4 盒子; 不把整个文件读进内存。"""

    def __init__(self, path: str | os.PathLike):
        self.path = Path(path)
        try:
            self.f = self.path.open("rb")
        except OSError as e:
            raise AuditError(f"无法打开文件 {self.path}: {e}", REASON_IO, 1) from e
        self.size = self._seek_end()

    def _seek_end(self) -> int:
        self.f.seek(0, os.SEEK_END)
        return self.f.tell()

    def close(self) -> None:
        try:
            self.f.close()
        except OSError:
            pass

    def __enter__(self) -> "MP4File":
        return self

    def __exit__(self, *exc) -> None:
        self.close()

    def read_at(self, off: int, n: int) -> bytes:
        self.f.seek(off)
        chunk = self.f.read(n)
        if len(chunk) != n:
            raise AuditError(
                f"读取越界: 偏移 {off} 要求 {n} 字节, 实际 {len(chunk)} 字节 "
                f"(文件大小 {self.size})",
                REASON_TRUNCATED, 3,
            )
        return chunk

    def header_at(self, pos: int, bound: Optional[int] = None) -> BoxRef:
        """读取 pos 处的盒头。bound 为父容器/文件允许的结束边界。"""
        if pos < 0 or pos >= self.size:
            raise AuditError(
                f"盒头位置 {pos} 超出文件范围(文件大小 {self.size})",
                REASON_TRUNCATED, 3,
            )
        head = self.read_at(pos, 8)
        size = int.from_bytes(head[0:4], "big")
        typ = head[4:8]
        header_size = 8
        if size == 1:  # 64 位 largesize
            large = self.read_at(pos + 8, 8)
            size = int.from_bytes(large, "big")
            header_size = 16
        elif size == 0:  # 盒延伸到文件末尾
            size = self.size - pos
        if size < header_size:
            raise AuditError(
                f"盒 {typ.decode('latin1')} @{pos} 声明大小 {size} 小于盒头 {header_size}",
                REASON_MALFORMED, 3,
            )
        end = pos + size
        if bound is not None and end > bound:
            raise AuditError(
                f"盒 {typ.decode('latin1')} @{pos} 声明结束于 {end}, "
                f"超出容器边界 {bound}; 相关表可能被截断或盒子长度字段损坏",
                REASON_TRUNCATED, 3,
            )
        return BoxRef(typ, pos, header_size, size, pos + header_size, end)

    def top_boxes(self) -> list[BoxRef]:
        boxes: list[BoxRef] = []
        pos = 0
        while pos < self.size:
            b = self.header_at(pos, self.size)
            boxes.append(b)
            if b.size <= 0:
                break
            pos = b.end
        return boxes

    def children(self, box: BoxRef) -> list[BoxRef]:
        out: list[BoxRef] = []
        pos = box.data_off
        while pos < box.end:
            b = self.header_at(pos, box.end)
            out.append(b)
            pos = b.end
        return out

    def child(self, box: BoxRef, typ: bytes) -> Optional[BoxRef]:
        for b in self.children(box):
            if b.type == typ:
                return b
        return None

    def payload(self, box: BoxRef) -> bytes:
        n = box.size - box.header_size
        return self.read_at(box.data_off, n)

    def raw_box(self, box: BoxRef) -> bytes:
        return self.read_at(box.start, box.size)

    def find_path(self, path: tuple[bytes, ...]) -> Optional[BoxRef]:
        """从顶层开始按盒类型路径查找第一个匹配(仅沿已知容器递归)。"""
        if not path:
            return None
        current: list[BoxRef] = [b for b in self.top_boxes() if b.type == path[0]]
        for typ in path[1:]:
            nxt: list[BoxRef] = []
            for b in current:
                for ch in self.children(b):
                    if ch.type == typ:
                        nxt.append(ch)
            current = nxt
            if not current:
                return None
        return current[0]


# ---------------------------------------------------------------------------
# 表数据结构
# ---------------------------------------------------------------------------

@dataclasses.dataclass
class EditEntry:
    index: int            # elst 内序号(0 起)
    version: int
    duration_movie: int   # segment_duration, mvhd 刻度整数
    media_time: int       # media_time, mdhd 刻度有符号整数; -1 表示空段
    rate_raw: int         # media_rate 原始 u32(16.16)
    rate: Fraction        # 精确速率
    empty: bool
    m0: int               # 该段在影片时钟上的起点(累计 duration)
    m1: int               # 终点 m0 + duration

    @property
    def rate_text(self) -> str:
        if self.rate.denominator == 1:
            return f"{float(self.rate):.6f}".rstrip("0").rstrip(".")
        return f"{self.rate.numerator}/{self.rate.denominator}"


@dataclasses.dataclass
class Sample:
    idx: int              # 1-based 样本号 = stts/stsz/stco 表顺序 = 解码顺序
    dts: int              # 解码时间(mdhd 刻度)
    duration: int         # 该样本的 stts delta
    cttoff: int           # 合成偏移(mdhd 刻度, 有符号)
    pts: int              # 显示时间 = dts + cttoff
    size: int             # 字节数
    offset: int           # 样本在文件中的起始偏移
    chunk: int            # 所属块号(1 起)
    in_chunk: int         # 块内序号(0 起)
    key: bool             # 是否关键样本(stss; 无 stss 时全部为关键)
    offset_ok: bool = True
    offset_note: str = ""


@dataclasses.dataclass
class Violation:
    sample_idx: int
    offset: int
    end: int
    size: int
    reason: str


@dataclasses.dataclass
class Occurrence:
    """一个样本在某条编辑段中的一次可见映射(同一源样本可出现多次)。"""
    sample: Sample
    edit: Optional[EditEntry]
    edit_index: int       # -1 表示无编辑表时的隐式整轨映射
    media_lo: Fraction    # 与编辑源窗口重叠后的媒体区间
    media_hi: Fraction
    movie_lo: Fraction     # 映射到影片时钟(mvhd 刻度)
    movie_hi: Fraction
    full_in_edit: bool     # 该样本原始显示区间是否被编辑段完整覆盖
    cut_side: str          # none / start / end / both(相对样本原始区间)

    @property
    def partial(self) -> bool:
        return not self.full_in_edit


@dataclasses.dataclass
class QueryHit:
    occ: Occurrence
    q_lo: Fraction         # 与查询区间 [Q0,Q1) 的交集(影片刻度)
    q_hi: Fraction
    q_media_lo: Fraction   # 交集反算回媒体刻度
    q_media_hi: Fraction


@dataclasses.dataclass
class Report:
    path: Path
    file_size: int
    brands: str
    movie_timescale: int
    movie_duration: int
    media_timescale: int
    media_duration: int
    track_id: int
    codec: str
    handler: str
    samples: list[Sample]
    edits: list[EditEntry]
    implicit_edit: bool
    ctts_present: bool
    ctts_version: Optional[int]
    stss_present: bool
    chunk_offsets: list[int]
    mdat_ranges: list[tuple[int, int]]   # (载荷起点, 实际可用终点)
    mdat_declared_end: list[int]
    media_truncated: bool
    violations: list[Violation]
    occurrences: list[Occurrence]
    unused_indices: list[int]
    present_order: list[int]             # 1-based 样本号按 PTS 排序
    query: Optional[tuple[Fraction, Fraction]] = None
    hits: list[QueryHit] = dataclasses.field(default_factory=list)

    @property
    def has_range_violation(self) -> bool:
        return bool(self.violations)


# ---------------------------------------------------------------------------
# 表解析小工具
# ---------------------------------------------------------------------------

def _u8(b: bytes, o: int, what: str) -> int:
    if o + 1 > len(b):
        raise AuditError(f"{what} 字段截断: 需要偏移 {o} 起 1 字节, 盒载荷仅 {len(b)} 字节",
                         REASON_TRUNCATED, 3)
    return b[o]


def _u16(b: bytes, o: int, what: str) -> int:
    if o + 2 > len(b):
        raise AuditError(f"{what} 字段截断: 需要偏移 {o} 起 2 字节, 盒载荷仅 {len(b)} 字节",
                         REASON_TRUNCATED, 3)
    return int.from_bytes(b[o:o + 2], "big")


def _u24(b: bytes, o: int, what: str) -> int:
    if o + 3 > len(b):
        raise AuditError(f"{what} 字段截断: 需要偏移 {o} 起 3 字节, 盒载荷仅 {len(b)} 字节",
                         REASON_TRUNCATED, 3)
    return int.from_bytes(b[o:o + 3], "big")


def _u32(b: bytes, o: int, what: str) -> int:
    if o + 4 > len(b):
        raise AuditError(f"{what} 字段截断: 需要偏移 {o} 起 4 字节, 盒载荷仅 {len(b)} 字节",
                         REASON_TRUNCATED, 3)
    return int.from_bytes(b[o:o + 4], "big")


def _s32(b: bytes, o: int, what: str) -> int:
    v = _u32(b, o, what)
    return v - (1 << 32) if v >= (1 << 31) else v


def _u64(b: bytes, o: int, what: str) -> int:
    if o + 8 > len(b):
        raise AuditError(f"{what} 字段截断: 需要偏移 {o} 起 8 字节, 盒载荷仅 {len(b)} 字节",
                         REASON_TRUNCATED, 3)
    return int.from_bytes(b[o:o + 8], "big")


def _s64(b: bytes, o: int, what: str) -> int:
    v = _u64(b, o, what)
    return v - (1 << 64) if v >= (1 << 63) else v


def parse_timescale_duration(payload: bytes, box_name: str) -> tuple[int, int, int]:
    """解析 mvhd/mdhd, 返回 (version, timescale, duration)。"""
    if len(payload) < 4:
        raise AuditError(f"{box_name} 载荷过短", REASON_TRUNCATED, 3)
    version = payload[0]
    if version == 0:
        ts = _u32(payload, 12, f"{box_name}.timescale")
        dur = _u32(payload, 16, f"{box_name}.duration")
    elif version == 1:
        ts = _u32(payload, 20, f"{box_name}.timescale")
        dur = _u64(payload, 24, f"{box_name}.duration")
    else:
        raise AuditError(f"{box_name} version={version} 不受支持", REASON_MALFORMED, 3)
    if ts == 0:
        raise AuditError(f"{box_name} timescale 为 0, 无法建立时间刻度", REASON_MALFORMED, 3)
    return version, ts, dur


def parse_track_id(tkhd_payload: bytes) -> int:
    version = tkhd_payload[0] if tkhd_payload else 0
    if version == 1:
        return _u32(tkhd_payload, 20, "tkhd.track_ID")
    return _u32(tkhd_payload, 12, "tkhd.track_ID")


def parse_handler_type(hdlr_payload: bytes) -> str:
    # FullBox(4) + pre_defined(4) + handler_type(4)
    return hdlr_payload[8:12].decode("latin1", errors="replace")


def parse_stts(payload: bytes) -> list[tuple[int, int]]:
    cnt = _u32(payload, 4, "stts.entry_count")
    runs: list[tuple[int, int]] = []
    o = 8
    for i in range(cnt):
        n = _u32(payload, o, f"stts[{i}].sample_count")
        d = _u32(payload, o + 4, f"stts[{i}].sample_delta")
        runs.append((n, d))
        o += 8
    return runs


def expand_stts(runs: list[tuple[int, int]]) -> tuple[list[int], list[int]]:
    """返回每个样本的 (dts, duration), 按解码顺序。"""
    dts_list: list[int] = []
    dur_list: list[int] = []
    cur = 0
    for n, d in runs:
        if n > 1_000_000_000:
            raise AuditError(f"stts 段样本数 {n} 异常, 表可能损坏", REASON_MALFORMED, 3)
        for _ in range(n):
            dts_list.append(cur)
            dur_list.append(d)
            cur += d
    return dts_list, dur_list


def parse_ctts(payload: bytes) -> tuple[int, list[tuple[int, int]]]:
    """返回 (version, [(count, offset_raw)...]); v1 的偏移按有符号解释。"""
    version = payload[0]
    if version not in (0, 1):
        raise AuditError(f"ctts version={version} 不受支持", REASON_MALFORMED, 3)
    cnt = _u32(payload, 4, "ctts.entry_count")
    runs: list[tuple[int, int]] = []
    o = 8
    for i in range(cnt):
        n = _u32(payload, o, f"ctts[{i}].sample_count")
        if version == 0:
            off = _u32(payload, o + 4, f"ctts[{i}].composition_offset")
        else:
            off = _s32(payload, o + 4, f"ctts[{i}].composition_offset")
        runs.append((n, off))
        o += 8
    return version, runs


def expand_ctts(runs: list[tuple[int, int]], n_samples: int) -> list[int]:
    out: list[int] = []
    for n, off in runs:
        out.extend([off] * n)
    if len(out) != n_samples:
        raise AuditError(
            f"ctts 覆盖样本数 {len(out)} 与 stts/stsz 样本数 {n_samples} 不一致, 表可能截断",
            REASON_TRUNCATED, 3,
        )
    return out


def parse_stsc(payload: bytes) -> list[tuple[int, int, int]]:
    cnt = _u32(payload, 4, "stsc.entry_count")
    entries: list[tuple[int, int, int]] = []
    o = 8
    for i in range(cnt):
        first_chunk = _u32(payload, o, f"stsc[{i}].first_chunk")
        spc = _u32(payload, o + 4, f"stsc[{i}].samples_per_chunk")
        desc = _u32(payload, o + 8, f"stsc[{i}].sample_description_index")
        entries.append((first_chunk, spc, desc))
        o += 12
    return entries


def samples_per_chunk_map(stsc_entries: list[tuple[int, int, int]], n_chunks: int) -> list[int]:
    """每个块(1-based)对应的样本数; 按 ISO 规则取 first_chunk <= c 的最后一条。"""
    if not stsc_entries:
        raise AuditError("stsc 没有任何条目", REASON_TRUNCATED, 3)
    firsts = [e[0] for e in stsc_entries]
    if firsts[0] != 1:
        raise AuditError(f"stsc 首条 first_chunk={firsts[0]} 应为 1, 表结构异常",
                         REASON_MALFORMED, 3)
    out: list[int] = []
    for c in range(1, n_chunks + 1):
        spc = None
        for first_chunk, samples_per, _desc in stsc_entries:
            if first_chunk <= c:
                spc = samples_per
            else:
                break
        if spc is None or spc == 0:
            raise AuditError(f"块 {c} 在 stsc 中找不到有效的 samples_per_chunk",
                             REASON_TRUNCATED, 3)
        out.append(spc)
    return out


def parse_stsz(payload: bytes) -> list[int]:
    uniform = _u32(payload, 4, "stsz.sample_size")
    count = _u32(payload, 8, "stsz.sample_count")
    if uniform != 0:
        return [uniform] * count
    sizes: list[int] = []
    o = 12
    for i in range(count):
        sizes.append(_u32(payload, o, f"stsz[{i}].entry_size"))
        o += 4
    return sizes


def parse_stz2(payload: bytes) -> list[int]:
    # FullBox(4) + reserved u24 + field_size u8 @4
    field_size = _u8(payload, 7, "stz2.field_size")
    count = _u32(payload, 8, "stz2.sample_count")
    if field_size not in (4, 8, 16):
        raise AuditError(f"stz2 字段位宽 {field_size} 不受支持(仅 4/8/16)",
                         REASON_MALFORMED, 3)
    sizes: list[int] = []
    if field_size == 16:
        o = 12
        for i in range(count):
            sizes.append(_u16(payload, o, f"stz2[{i}]"))
            o += 2
    elif field_size == 8:
        o = 12
        for i in range(count):
            sizes.append(_u8(payload, o, f"stz2[{i}]"))
            o += 1
    else:  # 4 bit 打包, 每字节两个样本, 高 nibble 在前
        o = 12
        for i in range(count):
            b = _u8(payload, o + i // 2, f"stz2[{i}]")
            sizes.append((b >> 4) if i % 2 == 0 else (b & 0x0F))
    return sizes


def parse_stco(payload: bytes, wide: bool) -> list[int]:
    cnt = _u32(payload, 4, "stco.entry_count" if not wide else "co64.entry_count")
    offs: list[int] = []
    o = 8
    for i in range(cnt):
        if wide:
            offs.append(_u64(payload, o, f"co64[{i}]"))
            o += 8
        else:
            offs.append(_u32(payload, o, f"stco[{i}]"))
            o += 4
    return offs


def parse_stss(payload: bytes) -> set[int]:
    cnt = _u32(payload, 4, "stss.entry_count")
    out: set[int] = set()
    o = 8
    for i in range(cnt):
        out.add(_u32(payload, o, f"stss[{i}].sample_number"))
        o += 4
    return out


def parse_elst(payload: bytes) -> list[EditEntry]:
    version = payload[0] if payload else 0
    if version not in (0, 1):
        raise AuditError(f"elst version={version} 不受支持", REASON_MALFORMED, 3)
    cnt = _u32(payload, 4, "elst.entry_count")
    stride = 12 if version == 0 else 20  # duration + media_time + rate
    if len(payload) < 8 + cnt * stride:
        raise AuditError(
            f"elst 声明 {cnt} 条编辑, 但载荷只有 {len(payload)} 字节, "
            f"按 v{version} 每条 {stride} 字节需要 {8 + cnt * stride} 字节(编辑表截断)",
            REASON_TRUNCATED, 3,
        )
    edits: list[EditEntry] = []
    m0 = 0
    o = 8
    for i in range(cnt):
        if version == 0:
            dur = _u32(payload, o, f"elst[{i}].segment_duration")
            mt = _s32(payload, o + 4, f"elst[{i}].media_time")
            rate_raw = _u32(payload, o + 8, f"elst[{i}].media_rate")
        else:
            dur = _u64(payload, o, f"elst[{i}].segment_duration")
            mt = _s64(payload, o + 8, f"elst[{i}].media_time")
            rate_raw = _u32(payload, o + 16, f"elst[{i}].media_rate")
        rate = Fraction(rate_raw, 1 << 16)
        empty = (mt == -1)
        e = EditEntry(
            index=i, version=version, duration_movie=dur, media_time=mt,
            rate_raw=rate_raw, rate=rate, empty=empty, m0=m0, m1=m0 + dur,
        )
        # 本工具只支持速率恰为 1.0 的剪辑段; 其它速率明确报错且不产出报告
        if not empty and rate_raw != 0x00010000:
            raise AuditError(
                f"elst 第 {i + 1} 条剪辑段速率为 0x{rate_raw:08x} "
                f"(16.16 定点 = {float(rate):.6f}), 本工具仅支持速率 1.0; "
                "请先用支持变速的工具核对, 或移除该变速编辑后再查验",
                REASON_BAD_RATE, 2,
            )
        edits.append(e)
        m0 = e.m1
        o += stride
    return edits


# ---------------------------------------------------------------------------
# 核心分析
# ---------------------------------------------------------------------------

def _parse_brands(ftyp: Optional[BoxRef], mp4: MP4File) -> str:
    if ftyp is None:
        return "(无 ftyp)"
    p = mp4.payload(ftyp)
    if len(p) < 8:
        return "(ftyp 过短)"
    major = p[0:4].decode("latin1", "replace")
    compat = []
    for i in range(8, len(p) - 3, 4):
        compat.append(p[i:i + 4].decode("latin1", "replace"))
    return f"{major} / 兼容: {','.join(compat) if compat else '-'}"


def analyze(path: str | os.PathLike) -> Report:
    path = Path(path)
    with MP4File(path) as mp4:
        file_size = mp4.size
        tops = mp4.top_boxes()
        top_types = [b.type for b in tops]

        # --- 分片检测(硬拒绝) ---
        if b"moof" in top_types:
            raise AuditError(
                "文件含 moof 盒, 属于分片 MP4(fragmented); 本命令仅解析普通非分片 "
                "MP4 的 stts/stsz/stco 样本表, 分片样本位于 moof/traf/trun 中, "
                "不在本次支持范围",
                REASON_FRAGMENTED, 2,
            )
        moov = next((b for b in tops if b.type == b"moov"), None)
        if moov is None:
            raise AuditError("顶层缺少 moov 盒, 不是可解析的普通 MP4", REASON_NO_MOOV, 3)
        if mp4.child(moov, b"mvex") is not None:
            raise AuditError(
                "moov 内含 mvex 盒, 属于分片 MP4(即使没有顶层 moof); 本命令不支持",
                REASON_FRAGMENTED, 2,
            )

        ftyp = next((b for b in tops if b.type == b"ftyp"), None)
        brands = _parse_brands(ftyp, mp4)

        # --- 影片时钟 ---
        mvhd = mp4.child(moov, b"mvhd")
        if mvhd is None:
            raise AuditError("moov 下缺少 mvhd(影片头)", REASON_TRUNCATED, 3)
        _mv_ver, movie_ts, movie_dur = parse_timescale_duration(mp4.payload(mvhd), "mvhd")

        # --- 枚举轨道, 只接受恰好一个视频轨 ---
        traks = [b for b in mp4.children(moov) if b.type == b"trak"]
        video_tracks: list[tuple[BoxRef, str, int]] = []
        for trak in traks:
            mdia = mp4.child(trak, b"mdia")
            if mdia is None:
                continue
            hdlr = mp4.child(mdia, b"hdlr")
            if hdlr is None:
                continue
            handler = parse_handler_type(mp4.payload(hdlr))
            if handler == "vide":
                tkhd = mp4.child(trak, b"tkhd")
                track_id = parse_track_id(mp4.payload(tkhd)) if tkhd else 0
                video_tracks.append((trak, handler, track_id))
        if len(video_tracks) == 0:
            raise AuditError(
                "未找到 handler_type=vide 的视频轨; 本命令要求文件包含单视频轨",
                REASON_NO_VIDEO, 2,
            )
        if len(video_tracks) > 1:
            ids = ", ".join(str(tid) for _t, _h, tid in video_tracks)
            raise AuditError(
                f"发现 {len(video_tracks)} 条视频轨(track_id: {ids}); "
                "本命令按需求只支持单视频轨 MP4, 请先导出/分离其中一条视频轨再查验",
                REASON_MULTI_VIDEO, 2,
            )
        trak, handler, track_id = video_tracks[0]

        mdia = mp4.child(trak, b"mdia")
        mdhd = mp4.child(mdia, b"mdhd")
        if mdhd is None:
            raise AuditError("视频轨 mdia 下缺少 mdhd", REASON_TRUNCATED, 3)
        _md_ver, media_ts, media_dur = parse_timescale_duration(mp4.payload(mdhd), "mdhd")

        minf = mp4.child(mdia, b"minf")
        if minf is None:
            raise AuditError("视频轨 mdia 下缺少 minf", REASON_TRUNCATED, 3)
        stbl = mp4.child(minf, b"stbl")
        if stbl is None:
            raise AuditError("minf 下缺少 stbl 样本表盒", REASON_TRUNCATED, 3)

        def stbl_child(typ: bytes) -> Optional[BoxRef]:
            return mp4.child(stbl, typ)

        stsd = stbl_child(b"stsd")
        codec = "(未知)"
        if stsd is not None:
            sp = mp4.payload(stsd)
            # stsd: FullBox(4) + entry_count(4); 第一个样本条目在 +8, 其头 8 字节为 box
            if len(sp) >= 16:
                codec = sp[12:16].decode("latin1", "replace")

        stts_box = stbl_child(b"stts")
        if stts_box is None:
            raise AuditError("stbl 缺少 stts(解码时间到样本表), 无法建立样本时间",
                             REASON_TRUNCATED, 3)
        stts_runs = parse_stts(mp4.payload(stts_box))
        dts_list, dur_list = expand_stts(stts_runs)
        n = len(dts_list)
        if n == 0:
            raise AuditError("stts 样本总数为 0", REASON_MALFORMED, 3)

        ctts_box = stbl_child(b"ctts")
        ctts_present = ctts_box is not None
        ctts_version: Optional[int] = None
        if ctts_box is not None:
            ctts_version, ctts_runs = parse_ctts(mp4.payload(ctts_box))
            cttoff_list = expand_ctts(ctts_runs, n)
        else:
            cttoff_list = [0] * n

        stsz_box = stbl_child(b"stsz")
        stz2_box = stbl_child(b"stz2")
        if stsz_box is not None:
            size_list = parse_stsz(mp4.payload(stsz_box))
        elif stz2_box is not None:
            size_list = parse_stz2(mp4.payload(stz2_box))
        else:
            raise AuditError("stbl 缺少 stsz/stz2(样本大小表)", REASON_TRUNCATED, 3)
        if len(size_list) != n:
            raise AuditError(
                f"样本大小表条目数 {len(size_list)} 与 stts 样本数 {n} 不一致(表截断?)",
                REASON_TRUNCATED, 3,
            )

        stsc_box = stbl_child(b"stsc")
        if stsc_box is None:
            raise AuditError("stbl 缺少 stsc(样本到块映射)", REASON_TRUNCATED, 3)
        stsc_entries = parse_stsc(mp4.payload(stsc_box))

        stco_box = stbl_child(b"stco")
        co64_box = stbl_child(b"co64")
        if stco_box is not None:
            chunk_offsets = parse_stco(mp4.payload(stco_box), wide=False)
        elif co64_box is not None:
            chunk_offsets = parse_stco(mp4.payload(co64_box), wide=True)
        else:
            raise AuditError(
                "stbl 缺少 stco/co64(块偏移表); 若这是分片 MP4 请使用分片专用工具, "
                "本命令不支持",
                REASON_FRAGMENTED if mp4.child(moov, b"mvex") is not None else REASON_TRUNCATED,
                2 if mp4.child(moov, b"mvex") is not None else 3,
            )
        if not chunk_offsets:
            raise AuditError("stco/co64 块偏移表为空", REASON_TRUNCATED, 3)

        spc_per_chunk = samples_per_chunk_map(stsc_entries, len(chunk_offsets))

        stss_box = stbl_child(b"stss")
        stss_present = stss_box is not None
        key_set = parse_stss(mp4.payload(stss_box)) if stss_box is not None else None

        # --- 按 stsc + stco + stsz 计算每个样本的文件偏移 ---
        samples: list[Sample] = []
        si = 0
        for ci, chunk_off in enumerate(chunk_offsets, start=1):
            cur = chunk_off
            for in_chunk in range(spc_per_chunk[ci - 1]):
                if si >= n:
                    raise AuditError(
                        f"stsc 为块 {ci} 分配的样本超过 stts/stsz 样本总数 {n}(表不一致)",
                        REASON_TRUNCATED, 3,
                    )
                size = size_list[si]
                key = True if key_set is None else ((si + 1) in key_set)
                samples.append(Sample(
                    idx=si + 1, dts=dts_list[si], duration=dur_list[si],
                    cttoff=cttoff_list[si], pts=dts_list[si] + cttoff_list[si],
                    size=size, offset=cur, chunk=ci, in_chunk=in_chunk, key=key,
                ))
                cur += size
                si += 1
        if si != n:
            raise AuditError(
                f"stsc/stco 块表只覆盖 {si} 个样本, 但 stts/stsz 声明 {n} 个(表截断?)",
                REASON_TRUNCATED, 3,
            )

        # --- mdat 媒体数据范围与偏移校验 ---
        mdat_ranges: list[tuple[int, int]] = []
        mdat_declared_end: list[int] = []
        media_truncated = False
        for b in tops:
            if b.type != b"mdat":
                continue
            declared_end = b.end
            mdat_declared_end.append(declared_end)
            avail_end = min(declared_end, file_size)
            if declared_end > file_size:
                media_truncated = True
            mdat_ranges.append((b.data_off, avail_end))

        violations: list[Violation] = []
        for s in samples:
            end = s.offset + s.size
            inside = any(lo <= s.offset and end <= hi for lo, hi in mdat_ranges)
            if not inside:
                s.offset_ok = False
                notes = []
                if s.offset < 0:
                    notes.append("偏移为负")
                if s.offset >= file_size:
                    notes.append(f"偏移 {s.offset} 已到/超过文件末尾 {file_size}")
                elif mdat_ranges and not any(lo <= s.offset < hi for lo, hi in mdat_ranges):
                    notes.append("起始偏移不在任何 mdat 载荷区内")
                if mdat_ranges:
                    rng = "; ".join(f"mdat[{lo},{hi})" for lo, hi in mdat_ranges)
                    notes.append(f"媒体数据范围 {rng}")
                s.offset_note = "；".join(notes)
                violations.append(Violation(
                    sample_idx=s.idx, offset=s.offset, end=end, size=s.size,
                    reason=s.offset_note or "样本字节范围超出媒体数据区",
                ))

        # --- 编辑表(在已选中的唯一视频轨下查找, 避免命中其它 trak) ---
        edts = mp4.child(trak, b"edts")
        elst_box = mp4.child(edts, b"elst") if edts is not None else None
        implicit_edit = False
        if elst_box is not None:
            edits = parse_elst(mp4.payload(elst_box))
            if not edits:
                raise AuditError("elst 存在但 entry_count=0", REASON_MALFORMED, 3)
        else:
            # 无编辑表: 等价于一条覆盖整部影片、media_time=0、速率 1 的隐式编辑
            implicit_edit = True
            edits = [EditEntry(
                index=-1, version=0, duration_movie=movie_dur, media_time=0,
                rate_raw=0x00010000, rate=Fraction(1), empty=False,
                m0=0, m1=movie_dur,
            )]

        # --- 样本 -> 编辑段映射(有理精确运算) ---
        occurrences: list[Occurrence] = []
        used: set[int] = set()
        for s in samples:
            s_lo = Fraction(s.pts)
            s_hi = Fraction(s.pts + s.duration)
            for e in edits:
                if e.empty:
                    continue
                src_lo = Fraction(e.media_time)
                src_hi = src_lo + Fraction(e.duration_movie) * media_ts / movie_ts
                ov_lo = max(s_lo, src_lo)
                ov_hi = min(s_hi, src_hi)
                if ov_hi <= ov_lo:
                    continue
                # 媒体刻度 -> 影片刻度的线性映射(rate 已确保为 1)
                def to_movie(t: Fraction, e=e, src_lo=src_lo) -> Fraction:
                    return Fraction(e.m0) + (t - src_lo) * movie_ts / media_ts
                m_lo = to_movie(ov_lo)
                m_hi = to_movie(ov_hi)
                full = (ov_lo == s_lo and ov_hi == s_hi)
                if full:
                    cut = "none"
                else:
                    cut_start = ov_lo > s_lo
                    cut_end = ov_hi < s_hi
                    cut = "both" if cut_start and cut_end else ("start" if cut_start else "end")
                occurrences.append(Occurrence(
                    sample=s, edit=e, edit_index=e.index,
                    media_lo=ov_lo, media_hi=ov_hi,
                    movie_lo=m_lo, movie_hi=m_hi,
                    full_in_edit=full, cut_side=cut,
                ))
                used.add(s.idx)

        unused_indices = [s.idx for s in samples if s.idx not in used]
        present_order = [s.idx for s in sorted(samples, key=lambda x: (x.pts, x.idx))]

        return Report(
            path=path, file_size=file_size, brands=brands,
            movie_timescale=movie_ts, movie_duration=movie_dur,
            media_timescale=media_ts, media_duration=media_dur,
            track_id=track_id, codec=codec, handler=handler,
            samples=samples, edits=edits, implicit_edit=implicit_edit,
            ctts_present=ctts_present, ctts_version=ctts_version,
            stss_present=stss_present, chunk_offsets=chunk_offsets,
            mdat_ranges=mdat_ranges, mdat_declared_end=mdat_declared_end,
            media_truncated=media_truncated, violations=violations,
            occurrences=occurrences, unused_indices=unused_indices,
            present_order=present_order,
        )


# ---------------------------------------------------------------------------
# 区间查询
# ---------------------------------------------------------------------------

def parse_query_token(tok: str, movie_ts: int) -> Fraction:
    """解析一个区间端点。纯整数=影片刻度; 带 s/小数=秒。"""
    t = tok.strip()
    if not t:
        raise AuditError("查询区间端点为空", REASON_USAGE, 1)
    if t.endswith("s") or t.endswith("S"):
        sec = Fraction(t[:-1])
        return sec * movie_ts
    if "." in t:
        return Fraction(t) * movie_ts
    return Fraction(int(t, 10))


def parse_query(spec: str, movie_ts: int) -> tuple[Fraction, Fraction]:
    if ":" not in spec:
        raise AuditError(
            f"--query 格式应为 A:B(如 3000:13000 或 0:0.5s), 收到 {spec!r}",
            REASON_USAGE, 1,
        )
    a, b = spec.split(":", 1)
    q0 = parse_query_token(a, movie_ts)
    q1 = parse_query_token(b, movie_ts)
    if q1 <= q0:
        raise AuditError(f"查询区间右端必须大于左端: {spec!r}", REASON_USAGE, 1)
    return q0, q1


def apply_query(r: Report, q0: Fraction, q1: Fraction) -> list[QueryHit]:
    hits: list[QueryHit] = []
    for occ in sorted(r.occurrences, key=lambda o: (o.movie_lo, o.sample.idx, o.edit_index)):
        if occ.movie_hi <= q0 or occ.movie_lo >= q1:
            continue  # 右端开: 恰好在 q1 结束的样本仍算命中(交集非空), 起点==q1 排除
        q_lo = max(occ.movie_lo, q0)
        q_hi = min(occ.movie_hi, q1)
        if q_hi <= q_lo:
            continue

        def to_media(m: Fraction, occ=occ) -> Fraction:
            e = occ.edit
            src_lo = occ.media_lo  # 仅用于保持线性; 用编辑源窗口起点更稳:
            # 直接用 occurrence 自身的线性关系: media = media_lo + (m - movie_lo)*media_ts/movie_ts
            return occ.media_lo + (m - occ.movie_lo) * r.media_timescale / r.movie_timescale

        hits.append(QueryHit(
            occ=occ, q_lo=q_lo, q_hi=q_hi,
            q_media_lo=to_media(q_lo), q_media_hi=to_media(q_hi),
        ))
    return hits


# ---------------------------------------------------------------------------
# 终端文本报告
# ---------------------------------------------------------------------------

def _dw(s: str) -> int:
    return sum(2 if unicodedata.east_asian_width(c) in ("W", "F") else 1 for c in str(s))


def _pad(s, width: int) -> str:
    s = str(s)
    return s + " " * max(0, width - _dw(s))


def _table(headers: list[str], rows: list[list[str]]) -> str:
    widths = [_dw(h) for h in headers]
    for row in rows:
        for i, cell in enumerate(row):
            widths[i] = max(widths[i], _dw(cell))
    head = "  ".join(_pad(h, w) for h, w in zip(headers, widths))
    sep = "  ".join("─" * w for w in widths)
    body = ["  ".join(_pad(c, w) for c, w in zip(row, widths)) for row in rows]
    return "\n".join([head, sep] + body)


def _sec(v_ticks, ts: int) -> str:
    return tick_float(v_ticks, ts) + "s"


def _key_list(r: Report) -> str:
    ks = [str(s.idx) for s in r.samples if s.key]
    return ",".join(ks) if ks else "(无)"


def render_report(r: Report, view: str = "present",
                  query: Optional[tuple[Fraction, Fraction]] = None) -> str:
    out: list[str] = []
    bar = "=" * 78
    out.append(bar)
    out.append(f"MP4 逐样本查验报告  v{__version__}")
    out.append(f"文件: {r.path}")
    out.append(bar)

    # --- 文件 / 轨道 ---
    mdat_desc = "; ".join(
        f"mdat 载荷 [{lo},{hi})" + ("(声明结束 %d, 文件仅 %d 字节)" % (de, r.file_size)
                                    if de > r.file_size else "")
        for (lo, hi), de in zip(r.mdat_ranges, r.mdat_declared_end)
    ) or "(无 mdat)"
    out.append("[文件]")
    out.append(f"  大小 {r.file_size} 字节; 品牌 {r.brands}")
    if r.media_truncated:
        out.append("  ⚠ 检测到 mdat 声明大小超出文件末尾(媒体数据可能被截断)")
    out.append(f"  媒体数据区: {mdat_desc}")
    out.append("[轨道] 单视频轨 track_id={tid} handler={h} 编码={codec}".format(
        tid=r.track_id, h=r.handler, codec=r.codec))
    out.append(f"  影片时钟 mvhd timescale={r.movie_timescale}  "
               f"duration={fmt_tick(r.movie_duration)} ticks "
               f"({_sec(r.movie_duration, r.movie_timescale)})")
    out.append(f"  轨道时钟 mdhd timescale={r.media_timescale}  "
               f"duration={fmt_tick(r.media_duration)} ticks "
               f"({_sec(r.media_duration, r.media_timescale)})")
    out.append(f"  样本数 {len(r.samples)}; 关键样本 {sum(1 for s in r.samples if s.key)} 个 "
               f"(1-based: {_key_list(r)})")
    ctts_desc = ("无 ctts(全部偏移 0)" if not r.ctts_present
                 else f"ctts v{r.ctts_version}({'带符号 int32' if r.ctts_version == 1 else '无符号 u32'})")
    out.append(f"  合成偏移表: {ctts_desc}; 关键帧表 stss: "
               f"{'存在' if r.stss_present else '不存在(按规范全部样本视为关键)'}")
    out.append(f"  块偏移表: {len(r.chunk_offsets)} 个块 "
               f"({'stco u32' if all(o < (1 << 32) for o in r.chunk_offsets) else 'co64/stco'})")

    # --- 偏移校验 ---
    out.append("")
    out.append("[偏移校验]")
    if r.violations:
        out.append(f"  ✗ {len(r.violations)} 个样本的文件字节范围超出媒体数据范围:")
        for v in r.violations:
            out.append(f"    - 样本 #{v.sample_idx}: offset={v.offset}, size={v.size}, "
                       f"end={v.end} -> {v.reason}")
    else:
        out.append("  ✓ 全部样本的 [offset, offset+size) 均落在 mdat 媒体数据区内")

    # --- 编辑表 ---
    out.append("")
    out.append("[剪辑表 elst -> 影片时钟映射]")
    if r.implicit_edit:
        out.append("  (文件无 elst, 使用隐式整轨映射: media_time=0, rate=1)")
    erows = []
    for e in r.edits:
        m_sec = _sec(e.m1 - e.m0, r.movie_timescale)
        if e.empty:
            erows.append([
                f"#{e.index if e.index >= 0 else '隐式'}", "空段(empty)",
                f"[{fmt_tick(e.m0)},{fmt_tick(e.m1)})",
                f"{fmt_tick(e.m1 - e.m0)} ticks / {m_sec}",
                "-1", "-", "片头/片中空档, 不对应任何样本",
            ])
        else:
            src_hi = Fraction(e.media_time) + Fraction(e.duration_movie) * r.media_timescale / r.movie_timescale
            erows.append([
                f"#{e.index}", f"rate={e.rate_text}",
                f"[{fmt_tick(e.m0)},{fmt_tick(e.m1)})",
                f"{fmt_tick(e.m1 - e.m0)} ticks / {m_sec}",
                fmt_tick(e.media_time),
                f"[{fmt_tick(Fraction(e.media_time))},{fmt_tick(src_hi)})",
                f"原始 rate_raw=0x{e.rate_raw:08x}",
            ])
    out.append(_table(
        ["编辑", "类型/速率", "影片区间(mvhd ticks)", "段长", "media_time(mdhd)", "映射源窗口(mdhd)", "备注"],
        erows,
    ))

    # --- 诊断结论(直接回答: 显示顺序变了 vs 片头留空) ---
    out.append("")
    out.append("[诊断: 画面与表记帧号错位的来源]")
    order_changed = r.present_order != list(range(1, len(r.samples) + 1))
    offs = [s.cttoff for s in r.samples]
    if r.ctts_present and any(o != 0 for o in offs):
        out.append(f"  • 显示顺序≠解码顺序: {'是' if order_changed else '否'}。"
                   f"PTS 显示次序(1-based 样本号) = {','.join(map(str, r.present_order))}")
        out.append(f"    ctts 偏移范围 [{min(offs)}, {max(offs)}] mdhd ticks; "
                   f"若剪辑表按样本表/解码顺序记帧号, 实际画面会因重排相差若干格。")
    else:
        out.append("  • 显示顺序与解码顺序一致(无有效 ctts 偏移), 错位不是由 B 帧重排引起。")

    # 开头连续空段(片头空档)
    gap = 0
    for e in r.edits:
        if e.empty:
            gap += e.duration_movie
        else:
            break
    if gap > 0:
        first_dur = r.samples[0].duration if r.samples else 0
        frames = Fraction(gap, first_dur) if first_dur else None
        fr = f"≈ {fmt_tick(frames)} 个首样本时长({first_dur} ticks/格)" if frames is not None else ""
        out.append(f"  • 轨道开头存在剪辑空段: {gap} movie ticks = {_sec(gap, r.movie_timescale)} {fr}; "
                   f"影片时钟前 {gap} 刻度没有任何画面, 剪辑表若从 0 记帧会与实际片头差这几格。")
    for e in r.edits:
        if e.empty and e.m0 > 0:
            out.append(f"  • 片中空段编辑 #{e.index}: 影片区间 [{e.m0},{e.m1}) "
                       f"({_sec(e.duration_movie, r.movie_timescale)})")

    # 逐编辑段说明切点: 用实际 occurrence 判断是边界裁剪还是切进样本中间
    for e in r.edits:
        if e.empty:
            continue
        occs_e = [o for o in r.occurrences if o.edit_index == e.index]
        partial_occs = [o for o in occs_e if o.partial]
        if partial_occs:
            for o in partial_occs:
                s = o.sample
                out.append(
                    f"  • 编辑 #{e.index} 切进样本 #{s.idx} 中间(半段样本): "
                    f"原始显示范围 [{s.pts},{s.pts + s.duration}) mdhd; "
                    f"该段实际可见媒体范围 [{fmt_tick(o.media_lo)},{fmt_tick(o.media_hi)}) "
                    f"(切点侧={o.cut_side}), 对应影片区间 "
                    f"[{fmt_tick(o.movie_lo)},{fmt_tick(o.movie_hi)}) mvhd。"
                )
        else:
            t0 = Fraction(e.media_time)
            start_at = next((s for s in r.samples if Fraction(s.pts) == t0), None)
            end_at = next((s for s in r.samples if Fraction(s.pts + s.duration) == t0), None)
            if start_at is not None:
                prev = next((s for s in r.samples
                             if s.pts + s.duration == start_at.pts and s.idx != start_at.idx), None)
                if prev is not None:
                    tail = f"(即样本 #{prev.idx} 的显示结束边界)"
                elif start_at.idx == min(s.idx for s in r.samples):
                    tail = "(首个样本的显示起点)"
                else:
                    tail = ""
                out.append(f"  • 编辑 #{e.index} 起点 media_time={e.media_time} 对齐样本 "
                           f"#{start_at.idx} 的显示起点{tail}, 属整帧裁剪而非切进样本内部。")
            elif end_at is not None:
                out.append(f"  • 编辑 #{e.index} 起点 media_time={e.media_time} 对齐样本 "
                           f"#{end_at.idx} 的显示结束边界(下一样本起点), 属整帧裁剪。")
            elif occs_e:
                out.append(f"  • 编辑 #{e.index} 起点 media_time={e.media_time} 未对齐任何样本边界, "
                           f"但与样本区间的重叠按有理刻度计算(见映射表)。")

    repeated: dict[int, int] = {}
    for o in r.occurrences:
        repeated[o.sample.idx] = repeated.get(o.sample.idx, 0) + 1
    reps = {k: v for k, v in repeated.items() if v > 1}
    if reps:
        detail = "; ".join(f"样本 #{k} 出现 {v} 次" for k, v in sorted(reps.items()))
        out.append(f"  • 同一源区间被多个剪辑段引用(重复出现): {detail}")
    if r.unused_indices:
        out.append(f"  • 未被任何剪辑段选入成片的样本(诊断视图仍保留): "
                   f"{','.join(map(str, r.unused_indices))}")
    else:
        out.append("  • 全部样本都被至少一个剪辑段选入。")

    # --- 逐样本表 ---
    out.append("")
    out.append(f"[逐样本报告] 排序视图: {'显示顺序(PTS)' if view == 'present' else '解码顺序(表顺序)'}")
    rows = []
    present_rank = {sid: i + 1 for i, sid in enumerate(r.present_order)}
    ordered = r.samples if view == "decode" else sorted(
        r.samples, key=lambda s: (s.pts, s.idx))
    occ_by_sample: dict[int, list[Occurrence]] = {}
    for o in r.occurrences:
        occ_by_sample.setdefault(o.sample.idx, []).append(o)
    for s in ordered:
        occs = occ_by_sample.get(s.idx, [])
        if occs:
            mapping = "; ".join(
                f"e{o.edit_index if o.edit_index >= 0 else '隐'}:m[{fmt_tick(o.movie_lo)},"
                f"{fmt_tick(o.movie_hi)})" + ("*半段" if o.partial else "")
                for o in sorted(occs, key=lambda x: x.movie_lo)
            )
            film = "入选"
        else:
            mapping = "—(未选入)"
            film = "未入选"
        flag = "K" if s.key else "."
        if not s.offset_ok:
            flag += "!"
        rows.append([
            str(s.idx), str(present_rank[s.idx]), flag,
            str(s.offset), str(s.size),
            str(s.dts), str(s.cttoff), str(s.pts),
            fmt_tick(s.pts + s.duration),
            film, mapping,
        ])
    out.append(_table(
        ["#样本", "显示名次", "关键", "文件偏移", "字节数",
         "DTS", "ctts偏移", "PTS", "PTS+dur", "成片", "影片时钟映射(mvhd ticks)"],
        rows,
    ))
    out.append("  注: 时间列均为 mdhd 轨道刻度整数; K=关键样本, !=偏移越界; "
               "映射中 *半段 表示该样本只被编辑段部分覆盖。")

    # --- 查询结果 ---
    if query is not None:
        q0, q1 = query
        r.query = (q0, q1)
        hits = apply_query(r, q0, q1)
        out.append("")
        out.append(f"[区间查询] 影片时间 [{fmt_tick(q0)}, {fmt_tick(q1)}) "
                   f"mvhd 刻度(右端开; = {_sec(q0, r.movie_timescale)} ~ "
                   f"{_sec(q1, r.movie_timescale)})")
        if not hits:
            out.append("  该区间内没有任何样本的展示段(可能落在片头空段或区间之外)。")
        else:
            qrows = []
            for h in hits:
                o = h.occ
                s = o.sample
                qrows.append([
                    str(s.idx),
                    f"e{o.edit_index if o.edit_index >= 0 else '隐'}",
                    f"[{fmt_tick(h.q_lo)},{fmt_tick(h.q_hi)})",
                    f"[{fmt_tick(h.q_media_lo)},{fmt_tick(h.q_media_hi)})",
                    f"[{s.pts},{s.pts + s.duration})",
                    ("是" if o.partial else "否"),
                    o.cut_side if o.partial else "-",
                ])
            out.append(_table(
                ["样本#", "编辑", "查询内可见影片区间", "反算媒体可见区间",
                 "样本原始显示范围(mdhd)", "编辑半段", "切点侧"],
                qrows,
            ))
            out.append(f"  共命中 {len(hits)} 个样本展示段(同一样本多次出现分别列出)。")

    # --- 摘要 ---
    out.append("")
    out.append("[摘要]")
    out.append(f"  样本 {len(r.samples)} | 关键 {sum(1 for s in r.samples if s.key)} | "
               f"编辑段 {len([e for e in r.edits if not e.empty])} 条非空 + "
               f"{sum(1 for e in r.edits if e.empty)} 条空段 | "
               f"映射 occurrences {len(r.occurrences)} | 未选入 {len(r.unused_indices)}")
    if r.violations:
        out.append(f"  结论: 存在 {len(r.violations)} 个偏移越界样本(见 [偏移校验]), "
                   f"CSV 仍逐行标注 offset_in_media=false。")
    else:
        out.append("  结论: 表结构与偏移校验通过; 所有时间均以原始整数刻度给出, 可直接与剪辑表对照。")
    return "\n".join(out)


# ---------------------------------------------------------------------------
# CSV
# ---------------------------------------------------------------------------

CSV_COLUMNS = [
    "sample_index",            # 1-based 表/解码顺序
    "decode_rank",             # = sample_index
    "presentation_rank",       # 按 PTS 的显示名次(1 起)
    "is_key",
    "codec_fourcc",
    "media_timescale",
    "movie_timescale",
    "dts_ticks",
    "duration_ticks",
    "ctts_offset_ticks",
    "ctts_version",            # none / 0 / 1
    "pts_ticks",
    "pts_seconds",
    "dts_seconds",
    "sample_media_start_ticks",  # = pts
    "sample_media_end_ticks",    # = pts + duration
    "file_offset",
    "byte_size",
    "chunk_index",
    "offset_in_chunk",
    "offset_in_media",
    "range_flags",
    "film_used",
    "edit_index",
    "edit_kind",               # identity / edit / empty-row
    "edit_movie_start_ticks",
    "edit_movie_end_ticks",
    "edit_media_time_ticks",
    "edit_rate_raw_16_16",
    "occ_media_start_ticks",
    "occ_media_end_ticks",
    "occ_movie_start_ticks",
    "occ_movie_end_ticks",
    "partial_by_edit",
    "cut_side",
    "query_movie_start_ticks",
    "query_movie_end_ticks",
    "query_media_start_ticks",
    "query_media_end_ticks",
]


def _row_for(r: Report, s: Sample, occ: Optional[Occurrence],
             hit: Optional[QueryHit]) -> dict:
    prank = r.present_order.index(s.idx) + 1
    flags = []
    if not s.offset_ok:
        flags.append("offset_out_of_media")
    if r.media_truncated:
        flags.append("mdat_declared_beyond_eof")
    q = r.query
    row = {
        "sample_index": s.idx,
        "decode_rank": s.idx,
        "presentation_rank": prank,
        "is_key": "true" if s.key else "false",
        "codec_fourcc": r.codec,
        "media_timescale": r.media_timescale,
        "movie_timescale": r.movie_timescale,
        "dts_ticks": s.dts,
        "duration_ticks": s.duration,
        "ctts_offset_ticks": s.cttoff,
        "ctts_version": "none" if not r.ctts_present else str(r.ctts_version),
        "pts_ticks": s.pts,
        "pts_seconds": tick_float(s.pts, r.media_timescale),
        "dts_seconds": tick_float(s.dts, r.media_timescale),
        "sample_media_start_ticks": s.pts,
        "sample_media_end_ticks": s.pts + s.duration,
        "file_offset": s.offset,
        "byte_size": s.size,
        "chunk_index": s.chunk,
        "offset_in_chunk": s.in_chunk,
        "offset_in_media": "true" if s.offset_ok else "false",
        "range_flags": ";".join(flags),
        "film_used": "true" if occ is not None else "false",
        "edit_index": "",
        "edit_kind": "",
        "edit_movie_start_ticks": "",
        "edit_movie_end_ticks": "",
        "edit_media_time_ticks": "",
        "edit_rate_raw_16_16": "",
        "occ_media_start_ticks": "",
        "occ_media_end_ticks": "",
        "occ_movie_start_ticks": "",
        "occ_movie_end_ticks": "",
        "partial_by_edit": "",
        "cut_side": "",
        "query_movie_start_ticks": "",
        "query_movie_end_ticks": "",
        "query_media_start_ticks": "",
        "query_media_end_ticks": "",
    }
    if occ is not None:
        e = occ.edit
        row.update({
            "edit_index": occ.edit_index,
            "edit_kind": "identity" if r.implicit_edit else "edit",
            "edit_movie_start_ticks": fmt_tick(e.m0),
            "edit_movie_end_ticks": fmt_tick(e.m1),
            "edit_media_time_ticks": e.media_time,
            "edit_rate_raw_16_16": f"0x{e.rate_raw:08x}",
            "occ_media_start_ticks": fmt_tick(occ.media_lo),
            "occ_media_end_ticks": fmt_tick(occ.media_hi),
            "occ_movie_start_ticks": fmt_tick(occ.movie_lo),
            "occ_movie_end_ticks": fmt_tick(occ.movie_hi),
            "partial_by_edit": "true" if occ.partial else "false",
            "cut_side": occ.cut_side,
        })
    if hit is not None:
        row.update({
            "query_movie_start_ticks": fmt_tick(hit.q_lo),
            "query_movie_end_ticks": fmt_tick(hit.q_hi),
            "query_media_start_ticks": fmt_tick(hit.q_media_lo),
            "query_media_end_ticks": fmt_tick(hit.q_media_hi),
        })
    return row


def write_csv(r: Report, csv_path: Path) -> None:
    hits_by_occ: dict[int, QueryHit] = {}
    if r.query is not None:
        for h in apply_query(r, *r.query):
            hits_by_occ[id(h.occ)] = h
    tmp = csv_path.with_name(csv_path.name + ".tmp")
    with tmp.open("w", encoding="utf-8-sig", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=CSV_COLUMNS)
        writer.writeheader()
        for s in r.samples:
            occs = [o for o in r.occurrences if o.sample.idx == s.idx]
            if not occs:
                writer.writerow(_row_for(r, s, None, None))
            else:
                for o in sorted(occs, key=lambda x: (x.movie_lo, x.edit_index)):
                    writer.writerow(_row_for(r, s, o, hits_by_occ.get(id(o))))
    os.replace(tmp, csv_path)


def default_csv_path(file: Path) -> Path:
    return file.with_suffix(".samples.csv")


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="mp4_sample_report.py",
        description="解析普通非分片 MP4 单视频轨, 生成可与剪辑表对照的逐样本整数刻度报告与 CSV。",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__,
    )
    p.add_argument("files", nargs="+", metavar="MP4", help="一个或多个普通非分片 MP4 文件")
    p.add_argument("--view", choices=["decode", "present"], default="present",
                   help="终端逐样本表排序: present=按显示时间 PTS(默认), decode=按解码/表顺序")
    p.add_argument("--csv", dest="csv_path", default=None,
                   help="CSV 输出路径(单文件)或目录(多文件时); 缺省写 <名>.samples.csv 到视频旁")
    p.add_argument("--no-csv", action="store_true", help="只打印报告, 不写 CSV")
    p.add_argument("--query", default=None,
                   help="影片时间查询区间 A:B, 整数为 mvhd 刻度; 可加 s 后缀按秒, 如 0:3000 或 0:1.5s")
    p.add_argument("--version", action="version", version=f"%(prog)s {__version__}")
    return p


def _resolve_csv(files: list[Path], csv_arg: Optional[str], no_csv: bool) -> Optional[Path]:
    if no_csv:
        return None
    if csv_arg:
        cp = Path(csv_arg)
        if len(files) == 1:
            return cp
        cp.mkdir(parents=True, exist_ok=True)
        return cp  # 目录
    return None  # 每文件默认 sidecar


def main(argv: Optional[list[str]] = None) -> int:
    if argv is None:
        argv = sys.argv[1:]
    # 允许 `mp4_sample_report.py inspect FILE ...` 这种动词写法(命令本身只有查验一个动作)
    if argv and argv[0] in ("inspect", "report", "check"):
        argv = argv[1:]
    args = build_parser().parse_args(argv)
    files = [Path(f) for f in args.files]
    csv_target = _resolve_csv(files, args.csv_path, args.no_csv)

    worst = 0
    for idx, f in enumerate(files):
        try:
            r = analyze(f)
            query = parse_query(args.query, r.movie_timescale) if args.query else None
            r.query = query
            text = render_report(r, view=args.view, query=query)
            print(text)

            if csv_target is None:
                out_csv = default_csv_path(f)
            elif len(files) == 1:
                out_csv = csv_target
            else:
                out_csv = csv_target / (f.stem + ".samples.csv")
            if not args.no_csv:
                write_csv(r, out_csv)
                print(f"\nCSV 已写出: {out_csv}  (行数含表头与同一样本的多次映射)")
            if r.has_range_violation:
                worst = max(worst, 4)
                print(f"\n⚠ 本文件存在偏移越界样本, 详见上方 [偏移校验]; 退出码 4 表示数据异常。",
                      file=sys.stderr)
            else:
                worst = max(worst, 0)
        except AuditError as e:
            worst = max(worst, e.exit_code)
            print(f"\n[拒绝生成报告] {f}: {e}", file=sys.stderr)
            print(f"MP4_AUDIT_REASON code={e.code}", file=sys.stderr)
            print("已跳过该文件且未写出 CSV, 避免产生看似完整的报告。", file=sys.stderr)
            continue
        except OSError as e:
            worst = max(worst, 1)
            print(f"\n[IO 错误] {f}: {e}", file=sys.stderr)
            print("MP4_AUDIT_REASON code=IO_ERROR", file=sys.stderr)
            continue
    return worst


if __name__ == "__main__":
    sys.exit(main())
