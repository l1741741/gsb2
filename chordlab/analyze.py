"""分析编排：WAV -> 逐帧特征 -> 分段 -> 可序列化结果。"""

from __future__ import annotations

import os
from dataclasses import asdict
from typing import Any, Dict, Optional

from .dsp import FrameConfig, choose_fft_size, extract_frames
from .notes import Tuning
from .segment import SegmentParams, frame_trace, segment_frames
from .wavio import WavData, read_wav


def analyze_wav(
    wav: WavData,
    tuning: Optional[Tuning] = None,
    frame_cfg: Optional[FrameConfig] = None,
    seg_params: Optional[SegmentParams] = None,
    input_label: Optional[str] = None,
) -> Dict[str, Any]:
    """对已读入的 WavData 运行完整初标流程，返回结果字典。"""
    tuning = tuning or Tuning()
    frame_cfg = frame_cfg or FrameConfig()
    seg_params = seg_params or SegmentParams()

    frames = extract_frames(wav.samples, wav.sample_rate, tuning, frame_cfg)
    hop = max(1, int(round(wav.sample_rate * frame_cfg.hop_ms / 1000.0)))
    n_fft = choose_fft_size(wav.sample_rate, frame_cfg.window_ms)
    intervals = segment_frames(
        frames, wav.sample_rate, wav.n_samples, seg_params, hop_samples=hop
    )
    trace = frame_trace(frames, wav.sample_rate, wav.n_samples, hop)

    result: Dict[str, Any] = {
        "meta": {
            "tool": "chordlab",
            "version": "1.0.0",
            "input_path": input_label or wav.path or "",
            "input_name": os.path.basename(input_label or wav.path or "input.wav"),
            "sample_rate": wav.sample_rate,
            "n_samples": wav.n_samples,
            "duration_s": round(wav.duration_s, 4),
            "channels": 1,
            "sample_format": "pcm_s16le",
            "tuning": {
                "a4_ref_hz": tuning.a4,
                "tune_cents": tuning.tune_cents,
                "a4_effective_hz": round(tuning.a4_effective, 4),
            },
            "frame": {
                "window_samples": n_fft,
                "window_ms": round(n_fft / wav.sample_rate * 1000, 1),
                "hop_samples": hop,
                "hop_ms": round(hop / wav.sample_rate * 1000, 1),
                "overlap_ratio": round(1.0 - hop / n_fft, 3),
                "n_frames": len(frames),
            },
            "parameters": asdict(seg_params),
            "frame_config": asdict(frame_cfg),
        },
        "intervals": intervals,
        "trace": trace,
    }
    return result


def analyze_file(
    path: str,
    tuning: Optional[Tuning] = None,
    frame_cfg: Optional[FrameConfig] = None,
    seg_params: Optional[SegmentParams] = None,
) -> Dict[str, Any]:
    wav = read_wav(path)
    return analyze_wav(wav, tuning, frame_cfg, seg_params, input_label=path)
