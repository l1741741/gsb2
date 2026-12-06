#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
make_fixtures.py — 生成 mp4_sample_report 的本地短样本(全部用本机 ffmpeg + 脚本装配)。

产物在 mp4_audit/fixtures/ 下:

  case_order.mp4          显示顺序与解码顺序不同(ctts v1 带符号偏移, 确定性置换)
  case_intro_gap.mp4      片头 3000 ticks 空段 + 裁掉轨道前 2 帧(media_time=2000)
  case_midcut.mp4         剪辑切进样本 #3 中间(media_time=2500), 且同一源区间重复出现
  case_bad_offset.mp4     stco 块偏移整体 +64, 最后一个样本超出 mdat 媒体范围
  case_bad_rate.mp4       elst 速率 = 2.0(应被明确拒绝)
  case_fragmented.mp4     ffmpeg 分片 MP4(应被明确拒绝)
  case_multi_video.mp4     两条视频轨(应被明确拒绝)
  case_truncated.mp4       把 case_intro_gap.mp4 头部截断(盒子/表截断)
  manifest.json           每个场景对应的整数刻度期望值, 供 test_mp4_audit.py 与人工复查

源编码: ffmpeg lavfi testsrc2, 12 帧, 30fps, -g 6 -bf 2,
        -video_track_timescale 30000 => 每样本 duration=1000 ticks,
        关键样本为 1-based #1, #7(来自真实 stss)。

运行: python3 make_fixtures.py [--regen]
"""

from __future__ import annotations

import argparse
import json
import shutil
import struct
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import mp4_sample_report as m  # noqa: E402

FIX = HERE / "fixtures"
CACHE = FIX / ".cache"
BASE_SRC = CACHE / "base_src.mp4"

TS = 30000          # mvhd / mdhd 统一刻度, 使影片刻度与轨道刻度 1:1(整数复查最直观)
D = 1000            # 每帧 stts delta (30fps @ 30000)
N = 12              # 样本数
KEY_SAMPLES = [1, 7]

RATE_1 = 0x00010000
RATE_2 = 0x00020000

# 确定性的显示名次置换(每个 6 帧块重复同一模式), 偏移单位为 D:
# 解码样本 i 的 PTS 名次秩 rank 满足 pts = (i + off_units[i]) * D
ORDER_OFF_UNITS = [0, 2, -1, -1, 1, -1] * 2
ORDER_CTTS_VERSION = 1  # 含负偏移 -> 必须用 signed int32 (ctts version 1)


# ---------------------------------------------------------------------------
# 极简 ISO BMFF 盒子构造
# ---------------------------------------------------------------------------

def box(type_: str | bytes, payload: bytes = b"") -> bytes:
    t = type_.encode("latin1") if isinstance(type_, str) else type_
    return struct.pack(">I4s", 8 + len(payload), t) + payload


def fullbox(type_: str, version: int, flags: int, payload: bytes) -> bytes:
    vf = bytes([version, (flags >> 16) & 0xFF, (flags >> 8) & 0xFF, flags & 0xFF])
    return box(type_, vf + payload)


def u32(v: int) -> bytes:
    return struct.pack(">I", v & 0xFFFFFFFF)


def s32(v: int) -> bytes:
    return struct.pack(">i", v)


def patch_u32(box_bytes: bytes, rel_offset: int, value: int) -> bytes:
    b = bytearray(box_bytes)
    b[rel_offset:rel_offset + 4] = u32(value)
    return bytes(b)


# ---------------------------------------------------------------------------
# ffmpeg 源素材
# ---------------------------------------------------------------------------

def have_ffmpeg() -> bool:
    return shutil.which("ffmpeg") is not None


def run_ffmpeg(args: list[str], out: Path) -> None:
    cmd = ["ffmpeg", "-y", "-v", "error"] + args + [str(out)]
    print("  $", " ".join(cmd))
    subprocess.run(cmd, check=True)


def ensure_base(regen: bool = False) -> None:
    CACHE.mkdir(parents=True, exist_ok=True)
    if BASE_SRC.exists() and not regen:
        print(f"[base] 复用已有源 {BASE_SRC}")
        return
    if not have_ffmpeg():
        raise SystemExit("未找到 ffmpeg, 且缺少缓存源 fixtures/.cache/base_src.mp4; "
                         "请先安装 ffmpeg 或在有 ffmpeg 的机器上运行 make_fixtures.py")
    print("[base] 用 ffmpeg 生成 12 帧 B 帧源 ...")
    run_ffmpeg([
        "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=30:duration=0.4",
        "-frames:v", str(N),
        "-c:v", "libx264", "-pix_fmt", "yuv420p",
        "-preset", "veryfast", "-crf", "28",
        "-g", "6", "-bf", "2",
        "-video_track_timescale", str(TS),
        "-an",
    ], BASE_SRC)

    print("[neg] 生成分片 MP4 ...")
    run_ffmpeg([
        "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=30:duration=0.4",
        "-frames:v", str(N), "-c:v", "libx264", "-pix_fmt", "yuv420p",
        "-preset", "veryfast", "-g", "6",
        "-movflags", "frag_keyframe+empty_moov", "-f", "mp4",
    ], FIX / "case_fragmented.mp4")

    print("[neg] 生成双视频轨 MP4 ...")
    run_ffmpeg([
        "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=30:duration=0.4",
        "-f", "lavfi", "-i", "color=c=red:size=160x120:rate=30:duration=0.4",
        "-map", "0:v", "-map", "1:v",
        "-frames:v", str(N), "-c:v", "libx264", "-preset", "veryfast", "-an",
    ], FIX / "case_multi_video.mp4")


# ---------------------------------------------------------------------------
# 从源文件抽取可复用的盒子与样本字节
# ---------------------------------------------------------------------------

def extract_source_parts() -> dict:
    """用查验器自身的解析器读源, 取出 stsd/hdlr/vmhd/dinf/mvhd/tkhd 原始盒与样本字节。"""
    with m.MP4File(BASE_SRC) as mp4:
        tops = mp4.top_boxes()
        moov = next(b for b in tops if b.type == b"moov")
        mvhd_raw = mp4.raw_box(mp4.child(moov, b"mvhd"))
        trak = next(b for b in mp4.children(moov) if b.type == b"trak")
        tkhd_raw = mp4.raw_box(mp4.child(trak, b"tkhd"))
        mdia = mp4.child(trak, b"mdia")
        mdhd_raw = mp4.raw_box(mp4.child(mdia, b"mdhd"))
        hdlr_raw = mp4.raw_box(mp4.child(mdia, b"hdlr"))
        minf = mp4.child(mdia, b"minf")
        vmhd_raw = mp4.raw_box(mp4.child(minf, b"vmhd"))
        dinf = mp4.child(minf, b"dinf")
        dinf_raw = mp4.raw_box(dinf) if dinf is not None else b""
        stbl = mp4.child(minf, b"stbl")
        stsd_raw = mp4.raw_box(mp4.child(stbl, b"stsd"))

        rep = m.analyze(BASE_SRC)
        sample_bytes = []
        sizes = []
        key_numbers = []
        for s in rep.samples:
            sample_bytes.append(mp4.read_at(s.offset, s.size))
            sizes.append(s.size)
            if s.key:
                key_numbers.append(s.idx)
    return {
        "mvhd_raw": mvhd_raw, "tkhd_raw": tkhd_raw, "mdhd_raw": mdhd_raw,
        "hdlr_raw": hdlr_raw, "vmhd_raw": vmhd_raw, "dinf_raw": dinf_raw,
        "stsd_raw": stsd_raw, "sample_bytes": sample_bytes,
        "sizes": sizes, "key_numbers": key_numbers,
    }


# ---------------------------------------------------------------------------
# 场景装配
# ---------------------------------------------------------------------------

def build_elst(edits: list[dict]) -> bytes:
    payload = u32(len(edits))
    for e in edits:
        payload += u32(e["dur"])
        payload += s32(-1 if e.get("empty") else e["media_time"])
        payload += u32(e.get("rate", RATE_1))
    return fullbox("elst", 0, 0, payload)


def build_stbl(parts: dict, ctts_offsets: list[int] | None,
                ctts_version: int | None, chunk_offsets: list[int],
                wide: bool = False, samples_per_chunk: int | None = None) -> bytes:
    stts = fullbox("stts", 0, 0, u32(1) + u32(N) + u32(D))

    ctts = b""
    if ctts_offsets is not None:
        if ctts_version == 1:
            body = u32(N) + b"".join(u32(1) + s32(off) for off in ctts_offsets)
            ctts = fullbox("ctts", 1, 0, body)
        else:
            body = u32(N) + b"".join(u32(1) + u32(off) for off in ctts_offsets)
            ctts = fullbox("ctts", 0, 0, body)

    keys = parts["key_numbers"]
    stss = fullbox("stss", 0, 0, u32(len(keys)) + b"".join(u32(k) for k in keys))
    if samples_per_chunk is None:
        samples_per_chunk = N  # 单块装下全部样本
    # 一条 stsc: first_chunk=1, 每块 samples_per_chunk 个样本, 描述索引 1
    stsc = fullbox("stsc", 0, 0, u32(1) + u32(1) + u32(samples_per_chunk) + u32(1))
    stsz = fullbox("stsz", 0, 0, u32(0) + u32(N) + b"".join(u32(sz) for sz in parts["sizes"]))
    if wide:
        chunk_box = fullbox("co64", 0, 0,
                            u32(len(chunk_offsets)) + b"".join(struct.pack(">Q", o) for o in chunk_offsets))
    else:
        chunk_box = fullbox("stco", 0, 0,
                            u32(len(chunk_offsets)) + b"".join(u32(o) for o in chunk_offsets))

    return box("stbl", parts["stsd_raw"] + stts + ctts + stss + stsc + stsz + chunk_box)


def build_mp4(out: Path, parts: dict, *, edits: list[dict],
              movie_duration: int, ctts_offsets: list[int] | None = None,
              ctts_version: int | None = None, stco_delta: int = 0,
              with_elst: bool = True, wide: bool = False,
              chunk_mode: str = "single") -> dict:
    """装配一个 moov 在前、mdat 在后的确定性 MP4。返回实际写入的整数布局。

    chunk_mode:
      "single"      —— 全部 N 个样本放在 1 个块(stsc spc=N, stco 1 项);
      "per_sample"  —— 每个样本一个块(stsc spc=1, stco N 项, 偏移连续平铺)。
    """
    ftyp = box("ftyp", b"isom" + u32(0x200) + b"isom" + b"avc1" + b"mp41")

    mvhd = patch_u32(parts["mvhd_raw"], 20, TS)       # timescale @ box+8+12
    mvhd = patch_u32(mvhd, 24, movie_duration)       # duration  @ box+8+16
    tkhd = patch_u32(parts["tkhd_raw"], 28, movie_duration)  # v0 duration @ box+8+20

    edts = box("edts", build_elst(edits)) if with_elst else b""

    sizes = parts["sizes"]
    if chunk_mode == "per_sample":
        n_chunks = N
        spc = 1
    elif chunk_mode == "single":
        n_chunks = 1
        spc = N
    else:
        raise ValueError(f"未知 chunk_mode={chunk_mode}")

    def make_mdia(chunk_offsets: list[int]) -> bytes:
        stbl = build_stbl(parts, ctts_offsets, ctts_version, chunk_offsets,
                           wide=wide, samples_per_chunk=spc)
        return box("mdia", parts["mdhd_raw"] + parts["hdlr_raw"] + box(
            "minf", parts["vmhd_raw"] + parts["dinf_raw"] + stbl))

    # 第一遍用占位偏移求 moov 长度(stco/co64 长度与偏移数值无关)
    trak0 = box("trak", tkhd + edts + make_mdia([0] * n_chunks))
    moov_len = len(box("moov", mvhd + trak0))
    payload_len = sum(sizes)
    mdat_payload_off = len(ftyp) + moov_len + 8

    if chunk_mode == "single":
        chunk_offsets = [mdat_payload_off + stco_delta]
    else:
        chunk_offsets = []
        cur = mdat_payload_off
        for sz in sizes:
            chunk_offsets.append(cur)
            cur += sz

    trak = box("trak", tkhd + edts + make_mdia(chunk_offsets))
    moov = box("moov", mvhd + trak)
    assert len(moov) == moov_len, "块偏移占位与真值长度不一致"

    mdat = box("mdat", b"".join(parts["sample_bytes"]))
    out.write_bytes(ftyp + moov + mdat)
    return {
        "file": out.name,
        "ftyp_len": len(ftyp), "moov_len": moov_len,
        "mdat_offset": len(ftyp) + moov_len, "mdat_payload_offset": mdat_payload_off,
        "mdat_total_len": len(mdat), "sample_payload_len": payload_len,
        "chunk_offset": chunk_offsets[0], "chunk_offsets": chunk_offsets,
        "n_chunks": n_chunks, "samples_per_chunk": spc,
        "wide_offsets": wide, "with_elst": with_elst, "chunk_mode": chunk_mode,
    }


def expected_pts(off_units: list[int]) -> list[int]:
    return [i * D + u * D for i, u in enumerate(off_units)]


def present_order(pts: list[int]) -> list[int]:
    return [i + 1 for i, _ in sorted(enumerate(pts), key=lambda x: (x[1], x[0]))]


def build_all(regen: bool = False) -> dict:
    FIX.mkdir(parents=True, exist_ok=True)
    ensure_base(regen=regen)
    parts = extract_source_parts()
    if parts["key_numbers"] != KEY_SAMPLES:
        print(f"[warn] 源关键样本为 {parts['key_numbers']}, 与预期 {KEY_SAMPLES} 不同; "
              "manifest 将以实际为准")

    manifest: dict = {"timescale": TS, "frame_duration_ticks": D, "sample_count": N,
                      "key_samples": parts["key_numbers"], "scenarios": {}, "negative": {}}

    # ---- A. 显示顺序 != 解码顺序(带符号 ctts v1) ----
    off_ticks_order = [u * D for u in ORDER_OFF_UNITS]
    pts_order = expected_pts(ORDER_OFF_UNITS)
    info = build_mp4(
        FIX / "case_order.mp4", parts,
        edits=[{"dur": N * D, "media_time": 0, "rate": RATE_1}],
        movie_duration=N * D,
        ctts_offsets=off_ticks_order, ctts_version=ORDER_CTTS_VERSION,
    )
    manifest["scenarios"]["case_order"] = {
        **info, "expect_exit": 0,
        "ctts_version": 1, "ctts_offset_ticks": off_ticks_order,
        "pts_ticks": pts_order, "present_order_1based": present_order(pts_order),
        "edits": [{"index": 0, "empty": False, "m0": 0, "m1": N * D,
                   "media_time": 0, "rate_raw_hex": "0x00010000"}],
        "queries": [
            {"spec": "0:12000", "expect_hits": 12, "note": "整段, 显示次序输出"},
        ],
    }
    print("[ok] case_order.mp4")

    # ---- B. 片头空段 + 裁前 2 帧 ----
    gap = 3 * D          # 3000 movie ticks = 3 帧空档
    trim = 2 * D         # media_time=2000, 去掉样本 #1,#2
    edit_b_dur = N * D - trim   # 10000
    film_b = gap + edit_b_dur    # 13000
    info = build_mp4(
        FIX / "case_intro_gap.mp4", parts,
        edits=[
            {"dur": gap, "empty": True},
            {"dur": edit_b_dur, "media_time": trim, "rate": RATE_1},
        ],
        movie_duration=film_b,
    )
    manifest["scenarios"]["case_intro_gap"] = {
        **info, "expect_exit": 0,
        "ctts_version": None, "ctts_offset_ticks": [0] * N,
        "pts_ticks": [i * D for i in range(N)],
        "present_order_1based": list(range(1, N + 1)),
        "edits": [
            {"index": 0, "empty": True, "m0": 0, "m1": gap, "media_time": -1,
             "rate_raw_hex": "0x00010000"},
            {"index": 1, "empty": False, "m0": gap, "m1": film_b,
             "media_time": trim, "rate_raw_hex": "0x00010000"},
        ],
        "unused_samples": [1, 2],
        "mapping": {"sample_k_1based": "k>=3 -> movie [k*1000, (k+1)*1000)"},
        "queries": [
            {"spec": "0:3000", "expect_hits": 0, "note": "右端开: 样本#3 恰在 3000 开始, 排除"},
            {"spec": "0:4000", "expect_hits": 1, "note": "只命中样本#3 完整段 [3000,4000)"},
            {"spec": "2500:3500", "expect_hits": 1,
             "note": "查询把样本#3 截出 [3000,3500), 反算媒体 [2000,2500)"},
        ],
    }
    print("[ok] case_intro_gap.mp4")

    # ---- C. 切进样本中间 + 同源区间重复 ----
    e0_t0 = 2500                       # 落在样本 #3 [2000,3000) 正中
    e0_dur = 4500                      # 源窗口 [2500,7000)
    e1_t0 = 2000
    e1_dur = 3000                      # 源窗口 [2000,5000), 与 e0 重复引用 #3/#4/#5
    film_c = e0_dur + e1_dur           # 7500
    info = build_mp4(
        FIX / "case_midcut.mp4", parts,
        edits=[
            {"dur": e0_dur, "media_time": e0_t0, "rate": RATE_1},
            {"dur": e1_dur, "media_time": e1_t0, "rate": RATE_1},
        ],
        movie_duration=film_c,
    )
    manifest["scenarios"]["case_midcut"] = {
        **info, "expect_exit": 0,
        "ctts_version": None, "ctts_offset_ticks": [0] * N,
        "pts_ticks": [i * D for i in range(N)],
        "present_order_1based": list(range(1, N + 1)),
        "edits": [
            {"index": 0, "empty": False, "m0": 0, "m1": e0_dur,
             "media_time": e0_t0, "rate_raw_hex": "0x00010000",
             "source_window_media": [e0_t0, e0_t0 + e0_dur]},
            {"index": 1, "empty": False, "m0": e0_dur, "m1": film_c,
             "media_time": e1_t0, "rate_raw_hex": "0x00010000",
             "source_window_media": [e1_t0, e1_t0 + e1_dur]},
        ],
        "unused_samples": [1, 2, 8, 9, 10, 11, 12],
        "repeated_samples": {"3": 2, "4": 2, "5": 2},
        "midcut": {
            "sample": 3, "sample_media_range": [2000, 3000],
            "edit0_visible_media": [2500, 3000], "edit0_visible_movie": [0, 500],
            "edit1_visible_media": [2000, 3000], "edit1_visible_movie": [4500, 5500],
        },
        "queries": [
            {"spec": "0:500", "expect_hits": 1, "note": "样本#3 在 e0 的半段恰好 [0,500)"},
            {"spec": "0:1000", "expect_hits": 2, "note": "#3 半段 [0,500) + #4 被查询截 [500,1000)"},
            {"spec": "4500:7500", "expect_hits": 3, "note": "e1 完整三段 #3/#4/#5, 右端 7500 开边界"},
            {"spec": "7400:7500", "expect_hits": 1, "note": "#5 尾部 100 ticks, 反算媒体 [4900,5000)"},
        ],
    }
    print("[ok] case_midcut.mp4")

    # ---- D. 偏移越界 ----
    info = build_mp4(
        FIX / "case_bad_offset.mp4", parts,
        edits=[{"dur": N * D, "media_time": 0, "rate": RATE_1}],
        movie_duration=N * D, stco_delta=64,
    )
    manifest["scenarios"]["case_bad_offset"] = {
        **info, "expect_exit": 4,
        "ctts_version": None, "ctts_offset_ticks": [0] * N,
        "pts_ticks": [i * D for i in range(N)],
        "present_order_1based": list(range(1, N + 1)),
        "edits": [{"index": 0, "empty": False, "m0": 0, "m1": N * D,
                   "media_time": 0, "rate_raw_hex": "0x00010000"}],
        "expected_violations": [12],
        "note": "stco 偏移 +64 后仅最后一个样本 #12 的 [off,off+size) 超出 mdat 载荷末端 64 字节",
    }
    print("[ok] case_bad_offset.mp4")

    # ---- E. 不支持的速率 ----
    build_mp4(
        FIX / "case_bad_rate.mp4", parts,
        edits=[{"dur": N * D, "media_time": 0, "rate": RATE_2}],
        movie_duration=N * D,
    )
    manifest["negative"]["case_bad_rate"] = {
        "file": "case_bad_rate.mp4", "expect_exit": 2, "code": m.REASON_BAD_RATE,
    }
    print("[ok] case_bad_rate.mp4")

    # ---- F/G. ffmpeg 直接产出的负例 ----
    manifest["negative"]["case_fragmented"] = {
        "file": "case_fragmented.mp4", "expect_exit": 2, "code": m.REASON_FRAGMENTED,
    }
    manifest["negative"]["case_multi_video"] = {
        "file": "case_multi_video.mp4", "expect_exit": 2, "code": m.REASON_MULTI_VIDEO,
    }

    # ---- F2. 未经脚本改写的 ffmpeg 原生文件: 自带 ctts v0(正偏移) + 自动 elst ----
    # 这是最接近展映机器真实文件的形态: B 帧重排使首个 PTS=2000,
    # ffmpeg 写 elst media_time=2000 / mvhd timescale=1000 / duration=400 来对齐片首。
    native = FIX / "case_native_ffmpeg.mp4"
    shutil.copyfile(BASE_SRC, native)
    native_pts_decode_order = [2000, 5000, 3000, 4000, 7000, 6000,
                               8000, 11000, 9000, 10000, 13000, 12000]
    manifest["scenarios"]["case_native_ffmpeg"] = {
        "file": native.name, "expect_exit": 0,
        "movie_timescale": 1000, "media_timescale": TS,
        "movie_duration": 400,
        "ctts_version": 0,
        "ctts_offset_ticks": [2000, 4000, 1000, 1000, 3000, 1000,
                              2000, 4000, 1000, 1000, 3000, 1000],
        "pts_ticks": native_pts_decode_order,
        "present_order_1based": [1, 3, 4, 2, 6, 5, 7, 9, 10, 8, 12, 11],
        "key_samples": [1, 7],
        "edits": [{"index": 0, "empty": False, "m0": 0, "m1": 400,
                   "media_time": 2000, "rate_raw_hex": "0x00010000",
                   "source_window_media": [2000, 14000]}],
        "note": "mvhd 刻度 1000 与 mdhd 刻度 30000 不同, 映射含分数刻度(每帧 100/3 movie ticks)",
    }
    print("[ok] case_native_ffmpeg.mp4")

    # ---- F3. 无 elst: 工具应使用隐式整轨映射(media_time=0, rate=1) ----
    info = build_mp4(
        FIX / "case_no_edit.mp4", parts,
        edits=[], movie_duration=N * D, with_elst=False,
    )
    manifest["scenarios"]["case_no_edit"] = {
        **info, "expect_exit": 0, "implicit_edit": True,
        "ctts_version": None, "ctts_offset_ticks": [0] * N,
        "pts_ticks": [i * D for i in range(N)],
        "present_order_1based": list(range(1, N + 1)),
        "edits": [{"index": -1, "empty": False, "m0": 0, "m1": N * D,
                   "media_time": 0, "rate_raw_hex": "0x00010000"}],
        "note": "文件没有 edts/elst, 查验器按规范生成隐式 identity 编辑",
    }
    print("[ok] case_no_edit.mp4")

    # ---- F4. co64 64 位块偏移表(偏移值虽小, 盒子类型必须走 co64 分支) ----
    info = build_mp4(
        FIX / "case_co64.mp4", parts,
        edits=[{"dur": N * D, "media_time": 0, "rate": RATE_1}],
        movie_duration=N * D, wide=True,
    )
    manifest["scenarios"]["case_co64"] = {
        **info, "expect_exit": 0, "ctts_version": None,
        "ctts_offset_ticks": [0] * N,
        "pts_ticks": [i * D for i in range(N)],
        "present_order_1based": list(range(1, N + 1)),
        "edits": [{"index": 0, "empty": False, "m0": 0, "m1": N * D,
                   "media_time": 0, "rate_raw_hex": "0x00010000"}],
        "note": "块偏移表为 co64(u64)",
    }
    print("[ok] case_co64.mp4")

    # ---- F5. 每个样本一个块(stsc spc=1, stco 12 项), 验证多块定位走查 ----
    info = build_mp4(
        FIX / "case_multichunk.mp4", parts,
        edits=[{"dur": N * D, "media_time": 0, "rate": RATE_1}],
        movie_duration=N * D, chunk_mode="per_sample",
    )
    manifest["scenarios"]["case_multichunk"] = {
        **info, "expect_exit": 0, "ctts_version": None,
        "ctts_offset_ticks": [0] * N,
        "pts_ticks": [i * D for i in range(N)],
        "present_order_1based": list(range(1, N + 1)),
        "edits": [{"index": 0, "empty": False, "m0": 0, "m1": N * D,
                   "media_time": 0, "rate_raw_hex": "0x00010000"}],
        "note": "12 个块、每块 1 个样本; 块偏移按 stsz 大小连续平铺",
    }
    print("[ok] case_multichunk.mp4")

    # ---- H. 截断文件(切掉 moov 前部) ----
    gap_file = FIX / "case_intro_gap.mp4"
    trunc = (FIX / "case_truncated.mp4")
    raw = gap_file.read_bytes()
    trunc.write_bytes(raw[:160])
    manifest["negative"]["case_truncated"] = {
        "file": "case_truncated.mp4", "expect_exit": 3, "code": m.REASON_TRUNCATED,
        "cut_bytes": 160, "source": "case_intro_gap.mp4",
    }
    print("[ok] case_truncated.mp4")

    (FIX / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
                                       encoding="utf-8")
    print(f"\nmanifest 已写出: {FIX / 'manifest.json'}")
    return manifest


def main() -> int:
    ap = argparse.ArgumentParser(description="生成 mp4_sample_report 测试样本")
    ap.add_argument("--regen", action="store_true", help="忽略缓存重新用 ffmpeg 生成源")
    args = ap.parse_args()
    build_all(regen=args.regen)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
