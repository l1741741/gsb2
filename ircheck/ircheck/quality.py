# -*- coding: utf-8 -*-
"""可信性检查：削波、缺段（掉信号）、弱信号与脉冲响应信噪比。

所有检查只做标注（:class:`QcFlag`），不修改样本、不做自动修复。
判定阈值集中在本模块顶部常量，CLI 不暴露魔法数字，报告里会写明
实际使用的阈值与定义，保证结论可复核。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import List, Sequence

from . import dsp

# ---- 阈值约定（报告中同样列出）------------------------------------------ #
CLIP_FRAC_LIMIT = 0.001          # 触及满量程样本占比超过 0.1% 判削波
CLIP_RUN_LIMIT = 3               # 或连续 >=3 个满量程样本（平顶迹象）
FRAME_MS = 20.0                  # 缺段分析帧长
DROPOUT_RATIO_DB = -20.0         # 帧 RMS 低于整段 RMS 20 dB
DROPOUT_MIN_FRAMES = 2           # 且持续 >=2 帧（40 ms）
WEAK_RMS_DBFS = -45.0            # 整段 RMS 低于 -45 dBFS 判弱信号
WEAK_PEAK_DBFS = -20.0           # 或峰值低于 -20 dBFS
IR_SNR_LIMIT_DB = 20.0           # 直达峰后噪声底相对峰值高于 -20 dB
PRE_NOISE_DB = -35.0             # 直达前噪声高于 -35 dBFS（相对峰值）


@dataclass
class QcFlag:
    """一条可信性标注。"""

    level: str                    # "error" | "warning" | "ok"
    code: str                     # 机器可读代码，如 clipping / dropout
    message: str                  # 面向报告的中文说明
    start: float | None = None    # 相对文件起点的秒（区间类标注）
    end: float | None = None


@dataclass
class SegmentQc:
    """一个声道在一段音频上的检查结果。"""

    flags: List[QcFlag] = field(default_factory=list)
    rms_dbfs: float = 0.0
    peak_dbfs: float = 0.0
    clip_fraction: float = 0.0

    @property
    def trustworthy(self) -> bool:
        """无 error 级标注才视为整体可信（warning 仍保留但需人工复核）。"""
        return not any(f.level == "error" for f in self.flags)

    @property
    def worst_level(self) -> str:
        if any(f.level == "error" for f in self.flags):
            return "error"
        if any(f.level == "warning" for f in self.flags):
            return "warning"
        return "ok"


def check_segment(
    samples: Sequence[float],
    sample_rate: int,
    is_float: bool,
    full_scale: float,
    base_time: float = 0.0,
    onset_samples: int = 0,
) -> SegmentQc:
    """对扫频段单声道做削波 / 缺段 / 弱信号检查。

    ``base_time`` 为该段起点在原 WAV 中的秒数，区间标注据此换算，
    使缺段时间刻度可以回到原文件。

    ``onset_samples`` 为扫频实际起始点：缺段（掉信号）检测只在起始点
    之后的活动区进行，避免把正常的前置静音误判为缺段；削波与整体
    电平统计仍覆盖全段。
    """
    qc = SegmentQc()
    n = len(samples)
    if n == 0:
        qc.flags.append(QcFlag("error", "empty_segment", "扫频段为空（缺段）"))
        return qc

    # ---- 电平统计 -------------------------------------------------------- #
    sig_rms = dsp.rms(samples)
    peak = max((abs(v) for v in samples), default=0.0)
    qc.rms_dbfs = dsp.db(sig_rms)
    qc.peak_dbfs = dsp.db(peak)

    # ---- 削波 ------------------------------------------------------------ #
    # 整数格式：到达满量程码值即视为硬削波候选；
    # float 格式：允许 >1.0，但 |x|>=0.999 且出现平顶也标注。
    clip_level = 1.0 if is_float else (full_scale - 0.5) / full_scale
    clip_idx = [i for i, v in enumerate(samples) if abs(v) >= clip_level]
    qc.clip_fraction = len(clip_idx) / n
    longest_run = 0
    if clip_idx:
        run = 1
        for a, b in zip(clip_idx[:-1], clip_idx[1:]):
            if b == a + 1:
                run += 1
            else:
                longest_run = max(longest_run, run)
                run = 1
        longest_run = max(longest_run, run)

    if qc.clip_fraction >= CLIP_FRAC_LIMIT or longest_run >= CLIP_RUN_LIMIT:
        qc.flags.append(
            QcFlag(
                "error",
                "clipping",
                f"检测到削波：满量程样本占比 {qc.clip_fraction * 100:.3f}%，"
                f"最长连续 {longest_run} 个样本",
                base_time,
                base_time + n / sample_rate,
            )
        )
    elif clip_idx:
        first_t = base_time + clip_idx[0] / sample_rate
        last_t = base_time + clip_idx[-1] / sample_rate
        qc.flags.append(
            QcFlag(
                "warning",
                "near_full_scale",
                f"存在 {len(clip_idx)} 个接近满量程样本但未构成平顶，"
                "建议复核输入增益",
                first_t,
                last_t,
            )
        )

    # ---- 缺段 / 掉信号（仅扫频起始点之后的活动区）----------------------- #
    active = samples[onset_samples:]
    frame = max(1, int(FRAME_MS * sample_rate / 1000.0))
    frame_rms: List[float] = []
    n_frames = len(active) // frame
    for k in range(n_frames):
        frame_rms.append(dsp.rms(active[k * frame:(k + 1) * frame]))
    if frame_rms:
        ref = max(frame_rms)
        threshold = ref * (10.0 ** (DROPOUT_RATIO_DB / 20.0))
        # 时间戳要加回起始点相对段起点的偏移
        active_base = base_time + onset_samples / sample_rate
        run_start = None
        for k, v in enumerate(frame_rms):
            low = v < threshold and ref > 0.0
            if low and run_start is None:
                run_start = k
            if not low and run_start is not None:
                if k - run_start >= DROPOUT_MIN_FRAMES:
                    qc.flags.append(
                        _dropout_flag(sample_rate, frame, run_start, k,
                                      active_base)
                    )
                run_start = None
        if run_start is not None and n_frames - run_start >= DROPOUT_MIN_FRAMES:
            qc.flags.append(
                _dropout_flag(sample_rate, frame, run_start, n_frames,
                              active_base)
            )

    # ---- 弱信号 ---------------------------------------------------------- #
    if qc.rms_dbfs <= WEAK_RMS_DBFS or qc.peak_dbfs <= WEAK_PEAK_DBFS:
        qc.flags.append(
            QcFlag(
                "error",
                "weak_signal",
                f"信号过弱：RMS {qc.rms_dbfs:.1f} dBFS、"
                f"峰值 {qc.peak_dbfs:.1f} dBFS",
                base_time,
                base_time + n / sample_rate,
            )
        )

    if not qc.flags:
        qc.flags.append(QcFlag("ok", "pass", "削波/缺段/弱信号检查通过"))
    return qc


def _dropout_flag(
    sample_rate: int,
    frame: int,
    start_frame: int,
    end_frame: int,
    base_time: float,
) -> QcFlag:
    t0 = base_time + start_frame * frame / sample_rate
    t1 = base_time + end_frame * frame / sample_rate
    return QcFlag(
        "error",
        "dropout",
        f"缺段/掉信号：{t0:.3f}s–{t1:.3f}s（帧 RMS 较段落最大值低 "
        f"{abs(DROPOUT_RATIO_DB)} dB 以上，持续 >= "
        f"{int(FRAME_MS * DROPOUT_MIN_FRAMES)} ms）",
        t0,
        t1,
    )


def check_ir_snr(
    ir: Sequence[float],
    direct_index: int,
    sample_rate: int,
) -> tuple[QcFlag, float, float]:
    """评估脉冲响应信噪比。

    - 直达峰后 30 ms 起算噪声底（避开早期反射）；
    - 直达前区域单独检查，区分“前置静音不干净”与“房间噪声大”。

    返回 (标注, 总 SNR dB, 直达前相对电平 dB)。
    """
    n = len(ir)
    if direct_index <= 0 or direct_index >= n - 1:
        return (
            QcFlag("error", "ir_unusable", "未找到有效直达峰，无法评估 IR"),
            0.0,
            0.0,
        )

    peak = abs(ir[direct_index])
    noise_start = min(n, direct_index + int(0.03 * sample_rate))
    tail = ir[noise_start:] if noise_start < n else ir[-1:]
    noise_rms = dsp.rms(tail) or 1.0e-12
    snr = dsp.db(peak / noise_rms)

    pre = ir[:direct_index] if direct_index > 1 else [0.0]
    pre_rms = dsp.rms(pre)
    pre_db = dsp.db(pre_rms / peak) if peak > 0 else -999.0

    if snr < IR_SNR_LIMIT_DB:
        flag = QcFlag(
            "error",
            "low_ir_snr",
            f"脉冲响应信噪比偏低：{snr:.1f} dB（阈值 {IR_SNR_LIMIT_DB} dB），"
            "反卷积结果受噪声主导，反射与频段结论不可信",
        )
    elif pre_db > PRE_NOISE_DB:
        flag = QcFlag(
            "warning",
            "pre_direct_noise",
            f"直达声前底噪偏高：{pre_db:.1f} dB（相对直达峰），"
            "前置静音段可能含环境噪声或串音",
        )
    else:
        flag = QcFlag("ok", "ir_snr_ok", f"IR 信噪比 {snr:.1f} dB，前置底噪 {pre_db:.1f} dB")
    return flag, snr, pre_db
