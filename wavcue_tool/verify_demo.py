#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""verify_demo.py —— 校验演示产物：移除 ID=2 后，ID=1 标记与音频、无关块均完好。

用法：
    python3 verify_demo.py <原始样例.wav> <移除后的成品.wav>
"""

from __future__ import annotations

import os
import sys
import wave

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import wavcue  # noqa: E402

FAILURES: list[str] = []
CHECKS = 0


def check(cond: bool, name: str, detail: str = "") -> None:
    global CHECKS
    CHECKS += 1
    if cond:
        print(f"  PASS  {name}" + (f" — {detail}" if detail else ""))
    else:
        print(f"  FAIL  {name}" + (f" — {detail}" if detail else ""))
        FAILURES.append(name)


def read_span(path: str, offset: int, length: int) -> bytes:
    with open(path, "rb") as f:
        f.seek(offset)
        data = f.read(length)
    return data


def main(argv: list[str]) -> int:
    if len(argv) != 3:
        print(__doc__)
        return 2
    src_path, out_path = argv[1], argv[2]

    print(f"校验原始样例: {src_path}")
    print(f"校验移除成品: {out_path}")

    # 1) Python 标准库 wave 能打开两个文件，音频参数与帧数正确
    for tag, p in (("原始", src_path), ("成品", out_path)):
        try:
            with wave.open(p, "rb") as w:
                check(w.getnchannels() == 2, f"{tag} wave 双声道",
                      f"channels={w.getnchannels()}")
                check(w.getframerate() == 44100, f"{tag} wave 44100Hz",
                      f"rate={w.getframerate()}")
                check(w.getsampwidth() == 2, f"{tag} wave 16-bit",
                      f"sampwidth={w.getsampwidth()}")
                check(w.getnframes() == 88200, f"{tag} wave 88200 帧(2s)",
                      f"nframes={w.getnframes()}")
                audio = w.readframes(w.getnframes())
                check(len(audio) == 88200 * 4, f"{tag} PCM 字节数完整",
                      f"{len(audio)} bytes")
        except Exception as exc:  # noqa: BLE001
            check(False, f"{tag} wave 可读取", repr(exc))

    m0 = wavcue.load_model(src_path)
    m1 = wavcue.load_model(out_path)

    # 2) 原始样例：两个同位置标记，一点一选段
    check(len(m0.cues) == 2, "原始样例有 2 个 cue 记录",
          f"ids={[c.id for c in m0.cues]}")
    check(all(c.position == 44100 for c in m0.cues),
          "两个标记同在第 44100 帧(1.0s)",
          f"positions={[c.position for c in m0.cues]}")
    check(m0.labels.get(1) == "剪辑点 A", "ID=1 名称读取正确",
          repr(m0.labels.get(1)))
    check(m0.labels.get(2) == "选段 B", "ID=2 名称读取正确",
          repr(m0.labels.get(2)))
    seg2 = m0.segments.get(2)
    check(seg2 is not None and seg2.length == 22050,
          "ID=2 选段长度=22050 帧(0.5s)",
          f"segment={seg2.length if seg2 else None}")

    # 3) 成品：ID=2 的所有痕迹（cue/labl/ltxt/note）消失，ID=1 保留
    check([c.id for c in m1.cues] == [1], "成品 cue 只剩 ID=1",
          f"ids={[c.id for c in m1.cues]}")
    check(m1.cues[0].position == 44100, "ID=1 位置仍为 44100 帧")
    check(m1.labels.get(1) == "剪辑点 A", "ID=1 名称仍可读",
          repr(m1.labels.get(1)))
    check(2 not in m1.labels and 2 not in m1.segments and 2 not in m1.notes,
          "ID=2 的名称/选段/备注全部清除",
          f"labels={m1.labels} segments={list(m1.segments)} notes={m1.notes}")

    # 4) 音频 data 块逐字节一致（流式区间比较）
    with open(src_path, "rb") as fs, open(out_path, "rb") as ft:
        try:
            wavcue.compare_ranges(
                fs, m0.data_chunk.data_offset,
                ft, m1.data_chunk.data_offset,
                m0.data_chunk.size, label="data 音频正文")
            check(True, "data 音频正文逐字节一致",
                  f"{m0.data_chunk.size} 字节")
        except wavcue.WavCueError as exc:
            check(False, "data 音频正文逐字节一致", str(exc))

    # 5) 无关块逐字节保留：bext（含素材编号）、XUNK 奇数块、LIST/INFO
    def chunk_span(model, cid):
        return next((c for c in model.layout.chunks if c.cid == cid), None)

    for cid, name in ((b"bext", "bext 广播扩展(素材编号)"),
                      (b"XUNK", "奇数长度未知块 XUNK"),
                      (b"fmt ", "fmt 格式块")):
        c0, c1 = chunk_span(m0, cid), chunk_span(m1, cid)
        check(c0 is not None and c1 is not None, f"{name} 仍存在")
        if c0 and c1:
            b0 = read_span(src_path, c0.offset, c0.end - c0.offset)
            b1 = read_span(out_path, c1.offset, c1.end - c1.offset)
            check(b0 == b1, f"{name} 整块逐字节保留",
                  f"src@{c0.offset} {len(b0)}B -> out@{c1.offset} {len(b1)}B")
    bext = chunk_span(m1, b"bext")
    if bext:
        b = read_span(out_path, bext.data_offset, bext.size)
        check(b"MAT-47430-DEMO-0001" in b,
              "bext 中素材编号 MAT-47430-DEMO-0001 保留")

    info0 = next((c for c in m0.layout.chunks if c.cid == b"LIST"
                  and read_span(src_path, c.data_offset, 4) == b"INFO"), None)
    info1 = next((c for c in m1.layout.chunks if c.cid == b"LIST"
                  and read_span(out_path, c.data_offset, 4) == b"INFO"), None)
    check(info0 is not None and info1 is not None, "LIST/INFO 仍存在")
    if info0 and info1:
        check(read_span(src_path, info0.offset, info0.end - info0.offset)
              == read_span(out_path, info1.offset, info1.end - info1.offset),
              "LIST/INFO 整块逐字节保留")

    # 6) adtl 内未知子块（含奇数填充的 z9u1 与其后的 z9u2）保留且对齐正确
    sub_ids = [s.cid for s in m1.adtl.subs] if m1.adtl else []
    check(b"z9u1" in sub_ids and b"z9u2" in sub_ids,
          "adtl 未知子块 z9u1/z9u2 均保留", f"subs={[x.decode('latin1') for x in sub_ids]}")
    z9u1 = next((s for s in m1.adtl.subs if s.cid == b"z9u1"), None)
    z9u2 = next((s for s in m1.adtl.subs if s.cid == b"z9u2"), None)
    if z9u1 and z9u2:
        check(z9u1.size == 3 and z9u1.span_len == 12,
              "奇数子块 z9u1 size=3 且按 1 字节填充计跨度 12",
              f"size={z9u1.size} span={z9u1.span_len}")
        check(z9u2.size == 4 and z9u2.file_offset == z9u1.file_offset + z9u1.span_len,
              "z9u2 紧接 z9u1(含填充)之后，未错位")
        check(z9u2.data == b"OK!!", "z9u2 内容完整")

    print()
    if FAILURES:
        print(f"校验失败：{len(FAILURES)}/{CHECKS} 项未通过 -> {FAILURES}")
        return 1
    print(f"全部 {CHECKS} 项校验通过：移除 ID=2 后，ID=1 标记、音频正文与所有无关块完好可读。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
