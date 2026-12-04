"""空间音频渲染引擎。

处理链（每一路声源、每个输出采样）：

1. 由头部朝向表插值出当前头部角度，计算声源相对头部的方位
   ``alpha = wrap(声源方位 - 头部朝向)``，右为正。
2. 半角等功率声像法则给出左右耳电平差（ILD），正前方两耳对称；
   公式只依赖 sin(alpha)，对整个 360°（含 ±180° 接缝）连续。
3. 距离与该路响度只作用于本路。
4. 双耳时间差（ITD）按 ``tau_max * sin(alpha)`` 给出，允许小数采样，
   用线性插值实现分数延迟；越界索引直接静音，绝不回绕读取音轨。
5. 多路在浮点域叠加，削顶（|和| > 1）可检测，可整体衰减或自动归一化。
"""

import math
import os
from dataclasses import dataclass, field

from .angles import cosd, sind
from .wavio import read_mono_wav


@dataclass
class SourceReport:
    """一路声源的渲染摘要。"""

    name: str
    wav_path: str
    azimuth_deg: float
    distance_m: float
    gain_db: float
    offset_seconds: float
    audible_start_sample: int       # 该路在输出中实际发声的首个采样
    audible_end_sample: int         # 半开区间末尾（不含）
    relative_angle_min_deg: float
    relative_angle_max_deg: float
    itd_min_seconds: float
    itd_max_seconds: float
    ear_gain_min: float
    ear_gain_max: float
    csv_path: str = ""


@dataclass
class RenderResult:
    """一次渲染的全部结果。"""

    left: list
    right: list
    sample_rate: int
    output_samples: int
    source_reports: list = field(default_factory=list)
    # 浮点叠加后、整体衰减前的削顶统计（PCM 满刻度 = 1.0）。
    pre_master_peak: float = 0.0
    pre_master_clipped_samples: int = 0
    applied_master_gain: float = 1.0
    normalized: bool = False


def _linear_gain_db(gain_db: float) -> float:
    return 10.0 ** (gain_db / 20.0)


def _ear_gains(sin_alpha: float, level_gain: float, distance_gain: float):
    """等功率声像法则（对整个 360° 连续）。

    正前方 alpha=0：两耳均为 level*distance（对称）；
    右侧 alpha=+90°：右耳最大、左耳为零；左侧反之；
    正后方 ±180°：两耳重新相等，且 ±180° 给出完全相同的结果，
    跨边界无跳变。满足 ``gL² + gR² = 2*(level*distance)²``。
    """
    common = level_gain * distance_gain
    gain_l = common * math.sqrt(max(0.0, 1.0 - sin_alpha))
    gain_r = common * math.sqrt(max(0.0, 1.0 + sin_alpha))
    return gain_l, gain_r


def render_scene(config, report_dir=None, report_stride=None):
    """按 :class:`SceneConfig` 渲染立体声混音。

    report_dir 不为空时，为每路声源导出逐采样摘要 CSV（相对角度、
    ITD、左右耳增益等），可用 ``report_stride`` 控制抽样步长。
    """
    config.validate()
    sr = config.sample_rate
    n_out = int(round(config.output_seconds * sr))
    headings = config.heading_table()

    # 预计算每个输出采样的头部朝向三角量，所有声源共用。
    sin_h = [0.0] * n_out
    cos_h = [0.0] * n_out
    for n in range(n_out):
        heading = headings.heading_at(n / sr)
        sin_h[n] = sind(heading)
        cos_h[n] = cosd(heading)

    left = [0.0] * n_out
    right = [0.0] * n_out
    reports = []

    max_itd_samples = config.max_itd_seconds * sr
    if report_stride is None:
        report_stride = max(1, sr // 100)  # 默认约 10ms 一行

    for source in config.sources:
        wav_path = source.wav_path
        if not os.path.isabs(wav_path):
            wav_path = os.path.join(config.base_dir, wav_path)
        samples, file_sr = read_mono_wav(wav_path)
        if file_sr != sr:
            raise ValueError(
                f"声源 {source.name!r} 采样率 {file_sr} 与场景采样率 {sr} 不一致"
            )

        level_gain = _linear_gain_db(source.gain_db)
        distance_gain = 1.0 / float(source.distance_m)  # 参考距离 1 米
        offset_samples = source.offset_seconds * sr
        n_src = len(samples)

        # 该路（不含耳延迟时）覆盖的输出采样区间。源下标 base=n-offset
        # 满足 0 <= base <= n_src-1，即 offset <= n <= n_src-1+offset，
        # 再与输出区间 [0, n_out) 取交集。负偏移截掉开头，素材越过结尾
        # 截掉尾部，完全落在输出之前/之后则为空区间（全程静音）。
        n_start = min(max(int(math.ceil(offset_samples)), 0), n_out)
        n_end = min(max(int(math.floor(n_src - 1 + offset_samples)) + 1, 0),
                    n_out)
        if n_end <= n_start:
            n_start, n_end = 0, 0

        rel_min = math.inf
        rel_max = -math.inf
        itd_min = math.inf
        itd_max = -math.inf
        gain_min = math.inf
        gain_max = -math.inf
        csv_rows = []

        if n_start < n_end:
            for n in range(n_start, n_end):
                # alpha = wrap(azimuth - heading)，只需要它的 sin/cos。
                sin_a = (sind(source.azimuth_deg) * cos_h[n]
                         - cosd(source.azimuth_deg) * sin_h[n])
                cos_a = (cosd(source.azimuth_deg) * cos_h[n]
                         + sind(source.azimuth_deg) * sin_h[n])
                sin_a = max(-1.0, min(1.0, sin_a))
                cos_a = max(-1.0, min(1.0, cos_a))
                # 正后方 ±180° 是同一物理方向。浮点残差会让 sin 带上相反
                # 的微小符号，把零增益翻到另一只耳，接缝处显式归零。
                if cos_a < -1.0 + 1e-12:
                    sin_a = 0.0
                    cos_a = -1.0

                gain_l, gain_r = _ear_gains(sin_a, level_gain, distance_gain)
                # ITD：右侧声源右耳先到，左耳被延迟；左侧反之。
                # 用最大延迟（采样）与 sin(alpha) 直接计算，避免单位重复换算。
                itd_seconds = config.max_itd_seconds * sin_a
                delay_l = max_itd_samples * max(0.0, sin_a)
                delay_r = max_itd_samples * max(0.0, -sin_a)

                base = n - offset_samples  # 无延迟时对应的源采样下标
                left[n] += gain_l * _fractional_sample(samples, base - delay_l)
                right[n] += gain_r * _fractional_sample(samples, base - delay_r)

                if (n - n_start) % report_stride == 0 or n == n_end - 1:
                    rel = math.degrees(math.atan2(sin_a, cos_a))
                    csv_rows.append((n, n / sr, rel, itd_seconds,
                                     gain_l, gain_r, delay_l, delay_r))
                    rel_min = min(rel_min, rel)
                    rel_max = max(rel_max, rel)
                    itd_min = min(itd_min, itd_seconds)
                    itd_max = max(itd_max, itd_seconds)
                    gain_min = min(gain_min, gain_l, gain_r)
                    gain_max = max(gain_max, gain_l, gain_r)

        csv_path = ""
        if report_dir is not None:
            csv_path = _write_source_csv(report_dir, source, csv_rows)

        reports.append(SourceReport(
            name=source.name,
            wav_path=wav_path,
            azimuth_deg=source.azimuth_deg,
            distance_m=source.distance_m,
            gain_db=source.gain_db,
            offset_seconds=source.offset_seconds,
            audible_start_sample=n_start,
            audible_end_sample=n_end,
            relative_angle_min_deg=(rel_min if rel_min != math.inf else 0.0),
            relative_angle_max_deg=(rel_max if rel_max != -math.inf else 0.0),
            itd_min_seconds=(itd_min if itd_min != math.inf else 0.0),
            itd_max_seconds=(itd_max if itd_max != -math.inf else 0.0),
            ear_gain_min=(gain_min if gain_min != math.inf else 0.0),
            ear_gain_max=(gain_max if gain_max != -math.inf else 0.0),
            csv_path=csv_path,
        ))

    # 浮点叠加后的削顶检测（任何一路写入前的总和都在此刻已完成）。
    pre_peak = 0.0
    pre_clipped = 0
    for value in left:
        magnitude = abs(value)
        if magnitude > pre_peak:
            pre_peak = magnitude
        if magnitude > 1.0:
            pre_clipped += 1
    for value in right:
        magnitude = abs(value)
        if magnitude > pre_peak:
            pre_peak = magnitude
        if magnitude > 1.0:
            pre_clipped += 1

    master_gain = _linear_gain_db(config.master_gain_db)
    normalized = False
    if config.normalize and pre_peak > 1.0:
        master_gain = 1.0 / pre_peak
        normalized = True

    if master_gain != 1.0:
        left = [v * master_gain for v in left]
        right = [v * master_gain for v in right]

    return RenderResult(
        left=left,
        right=right,
        sample_rate=sr,
        output_samples=n_out,
        source_reports=reports,
        pre_master_peak=pre_peak,
        pre_master_clipped_samples=pre_clipped,
        applied_master_gain=master_gain,
        normalized=normalized,
    )


def _fractional_sample(samples, position):
    """按小数下标取采样，线性插值；下标越界（含负）返回 0.0。

    绝不会取到音轨另一端：所有越界情形统一按静音处理，因此起止、
    负偏移与耳延迟边界都不会回绕。
    """
    n_src = len(samples)
    if position < 0.0 or position >= n_src:
        return 0.0
    index = int(math.floor(position))
    if index == n_src - 1:
        return samples[index]
    fraction = position - index
    return samples[index] * (1.0 - fraction) + samples[index + 1] * fraction


def _slugify(name: str) -> str:
    allowed = []
    for char in name:
        if char.isalnum() or char in ("-", "_"):
            allowed.append(char)
        else:
            allowed.append("_")
    slug = "".join(allowed).strip("_")
    return slug or "source"


def _write_source_csv(report_dir, source, rows):
    os.makedirs(report_dir, exist_ok=True)
    path = os.path.join(report_dir, f"source_{_slugify(source.name)}.csv")
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(
            "sample,time_seconds,relative_angle_deg,itd_seconds,"
            "gain_left,gain_right,delay_left_samples,delay_right_samples\n"
        )
        for row in rows:
            handle.write(
                f"{row[0]},{row[1]:.6f},{row[2]:.6f},{row[3]:.9f},"
                f"{row[4]:.9f},{row[5]:.9f},{row[6]:.6f},{row[7]:.6f}\n"
            )
    return path
