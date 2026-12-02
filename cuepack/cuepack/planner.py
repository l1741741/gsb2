"""时间线规划：把表中的区间变成每条成品轨的实际源段与输出版式。

核心不变量：

1. 每条行的「理想窗口」是 ``[start-pad_before, end+pad_after]``，
   对应一条规范的局部时间轴（理想窗口起点 = 局部 0）。
2. 源片边界（片头/片尾）与相邻行窗口冲突都会把「可取源段」向内收；
   收掉的边按配置决定 **pad（补静音、保留规范版式）** 或
   **trim（直接裁切、成品变短）**。
3. 消解后任意两条源窗互不重叠，且任何一条都不得切进自己的练习区间
   ``[start, end]``；否则该行（及相关行）判为规划冲突，交给批处理隔离。
4. 提示音锚点通过版式分段映射到成品局部样本；落在被裁掉区域的提示点
   无法映射，构建时按单条错误处理。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Optional

from .config import Config
from .model import Row, resolve_anchor
from .timeutil import to_samples, samples_to_seconds


@dataclass
class CuePlan:
    cue_id: str
    spec_raw: str
    at_expr: str
    film_time: float
    film_sample: int
    local_sample: Optional[int] = None
    local_time: Optional[float] = None
    mappable: bool = False
    map_note: str = ""


@dataclass
class LayoutSegment:
    """输出时间轴上的一段。

    ``out_start``/``out_len`` 是成品帧坐标；``src_start`` 是该段第一帧
    对应的全片源样本坐标（静音段也保留这个坐标以便映射提示点）。
    """

    out_start: int
    out_len: int
    src_start: int
    kind: str  # "source" | "silence"


@dataclass
class RowPlan:
    id: str
    name: str
    line_no: int
    ok: bool = True
    error_code: Optional[str] = None
    error: Optional[str] = None
    # 理想窗口（源时间秒 / 样本，样本坐标可能为负或超过片长）
    ideal_in_sec: float = 0.0
    ideal_out_sec: float = 0.0
    ideal_in_sample: int = 0
    ideal_out_sample: int = 0
    anchor_start_sample: int = 0
    anchor_end_sample: int = 0
    # 消解后的实际源段
    src_in_sec: float = 0.0
    src_out_sec: float = 0.0
    src_in_sample: int = 0
    src_out_sample: int = 0
    # 成品几何
    out_frames: int = 0
    src_place_offset: int = 0
    silence_before_frames: int = 0
    silence_after_frames: int = 0
    trimmed_before_frames: int = 0
    trimmed_after_frames: int = 0
    head_over_frames: int = 0
    tail_over_frames: int = 0
    adj_left_frames: int = 0
    adj_right_frames: int = 0
    edge_notes: list[str] = field(default_factory=list)
    segments: list[LayoutSegment] = field(default_factory=list)
    cue_plans: list[CuePlan] = field(default_factory=list)
    neighbor_cuts: list[dict] = field(default_factory=list)

    # ---- 映射 -----------------------------------------------------
    def source_sample_to_local(self, src_sample: int) -> Optional[int]:
        for seg in self.segments:
            if seg.src_start <= src_sample < seg.src_start + seg.out_len:
                return seg.out_start + (src_sample - seg.src_start)
        return None

    def source_time_to_local_sec(self, src_time: float, sr: int) -> Optional[float]:
        local = self.source_sample_to_local(to_samples(src_time, sr))
        return None if local is None else samples_to_seconds(local, sr)

    def to_dict(self) -> dict:
        d = dict(self.__dict__)
        d["segments"] = [s.__dict__ for s in self.segments]
        d["cue_plans"] = [c.__dict__ for c in self.cue_plans]
        return d


def plan_rows(rows: list[Row], duration_sec: float, cfg: Config) -> list[RowPlan]:
    """对整张表做一次全局规划，返回与 ``rows`` 同序的 :class:`RowPlan`。"""
    sr = cfg.sample_rate
    dk = to_samples(duration_sec, sr)
    gapk = to_samples(cfg.adjacency_gap, sr)

    plans: dict[str, RowPlan] = {}
    order: list[Row] = list(rows)
    # 按练习起点排序做相邻消解；保留原表顺序用于输出
    sorted_rows = sorted(order, key=lambda r: (to_samples(r.start, sr), r.id))

    for row in order:
        lk = to_samples(row.start - row.pad_before, sr)
        rk = to_samples(row.end + row.pad_after, sr)
        ak = to_samples(row.start, sr)
        bk = to_samples(row.end, sr)
        plan = RowPlan(
            id=row.id,
            name=row.name,
            line_no=row.line_no,
            ideal_in_sec=lk / sr,
            ideal_out_sec=rk / sr,
            ideal_in_sample=lk,
            ideal_out_sample=rk,
            anchor_start_sample=ak,
            anchor_end_sample=bk,
        )
        plans[row.id] = plan

        if row.end <= row.start:
            plan.ok = False
            plan.error_code = "bad-interval"
            plan.error = f"end({row.end}) <= start({row.start})"
        if ak < 0 or bk > dk:
            plan.ok = False
            plan.error_code = "interval-out-of-video"
            plan.error = (
                f"练习区间 [{row.start:.3f}, {row.end:.3f}] 超出片长 "
                f"{duration_sec:.3f}s；请修正表格或确认输入视频"
            )

    # ---- 相邻窗口冲突消解（仅处理排序后相邻的行对） -------------
    adj_lo: dict[str, int] = {}
    adj_hi: dict[str, int] = {}
    for left, right in zip(sorted_rows, sorted_rows[1:]):
        pl, pr = plans[left.id], plans[right.id]
        ak_l, bk_l = pl.anchor_start_sample, pl.anchor_end_sample
        ak_r, bk_r = pr.anchor_start_sample, pr.anchor_end_sample
        lk_l, rk_l = pl.ideal_in_sample, pl.ideal_out_sample
        lk_r, rk_r = pr.ideal_in_sample, pr.ideal_out_sample

        # 练习锚区间本身重叠 → 无法靠余量裁切解决
        if ak_r < bk_l:
            msg = (
                f"两条练习区间在全片时间上重叠：{left.id} 结束于 {left.end:.3f}s，"
                f"{right.id} 开始于 {right.start:.3f}s；请调整表格"
            )
            for p in (pl, pr):
                p.ok = False
                p.error_code = "interval-overlap"
                p.error = msg
            pl.edge_notes.append(f"anchor-overlap:{right.id}")
            pr.edge_notes.append(f"anchor-overlap:{left.id}")
            continue

        if rk_l + gapk <= lk_r:
            continue  # 窗口不冲突（含最小间隔要求）

        # 在两条练习之间的安全间隙 [bk_l, ak_r] 内选共享切点
        mid = (rk_l + lk_r) // 2
        cut = min(max(mid, bk_l), ak_r)
        left_bound = cut - gapk // 2
        right_bound = cut + gapk - gapk // 2

        pl.neighbor_cuts.append(
            {"with": right.id, "cut_sample": cut, "cut_sec": cut / sr, "gap_samples": gapk}
        )
        pr.neighbor_cuts.append(
            {"with": left.id, "cut_sample": cut, "cut_sec": cut / sr, "gap_samples": gapk}
        )
        pl.edge_notes.append(f"adjacent:{right.id}@{cut / sr:.3f}s")
        pr.edge_notes.append(f"adjacent:{left.id}@{cut / sr:.3f}s")

        # 最小间隔过大，切点会切进某条练习锚区间 → 冲突
        if left_bound < bk_l or right_bound > ak_r:
            msg = (
                f"{left.id} 与 {right.id} 相邻过近，无法满足 adjacency_gap="
                f"{cfg.adjacency_gap:.3f}s 且不切进练习区间；请减小 adjacency_gap、"
                f"缩小余量或调整表格"
            )
            for p in (pl, pr):
                p.ok = False
                p.error_code = "adjacency-gap-conflict"
                p.error = msg
            continue

        adj_hi[left.id] = min(adj_hi.get(left.id, 10**30), left_bound)
        adj_lo[right.id] = max(adj_lo.get(right.id, -10**30), right_bound)

    # ---- 逐行生成版式 -------------------------------------------
    result: list[RowPlan] = []
    for row in order:
        plan = plans[row.id]
        lk, rk = plan.ideal_in_sample, plan.ideal_out_sample

        head_over = max(0, -lk)
        tail_over = max(0, rk - dk)
        plan.head_over_frames = head_over
        plan.tail_over_frames = tail_over

        video_lo = max(lk, 0)
        video_hi = min(rk, dk)
        si = max(video_lo, adj_lo.get(row.id, -10**30))
        so = min(video_hi, adj_hi.get(row.id, 10**30))
        si = max(0, min(si, dk))
        so = max(0, min(so, dk))

        plan.src_in_sample = si
        plan.src_out_sample = so
        plan.src_in_sec = si / sr
        plan.src_out_sec = so / sr

        adj_left_len = max(0, si - max(lk, 0))
        adj_right_len = max(0, min(rk, dk) - so)
        plan.adj_left_frames = adj_left_len
        plan.adj_right_frames = adj_right_len

        if plan.ok and (si >= so or si > plan.anchor_start_sample or so < plan.anchor_end_sample):
            plan.ok = False
            plan.error_code = "edge-conflict"
            plan.error = (
                f"余量/相邻冲突消解后源段 [{si / sr:.3f}, {so / sr:.3f}] 无法完整覆盖"
                f"练习区间 [{row.start:.3f}, {row.end:.3f}]；请减小余量或调整相邻行"
            )

        head_pad = cfg.edge_policy == "pad"
        tail_pad = cfg.edge_policy == "pad"
        adj_left_pad = cfg.adjacency_policy == "pad"
        adj_right_pad = cfg.adjacency_policy == "pad"

        # 被裁掉（不补静音）的边帧计数，用于清单报告
        plan.trimmed_before_frames = (0 if head_pad else head_over) + (
            0 if adj_left_pad else adj_left_len
        )
        plan.trimmed_after_frames = (0 if tail_pad else tail_over) + (
            0 if adj_right_pad else adj_right_len
        )

        segs: list[LayoutSegment] = []
        cursor = 0

        def add_silence(src_start: int, length: int) -> None:
            nonlocal cursor
            if length <= 0:
                return
            segs.append(LayoutSegment(out_start=cursor, out_len=length,
                                      src_start=src_start, kind="silence"))
            cursor += length

        # 左边：片头缺失段（源坐标 [lk, 0)）
        if head_over > 0:
            if head_pad:
                add_silence(lk, head_over)
                plan.silence_before_frames += head_over
            plan.edge_notes.append(
                f"video_head:{'pad' if head_pad else 'trim'}:{head_over / sr:.3f}s"
            )
        # 左边：相邻冲突收掉的余量段（源坐标 [max(lk,0), si)）
        if adj_left_len > 0:
            if adj_left_pad:
                add_silence(max(lk, 0), adj_left_len)
                plan.silence_before_frames += adj_left_len
            plan.edge_notes.append(
                f"adjacency_left:{'pad' if adj_left_pad else 'trim'}:{adj_left_len / sr:.3f}s"
            )

        # 真实源段
        src_len = max(0, so - si)
        plan.src_place_offset = cursor
        if src_len > 0:
            segs.append(LayoutSegment(out_start=cursor, out_len=src_len,
                                      src_start=si, kind="source"))
            cursor += src_len

        # 右边：相邻冲突收掉的余量段（源坐标 [so, min(rk,dk))）
        if adj_right_len > 0:
            if adj_right_pad:
                add_silence(so, adj_right_len)
                plan.silence_after_frames += adj_right_len
            plan.edge_notes.append(
                f"adjacency_right:{'pad' if adj_right_pad else 'trim'}:{adj_right_len / sr:.3f}s"
            )
        # 右边：片尾缺失段（源坐标 [dk, rk)）
        if tail_over > 0:
            if tail_pad:
                add_silence(dk, tail_over)
                plan.silence_after_frames += tail_over
            plan.edge_notes.append(
                f"video_tail:{'pad' if tail_pad else 'trim'}:{tail_over / sr:.3f}s"
            )

        plan.segments = segs
        plan.out_frames = cursor

        # ---- 提示音锚点 → 局部时间映射 ---------------------------
        for ev in row.cue_events():
            try:
                film_time = resolve_anchor(ev.at_expr, row)
                film_sample = to_samples(film_time, sr)
            except ValueError as exc:
                plan.ok = False
                plan.error_code = "bad-cue-at"
                plan.error = f"{ev.cue_id} 提示位置无法解析: {exc}"
                continue
            local = plan.source_sample_to_local(film_sample)
            cp = CuePlan(
                cue_id=ev.cue_id,
                spec_raw=ev.spec_raw,
                at_expr=ev.at_expr,
                film_time=film_time,
                film_sample=film_sample,
                local_sample=local,
                local_time=(None if local is None else local / sr),
                mappable=local is not None,
                map_note=("" if local is not None else "提示点落在被裁切/未纳入的源段"),
            )
            plan.cue_plans.append(cp)

        result.append(plan)

    return result
