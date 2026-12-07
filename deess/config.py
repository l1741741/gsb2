"""可调参数集中定义。所有时间参数单位为毫秒，频率单位为 Hz。"""

from __future__ import annotations

from dataclasses import dataclass, asdict


@dataclass
class Config:
    # ---- 频带 ----
    sib_lo: float = 5200.0          # 压齿音目标带下限（同时是分频点）
    sib_hi: float = 9000.0          # 压齿音目标带上限
    low_lo: float = 120.0           # 低频有声监控带下限（元音/基频）
    low_hi: float = 1800.0          # 低频有声监控带上限
    adj_low_ratio: float = 0.46     # 下相邻带 = [sib_lo * ratio, sib_lo]
    adj_high_ratio: float = 1.5     # 上相邻带 = [sib_hi, sib_hi * ratio]
    adj_high_max: float = 14000.0   # 上相邻带上限（再受奈奎斯特约束）

    # ---- 检测灵敏度 ----
    sensitivity_db: float = 5.0     # 齿声对比阈值：目标带相对相邻带慢基线的突出量(dB)，越小越灵敏
    min_excursion_db: float = 4.0   # 目标带自身相对慢基线的最小升高(dB)
    event_gate_db: float = 6.0      # 事件盘点门限：目标带升高超过它才形成事件段
    loc_min_db: float = 3.0         # 目标带相对最强相邻带的最小定位优势(dB)

    # ---- 帧 / 慢基线 ----
    frame_ms: float = 20.0          # 分析窗目标时长（据此选 FFT 长度，默认 20ms→1024）
    fft_size: int = 1024            # STFT FFT 长度（2 的幂；实际取不小于 frame_ms 的最小幂）
    hop_ms: float = 5.0             # 帧移
    smooth_frames: int = 3          # dB 包络居中平滑帧数
    baseline_ms: float = 600.0      # 慢基线滚动中位窗长（覆盖“始终存在”的底声）
    persist_bridge_ms: float = 300.0  # 持续底声区域被事件打断时，小于该间隙则桥接为同一区域

    # ---- 候选时长 / 合并 ----
    min_candidate_ms: float = 25.0  # 短于此的候选记为 too_short
    max_candidate_ms: float = 400.0  # 长于此的候选记为 too_long（更像持续声）
    merge_gap_ms: float = 80.0      # 两个候选间隔不超过该值则合并

    # ---- 衰减包络 / 安全上限 ----
    attack_ms: float = 8.0          # 启动时间
    release_ms: float = 70.0        # 释放时间
    reduction_db: float = 6.0      # 强候选在峰点的名义衰减量
    max_reduction_db: float = 12.0  # 最大允许衰减（硬上限，达到即告警）
    strong_margin_db: float = 4.0  # 评分超过阈值多少 dB 视为“强候选”（拿满 reduction）
    min_strength: float = 0.35     # 刚过阈值候选保留的最小衰减比例

    # ---- 导出 ----
    clip_pad_ms: float = 120.0      # 自动选段时在候选两侧追加的余量

    def bands(self, sr: int) -> dict[str, tuple[float, float]]:
        """根据采样率返回各分析/处理频带，边缘做奈奎斯特约束。"""
        nyq = sr / 2.0
        sib_lo = min(self.sib_lo, nyq * 0.9)
        sib_hi = min(self.sib_hi, nyq * 0.95)
        low_hi = min(self.low_hi, sib_lo * 0.9)
        adj_low_lo = max(200.0, sib_lo * self.adj_low_ratio)
        adj_high_hi = min(self.adj_high_max, sib_hi * self.adj_high_ratio, nyq * 0.92)
        return {
            "low": (self.low_lo, low_hi),
            "adj_low": (adj_low_lo, sib_lo),
            "sib": (sib_lo, sib_hi),
            "adj_high": (sib_hi, adj_high_hi),
        }

    def to_dict(self) -> dict:
        return asdict(self)

    @classmethod
    def from_dict(cls, d: dict) -> "Config":
        known = {f for f in cls.__dataclass_fields__}  # type: ignore[attr-defined]
        return cls(**{k: v for k, v in d.items() if k in known})
