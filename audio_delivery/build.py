"""交付构建编排: 裁决 -> 统一视频段 -> 逐轨样本精确音频块 -> 整数拼接 -> 混流 -> 读回验证 -> 报告。

防漂移设计(对应需求 3):

1. 每个片段先归一化为统一帧率/编码的视频段, 再**探测其实际帧数** ``F_i``;
   该段音频槽位样本数固定为 ``N_i = F_i * sample_rate / fps``(48kHz/30fps 时
   每帧恰 1600 样本), 音频块用 ``atrim=end_sample=N_i`` 裁到恰好 ``N_i`` 帧,
   并用 wave 读回断言帧数一致。
2. 每条输出轨的所有块按片段顺序以 **PCM 帧流方式直接拼接**(同参数 s16),
   切点为整数累计样本 ``C_k = Σ N_i``, 不经过任何可能引入编码器延迟的环节。
3. 最终 MP4 只对拼接好的 WAV 做一次 AAC 编码; 视频段用 concat demuxer
   无损(copy)拼接。AAC 的 priming 由 MP4 edit list 处理, 读回验证给时长容差,
   标识音自检在“编码前主轨 WAV(零误差)”和“最终 MP4(容差)”两层核对切点。
"""

from __future__ import annotations

import wave
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from .errors import BuildError, VerifyFailed
from .ffmpeg_tools import probe, run_ffmpeg
from .manifest import Manifest, TrackSpec, load_manifest
from .report import (
    now_iso,
    write_json,
    write_report_md,
    write_source_csv,
    write_source_json,
)
from .select import Plan, assert_no_blocking, build_plan
from .tones import write_silence_wav
from .verify import VerifyResult, verify_output

LogFn = Callable[[str], None]


@dataclass
class SlotBuild:
    index: int
    segment_id: str
    frames: int
    samples: int
    video_path: Path
    start_sample: int = 0
    end_sample: int = 0

    def secs(self, sample_rate: int) -> tuple[float, float]:
        return self.start_sample / sample_rate, self.end_sample / sample_rate

    def to_dict(self, sample_rate: int) -> dict[str, Any]:
        s, e = self.secs(sample_rate)
        return {
            "index": self.index,
            "segment_id": self.segment_id,
            "frames": self.frames,
            "samples": self.samples,
            "start_sample": self.start_sample,
            "end_sample": self.end_sample,
            "start_sec": round(s, 6),
            "end_sec": round(e, 6),
        }


@dataclass
class ChunkBuild:
    track_id: str
    path: Path
    expected_samples: int
    actual_samples: int
    kind: str  # "source" | "silence"


@dataclass
class BuildResult:
    manifest: Manifest
    plan: Plan
    slots: list[SlotBuild]
    chunks: dict[str, dict[str, ChunkBuild]]
    master_paths: dict[str, Path]
    concat_list: Path
    chapters: Path
    markers_path: Path
    source_csv: Path
    source_json: Path
    report_md: Path
    verification: VerifyResult
    total_samples: int
    total_sec: float

    @property
    def video_out(self) -> Path:
        return self.manifest.video_out

    def report_context(self, *, tone: dict[str, Any] | None = None,
                       status: str | None = None) -> dict[str, Any]:
        return build_report_context(self, tone=tone, status=status)


def _load(ref: str | Path | Manifest) -> Manifest:
    return ref if isinstance(ref, Manifest) else load_manifest(ref)


def wave_frame_count(path: str | Path) -> int:
    with wave.open(str(path), "rb") as w:
        return w.getnframes()


def ensure_dirs(m: Manifest) -> None:
    for d in (m.out_dir, m.audio_master_dir, m.report_dir, m.work_dir,
              m.work_dir / "chunks", m.work_dir / "video", m.work_dir / "logs",
              m.out_dir / "markers"):
        d.mkdir(parents=True, exist_ok=True)


# ---------------------------------------------------------------------------
# 计划阶段(只裁决, 不渲染)
# ---------------------------------------------------------------------------


def plan_project(manifest_ref: str | Path | Manifest) -> Plan:
    """运行选轨裁决并落盘 resolved_plan.json / plan_report.md。"""
    m = _load(manifest_ref)
    m.report_dir.mkdir(parents=True, exist_ok=True)
    plan = build_plan(m)
    write_json(m.report_dir / "resolved_plan.json", plan.to_dict())
    ctx = build_plan_report_context(m, plan)
    write_report_md(m.report_dir / "plan_report.md", ctx)
    return plan


def build_plan_report_context(m: Manifest, plan: Plan) -> dict[str, Any]:
    segments_ctx = []
    for i, sp in enumerate(plan.segments):
        seg = sp.segment
        segments_ctx.append({
            "index": i, "id": seg.id, "file": str(seg.file),
            "duration_override": seg.duration,
            "slot": None,
            "resolutions": [r.to_dict() for r in sp.resolutions],
            "chunks": {},
        })
    blocked = bool(plan.blocking_issues)
    return {
        "project": m.project,
        "generated_at": now_iso(),
        "status": "BLOCKED" if blocked else "PASS",
        "manifest_path": str(m.path),
        "video_out": None,
        "audio_masters": [],
        "markers_path": None,
        "source_csv": None,
        "source_json": None,
        "total_sec": None, "total_samples": None,
        "sample_rate": m.sample_rate, "channels": m.channels, "fps": m.fps,
        "cuts": [],
        "tracks": [t.__dict__ for t in m.tracks],
        "segments": segments_ctx,
        "issues": plan.issues,
        "verification": None,
        "tone": None,
        "extra_notes": [
            "当前为 plan 阶段产物: 仅完成探测与选轨裁决, 尚未渲染。"
            "处理完阻断问题后运行 build。"
        ],
    }


# ---------------------------------------------------------------------------
# 渲染
# ---------------------------------------------------------------------------


def render_segment_video(m: Manifest, src: Path, out: Path, duration: float) -> None:
    parts = [f"fps={m.fps}"]
    if m.canvas_width and m.canvas_height:
        w, h = m.canvas_width, m.canvas_height
        if m.fit == "contain":
            parts.append(f"scale={w}:{h}:force_original_aspect_ratio=decrease")
            parts.append(f"pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:color=black")
        elif m.fit == "cover":
            parts.append(f"scale={w}:{h}:force_original_aspect_ratio=increase")
            parts.append(f"crop={w}:{h}")
        else:
            parts.append(f"scale={w}:{h}")
    else:
        # 保证宽高为偶数(libx264/yuv420p 要求), 不改变各段自身尺寸
        parts.append("scale=trunc(iw/2)*2:trunc(ih/2)*2")
    parts += ["format=yuv420p", f"trim=0:{duration:.6f}", "setpts=PTS-STARTPTS"]
    vf = ",".join(parts)
    run_ffmpeg(
        ["-y", "-v", "error", "-i", str(src), "-filter_complex", f"{vf}[v]",
         "-map", "[v]", "-c:v", "libx264", "-preset", m.video_preset,
         "-crf", str(m.video_crf), "-pix_fmt", "yuv420p", "-r", str(m.fps),
         "-an", str(out)],
        desc=f"归一化视频段 {src.name} -> {out.name} (时长 {duration:.3f}s)",
        log_path=m.work_dir / "logs" / f"video_{out.stem}.log", timeout=7200,
    )


def render_audio_chunk(m: Manifest, rt: Any, out: Path, n_samples: int) -> None:
    """把一条选中的源音轨渲染为恰好 n_samples 帧的 s16 块。"""
    layout = "stereo" if m.channels == 2 else "mono"
    chain: list[str] = []
    if rt.source_trim and rt.source_trim > 0:
        chain.append(f"atrim=start={rt.source_trim:.6f}")
    chain.append("asetpts=PTS-STARTPTS")
    chain.append(
        f"aformat=sample_fmts=fltp:sample_rates={m.sample_rate}:channel_layouts={layout}")
    if rt.slot_offset and rt.slot_offset > 0:
        delay_ms = int(round(rt.slot_offset * 1000.0))
        chain.append(f"adelay={delay_ms}:all=1")
    chain.append("apad")  # 尾差不足时补静音
    chain.append(f"atrim=end_sample={n_samples}")  # 尾差过长时精确截断
    chain.append("asetpts=PTS-STARTPTS")
    chain.append(
        f"aformat=sample_fmts=s16:sample_rates={m.sample_rate}:channel_layouts={layout}")
    fc = f"[0:a:{rt.audio_ordinal}]" + ",".join(chain) + "[aout]"
    run_ffmpeg(
        ["-y", "-v", "error", "-i", rt.source_file,
         "-filter_complex", fc, "-map", "[aout]",
         "-c:a", "pcm_s16le", str(out)],
        desc=(f"音频块 {rt.segment_id}/{rt.track_id} <- "
              f"{Path(rt.source_file).name} 音频序 {rt.audio_ordinal} "
              f"({rt.mode}), 目标 {n_samples} 样本"),
        log_path=m.work_dir / "logs" / f"audio_{out.stem}.log", timeout=3600,
    )


def concat_track_wav(chunk_paths: list[Path], out: Path,
                     sample_rate: int, channels: int) -> int:
    """以 PCM 帧流方式拼接同参数 WAV, 返回总帧数(样本/帧)。"""
    total = 0
    with wave.open(str(out), "wb") as wo:
        wo.setnchannels(channels)
        wo.setsampwidth(2)
        wo.setframerate(sample_rate)
        for cp in chunk_paths:
            with wave.open(str(cp), "rb") as wi:
                if wi.getsampwidth() != 2 or wi.getframerate() != sample_rate \
                        or wi.getnchannels() != channels:
                    raise BuildError(
                        f"音频块参数不一致, 无法无损拼接: {cp} "
                        f"(width={wi.getsampwidth()}, sr={wi.getframerate()}, "
                        f"ch={wi.getnchannels()}); 期望 s16/{sample_rate}/{channels}")
                frames = wi.readframes(wi.getnframes())
                wo.writeframes(frames)
                total += wi.getnframes()
    return total


def write_concat_list(video_paths: list[Path], list_path: Path) -> None:
    lines = []
    for p in video_paths:
        escaped = str(p).replace("'", "'\\''")
        lines.append(f"file '{escaped}'")
    list_path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def write_chapters(cuts: list[dict[str, Any]], path: Path) -> None:
    blocks = [";FFMETADATA1"]
    for c in cuts:
        start_ms = int(round(c["start_sec"] * 1000.0))
        end_ms = int(round(c["end_sec"] * 1000.0))
        blocks += [
            "[CHAPTER]",
            "TIMEBASE=1/1000",
            f"START={start_ms}",
            f"END={end_ms}",
            f"title={c['segment_id']}",
        ]
    path.write_text("\n".join(blocks) + "\n", encoding="utf-8")


# ---------------------------------------------------------------------------
# 报告上下文
# ---------------------------------------------------------------------------


def build_report_context(result: BuildResult, *, tone: dict[str, Any] | None = None,
                         status: str | None = None) -> dict[str, Any]:
    m = result.manifest
    cuts = [s.to_dict(m.sample_rate) for s in result.slots]
    seg_ctx = []
    for i, sp in enumerate(result.plan.segments):
        slot = result.slots[i]
        seg_ctx.append({
            "index": i,
            "id": sp.segment.id,
            "file": str(sp.segment.file),
            "duration_override": sp.segment.duration,
            "slot": slot.to_dict(m.sample_rate),
            "resolutions": [r.to_dict() for r in sp.resolutions],
            "chunks": {
                tid: {
                    "path": str(cb.path),
                    "expected_samples": cb.expected_samples,
                    "actual_samples": cb.actual_samples,
                    "kind": cb.kind,
                }
                for tid, cb in result.chunks[sp.segment.id].items()
            },
        })
    return {
        "project": m.project,
        "generated_at": now_iso(),
        "status": status or ("PASS" if result.verification.ok else "FAIL"),
        "manifest_path": str(m.path),
        "video_out": str(m.video_out),
        "audio_masters": [str(result.master_paths[t.id]) for t in m.tracks],
        "markers_path": str(result.markers_path),
        "source_csv": str(result.source_csv),
        "source_json": str(result.source_json),
        "total_sec": round(result.total_sec, 6),
        "total_samples": result.total_samples,
        "sample_rate": m.sample_rate,
        "channels": m.channels,
        "fps": m.fps,
        "cuts": cuts,
        "tracks": [t.__dict__ for t in m.tracks],
        "segments": seg_ctx,
        "issues": result.plan.issues,
        "verification": result.verification.to_dict(),
        "tone": tone,
        "extra_notes": [
            "切点以整数样本累计: 每条输出轨的块样本数与对应视频帧格对齐, "
            "拼接环节不经过有损编码。",
            "源母版的 default 轨 disposition 仅记录在来源表中, 未参与选轨。",
        ],
    }


def build_source_rows(result: BuildResult) -> list[dict[str, Any]]:
    m = result.manifest
    rows: list[dict[str, Any]] = []
    for i, sp in enumerate(result.plan.segments):
        slot = result.slots[i]
        slot_d = slot.to_dict(m.sample_rate)
        for k, track in enumerate(m.tracks):
            rt = sp.resolution(track.id)
            cb = result.chunks[sp.segment.id][track.id]
            rows.append({
                "project": m.project,
                "segment_index": i,
                "segment_id": sp.segment.id,
                "slot_start_sec": slot_d["start_sec"],
                "slot_end_sec": slot_d["end_sec"],
                "slot_samples": slot.samples,
                "output_track_id": track.id,
                "output_language": f"{track.lang_key}/{track.lang_tag}",
                "purpose": track.purpose,
                "is_default": track.default,
                "resolution_status": rt.status,
                "selection_mode": rt.mode,
                "source_file": rt.source_file,
                "source_stream_index": rt.stream_index if rt.stream_index is not None else "",
                "source_audio_ordinal": rt.audio_ordinal if rt.audio_ordinal is not None else "",
                "source_language_tag": rt.source_language or "",
                "source_title": rt.source_title or "",
                "source_default_disposition": rt.source_is_default,
                "source_sample_rate": rt.source_sample_rate or "",
                "source_channels": rt.source_channels or "",
                "source_duration_sec": round(rt.source_duration, 6) if rt.source_duration else "",
                "source_start_time_sec": round(rt.source_start_time, 6) if rt.source_start_time is not None else "",
                "source_trim_sec": rt.source_trim,
                "slot_offset_sec": rt.slot_offset,
                "chunk_samples": cb.expected_samples,
                "chunk_actual_samples": cb.actual_samples,
                "notes": rt.notes,
            })
    return rows


def build_markers(result: BuildResult) -> dict[str, Any]:
    m = result.manifest
    cuts = [s.to_dict(m.sample_rate) for s in result.slots]
    tracks = []
    for k, t in enumerate(m.tracks):
        sources = []
        for i, sp in enumerate(result.plan.segments):
            rt = sp.resolution(t.id)
            cb = result.chunks[sp.segment.id][t.id]
            sources.append({
                "segment_id": sp.segment.id,
                "cut": cuts[i],
                "resolution": rt.to_dict(),
                "chunk": {"path": str(cb.path), "samples": cb.actual_samples, "kind": cb.kind},
            })
        tracks.append({
            "output_index": k,
            "id": t.id,
            "language_raw": t.language_raw,
            "language_key": t.lang_key,
            "language_tag": t.lang_tag,
            "label": t.label,
            "purpose": t.purpose,
            "title": t.title,
            "default": t.default,
            "master_wav": str(result.master_paths[t.id]),
            "sources": sources,
        })
    return {
        "schema": "audio-delivery-markers/1",
        "project": m.project,
        "generated_at": now_iso(),
        "sample_rate": m.sample_rate,
        "channels": m.channels,
        "fps": m.fps,
        "total_samples": result.total_samples,
        "total_sec": round(result.total_sec, 6),
        "video": str(m.video_out),
        "cuts": cuts,
        "tracks": tracks,
    }


# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------


def build_project(manifest_ref: str | Path | Manifest, *,
                  log: LogFn = print) -> BuildResult:
    m = _load(manifest_ref)
    ensure_dirs(m)
    log(f"== 项目 {m.project} ==")
    log("[1/5] 探测母版并按 语言+用途 裁决音轨 ...")
    plan = build_plan(m)
    write_json(m.report_dir / "resolved_plan.json", plan.to_dict())
    if plan.blocking_issues:
        ctx = build_plan_report_context(m, plan)
        write_report_md(m.report_dir / "plan_report.md", ctx)
        write_json(m.report_dir / "verification.json",
                   {"ok": False, "stage": "selection",
                    "issues": plan.blocking_issues})
        assert_no_blocking(plan)

    log(f"[2/5] 归一化 {len(m.segments)} 个视频段(统一 {m.fps}fps/编码) ...")
    slots: list[SlotBuild] = []
    video_paths: list[Path] = []
    for i, sp in enumerate(plan.segments):
        seg = sp.segment
        duration = seg.duration
        if duration is None:
            v = sp.media.primary_video
            duration = (v.duration if v and v.duration else None) or sp.media.format_duration
        if not duration or duration <= 0:
            raise BuildError(f"片段 {seg.id} 无法确定时长(清单未给 duration 且探测无时长)")
        vpath = m.work_dir / "video" / f"seg_{i:03d}.mp4"
        render_segment_video(m, seg.file, vpath, float(duration))
        vinfo = probe(vpath).primary_video
        frames = vinfo.nb_frames if vinfo and vinfo.nb_frames else None
        if not frames:
            vdur = (vinfo.duration if vinfo and vinfo.duration else None) or duration
            frames = max(1, int(round(vdur * m.fps)))
        n_samples = frames * m.sample_rate // m.fps
        slot = SlotBuild(index=i, segment_id=seg.id, frames=frames,
                         samples=n_samples, video_path=vpath)
        slots.append(slot)
        video_paths.append(vpath)
        log(f"    - {seg.id}: {duration:.3f}s -> {frames} 帧, 槽位 {n_samples} 样本 "
            f"({n_samples / m.sample_rate:.3f}s)")

    log("[3/5] 渲染逐段 × 逐轨音频块(精确样本数, 含偏移/尾差/补静音) ...")
    chunks: dict[str, dict[str, ChunkBuild]] = {}
    for i, sp in enumerate(plan.segments):
        slot = slots[i]
        chunks[sp.segment.id] = {}
        for k, track in enumerate(m.tracks):
            rt = sp.resolution(track.id)
            cpath = m.work_dir / "chunks" / f"seg_{i:03d}_track_{k:02d}_{track.id}.wav"
            if rt.status == "silence_fill" or rt.stream_index is None:
                write_silence_wav(cpath, slot.samples,
                                  sample_rate=m.sample_rate, channels=m.channels)
                actual = wave_frame_count(cpath)
                kind = "silence"
            else:
                render_audio_chunk(m, rt, cpath, slot.samples)
                actual = wave_frame_count(cpath)
                kind = "source"
                if actual != slot.samples:
                    raise BuildError(
                        f"音频块样本数不符: {seg.id}/{track.id} 期望 {slot.samples}, "
                        f"实际 {actual}({cpath})")
            chunks[sp.segment.id][track.id] = ChunkBuild(
                track_id=track.id, path=cpath, expected_samples=slot.samples,
                actual_samples=actual, kind=kind)
            log(f"    - {sp.segment.id} / {track.id}: {kind} 块 {actual} 样本 ({rt.mode})")

    log("[4/5] 整数样本拼接输出轨主轨, 生成切点/章节/concat 清单 ...")
    master_paths: dict[str, Path] = {}
    for track in m.tracks:
        out = m.audio_master_dir / f"{track.id}.wav"
        chunk_paths = [chunks[sp.segment.id][track.id].path for sp in plan.segments]
        total = concat_track_wav(chunk_paths, out, m.sample_rate, m.channels)
        if total != sum(s.samples for s in slots):
            raise BuildError(f"主轨 {track.id} 总样本 {total} 与槽位总和不符")
        master_paths[track.id] = out
        log(f"    - {track.id}: {out.name} {total} 样本")

    cut_sample = 0
    cuts_for_chapters: list[dict[str, Any]] = []
    for slot in slots:
        slot.start_sample = cut_sample
        slot.end_sample = cut_sample + slot.samples
        cut_sample += slot.samples
        cuts_for_chapters.append(slot.to_dict(m.sample_rate))
    total_samples = cut_sample
    total_sec = total_samples / m.sample_rate

    concat_list = m.work_dir / "video_concat.txt"
    write_concat_list(video_paths, concat_list)
    chapters = m.work_dir / "chapters.ffmeta"
    write_chapters(cuts_for_chapters, chapters)

    log("[5/5] 最终混流(视频 concat copy + 多音轨 AAC + 语言/默认标记 + 章节) ...")
    cmd: list[str] = ["-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", str(concat_list)]
    for track in m.tracks:
        cmd += ["-i", str(master_paths[track.id])]
    chap_index = None
    if m.embed_chapters:
        chap_index = 1 + len(m.tracks)
        cmd += ["-i", str(chapters)]
    cmd += ["-map", "0:v:0"]
    for k in range(len(m.tracks)):
        cmd += ["-map", f"{1 + k}:a:0"]
    cmd += ["-c:v", "copy"]
    if m.audio_codec == "aac":
        cmd += ["-c:a", "aac", "-b:a", m.audio_bitrate]
    else:
        cmd += ["-c:a", "pcm_s16le"]
    cmd += ["-ar", str(m.sample_rate), "-ac", str(m.channels), "-movflags", "+faststart"]
    if chap_index is not None:
        cmd += ["-map_metadata", str(chap_index), "-map_chapters", str(chap_index)]
    for k, track in enumerate(m.tracks):
        cmd += [
            "-metadata:s:a:%d" % k, f"language={track.lang_tag}",
            "-metadata:s:a:%d" % k, f"title={track.title}",
            "-disposition:a:%d" % k, "default" if track.default else "0",
        ]
    cmd += ["-metadata", f"title={m.project}"]
    m.video_out.parent.mkdir(parents=True, exist_ok=True)
    cmd += [str(m.video_out)]
    run_ffmpeg(cmd, desc=f"最终混流 -> {m.video_out}",
               log_path=m.work_dir / "logs" / "final_mux.log", timeout=7200)

    log("读回验证交付 MP4(流/语言/标题/默认轨/时长) ...")
    verification = verify_output(m, m.video_out, expected_total_sec=total_sec)
    write_json(m.report_dir / "verification.json", verification.to_dict())
    if not verification.ok:
        result_tmp = BuildResult(
            manifest=m, plan=plan, slots=slots, chunks=chunks, master_paths=master_paths,
            concat_list=concat_list, chapters=chapters, markers_path=m.out_dir / "markers" / "track_markers.json",
            source_csv=m.report_dir / "source_table.csv",
            source_json=m.report_dir / "source_table.json",
            report_md=m.report_dir / "report.md", verification=verification,
            total_samples=total_samples, total_sec=total_sec)
        write_report_md(m.report_dir / "report.md",
                        result_tmp.report_context(status="FAIL"))
        raise VerifyFailed("读回验证未通过, 详见 report/verification.json")

    markers_path = m.out_dir / "markers" / "track_markers.json"
    source_csv = m.report_dir / "source_table.csv"
    source_json = m.report_dir / "source_table.json"
    report_md = m.report_dir / "report.md"
    result = BuildResult(
        manifest=m, plan=plan, slots=slots, chunks=chunks, master_paths=master_paths,
        concat_list=concat_list, chapters=chapters, markers_path=markers_path,
        source_csv=source_csv, source_json=source_json, report_md=report_md,
        verification=verification, total_samples=total_samples, total_sec=total_sec)

    write_json(markers_path, build_markers(result))
    rows = build_source_rows(result)
    write_source_csv(source_csv, rows)
    write_source_json(source_json, rows)
    write_report_md(report_md, result.report_context())
    log(f"完成: {m.video_out}")
    log(f"报告: {report_md}")
    return result
