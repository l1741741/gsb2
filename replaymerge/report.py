"""把计划打印成档案员可核对的中文表格。"""

from __future__ import annotations

import sys
from fractions import Fraction
from typing import TextIO

from .plan import (
    STATUS_COVERED,
    STATUS_ERROR,
    STATUS_USED,
    Plan,
)
from .timeutil import clock_str, decimal_str


def _bar(title: str, width: int = 78) -> str:
    return f"\n== {title} " + "=" * max(0, width - len(title) - 4)


def print_plan_report(plan: Plan, stream: TextIO | None = None) -> None:
    if stream is None:
        stream = sys.stdout

    def w(text: object = "") -> None:
        # 所有调用都是行导向的: 保证每次写入恰好以一个换行结束。
        s = str(text)
        if not s.endswith("\n"):
            s += "\n"
        stream.write(s)

    o = plan.options
    w("replaymerge 合片计划 (预检查与合成共用同一份计划)\n")
    w(f"清单: {plan.manifest.path}\n")
    w(f"输出: {plan.width}x{plan.height} @ {plan.fps}fps, "
      f"音频 {plan.sample_rate}Hz/{plan.channels}ch/{plan.audio_codec}, 空档策略 {plan.gap_mode}\n")
    w(f"时间原点: 输出 t=0 <- 采集轴 {decimal_str(plan.output_origin)}s; "
      f"总时长 {clock_str(plan.total_duration)} "
      f"({decimal_str(plan.total_duration)}s), "
      f"共 {plan.total_frames} 帧 / {plan.total_samples} 样点\n")

    # ---- 段级审计 ----
    w(_bar("段清单与预处理"))
    w(f"{'#':>2} {'ID':<10} {'状态':<12} {'时长(s)':>9} {'帧率':>10} {'音轨':<6} "
      f"{'采集起点':>10} {'选用区间(文件内)':<22} 源文件")
    for sp in plan.segments:
        media = sp.media
        dur = decimal_str(media.duration, 3) if media and media.duration is not None else "-"
        fps = str(media.video.r_frame_rate) if media and media.video and media.video.r_frame_rate else "-"
        audio = f"{media.audio.sample_rate}Hz" if media and media.has_audio else ("无" if media else "?")
        rng = f"{decimal_str(sp.req_in, 3)}..{decimal_str(sp.req_out, 3)}"
        status = {
            STATUS_USED: "采用",
            STATUS_COVERED: "完全覆盖",
            STATUS_ERROR: "错误",
        }.get(sp.status, sp.status)
        w(f"{sp.index:>2} {sp.seg_id:<10} {status:<12} {dur:>9} {fps:>10} {audio:<6} "
          f"{decimal_str(sp.origin, 3):>10} {rng:<22} {sp.file_raw}")
        if sp.status == STATUS_COVERED:
            w(f"   └─ 整段被 {sp.covered_by} 覆盖 "
              f"(采集区间 {clock_str(sp.overlap_lost_start)}..{clock_str(sp.overlap_lost_end)}), 已标出且不进入时间线")
        elif sp.status == STATUS_USED and sp.overlap_kept_by:
            w(f"   └─ 重叠前缀 {clock_str(sp.overlap_lost_start)}..{clock_str(sp.overlap_lost_end)} "
              f"归 {sp.overlap_kept_by} 保留; 本段实际采用文件区间 "
              f"{decimal_str(sp.eff_in, 6)}..{decimal_str(sp.eff_out, 6)}")
        for msg in sp.errors:
            w(f"   ✗ {msg}")

    # ---- 时间线 ----
    w(_bar("合片时间线 (目标区间 = 成片内时间)"))
    w(f"{'序':>2} {'类型':<8} {'策略/来源':<22} {'目标区间':<20} {'时长':<12} {'帧':>5} {'样点':>8}")
    for it in plan.items:
        target = f"{clock_str(it.out_start)}..{clock_str(it.out_end)}"
        dur = clock_str(it.duration)
        if it.kind == "source":
            sp = next(s for s in plan.segments if s.index == it.segment_index)
            src = f"{sp.seg_id} [{decimal_str(it.src_in, 3)}..{decimal_str(it.src_out, 3)}]"
            w(f"{it.seq:>2} {'源段':<8} {src:<22} {target:<20} {dur:<12} {it.n_video:>5} {it.n_audio:>8}")
            if sp.media is not None and not sp.media.has_audio:
                w(f"   └─ {sp.seg_id} 无音轨: 以 {it.n_audio} 个静音样点填充等长音频")
        else:
            strat = {
                "black": "黑画面 + 静音",
                "hold": f"冻结前帧(项{it.hold_from_seq}) + 静音",
                "hold_black_fallback": "开头无帧可保持→黑画面 + 静音",
            }.get(it.strategy or "", it.strategy or "")
            w(f"{it.seq:>2} {'空档':<8} {strat:<22} {target:<20} {dur:<12} {it.n_video:>5} {it.n_audio:>8}")
            if it.note:
                w(f"   └─ {it.note}")

    # ---- 补齐统计 ----
    w(_bar("补齐与核对统计"))
    black_dur = sum((g.duration for g in plan.black_gaps), Fraction(0))
    hold_dur = sum((g.duration for g in plan.hold_gaps), Fraction(0))
    w(f"黑画面空档: {len(plan.black_gaps)} 段, 合计 {decimal_str(black_dur, 3)}s")
    w(f"冻结前帧空档: {len(plan.hold_gaps)} 段, 合计 {decimal_str(hold_dur, 3)}s")
    w(f"无音轨真实段(静音等长填充): {', '.join(plan.no_audio_segments) or '无'}")
    covered = [sp for sp in plan.segments if sp.status == STATUS_COVERED]
    w(f"完全被覆盖而剔除的段: {', '.join(sp.seg_id for sp in covered) or '无'}")

    if plan.warnings:
        w(_bar("警告"))
        for msg in plan.warnings:
            w(f"! {msg}")
    if plan.errors:
        w(_bar("预检查错误 (不会写出正式成片)"))
        for msg in plan.errors:
            w(f"✗ {msg}")
    else:
        w("\n预检查通过: 所有材料可打开, 选用区间均在素材范围内, 计划可直接合成。\n")
