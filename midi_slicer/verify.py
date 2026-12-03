"""对 examples/output 下的切片产物做独立复核。

做两类检查:
  A. 结构/自洽: 重新解析导出的 MIDI, 用独立的 FIFO+踏板重放确认每个片段
     所有 Note On 都闭合、片尾踏板抬起、刻度不越界; report.json 与文件一致。
  B. 题面四个检查点 + 声道过滤: 按 fixture.DESIGN 的已知刻度逐项断言
     变速点、跨起点踏板、同音重复按下、恰好落在片尾的松键、声道排除。

退出码: 全部通过 0; 有失败 1。
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from collections import defaultdict, deque

from . import fixture as fx
from .midi import load_midi

PASS = 0
FAIL = 0
LINES: list[str] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    global PASS, FAIL
    if ok:
        PASS += 1
        LINES.append(f"  ✅ {name}" + (f" — {detail}" if detail else ""))
    else:
        FAIL += 1
        LINES.append(f"  ❌ {name}" + (f" — {detail}" if detail else ""))


def simulate_output(path: str) -> dict:
    """独立重放导出 MIDI (不经过 engine 的配对代码)。"""
    mf = load_midi(path)
    q: dict[tuple[int, int], deque] = defaultdict(deque)
    unmatched_off: list[str] = []
    pedal: dict[int, bool] = {}
    max_tick = 0
    tempo: dict[int, int] = {}
    channel_events = 0
    for e in mf.merged_events():
        max_tick = max(max_tick, e.tick)
        if e.etype == "meta" and e.meta_type == 0x51 and e.tempo_us:
            tempo[e.tick] = e.tempo_us
        if e.etype != "channel":
            continue
        channel_events += 1
        ch = e.channel
        if e.is_note_on:
            q[(ch, e.pitch)].append(e)
        elif e.is_note_off:
            key = (ch, e.pitch)
            if not q[key]:
                unmatched_off.append(f"ch{ch + 1} {fx_note(e.pitch)} @tick{e.tick}")
            else:
                q[key].popleft()
        elif e.cc_number == 64:
            pedal[ch] = e.d2 >= 64
    leftover = sum(len(v) for v in q.values())
    return {
        "leftover_notes": leftover,
        "unmatched_off": unmatched_off,
        "pedal_down_at_end": [ch + 1 for ch, down in sorted(pedal.items()) if down],
        "max_tick": max_tick,
        "tempo": tempo,
        "channel_events": channel_events,
        "channels_used": sorted({e.channel for e in mf.all_events()
                                 if e.etype == "channel" and e.channel is not None}),
    }


def fx_note(pitch: int) -> str:
    names = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
    return f"{names[pitch % 12]}{pitch // 12 - 1}"


def rows_by(seg: dict, **kw) -> list[dict]:
    out = []
    for r in seg["events"]:
        if all(r.get(k) == v for k, v in kw.items()):
            out.append(r)
    return out


def verify_segment(seg: dict, outdir: str) -> None:
    name = seg["name"]
    D = seg["length_ticks"]
    spec = next(s for s in fx.SEGMENTS if s["name"] == name)
    print(f"\n=== {name} [{seg['start_tick']},{seg['end_tick']}) D={D} ===")

    mid_path = os.path.join(outdir, seg["output_midi"])
    check(f"{name}: MIDI 文件存在", os.path.isfile(mid_path), mid_path)
    sim = simulate_output(mid_path)

    check(f"{name}: 输出 FIFO 重放无未闭合音符", sim["leftover_notes"] == 0,
          f"残留 {sim['leftover_notes']}")
    check(f"{name}: 输出无未匹配松键", not sim["unmatched_off"],
          "; ".join(sim["unmatched_off"]) or "全部匹配")
    check(f"{name}: 片尾踏板全部抬起", not sim["pedal_down_at_end"],
          f"仍踩下声道 {sim['pedal_down_at_end']}")
    check(f"{name}: 事件刻度不超过片段长度 {D}", sim["max_tick"] <= D,
          f"max={sim['max_tick']}")
    check(f"{name}: report 自检全部通过",
          all(c["ok"] for c in seg["self_checks"]),
          "; ".join(c["name"] for c in seg["self_checks"] if not c["ok"]) or "4 项全过")
    check(f"{name}: report 配对表无未匹配", not seg["unmatched_output_releases"],
          str(seg["unmatched_output_releases"]) or f"{len(seg['pairings'])} 对")
    check(f"{name}: 时长与设计一致",
          abs(seg["duration_seconds"] - spec["expect_duration_seconds"]) < 0.005,
          f"report={seg['duration_seconds']}s 期望={spec['expect_duration_seconds']}s")

    # 来源/补事件标记
    n_src = seg["counts"]["source_events"]
    n_bnd = seg["counts"]["boundary_events"]
    check(f"{name}: 核对单同时含源事件与边界补事件", n_src > 0 and n_bnd > 0,
          f"源 {n_src} / 补 {n_bnd}")

    T = fx.T

    if name == "01_cross_start_pedal":
        # 跨起点踏板: 开头恢复 CC64=127 (边界, tick0)
        ped_head = rows_by(seg, provenance="boundary", reason="head-state-cc",
                           channel=1, cc=64)
        check("01: 开头边界恢复踏板 CC64=127",
              any(r["output_tick"] == 0 and r.get("value") == 127 for r in ped_head),
              f"{[(r['output_tick'], r.get('value')) for r in ped_head]}")
        # 开头恢复音量/音色
        check("01: 开头恢复 Program=1 (钢琴)",
              any(r["provenance"] == "boundary" and r.get("program") == 0
                  and r["output_tick"] == 0 for r in seg["events"]))
        check("01: 开头恢复 CC7 音量=100",
              any(r.get("cc") == 7 and r.get("value") == 100 and r["output_tick"] == 0
                  and r["provenance"] == "boundary" for r in seg["events"]))
        # C4: 恢复 Note On vel92 + 同刻补松键 (已松键踏板保持)
        c4_on = rows_by(seg, provenance="boundary", reason="head-restore-note",
                         channel=1, pitch=60)
        c4_hoff = rows_by(seg, provenance="boundary",
                          reason="head-key-release-while-pedal", channel=1, pitch=60)
        check("01: C4 跨起点踏板音在开头恢复 Note On vel=92",
              any(r["output_tick"] == 0 and r.get("velocity") == 92 for r in c4_on))
        check("01: C4 补出开头松键 (踏板保持编码)",
              any(r["output_tick"] == 0 for r in c4_hoff),
              f"{len(c4_hoff)} 条")
        # 源踏板抬起平移到 1440-480=960
        ped_up = rows_by(seg, provenance="source", kind="cc", channel=1, cc=64)
        check("01: 源踏板抬起事件平移到输出 tick=960",
              any(r["output_tick"] == T["pedal_up_cross"] - 480 and r.get("value") == 0
                  for r in ped_up),
              str([(r["output_tick"], r.get("value")) for r in ped_up]))
        # 变速点 1920 -> 输出 1440, 80 BPM (us=750000)
        check("01: 输出速度图含 tick=0 恢复 120BPM(500000)",
              sim["tempo"].get(0) == 500_000, str(sim["tempo"]))
        check("01: 输出速度图含 tick=1440 的 80BPM(750000)",
              sim["tempo"].get(T["tempo1"] - 480) == 750_000, str(sim["tempo"]))
        # 同音重复 G4: 两个 On 位于 240/480, FIFO 配对跨度
        g_on = [r for r in seg["events"] if r.get("channel") == 1 and r.get("pitch") == 67
                and r["kind"] == "note-on" and r["provenance"] == "source"]
        g_ticks = sorted((r["output_tick"], r.get("velocity")) for r in g_on)
        check("01: G4 同音两次按下平移到 tick 240(v70)/480(v100)",
              g_ticks == [(240, 70), (480, 100)], str(g_ticks))
        g_pairs = [p for p in seg["pairings"] if p["channel"] == 1 and p["pitch"] == 67]
        check("01: G4 FIFO 配对为 (240→720) 与 (480→1080)",
              [(p["on_tick"], p["off_tick"]) for p in g_pairs] == [(240, 720), (480, 1080)],
              str([(p["on_tick"], p["off_tick"]) for p in g_pairs]))
        # 恰好落在片尾 2400 的 F4 松键被排除, 片尾补 off @D=1920 vel72
        f_tail = rows_by(seg, provenance="boundary", reason="tail-close-note",
                         channel=1, pitch=65)
        check("01: 片尾为恰好落在 B=2400 的 F4 补 Note Off @1920 vel=72 (镜像源力度)",
              any(r["output_tick"] == D and r.get("velocity") == 72
                  and r.get("mirrors_source_event") for r in f_tail),
              str([(r["output_tick"], r.get("velocity"), r.get("mirrors_source_event"))
                   for r in f_tail]))
        end_evs = [(e["tick"], e["channel"], e["description"]) for e in seg["end_boundary_source_events"]]
        check("01: 终点排除清单记录了 tick=2400 的 F4 松键",
              any(t == 2400 and ch == 1 and "F4" in d for t, ch, d in end_evs),
              str(end_evs))
        # D4 跨起点长音: 开头恢复 + 源松键 @2160->1680 配对
        d4_head = rows_by(seg, provenance="boundary", reason="head-restore-note",
                          channel=1, pitch=62)
        d4_off = [r for r in seg["events"] if r.get("channel") == 1 and r.get("pitch") == 62
                  and r["kind"] == "note-off" and r["provenance"] == "source"]
        check("01: D4 跨起点长音开头恢复", any(r["output_tick"] == 0 for r in d4_head))
        check("01: D4 源松键平移到 tick=1680",
              any(r["output_tick"] == T["d4_off"] - 480 for r in d4_off),
              str([r["output_tick"] for r in d4_off]))
        # 片尾不应有踏板补抬 (踏板在区间内 1440 已抬起)
        check("01: 片尾无多余踏板补事件",
              not any(t["type"] == "pedal-off" and t["channel"] == 1
                      for t in seg["tail_closures"]))

    if name == "02_repress_tempo_end":
        # A3 干净重复
        a_pairs = [p for p in seg["pairings"] if p["channel"] == 1 and p["pitch"] == 57]
        check("02: A3 同音重复 FIFO 配对 (840→1200)/(1020→1380)",
              [(p["on_tick"], p["off_tick"]) for p in a_pairs]
              == [(840, 1200), (1020, 1380)],
              str([(p["on_tick"], p["off_tick"]) for p in a_pairs]))
        a_ons = sorted((r["output_tick"], r.get("velocity"))
                       for r in seg["events"] if r.get("channel") == 1
                       and r.get("pitch") == 57 and r["kind"] == "note-on")
        check("02: A3 两次按下刻度/力度", a_ons == [(840, 75), (1020, 95)], str(a_ons))
        # 速度点 2880 -> 1200 = 100BPM
        check("02: 速度图含 tick=1200 的 100BPM(600000)",
              sim["tempo"].get(T["tempo2"] - 1680) == 600_000, str(sim["tempo"]))
        check("02: 速度图含 tick=240 的 80BPM(750000)",
              sim["tempo"].get(T["tempo1"] - 1680) == 750_000, str(sim["tempo"]))
        # B4 片尾精确松键
        b_tail = rows_by(seg, provenance="boundary", reason="tail-close-note",
                         channel=1, pitch=71)
        check("02: B4 片尾补 off @1680 vel=70",
              any(r["output_tick"] == D and r.get("velocity") == 70 for r in b_tail))
        # 贝斯 F2 恰好片尾
        bass_tail = rows_by(seg, provenance="boundary", reason="tail-close-note",
                            channel=2, pitch=41)
        check("02: 贝斯 F2 片尾补 off (声道独立)",
              any(r["output_tick"] == D for r in bass_tail))
        end_chs = sorted((e["tick"], e.get("channel")) for e in seg["end_boundary_source_events"])
        check("02: 终点 3360 排除清单含钢琴 B4 与贝斯 F2",
              (3360, 1) in end_chs and (3360, 2) in end_chs, str(end_chs))
        # 起点同刻的 F4 on 是源事件 (含起点), 不应被重复恢复
        f4_at0 = [r for r in seg["events"] if r.get("channel") == 1
                  and r.get("pitch") == 65 and r["output_tick"] == 0
                  and r["kind"] == "note-on"]
        check("02: 起点刻度上的 F4 按下作为源事件保留在 tick0",
              any(r["provenance"] == "source" for r in f4_at0), str(f4_at0))

    if name == "03_piano_ch1_only":
        check("03: 输出只含 MIDI 声道 1 (0-based ch0)",
              sim["channels_used"] == [0], f"实际声道 {[c + 1 for c in sim['channels_used']]}")
        check("03: 不含贝斯 Program=33 事件",
              not any(r.get("program") == 32 and r.get("channel") == 2 for r in seg["events"]))
        chord_tails = sorted((r.get("pitch"), r.get("velocity"))
                             for r in seg["events"]
                             if r["provenance"] == "boundary"
                             and r.get("reason") == "tail-close-note"
                             and r["output_tick"] == D)
        check("03: 终止和弦三音片尾补 off (72/68,76/66,79/64)",
              chord_tails == [(72, 68), (76, 66), (79, 64)], str(chord_tails))
        check("03: 片尾补踏板抬起 CC64=0 @3840",
              any(r["provenance"] == "boundary" and r.get("cc") == 64
                  and r.get("value") == 0 and r["output_tick"] == D
                  for r in seg["events"]))
        check("03: 速度图完整保留 120/80/100 三点 (0/1920/2880)",
              sim["tempo"].get(0) == 500_000 and sim["tempo"].get(1920) == 750_000
              and sim["tempo"].get(2880) == 600_000, str(sim["tempo"]))
        check("03: 输出音轨不含被排除的贝斯轨",
              all("Bass" not in t["label"] for t in seg["output_tracks"]),
              str([t["label"] for t in seg["output_tracks"]]))

    if name == "04_bass_ch2_only":
        check("04: 输出只含 MIDI 声道 2 (0-based ch1)",
              sim["channels_used"] == [1], f"实际声道 {[c + 1 for c in sim['channels_used']]}")
        check("04: 含贝斯 Program=33 (0-based 32)",
              any(r.get("program") == 32 and r.get("channel") == 2
                  and r["provenance"] == "source" for r in seg["events"]))
        g2_tail = [r for r in seg["events"] if r["provenance"] == "boundary"
                   and r.get("reason") == "tail-close-note" and r.get("pitch") == 43]
        check("04: 贝斯 G2 恰在片尾 3840 的松键被补足",
              any(r["output_tick"] == D and r.get("velocity") == 64 for r in g2_tail))
        check("04: 输出音轨不含钢琴轨",
              all("Piano" not in t["label"] for t in seg["output_tracks"]),
              str([t["label"] for t in seg["output_tracks"]]))


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="复核 midi_slicer 产物")
    ap.add_argument("--output-dir", default="midi_slicer/examples/output")
    args = ap.parse_args(argv)

    report_path = os.path.join(args.output_dir, "report.json")
    if not os.path.isfile(report_path):
        print(f"找不到 {report_path}; 请先运行切片 CLI", file=sys.stderr)
        return 2
    with open(report_path, "r", encoding="utf-8") as f:
        report = json.load(f)

    print(f"复核源: {report['source']['path']} (sha256 {report['source']['sha256'][:12]}...)")
    print(f"配对规则: {report['pairing_rule']}")
    for seg in report["segments"]:
        verify_segment(seg, args.output_dir)

    print("\n" + "=" * 72)
    print(f"复核结果: {PASS} 通过, {FAIL} 失败")
    if FAIL:
        print("\n失败项:")
        for line in LINES:
            if "❌" in line:
                print(line)
        return 1
    print("全部检查通过 ✅")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
