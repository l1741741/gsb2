"""把曲线求值结果落到源片的真实帧边界上。

落帧规则 (以 ffprobe 帧表为唯一真相):

- 帧 ``i`` 的呈现区间是 ``[pts_i, pts_{i+1})``, 最后一帧到容器/推算片尾;
- 请求源时间 ``t`` 落在哪个区间就取哪一帧 (边界时刻归新帧, 与播放器一致);
- 允许 ``snap_eps`` 秒的浮点噪声贴边修正, 并在结果中记录 ``near_boundary``;
- ``t`` 早于首帧 PTS 或晚于片尾边界 -> ``missing`` 且给出原因,
  **绝不回退到最近邻帧 / 相邻片段**;
- 同一源帧被多个输出时刻命中时建立重复分组, 供接触表逐格标注。
"""

from __future__ import annotations

from bisect import bisect_right
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

from .curve import CurveEval, Sample
from .ffprobe import FrameTable

REASON_NO_CURVE = "no_curve_coverage"
REASON_BEFORE_START = "before_source_start"
REASON_AFTER_END = "after_source_end"
REASON_NO_FRAMES = "source_has_no_frames"
REASON_EXTRACT_FAILED = "extraction_failed"


@dataclass
class SlotMapping:
    slot: int                          # 1 基, 接触表中的全局格子序号
    out_time: float
    sid: Optional[str] = None
    note: Optional[str] = None
    generated: bool = False
    segment_id: Optional[str] = None
    kind: Optional[str] = None
    speed: Optional[float] = None
    requested_src_time: Optional[float] = None   # 曲线给出的源时间 (未吸附)
    status: str = "missing"                      # ok | missing
    missing_reason: Optional[str] = None
    frame_index: Optional[int] = None
    frame_pts: Optional[float] = None
    boundary_start: Optional[float] = None
    boundary_end: Optional[float] = None
    snap_delta: Optional[float] = None          # frame_pts - requested (贴边修正量)
    near_boundary: bool = False
    tail_zone: bool = False                      # 落在片尾窗口内
    peer_slots: List[int] = field(default_factory=list)
    frame_file: Optional[str] = None             # by_source 唯一帧文件
    slot_file: Optional[str] = None              # frames/slot_xxxx.png

    def to_dict(self) -> Dict[str, Any]:
        return dict(self.__dict__)


def resolve_slots(samples: List[Sample],
                  evaluations: Dict[int, Optional[CurveEval]],
                  table: FrameTable,
                  snap_eps: float = 1e-6,
                  tail_window_frames: int = 24) -> List[SlotMapping]:
    """``evaluations`` 以样本在 ``samples`` 中的 0 基下标为键。"""
    frames = table.info.frames
    pts = table.pts
    tail_end = table.tail_end()
    m = len(frames)
    slots: List[SlotMapping] = []

    for idx, sample in enumerate(samples):
        slot_no = idx + 1
        ev = evaluations.get(idx)
        sm = SlotMapping(slot=slot_no, out_time=sample.t, sid=sample.sid,
                          note=sample.note, generated=sample.generated)
        if ev is None:
            sm.missing_reason = REASON_NO_CURVE
            slots.append(sm)
            continue
        sm.segment_id = ev.segment_id
        sm.kind = ev.kind
        sm.speed = ev.speed
        t = ev.src_time
        sm.requested_src_time = t

        if m == 0:
            sm.missing_reason = REASON_NO_FRAMES
            slots.append(sm)
            continue

        # 早于源片起点
        if t < pts[0] - snap_eps:
            sm.missing_reason = REASON_BEFORE_START
            slots.append(sm)
            continue

        # 晚于片尾边界
        if t > tail_end + snap_eps:
            sm.missing_reason = REASON_AFTER_END
            slots.append(sm)
            continue

        # bisect_right: t == pts[i] 时取帧 i (边界归新帧)
        i = bisect_right(pts, t) - 1
        i = max(0, min(i, m - 1))

        # 浮点噪声导致请求值贴在某帧 PTS 略下方时, 贴到该边界帧
        near = False
        delta = 0.0
        if i + 1 < m and pts[i + 1] - t <= snap_eps and t < pts[i + 1]:
            i = i + 1
            near = True
            delta = pts[i] - t
        elif abs(t - pts[i]) <= snap_eps:
            near = True
            delta = pts[i] - t
        # 片尾端点贴边
        if i == m - 1 and t >= tail_end - snap_eps:
            near = True

        lo = pts[i]
        hi = table.interval_end(i)
        # 区间包含校验 (容忍 eps); 若因推算片尾等原因越界, 仍以帧表为准记录
        sm.status = "ok"
        sm.frame_index = i
        sm.frame_pts = lo
        sm.boundary_start = lo
        sm.boundary_end = hi
        sm.snap_delta = delta
        sm.near_boundary = near
        sm.tail_zone = i >= max(0, m - tail_window_frames)
        slots.append(sm)

    _group_duplicates(slots)
    return slots


def _group_duplicates(slots: List[SlotMapping]) -> None:
    groups: Dict[int, List[int]] = {}
    for sm in slots:
        if sm.status == "ok" and sm.frame_index is not None:
            groups.setdefault(sm.frame_index, []).append(sm.slot)
    for sm in slots:
        if sm.frame_index is not None and sm.frame_index in groups:
            sm.peer_slots = [n for n in groups[sm.frame_index] if n != sm.slot]


def duplicate_groups(slots: List[SlotMapping]) -> List[Dict[str, Any]]:
    """返回重复源帧分组 (仅含出现 >=2 次的帧), 按首次出现的格子排序。"""
    by_frame: Dict[int, List[SlotMapping]] = {}
    for sm in slots:
        if sm.status == "ok" and sm.frame_index is not None:
            by_frame.setdefault(sm.frame_index, []).append(sm)
    groups: List[Dict[str, Any]] = []
    for fi, members in by_frame.items():
        if len(members) >= 2:
            groups.append({
                "frame_index": fi,
                "frame_pts": members[0].frame_pts,
                "boundary": [members[0].boundary_start, members[0].boundary_end],
                "count": len(members),
                "slots": [m.slot for m in members],
                "out_times": [m.out_time for m in members],
                "segments": [m.segment_id for m in members],
            })
    groups.sort(key=lambda g: g["slots"][0])
    return groups


def tail_events(slots: List[SlotMapping], table: FrameTable) -> List[Dict[str, Any]]:
    """片尾相关事件: 越界缺失、落在最后一帧 / 片尾窗口的格子。"""
    events: List[Dict[str, Any]] = []
    last_i = table.info.frame_count - 1
    for sm in slots:
        if sm.missing_reason == REASON_AFTER_END:
            events.append({
                "slot": sm.slot, "out_time": sm.out_time,
                "requested_src_time": sm.requested_src_time,
                "kind": "beyond_tail_missing",
                "message": f"输出 #{sm.slot:03d} 请求源时间 {sm.requested_src_time:.3f}s "
                          f"晚于片尾边界 {table.tail_end():.3f}s, 标记缺失, 未取邻帧",
            })
        elif sm.missing_reason == REASON_BEFORE_START:
            events.append({
                "slot": sm.slot, "out_time": sm.out_time,
                "requested_src_time": sm.requested_src_time,
                "kind": "before_head_missing",
                "message": f"输出 #{sm.slot:03d} 请求源时间 {sm.requested_src_time:.3f}s "
                          f"早于首帧 PTS {table.pts[0]:.3f}s, 标记缺失, 未取邻帧",
            })
        elif sm.status == "ok" and sm.frame_index == last_i:
            events.append({
                "slot": sm.slot, "out_time": sm.out_time,
                "frame_index": sm.frame_index, "frame_pts": sm.frame_pts,
                "boundary": [sm.boundary_start, sm.boundary_end],
                "kind": "on_last_frame",
                "message": f"输出 #{sm.slot:03d} 落在源片最后一帧 "
                          f"F{sm.frame_index:05d} ({sm.boundary_start:.3f}.."
                          f"{sm.boundary_end:.3f}s)",
            })
    return events
