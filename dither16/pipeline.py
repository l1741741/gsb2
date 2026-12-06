"""转换流水线：流式读取 24 位 WAV → 量化 → 写 16 位 WAV + 误差统计。

``process_file`` 是 CLI 与自检共用的唯一转换入口，保证两条路径算法一致。
"""
from __future__ import annotations

import math
import os

from .analysis import (
    BandEnergyAnalyzer,
    ChannelStats,
    CorrelationAccumulator,
    build_bands,
    choose_fft_size,
)
from .dither import (
    DEFAULT_SEED,
    Quantizer,
    clamp_s16,
    gain_linear_from_db,
    round_half_away,
)
from .wavio import S16WavWriter, WavReader, read_wav_info


def process_file(
    input_path: str,
    mode: str,
    *,
    seed: int = DEFAULT_SEED,
    gain_db: float = 0.0,
    block_size: int = 4096,
    window: tuple[int, int] | None = None,
    out_wav_path: str | None = None,
    fft_size: int | None = None,
    analyze_bands: bool = True,
) -> dict:
    """执行一遍转换。

    - ``window=(start, end)``：统计/频段/相关性只统计该半开窗；输出 WAV
      始终是全长度、逐帧对齐的。
    - 给定 ``out_wav_path`` 时同时写出 16 位 PCM 输出。
    返回包含每声道统计、削顶计数、相关性与窗口信息的字典。
    """
    info = read_wav_info(input_path)
    channels = info.channels
    total = info.frames
    if window is None:
        win_start, win_end = 0, total
    else:
        win_start, win_end = window

    win_len = win_end - win_start
    bands = build_bands(info.sample_rate) if analyze_bands else []
    nfft = fft_size or choose_fft_size(win_len)

    quant = Quantizer(channels, mode=mode, seed=seed, gain_db=gain_db)
    stats = [ChannelStats() for _ in range(channels)]
    clipped_in_window = [0] * channels
    analyzers = (
        [BandEnergyAnalyzer(info.sample_rate, bands, nfft) for _ in range(channels)]
        if analyze_bands
        else []
    )
    corr = CorrelationAccumulator() if channels == 2 else None

    writer = None
    if out_wav_path is not None:
        os.makedirs(os.path.dirname(os.path.abspath(out_wav_path)), exist_ok=True)
        writer = S16WavWriter(out_wav_path, info.sample_rate, channels)

    try:
        with WavReader(input_path) as reader:
            frame_offset = 0
            while True:
                xs = reader.read_block(block_size)
                if xs is None:
                    break
                n_frames = len(xs) // channels
                out_codes: list[int] = []
                # 先取本块每帧的误差，便于立体声相关性按帧配对
                err_rows: list[tuple[float, ...]] = []
                for f in range(n_frames):
                    global_frame = frame_offset + f
                    in_window = win_start <= global_frame < win_end
                    errs = []
                    for c in range(channels):
                        x24 = xs[f * channels + c]
                        y, e, is_clipped = quant.process(x24, c, global_frame)
                        out_codes.append(y)
                        errs.append(e)
                        if in_window:
                            stats[c].add(e)
                            if is_clipped:
                                clipped_in_window[c] += 1
                            if analyze_bands:
                                analyzers[c].add_sample(e)
                    if in_window:
                        err_rows.append(tuple(errs))
                if corr is not None:
                    for row in err_rows:
                        corr.add(row[0], row[1])
                if writer is not None:
                    writer.write_block(out_codes)
                frame_offset += n_frames
    finally:
        if writer is not None:
            writer.close()

    channel_reports = []
    for c in range(channels):
        rep = stats[c].report()
        rep["channel"] = c
        rep["clipped_samples"] = quant.clipped[c]  # 整个输入文件的饱和计数
        rep["clipped_in_window"] = clipped_in_window[c]  # 仅统计窗内
        if analyze_bands:
            rep["bands"] = analyzers[c].finish()
            rep["fft_size"] = nfft
        else:
            rep["bands"] = []
        channel_reports.append(rep)

    return {
        "mode": mode,
        "input_path": input_path,
        "sample_rate": info.sample_rate,
        "channels": channels,
        "frames": total,
        "duration_sec": total / info.sample_rate,
        "seed": int(seed),
        "gain_db": gain_db,
        "gain_linear": gain_linear_from_db(gain_db),
        "block_size": block_size,
        "window": {
            "start_frame": win_start,
            "end_frame": win_end,
            "start_sec": win_start / info.sample_rate,
            "end_sec": win_end / info.sample_rate,
            "samples_per_channel": win_len,
        },
        "channels_report": channel_reports,
        "error_correlation": corr.pearson() if corr is not None else None,
        "output_wav": out_wav_path,
    }


def resolve_error_gain(
    gain_spec: str | float, peak_max_code: float
) -> tuple[float, float, bool]:
    """解析误差校听增益，返回 ``(gain_linear, gain_db, is_auto)``。

    auto：把误差峰值放到约 -1 dBFS（目标码幅 32767·10^(-1/20)），
    增益上限 +90 dB；误差全零时返回 1×（0 dB）。
    """
    if isinstance(gain_spec, str) and gain_spec.lower() == "auto":
        if peak_max_code <= 0.0:
            return 1.0, 0.0, True
        target = 32767.0 * (10.0 ** (-1.0 / 20.0))
        g = target / peak_max_code
        g_max = 10.0 ** (90.0 / 20.0)
        if g > g_max:
            g = g_max
        return g, 20.0 * math.log10(g), True
    gain_db = float(gain_spec)
    return gain_linear_from_db(gain_db), gain_db, False


def render_error_wav(
    input_path: str,
    mode: str,
    *,
    seed: int = DEFAULT_SEED,
    gain_db: float = 0.0,
    block_size: int = 4096,
    window: tuple[int, int],
    out_wav_path: str,
    error_gain_spec: str | float = "auto",
    peak_max_code: float | None = None,
) -> dict:
    """另存分析窗内的实际误差信号（施加校听增益后写 16 位 PCM）。

    量化器参数与 ``process_file`` 完全一致且为纯函数驱动，因此重算的
    误差与统计来自同一遍转换。返回校听增益等元信息。
    """
    info = read_wav_info(input_path)
    channels = info.channels
    win_start, win_end = window
    if peak_max_code is None:
        # 未提供峰值时先跑一遍纯统计得到峰值
        meas = process_file(
            input_path,
            mode,
            seed=seed,
            gain_db=gain_db,
            block_size=block_size,
            window=window,
            analyze_bands=False,
        )
        peak_max_code = max(c["peak_code"] for c in meas["channels_report"])

    g, g_db, is_auto = resolve_error_gain(error_gain_spec, peak_max_code or 0.0)

    os.makedirs(os.path.dirname(os.path.abspath(out_wav_path)), exist_ok=True)
    raw_clipped = 0
    written_frames = 0
    with S16WavWriter(out_wav_path, info.sample_rate, channels) as writer, WavReader(
        input_path
    ) as reader:
        quant = Quantizer(channels, mode=mode, seed=seed, gain_db=gain_db)
        frame_offset = 0
        while True:
            xs = reader.read_block(block_size)
            if xs is None:
                break
            n_frames = len(xs) // channels
            codes: list[int] = []
            for f in range(n_frames):
                gf = frame_offset + f
                if win_start <= gf < win_end:
                    for c in range(channels):
                        _y, e, _clip = quant.process(xs[f * channels + c], c, gf)
                        scaled = round_half_away(e * g)
                        y16 = clamp_s16(scaled)
                        if y16 != scaled:
                            raw_clipped += 1
                        codes.append(y16)
                    written_frames += 1
            if codes:
                writer.write_block(codes)
            frame_offset += n_frames

    return {
        "path": out_wav_path,
        "window_start_frame": win_start,
        "window_end_frame": win_end,
        "frames": written_frames,
        "gain_db": g_db,
        "gain_linear": g,
        "gain_auto": is_auto,
        "note": (
            "误差信号已乘校听增益后写为 16 位 WAV；在 DAW/播放器中"
            "按报告增益复核，勿再叠加额外增益以免削顶"
        ),
        "audition_clipped_samples": raw_clipped,
    }
