"""输出写入：control.csv、timeline.csv、report.json、report.md。"""

from __future__ import annotations

import csv
import json
from datetime import datetime
from pathlib import Path

from . import __version__
from .engine import EngineResult
from .markers import MarkerTable
from .wavio import WavInfo


def write_control_csv(path: str | Path, result: EngineResult) -> Path:
    grid = result.grid
    p = Path(path)
    with p.open("w", encoding="utf-8", newline="") as fh:
        w = csv.writer(fh)
        w.writerow([
            "frame", "time_ms", "source_sample",
            "window_start_sample", "window_end_sample",
            "audio_intensity", "manual_intensity", "combined_intensity",
            "forbidden", "duty_state", "control_value",
        ])
        for k in range(grid.frames):
            w.writerow([
                k,
                f"{grid.times_ms[k]:.3f}",
                grid.anchors[k],
                grid.win_starts[k],
                grid.win_ends[k],
                f"{result.audio[k]:.6f}",
                f"{result.manual[k]:.6f}",
                f"{result.combined[k]:.6f}",
                "true" if result.forbidden[k] else "false",
                result.duty_state[k],
                f"{result.control[k]:.6f}",
            ])
    return p


def write_timeline_csv(path: str | Path, rows: list[dict]) -> Path:
    p = Path(path)
    fields = ["event_id", "category", "source", "label", "landmark",
              "frame", "time_ms", "source_sample", "value", "detail"]
    with p.open("w", encoding="utf-8", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=fields, extrasaction="ignore")
        w.writeheader()
        for r in rows:
            w.writerow(r)
    return p


def _md_escape(text) -> str:
    s = "" if text is None else str(text)
    return s.replace("\\", "\\\\").replace("|", "\\|").replace("\n", " ")


def render_markdown(rep: dict) -> str:
    L: list[str] = []
    L.append("# 触觉振动控制轨生成报告")
    L.append("")
    L.append(f"- 工具版本：haptic_track {__version__}")
    L.append(f"- 生成时间：{rep['generated_at']}")
    inp = rep["input"]
    L.append(
        f"- 输入音频：`{inp['audio']}`（{inp['sample_rate']} Hz / "
        f"{inp['channels']} 声道 / {inp['sampwidth']*8}-bit PCM / "
        f"{inp['total_samples']} 采样 / {inp['duration_s']:.3f} s）"
    )
    L.append(f"- 选定声道：第 {inp['selected_channel']} 声道（0 基）")
    L.append(f"- 标记表：`{rep['marker_table'] or '（未提供，纯音频模式）'}`")
    cfg = rep["config"]
    L.append(
        f"- 低频范围：{cfg['low_min_hz']:g}–{cfg['low_max_hz']:g} Hz；"
        f"更新率：{cfg['update_rate_hz']:g} Hz（{rep['counts']['control_frames']} 帧）；"
        f"渐强 {cfg['attack_ms']:g} ms / 回落 {cfg['release_ms']:g} ms"
    )
    L.append(
        f"- 强低频门限 {cfg['strong_threshold']:g}，持续 "
        f"{cfg['max_hold_ms']:g} ms 后停顿 {cfg['pause_ms']:g} ms；"
        f"强度映射 gate={cfg['gate']:g} full={cfg['full']:g} curve={cfg['curve']:g}"
    )
    out = rep["outputs"]
    L.append("- 输出文件：")
    for key, name in (("control_csv", "控制值 CSV"), ("timeline_csv", "时间表 CSV"),
                      ("preview_wav", "音响预览音轨"), ("report_json", "JSON 报告")):
        L.append(f"  - {name}：`{out[key]}`")
    st = rep["control_stats"]
    L.append(
        f"- 控制值统计：max={st['max']:.4f}，mean={st['mean']:.4f}，"
        f"非零帧 {st['nonzero_frames']}/{rep['counts']['control_frames']}"
    )
    L.append("")

    L.append("## 手工脉冲来源判定")
    L.append("")
    L.append("> `manual_only` = 该脉冲时间段内没有达到触发门限的低频音频，"
             "来源仅为手工标记；`audio+manual` = 与音频触发重叠（合并取 max，"
             "最大强度只计一次）；`suppressed_by_forbid` / `partly_forbidden` "
             "= 被禁止区优先压制。")
    L.append("")
    if rep["manual_pulses"]:
        L.append("| 标签 | 行 | 起点 ms | 时长 ms | 强度 | 分类 | 起帧/采样 | 止帧/采样 | 音频证据帧 | 禁止帧 |")
        L.append("|---|--:|--:|--:|--:|---|---|---|--:|--:|")
        for m in rep["manual_pulses"]:
            L.append(
                f"| {_md_escape(m['label'])} | {m['row']} | {m['time_ms']:g} | "
                f"{m['duration_ms']:g} | {m['intensity']:.2f} | `{m['classification']}` | "
                f"{m['start_frame']} / {m['start_sample']} | "
                f"{m['end_frame']} / {m['end_sample']} | "
                f"{m['audio_evidence_frames']}/{m['total_frames']} | {m['forbidden_frames']} |"
            )
    else:
        L.append("（标记表中没有手工脉冲）")
    L.append("")

    L.append("## 禁止振动区间")
    L.append("")
    if rep["forbidden_zones"]:
        L.append("| 标签 | 区间 ms | 起始帧/采样 | 结束帧/采样 | 覆盖帧 | 被压制的音频触发帧 | 命中的手工脉冲 |")
        L.append("|---|---|---|---|--:|--:|---|")
        for z in rep["forbidden_zones"]:
            L.append(
                f"| {_md_escape(z['label'])} | [{z['start_ms']:g}, {z['end_ms']:g}) | "
                f"{z['start_frame']} / {z['start_sample']} | "
                f"{z['end_frame']} / {z['end_sample']} | {z['frame_count']} | "
                f"{z['suppressed_audio_frames']} | {_md_escape(', '.join(z['manual_labels']) or '—')} |"
            )
    else:
        L.append("（没有禁止区间）")
    L.append("")

    L.append("## 强低频停顿周期")
    L.append("")
    if rep["duty_cycles"]:
        L.append("| # | 停顿开始 ms | 帧 / 采样 | 停顿结束 ms | 帧 / 采样 | 停顿时长 ms |")
        L.append("|--:|--:|---|--:|---|--:|")
        for i, c in enumerate(rep["duty_cycles"], start=1):
            L.append(
                f"| {i} | {c['start_ms']:g} | {c['start_frame']} / {c['start_sample']} | "
                f"{c['end_ms']:g} | {c['end_frame']} / {c['end_sample']} | {c['pause_ms']:g} |"
            )
    else:
        L.append("（没有触发超时停顿）")
    L.append("")

    L.append("## 查采样号")
    L.append("")
    L.append("`timeline.csv` 每行是一个事件/地标，`source_sample` 即对应源音频采样号；"
             "`landmark` 取值：`onset` 触发帧、`peak` 最强帧、`release_start` 回落起始帧、"
             "`release_end` 回落结束帧，另有 `pulse_onset`、`forbid_start/end`、"
             "`pause_start/end`、`no_audio_evidence`、`suppressed`。")
    L.append("")
    L.append("```sh")
    L.append("# 查看所有实际振动片段的触发/回落采样号")
    L.append("awk -F, 'NR==1 || $2==\"control_episode\"' timeline.csv")
    L.append("# 只看缺音频证据的手工脉冲")
    L.append("grep manual_only timeline.csv")
    L.append("```")
    L.append("")

    if rep["warnings"]:
        L.append("## 警告")
        L.append("")
        for w in rep["warnings"]:
            L.append(f"- {_md_escape(w)}")
        L.append("")
    return "\n".join(L)


def write_reports(outdir: str | Path, rep: dict) -> tuple[Path, Path]:
    out = Path(outdir)
    out.mkdir(parents=True, exist_ok=True)
    json_path = out / "report.json"
    md_path = out / "report.md"
    json_path.write_text(json.dumps(rep, ensure_ascii=False, indent=2), encoding="utf-8")
    md_path.write_text(render_markdown(rep), encoding="utf-8")
    return json_path, md_path


def build_report_dict(*, audio_path: str, info: WavInfo, channel_index: int,
                       markers: MarkerTable | None, cfg: TrackConfig,
                       low_min_hz: float, low_max_hz: float, window_ms: float,
                       preview_carrier_hz: float, preview_gain: float,
                       outdir: Path, result: EngineResult,
                       control_csv: Path, timeline_csv: Path,
                       preview_wav: Path | None,
                       extra_warnings: list[str] | None = None) -> dict:
    grid = result.grid
    warnings = list(markers.warnings if markers else [])
    if extra_warnings:
        warnings.extend(extra_warnings)

    # 禁止区统计（ranges 与 table.forbids 同序）
    from .engine import build_forbid_mask

    _, _, ranges = build_forbid_mask(markers or MarkerTable(), grid)
    pulse_labels_by_zone: dict[int, list[str]] = {i: [] for i in range(len(ranges))}
    for ev in result.pulse_evidence:
        for zi, (lo, hi, z) in enumerate(ranges):
            p = next((p for p in (markers.pulses if markers else [])
                      if p.label == ev.label and p.row == ev.row), None)
            if p is None:
                continue
            plo = grid.frame_at_ms(p.time_ms)
            phi = grid.frame_at_ms(p.end_ms)
            if min(phi, hi) > max(plo, lo):
                pulse_labels_by_zone[zi].append(ev.label)

    zone_reports = []
    for zi, (lo, hi, z) in enumerate(ranges):
        suppressed_audio = sum(
            1 for k in range(lo, hi) if result.audio[k] >= cfg.trigger_threshold
        )
        zone_reports.append({
            "label": z.label or f"forbid-{zi + 1}",
            "row": z.row,
            "start_ms": z.start_ms,
            "end_ms": z.end_ms,
            "start_frame": lo,
            "start_sample": int(round(z.start_ms * grid.sample_rate / 1000.0)),
            "end_frame": hi,
            "end_sample": min(grid.n_samples,
                              int(round(z.end_ms * grid.sample_rate / 1000.0))),
            "frame_count": max(0, hi - lo),
            "suppressed_audio_frames": suppressed_audio,
            "manual_labels": pulse_labels_by_zone[zi],
        })

    control = result.control
    nz = sum(1 for v in control if v > cfg.eps)
    rep = {
        "tool": "haptic_track",
        "version": __version__,
        "generated_at": datetime.now().isoformat(timespec="seconds"),
        "input": {
            "audio": audio_path,
            "sample_rate": info.sample_rate,
            "channels": info.channels,
            "sampwidth": info.sampwidth,
            "total_samples": info.nframes,
            "duration_s": round(info.duration_s, 6),
            "selected_channel": channel_index,
        },
        "marker_table": markers.path if markers else None,
        "config": {
            "channel": channel_index,
            "low_min_hz": low_min_hz,
            "low_max_hz": low_max_hz,
            "update_rate_hz": grid.rate,
            "window_ms": window_ms,
            "window_samples": grid.window_samples,
            "gate": cfg.gate,
            "full": cfg.full,
            "curve": cfg.curve,
            "trigger_threshold": cfg.trigger_threshold,
            "attack_ms": cfg.attack_ms,
            "release_ms": cfg.release_ms,
            "strong_threshold": cfg.strong_threshold,
            "max_hold_ms": cfg.max_hold_ms,
            "pause_ms": cfg.pause_ms,
            "eps": cfg.eps,
            "episode_merge_ms": cfg.episode_merge_ms,
            "preview_carrier_hz": preview_carrier_hz,
            "preview_gain": preview_gain,
        },
        "outputs": {
            "control_csv": str(control_csv),
            "timeline_csv": str(timeline_csv),
            "preview_wav": str(preview_wav) if preview_wav else None,
            "report_json": str(Path(outdir) / "report.json"),
            "report_md": str(Path(outdir) / "report.md"),
        },
        "counts": {
            "control_frames": grid.frames,
            "pulses": len(markers.pulses) if markers else 0,
            "forbidden_zones": len(zone_reports),
            "duty_cycles": len(result.duty_cycles),
            "timeline_rows": len(result.timeline_rows),
        },
        "control_stats": {
            "max": round(max(control), 6) if control else 0.0,
            "mean": round(sum(control) / len(control), 6) if control else 0.0,
            "nonzero_frames": nz,
        },
        "manual_pulses": [
            {
                "row": e.row, "label": e.label,
                "time_ms": e.time_ms, "duration_ms": e.duration_ms,
                "intensity": e.intensity,
                "classification": e.classification,
                "start_frame": e.start_frame, "start_sample": e.start_sample,
                "end_frame": e.end_frame, "end_sample": e.end_sample,
                "audio_evidence_frames": e.audio_evidence_frames,
                "forbidden_frames": e.forbidden_frames,
                "total_frames": e.total_frames,
            }
            for e in result.pulse_evidence
        ],
        "forbidden_zones": zone_reports,
        "duty_cycles": [
            {
                "start_frame": c.start_frame, "start_ms": c.start_ms,
                "start_sample": c.start_sample,
                "end_frame": c.end_frame, "end_ms": c.end_ms,
                "end_sample": c.end_sample, "pause_ms": c.pause_ms,
            }
            for c in result.duty_cycles
        ],
        "warnings": warnings,
    }
    return rep
