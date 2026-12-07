"""修正曲线生成。

设计原则（对应需求第 3 条）：
- 只修正“慢变的中心偏差”。先对逐时基频做中值+移动平均得到慢变轮廓，
  原始 f0 与慢变轮廓之差即快速颤动（自然颤音），修正量只从慢变轮廓推导，
  因此颤音原样保留。
- 修正比例 strength：0 不改，1 完全拉到目标频率。
- 最大位移 max_shift_cents：逐帧修正量硬限制，超出截断。
- 起始滑入保护：每段开头 onset_ms 内权重从 0 线性升到 1，滑入不参与修正。
- 无声 / 无可靠音高帧权重为 0，修正比率在这些缺口上线性插值，
  清浊转换处另外做交叉淡化，避免接缝。
"""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

from .pitch import FrameState, PitchTrack


@dataclass
class SegmentCorrection:
    index: int
    start: int
    end: int
    target_f0: float
    name: str
    # 修正前/后的“中心频率”：浊音帧基频的中位数（慢变中心，不受颤音摆动影响）
    center_before: float
    center_after: float
    center_delta_cents: float
    # 实际施加到信号上的最大改变量
    max_shift_cents: float
    max_shift_sample: int
    max_shift_time: float
    n_voiced: int
    n_frames: int
    # 未参与修正的采样（按最终采样级权重 weight==0 统计）
    unmodified_samples: int
    # 其中：起始滑入保护（含渐入区权重不足 1 的全部采样）
    onset_samples: int
    # 其中：无声 / 无可靠音高帧覆盖的采样
    unvoiced_samples: int
    # 段边缘淡化采样
    edge_fade_samples: int
    onset_until: int
    # 逐帧诊断（与 pitch CSV 可相互核对）
    frame_log: list[dict] = field(default_factory=list)

    def summary_line(self) -> str:
        tag = f"“{self.name}” " if self.name else ""
        return (
            f"段 {self.index} {tag}[{self.start},{self.end}) 目标 {self.target_f0:.2f} Hz\n"
            f"  中心频率 {self.center_before:.2f} -> {self.center_after:.2f} Hz"
            f"（{self.center_delta_cents:+.1f} cents），"
            f"最大改变量 {self.max_shift_cents:+.1f} cents "
            f"@采样 {self.max_shift_sample}（{self.max_shift_time:.3f}s）\n"
            f"  浊音帧 {self.n_voiced}/{self.n_frames}；"
            f"未参与修正 {self.unmodified_samples} 采样"
            f"（起始滑入保护 {self.onset_samples}，"
            f"无声/无可靠音高 {self.unvoiced_samples}，"
            f"边缘淡化 {self.edge_fade_samples}）"
        )


@dataclass
class CorrectionContour:
    """整段音频的采样级修正比率与处理权重。"""

    ratio: np.ndarray          # 每采样重采样比率（>1 降低音高，见 shifter 说明）
    active: np.ndarray         # 布尔：该采样是否处于标注区间
    weight: np.ndarray         # [0,1] 实际修正强度（含 onset 渐入与清浊淡化）
    segments: list[SegmentCorrection]


def _moving_average(x: np.ndarray, radius: int) -> np.ndarray:
    """只对有效位置做等权平均，边缘自动缩短窗口。"""
    out = np.empty_like(x)
    for i in range(x.size):
        lo, hi = max(0, i - radius), min(x.size, i + radius + 1)
        out[i] = np.mean(x[lo:hi])
    return out


def build_correction(
    track: PitchTrack,
    labels: list["object"],
    strength: float = 1.0,
    max_shift_cents: float = 50.0,
    onset_ms: float = 60.0,
    vibrato_filter_ms: float = 120.0,
    edge_fade_ms: float = 10.0,
) -> CorrectionContour:
    """根据基频轨迹与标注生成采样级修正曲线。

    labels: labels.NoteLabel 列表（仅用 start/end/target_f0/name）。
    """
    if not 0.0 <= strength <= 1.0:
        raise ValueError("修正比例 strength 必须在 [0,1] 之间")
    if max_shift_cents < 0:
        raise ValueError("最大位移 max_shift_cents 不能为负")

    sr = track.sample_rate
    # 以音频实际长度为准（由调用方保证帧覆盖范围足够），先按帧网格建数组
    total_samples = _estimate_total(track)
    ratio = np.ones(total_samples, dtype=np.float64)
    active = np.zeros(total_samples, dtype=bool)
    weight = np.zeros(total_samples, dtype=np.float64)

    onset_samples = int(round(sr * onset_ms / 1000.0))
    edge_samples = int(round(sr * edge_fade_ms / 1000.0))
    filt_radius = max(1, int(round((vibrato_filter_ms / 1000.0) * sr / track.hop)) // 2)

    centers = track.centers
    summaries: list[SegmentCorrection] = []

    for seg_i, lab in enumerate(labels):
        s, e = int(lab.start), int(lab.end)
        active[s:e] = True
        idx = np.where((centers >= s) & (centers < e))[0]
        if idx.size == 0:
            continue
        seg_frames = [track.frames[i] for i in idx]
        seg_centers = centers[idx].astype(np.float64)
        voiced_mask = np.array([f.state == FrameState.VOICED for f in seg_frames])
        n_frames = len(seg_frames)

        frame_shift_cents = np.zeros(n_frames)
        frame_weight = np.zeros(n_frames)
        slow = np.full(n_frames, np.nan)
        n_voiced = int(voiced_mask.sum())

        if n_voiced >= 3:
            f0 = np.array([f.f0 for f in seg_frames], dtype=np.float64)

            # 慢变轮廓：中值滤波去跳变 + 移动平均压掉颤音频率的摆动
            med = np.full(n_frames, np.nan)
            for j in range(n_frames):
                lo, hi = max(0, j - filt_radius), min(n_frames, j + filt_radius + 1)
                vals = f0[lo:hi][voiced_mask[lo:hi]]
                if vals.size:
                    med[j] = np.median(vals)
            fill_idx = np.where(~np.isnan(med))[0]
            med = np.interp(np.arange(n_frames), fill_idx, med[fill_idx])
            slow = _moving_average(med, filt_radius)

            # 中心频率取慢变轮廓（颤音被滤除）的中位数，反映稳定音高的中心偏差
            center_before = float(np.median(slow[voiced_mask]))

            # 理想修正量（cents）只针对慢变轮廓；颤音 = f0 - slow 不进入修正量
            ideal = 1200.0 * np.log2(lab.target_f0 / slow) * strength
            clamped = np.clip(ideal, -max_shift_cents, max_shift_cents)
            frame_shift_cents = np.where(voiced_mask, clamped, 0.0)

            # 起始滑入保护：权重 0 -> 1 线性渐入
            onset_until = min(e, s + onset_samples)
            for j, f in enumerate(seg_frames):
                if not voiced_mask[j]:
                    continue
                if f.center < onset_until:
                    frame_weight[j] = (f.center - s) / max(1, onset_samples)
                else:
                    frame_weight[j] = 1.0
                frame_weight[j] = float(np.clip(frame_weight[j], 0.0, 1.0))

            applied = frame_shift_cents * frame_weight
            center_after = center_before * 2.0 ** (
                float(np.median(applied[voiced_mask])) / 1200.0
            )
            center_delta = 1200.0 * np.log2(center_after / center_before)
        else:
            center_before = 0.0
            center_after = 0.0
            center_delta = 0.0
            onset_until = s

        # 无声/无可靠音高缺口：修正量在浊音帧之间线性插值，权重保持 0
        if n_voiced >= 2:
            vi = np.where(voiced_mask)[0]
            frame_shift_cents = np.interp(
                np.arange(n_frames), vi, frame_shift_cents[vi]
            )
        # 清浊转换处的权重淡化：对权重做小半径“只降不升”式扩散
        fw = frame_weight.copy()
        for j in range(n_frames):
            if fw[j] > 0:
                continue
            lo = max(0, j - 1)
            hi = min(n_frames, j + 2)
            neigh = fw[lo:hi]
            if np.any(neigh > 0):
                fw[j] = 0.3 * float(np.max(neigh))
        frame_weight = np.clip(fw, 0.0, 1.0)

        applied_shift = frame_shift_cents * frame_weight
        frame_ratio = 2.0 ** (applied_shift / 1200.0)

        # 重采样到采样级（区间外恒为 1/0，边界外推端点值）
        sample_axis = np.arange(s, e)
        ratio[s:e] = np.interp(sample_axis, seg_centers, frame_ratio)
        weight[s:e] = np.interp(sample_axis, seg_centers, frame_weight)

        # 段两端各 edge_fade_ms 线性收边，保证与区间外原样信号接缝
        if edge_samples > 0 and e - s > 2 * edge_samples:
            ramp = np.linspace(0.0, 1.0, edge_samples, endpoint=False)
            weight[s:s + edge_samples] *= ramp
            weight[e - edge_samples:e] *= ramp[::-1]

        if n_voiced:
            k = int(np.argmax(np.abs(applied_shift)))
            max_shift = float(applied_shift[k])
            max_sample = int(seg_centers[k])
        else:
            max_shift = 0.0
            max_sample = s

        # --- 未参与修正的采样分类（按采样级最终权重，weight==0 即原样）---
        w_seg = weight[s:e]
        unmodified_total = int(np.sum(w_seg <= 1e-9))
        # 起始滑入保护：onset 窗口内且权重未达 1
        onset_mask = np.zeros(e - s, dtype=bool)
        onset_end = min(e - s, max(0, onset_until - s))
        onset_mask[:onset_end] = True
        onset_cnt = int(np.sum(onset_mask & (w_seg <= 1e-9)))
        # 无声/无可靠音高：按帧状态映射到采样
        unvoiced_frame = np.array(
            [not voiced_mask[j] for j in range(n_frames)], dtype=bool
        )
        unvoiced_samp_mask = np.zeros(e - s, dtype=bool)
        if n_frames:
            frame_idx = np.clip(
                np.round((np.arange(s, e) - seg_centers[0]) / track.hop).astype(int),
                0, n_frames - 1,
            )
            unvoiced_samp_mask = unvoiced_frame[frame_idx]
        unvoiced_cnt = int(np.sum(unvoiced_samp_mask & (w_seg <= 1e-9) & ~onset_mask))
        # 边缘淡化区（与前两类不重叠的部分单独计数）
        edge_mask = np.zeros(e - s, dtype=bool)
        if edge_samples > 0 and e - s > 2 * edge_samples:
            edge_mask[:edge_samples] = True
            edge_mask[-edge_samples:] = True
        edge_cnt = int(np.sum(
            edge_mask & (w_seg <= 1e-9) & ~onset_mask & ~unvoiced_samp_mask
        ))

        seg_log = []
        for j, f in enumerate(seg_frames):
            seg_log.append({
                "frame": f.index,
                "center": f.center,
                "time": f.time,
                "state": f.state.value,
                "f0": f.f0,
                "clarity": f.clarity,
                "rms": f.rms,
                "slow_f0": float(slow[j]) if not np.isnan(slow[j]) else 0.0,
                "shift_cents": float(applied_shift[j]),
                "weight": float(frame_weight[j]),
                "octave_fixed": f.octave_fixed,
            })

        summaries.append(SegmentCorrection(
            index=seg_i,
            start=s,
            end=e,
            target_f0=float(lab.target_f0),
            name=str(getattr(lab, "name", "")),
            center_before=center_before,
            center_after=center_after,
            center_delta_cents=center_delta,
            max_shift_cents=max_shift,
            max_shift_sample=max_sample,
            max_shift_time=max_sample / sr,
            n_voiced=n_voiced,
            n_frames=n_frames,
            unmodified_samples=unmodified_total,
            onset_until=onset_until,
            onset_samples=onset_cnt,
            unvoiced_samples=unvoiced_cnt,
            edge_fade_samples=edge_cnt,
            frame_log=seg_log,
        ))

    return CorrectionContour(
        ratio=ratio,
        active=active,
        weight=weight,
        segments=summaries,
    )


def _estimate_total(track: PitchTrack) -> int:
    if not track.frames:
        return 0
    last = track.frames[-1]
    return int(last.center + track.frame_size // 2 + track.hop)
