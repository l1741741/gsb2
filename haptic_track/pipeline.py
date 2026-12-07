"""端到端流水线：WAV + 标记表 -> 控制 CSV / 时间表 / 预览 WAV / 报告。"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

from .dsp import build_grid, extract_band_rms, map_intensity
from .engine import TrackConfig, run_engine
from .markers import load_markers
from .preview import render_preview_wav
from .report import build_report_dict, write_control_csv, write_reports, write_timeline_csv
from .wavio import parse_channel_spec, read_channel, read_wav_info


@dataclass
class PipelineParams:
    audio_path: str
    outdir: str | Path
    markers_path: str | Path | None = None
    channel: str = "0"
    low_min_hz: float = 25.0
    low_max_hz: float = 120.0
    update_rate: float = 100.0
    window_ms: float = 40.0
    gate: float = 0.05
    full: float = 0.60
    curve: float = 1.0
    trigger_threshold: float = 0.20
    attack_ms: float = 60.0
    release_ms: float = 180.0
    strong_threshold: float = 0.70
    max_hold_ms: float = 900.0
    pause_ms: float = 700.0
    preview_carrier_hz: float = 100.0
    preview_gain: float = 0.75
    make_preview: bool = True


def run_pipeline(p: PipelineParams) -> dict:
    outdir = Path(p.outdir)
    outdir.mkdir(parents=True, exist_ok=True)

    # 1) 读音频与选定声道
    info = read_wav_info(p.audio_path)
    channel_index = parse_channel_spec(p.channel, info.channels)
    info, channel_samples = read_channel(p.audio_path, channel_index)

    # 2) 毫秒标记表（可选）
    markers = load_markers(
        p.markers_path,
        audio_duration_ms=info.duration_s * 1000.0,
    )

    # 3) 控制网格 + 低频带 RMS -> 音频触发强度
    grid = build_grid(info, p.update_rate, p.window_ms)
    rms = extract_band_rms(channel_samples, grid, p.low_min_hz, p.low_max_hz)
    audio = [
        map_intensity(r, p.gate, p.full, p.curve)
        for r in rms
    ]

    # 4) 引擎：合并 / 禁止优先 / 停顿 / slew
    cfg = TrackConfig(
        gate=p.gate, full=p.full, curve=p.curve,
        trigger_threshold=p.trigger_threshold,
        attack_ms=p.attack_ms, release_ms=p.release_ms,
        strong_threshold=p.strong_threshold,
        max_hold_ms=p.max_hold_ms, pause_ms=p.pause_ms,
    )
    result = run_engine(audio, markers, grid, cfg)

    # 5) 写出 CSV
    control_csv = write_control_csv(outdir / "control.csv", result)
    timeline_csv = write_timeline_csv(outdir / "timeline.csv", result.timeline_rows)

    # 6) 与原音频等长的预览模拟音轨
    preview_wav = None
    if p.make_preview:
        preview_wav = render_preview_wav(
            outdir / "preview.wav",
            sample_rate=info.sample_rate,
            n_samples=info.nframes,
            anchors=grid.anchors,
            control=result.control,
            carrier_hz=p.preview_carrier_hz,
            gain=p.preview_gain,
        )

    # 7) 报告
    report = build_report_dict(
        audio_path=str(p.audio_path),
        info=info,
        channel_index=channel_index,
        markers=markers,
        cfg=cfg,
        low_min_hz=p.low_min_hz,
        low_max_hz=p.low_max_hz,
        window_ms=p.window_ms,
        preview_carrier_hz=p.preview_carrier_hz,
        preview_gain=p.preview_gain,
        outdir=outdir,
        result=result,
        control_csv=control_csv,
        timeline_csv=timeline_csv,
        preview_wav=preview_wav,
    )
    json_path, md_path = write_reports(outdir, report)
    report["_json_path"] = str(json_path)
    report["_md_path"] = str(md_path)
    return report
