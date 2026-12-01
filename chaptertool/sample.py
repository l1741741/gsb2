"""可复现短样片生成与自检（要求 5 的交付物）。

场景（成片时间轴，秒；全量样片约 29s、670 个真实帧、320×180、含静音立体声音轨）：

* 7 个按成片顺序排列的剪段，帧时长不等（24/25fps 规整段 + 两段手机 VFR
  节律 + 一个 6 帧的不规则过场）；
* ``E2_TRANS`` 是无来源过场（``src`` 为空），不对应任何节目章节；
* ``E4_ENC1`` 与 ``E7_REP`` 引用**同一源区间** [12,16) —— 返场特写重放，
  两处各自产生独立章节（帧 270 与帧 590）；
* 章节 ``ch_open`` 与 ``ch_open_card`` 同从节目 0 开始 → 吸附到同一帧 0，
  验证同帧多标题合并；
* 章节 ``ch_cut`` [18,24) 不被任何保留源区间覆盖 → 完全剪掉；
* 章节 ``ch_rep_end`` 起点 15.95 恰好落在两处重放/特写段的**末帧** PTS 上
  （帧 349 与全片末帧 669），验证末帧附近界线与零长防护；
* 额外生成 ``final_offset.mp4``（容器起点 +1.25s）验证非零起点归一化。

所有时间戳在生成时就写进 ``frames_manifest.json``（地面真值），
转换后用报告里的帧号与之逐项核对；并把关键锚点帧导出为 PNG 供肉眼复核。
"""

from __future__ import annotations

import json
import subprocess
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .errors import ChapterToolError
from .frameart import FrameSpec, encode_vfr_video, extract_frame, render_frame
from .probe import find_binary, probe_video, run_ffmpeg

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_SAMPLE_DIR = REPO_ROOT / "examples" / "sample"


@dataclass
class ScenarioSegment:
    sid: str
    code: str
    label: str
    bg: tuple[int, int, int]
    accent: tuple[int, int, int]
    ticks: list[int]
    src: tuple[float, float] | None
    chapter_title: str | None = None
    emit_chapter: bool = False
    replay: bool = False
    transition: bool = False


@dataclass
class ScenarioChapter:
    cid: str
    title: str
    start: float
    end: float | None = None


@dataclass
class Scenario:
    full: bool
    grid_fps: int
    segments: list[ScenarioSegment]
    chapters: list[ScenarioChapter]
    program_duration: float


@dataclass
class SampleWorkspace:
    root: Path
    video: Path
    offset_video: Path
    chapters_path: Path
    segments_path: Path
    manifest_path: Path
    scenario: Scenario
    manifest: dict[str, Any]
    anchors: dict[str, Any]


# ---------------------------------------------------------------------------
# 场景定义
# ---------------------------------------------------------------------------


def _full_scenario() -> Scenario:
    return Scenario(
        full=True, grid_fps=120, program_duration=30.0,
        segments=[
            ScenarioSegment("E1_OPEN", "E1 OPEN", "A机 开场主现场",
                            (24, 28, 48), (96, 165, 255),
                            [5] * 144, (0.0, 6.0)),
            ScenarioSegment("E2_TRANS", "E2 TRANS", "灯光过场(无来源)",
                            (48, 40, 18), (255, 214, 90),
                            [24, 12, 24, 24, 12, 24], None,
                            chapter_title="过场 · 灯光暗转（无来源素材）",
                            emit_chapter=True, transition=True),
            ScenarioSegment("E3_PHONE", "E3 PHONE", "手机 主持人与观众 VFR",
                            (20, 40, 34), (80, 230, 170),
                            ([5, 6, 7, 6] * 30), (6.0, 12.0)),
            ScenarioSegment("E4_ENC1", "E4 ENC1", "B机 返场特写 首次",
                            (46, 22, 30), (255, 120, 150),
                            ([6, 5, 7, 6] * 20), (12.0, 16.0)),
            ScenarioSegment("E5_TAIL", "E5 TAIL", "A机 返场章节延续",
                            (30, 24, 44), (180, 140, 255),
                            [4] * 60, (16.0, 18.0)),
            ScenarioSegment("E6_FIN", "E6 FINALE", "A机 尾声谢幕",
                            (44, 30, 16), (255, 170, 80),
                            [4] * 180, (24.0, 30.0)),
            ScenarioSegment("E7_REP", "E7 REPLAY", "手机 返场特写重放",
                            (52, 18, 20), (255, 90, 90),
                            ([7, 6, 5, 6] * 20), (12.0, 16.0),
                            replay=True),
        ],
        chapters=[
            ScenarioChapter("ch_open",
                            '开场·序曲：灯光亮起 "第一幕" & 掌声 <Live> ✨', 0.0, 6.0),
            ScenarioChapter("ch_open_card", "同帧双标题：演出存档 / Archive Card", 0.0, 2.0),
            ScenarioChapter("ch_host", "主持人登场：欢迎来到今晚的存档场", 6.0, 12.0),
            ScenarioChapter("ch_encore", "返场特写：掌声里的特写镜头", 12.0, 18.0),
            ScenarioChapter("ch_cut", "被剪掉的幕后桥段（应标记为完全剪失）", 18.0, 24.0),
            ScenarioChapter("ch_finale",
                            '尾声·谢幕：大合唱 & 灯光 <终章> "Thank you!" #Final \\o/ 🎉',
                            24.0, 30.0),
            ScenarioChapter("ch_credits", "片尾字幕：感谢每一位到场的你", 29.0, 30.0),
            ScenarioChapter("ch_rep_end", "重放末帧：特写定格（末帧边界）", 15.95, 16.0),
        ],
    )


def _mini_scenario() -> Scenario:
    """测试用紧凑场景：同样覆盖全部五类边界。"""
    return Scenario(
        full=False, grid_fps=60, program_duration=6.0,
        segments=[
            ScenarioSegment("M_A", "MA SRC", "迷你源段A",
                            (20, 24, 40), (100, 170, 255),
                            [4] * 30, (0.0, 2.0)),
            ScenarioSegment("M_T", "MT TRANS", "迷你过场",
                            (40, 36, 16), (255, 210, 80),
                            [12, 6, 12], None,
                            chapter_title="迷你过场", emit_chapter=True, transition=True),
            ScenarioSegment("M_B", "MB PHONE", "迷你手机VFR",
                            (18, 38, 32), (80, 220, 170),
                            ([4, 6, 5, 5] * 6), (2.0, 4.0)),
            ScenarioSegment("M_R", "MR REPLAY", "迷你重放",
                            (44, 18, 22), (255, 90, 90),
                            ([5, 4, 6, 5] * 6), (2.0, 4.0), replay=True),
        ],
        chapters=[
            ScenarioChapter("m_c1", '迷你开场 "Q" & <X> \\z ✨', 0.0, 2.0),
            ScenarioChapter("m_c1b", "迷你同帧标题", 0.0, 1.0),
            ScenarioChapter("m_c2", "迷你主持", 2.0, 4.0),
            ScenarioChapter("m_c3", "迷你返场", 2.0, 4.0),
            ScenarioChapter("m_c4", "迷你被剪章节", 4.0, 6.0),
            ScenarioChapter("m_c5", "迷你末帧界线", 3.95, 4.0),
        ],
    )


def build_scenario(full: bool = True) -> Scenario:
    return _full_scenario() if full else _mini_scenario()


# ---------------------------------------------------------------------------
# 工作区生成
# ---------------------------------------------------------------------------


def build_sample_workspace(
    root: str | Path,
    *,
    full: bool = True,
    ffmpeg_bin: str | None = None,
) -> SampleWorkspace:
    root = Path(root)
    root.mkdir(parents=True, exist_ok=True)
    ffmpeg = ffmpeg_bin or find_binary("ffmpeg")
    sc = build_scenario(full)
    grid = sc.grid_fps

    # 第一遍：计算每段输出区间与每帧地面真值
    seg_intervals: dict[str, tuple[float, float]] = {}
    frame_records: list[dict[str, Any]] = []
    encode_frames: list[tuple[bytes, int]] = []
    total_frames = sum(len(s.ticks) for s in sc.segments)
    total_ticks = sum(sum(s.ticks) for s in sc.segments)

    global_index = 0
    seg_start_tick = 0
    for seg in sc.segments:
        seg_total = sum(seg.ticks)
        out_start = seg_start_tick / grid
        out_end = (seg_start_tick + seg_total) / grid
        seg_intervals[seg.sid] = (out_start, out_end)
        src_dur = (seg.src[1] - seg.src[0]) if seg.src else None
        out_dur = out_end - out_start
        cum_local = 0
        for i, hold in enumerate(seg.ticks):
            pts = (seg_start_tick + cum_local) / grid
            if seg.src is None:
                src_time = None
            else:
                ratio = src_dur / out_dur if out_dur else 1.0  # type: ignore[operator]
                src_time = seg.src[0] + (pts - out_start) * ratio  # type: ignore[union-attr]
            spec = FrameSpec(
                global_index=global_index, total_frames=total_frames,
                segment_id=seg.sid, segment_code=seg.code, local_index=i,
                pts_sec=pts, src_time_sec=src_time, hold_ticks=hold,
                bg=seg.bg, accent=seg.accent,
                progress=(i + 1) / len(seg.ticks),
                replay=seg.replay, transition=seg.transition,
            )
            rgb = render_frame(spec)
            encode_frames.append((rgb, hold))
            frame_records.append({
                "frame_index": global_index,
                "segment_id": seg.sid,
                "local_index": i,
                "pts_sec": round(pts, 9),
                "hold_ticks": hold,
                "frame_interval_sec": round(hold / grid, 9),
                "src_time_sec": None if src_time is None else round(src_time, 9),
                "segment_progress": round((i + 1) / len(seg.ticks), 4),
            })
            cum_local += hold
            global_index += 1
        seg_start_tick += seg_total

    total_duration = total_ticks / grid

    video_path = root / "final.mp4"
    encode_vfr_video(
        encode_frames, video_path, ffmpeg_bin=ffmpeg, grid_fps=grid,
        audio_duration=total_duration,
    )
    _verify_encoded_schedule(video_path, frame_records, find_binary("ffprobe"))

    # 非零起点变体：流复制 + 时间戳偏移（容器起点 1.25s，码流不变）
    offset_path = root / "final_offset.mp4"
    run_ffmpeg([
        ffmpeg, "-v", "error", "-y", "-i", str(video_path),
        "-c", "copy", "-output_ts_offset", "1.25", str(offset_path),
    ])

    # 写章节表 / 剪段表（工具的实际输入）
    chapters_doc = {
        "version": 1,
        "clock": "program",
        "program_duration": sc.program_duration,
        "chapters": [
            {"id": c.cid, "title": c.title, "start": c.start, "end": c.end}
            for c in sc.chapters
        ],
    }
    segments_doc = {
        "version": 1,
        "order_note": "数组顺序即剪辑交来的成片顺序；out_* 为成片时间轴秒（首帧=0），"
                      "src_* 为节目时钟秒；src 为 null 表示无来源过场。",
        "segments": [
            {
                "id": s.sid,
                "label": s.label,
                "kind": "transition" if s.src is None else "source",
                "src_start": s.src[0] if s.src else None,
                "src_end": s.src[1] if s.src else None,
                "out_start": round(seg_intervals[s.sid][0], 6),
                "out_end": round(seg_intervals[s.sid][1], 6),
                **({"title": s.chapter_title, "emit_chapter": True}
                   if s.emit_chapter else {}),
                **({"replay_of": "E4_ENC1"} if s.replay and s.sid == "E7_REP" and sc.full
                   else {"replay_of": "M_B"} if s.replay else {}),
            }
            for s in sc.segments
        ],
    }
    chapters_path = root / "chapters.json"
    segments_path = root / "segments.json"
    chapters_path.write_text(json.dumps(chapters_doc, ensure_ascii=False, indent=2), encoding="utf-8")
    segments_path.write_text(json.dumps(segments_doc, ensure_ascii=False, indent=2), encoding="utf-8")

    manifest = {
        "grid_fps": grid,
        "total_frames": total_frames,
        "total_ticks": total_ticks,
        "total_duration_sec": round(total_duration, 6),
        "offset_start_sec": 1.25,
        "frames": frame_records,
    }
    manifest_path = root / "frames_manifest.json"
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")

    anchors = _compute_anchors(sc, frame_records)
    (root / "anchors.json").write_text(
        json.dumps(anchors, ensure_ascii=False, indent=2), encoding="utf-8")

    _write_scenario_md(root / "SCENARIO.md", sc, anchors, manifest)

    return SampleWorkspace(
        root=root, video=video_path, offset_video=offset_path,
        chapters_path=chapters_path, segments_path=segments_path,
        manifest_path=manifest_path, scenario=sc, manifest=manifest, anchors=anchors,
    )


def _verify_encoded_schedule(video_path: Path, frame_records: list[dict], ffprobe_bin: str) -> None:
    """编码后立即用 ffprobe 复核：真实帧数与每帧 PTS 必须与设计的地面真值一致。

    这保证样片确实是「不等长画面」的 VFR 成片，且报告帧号可直接定位。
    """
    probe = probe_video(video_path, ffprobe_bin)
    actual = [f.rel for f in probe.frames]
    expected = [r["pts_sec"] for r in frame_records]
    if len(actual) != len(expected):
        raise ChapterToolError(
            f"样片帧调度校验失败：设计 {len(expected)} 个画面，编码后探测到 {len(actual)} 帧"
            f"（mpdecimate 可能误删/多留）。"
        )
    worst = 0.0
    for i, (a, e) in enumerate(zip(actual, expected)):
        worst = max(worst, abs(a - e))
        if abs(a - e) > 2e-3:
            raise ChapterToolError(
                f"样片第 {i} 帧 PTS 不符：设计 {e:.6f}s，实际 {a:.6f}s"
            )
    # 必须确实存在不等长间隔（VFR）
    deltas = {round(actual[i + 1] - actual[i], 6) for i in range(len(actual) - 1)}
    if len(deltas) < 2:
        raise ChapterToolError("样片帧间隔全部相同，未构造出不等长画面")
    return


def _first_frame(records: list[dict], sid: str) -> int:
    return next(r["frame_index"] for r in records if r["segment_id"] == sid)


def _last_frame(records: list[dict], sid: str) -> int:
    return max(r["frame_index"] for r in records if r["segment_id"] == sid)


def _frame_at_time(records: list[dict], sid: str, target: float) -> int:
    seg = [r for r in records if r["segment_id"] == sid]
    return min(seg, key=lambda r: (abs(r["pts_sec"] - target), r["frame_index"]))["frame_index"]


def _compute_anchors(sc: Scenario, records: list[dict]) -> dict[str, Any]:
    ids = [s.sid for s in sc.segments]
    if sc.full:
        a = {
            "same_frame_zero": 0,
            "transition_first": _first_frame(records, "E2_TRANS"),
            "host_first": _first_frame(records, "E3_PHONE"),
            "enc1_first": _first_frame(records, "E4_ENC1"),
            "enc1_last": _last_frame(records, "E4_ENC1"),
            "tail_first": _first_frame(records, "E5_TAIL"),
            "finale_first": _first_frame(records, "E6_FIN"),
            "credits_frame": _frame_at_time(records, "E6_FIN", 24.0),
            "replay_first": _first_frame(records, "E7_REP"),
            "replay_last": _last_frame(records, "E7_REP"),
            "cutaway_chapter": "ch_cut",
            "replay_segments": ["E4_ENC1", "E7_REP"],
            "same_frame_chapters": ["ch_open", "ch_open_card"],
            "piece_frames": [
                ("ch_open", "E1_OPEN", 0),
                ("ch_open_card", "E1_OPEN", 0),
                ("ch_host", "E3_PHONE", _first_frame(records, "E3_PHONE")),
                ("ch_encore", "E4_ENC1", _first_frame(records, "E4_ENC1")),
                ("ch_encore", "E5_TAIL", _first_frame(records, "E5_TAIL")),
                ("ch_encore", "E7_REP", _first_frame(records, "E7_REP")),
                ("ch_finale", "E6_FIN", _first_frame(records, "E6_FIN")),
                ("ch_credits", "E6_FIN", _frame_at_time(records, "E6_FIN", 24.0)),
                ("ch_rep_end", "E4_ENC1", _last_frame(records, "E4_ENC1")),
                ("ch_rep_end", "E7_REP", _last_frame(records, "E7_REP")),
            ],
            "transition_frame": _first_frame(records, "E2_TRANS"),
        }
    else:
        a = {
            "same_frame_zero": 0,
            "transition_first": _first_frame(records, "M_T"),
            "mb_first": _first_frame(records, "M_B"),
            "mb_last": _last_frame(records, "M_B"),
            "mr_first": _first_frame(records, "M_R"),
            "mr_last": _last_frame(records, "M_R"),
            "cutaway_chapter": "m_c4",
            "replay_segments": ["M_B", "M_R"],
            "same_frame_chapters": ["m_c1", "m_c1b"],
            "piece_frames": [
                ("m_c1", "M_A", 0),
                ("m_c1b", "M_A", 0),
                ("m_c2", "M_B", _first_frame(records, "M_B")),
                ("m_c2", "M_R", _first_frame(records, "M_R")),
                ("m_c3", "M_B", _first_frame(records, "M_B")),
                ("m_c3", "M_R", _first_frame(records, "M_R")),
                ("m_c5", "M_B", _last_frame(records, "M_B")),
                ("m_c5", "M_R", _last_frame(records, "M_R")),
            ],
            "transition_frame": _first_frame(records, "M_T"),
        }
    a["segment_order"] = ids
    return a


def check_plan_against_anchors(plan: dict[str, Any], anchors: dict[str, Any],
                               *, offset_base: float | None = None) -> list[str]:
    """把转换报告中的帧号与样片地面真值核对，返回错误列表（空=全部命中）。"""
    errors: list[str] = []
    piece_index = {(p["chapter_id"], p["segment_id"]): p["snap_start_frame"]
                   for p in plan["pieces"]}
    for cid, sid, expected in anchors["piece_frames"]:
        got = piece_index.get((cid, sid))
        if got is None:
            errors.append(f"缺少映射记录 {cid} × {sid}")
        elif got != expected:
            errors.append(f"锚点 {cid}×{sid} 帧号不符：报告 {got}，地面真值 {expected}")

    # 过场章节帧号
    trans_ec = [ec for ec in plan["export_chapters"]
                if any(e.get("segment_id") == ("E2_TRANS" if "E2_TRANS" in anchors["segment_order"] else "M_T")
                       for e in ec["entries"])]
    if not trans_ec:
        errors.append("过场未生成导出章节")
    elif trans_ec[0]["frame_index"] != anchors["transition_frame"]:
        errors.append(f"过场章节帧号不符：{trans_ec[0]['frame_index']} != {anchors['transition_frame']}")

    # 完全剪掉的章节必须出现在 findings
    cut_codes = [f for f in plan["findings"]
                 if f["code"] == "chapter_cut_away"
                 and f["details"].get("chapter_id") == anchors["cutaway_chapter"]]
    if not cut_codes:
        errors.append(f"未在报告中标记完全剪失章节 {anchors['cutaway_chapter']}")

    # 重放组
    rg_segments = {m["segment_id"] for rg in plan["replay_groups"]
                   for m in rg["occurrences"]}
    for sid in anchors["replay_segments"]:
        if sid not in rg_segments:
            errors.append(f"重放组未包含剪段 {sid}")

    # 同帧合并
    sfg = plan.get("same_frame_groups", [])
    if not sfg or sfg[0]["frame_index"] != anchors["same_frame_zero"]:
        errors.append(f"同帧多标题合并异常: {sfg[:1]}")
    else:
        titles = set(sfg[0]["titles"])
        # 同帧章节 id 对应标题即可（标题文本较长，这里只校验数量与帧号）
        if len(sfg[0]["titles"]) < 2:
            errors.append("同帧组应至少包含 2 个标题")

    # 非零起点
    if offset_base is not None:
        base = plan["video"]["base_pts"]
        if abs(base - offset_base) > 0.01:
            errors.append(f"非零起点探测不符：base_pts={base}，期望 {offset_base}")
    return errors


def _write_scenario_md(path: Path, sc: Scenario, anchors: dict, manifest: dict) -> None:
    lines = [
        "# 可复现短样片场景说明",
        "",
        "本目录由 `python3 -m chaptertool sample` 重新生成（确定性场景 + 本机 ffmpeg）。",
        f"网格帧率 {sc.grid_fps}fps，成片共 {manifest['total_frames']} 个真实帧、"
        f"时长 {manifest['total_duration_sec']}s，含静音立体声音轨。",
        "",
        "## 剪段顺序（= 成片顺序）",
        "",
        "| 顺序 | 剪段 | 说明 | 源区间(节目时钟) | 成片区间(s) | 帧节奏 |",
        "|---|---|---|---|---|---|",
    ]
    for i, s in enumerate(sc.segments, 1):
        # 从 manifest 反查区间
        recs = [r for r in manifest["frames"] if r["segment_id"] == s.sid]
        out0 = recs[0]["pts_sec"]
        out1 = recs[-1]["pts_sec"] + recs[-1]["frame_interval_sec"]
        src = "无来源过场" if s.src is None else f"[{s.src[0]}, {s.src[1]})"
        rhythm = "不等长 VFR" if len(set(s.ticks)) > 1 else f"恒定 {s.ticks[0]}/{sc.grid_fps}s/帧"
        lines.append(f"| {i} | `{s.sid}` | {s.label} | {src} | [{out0:.3f}, {out1:.3f}) | {rhythm} |")
    lines += [
        "",
        "## 章节（节目时钟）",
        "",
        "| 章节 | 标题 | 区间(s) |",
        "|---|---|---|",
    ]
    for c in sc.chapters:
        lines.append(f"| `{c.cid}` | {c.title} | [{c.start}, {c.end if c.end is not None else '…'}) |")
    lines += [
        "",
        "## 必须能在报告中定位的帧（地面真值见 anchors.json / frames_manifest.json）",
        "",
    ]
    for cid, sid, frame in anchors["piece_frames"]:
        lines.append(f"- 章节 `{cid}` × 剪段 `{sid}` → 交付片第 **{frame}** 帧")
    lines.append(f"- 无来源过场 `{sc.segments[1].sid}` 首帧 → 第 **{anchors['transition_frame']}** 帧")
    lines += [
        "",
        "重新生成并跑完整流水线：",
        "",
        "```sh",
        "python3 -m chaptertool sample --dir examples/sample",
        "```",
        "",
        "生成后查看 `build/report.md`（含每章提取帧命令）与 `build/locate/` 下导出的锚点 PNG；",
        "`build_offset/` 是非零起点变体 `final_offset.mp4` 的转换结果。",
        "",
    ]
    path.write_text("\n".join(lines), encoding="utf-8")


# ---------------------------------------------------------------------------
# 样片命令：生成 + 两次转换 + 锚点自检 + 导出定位帧
# ---------------------------------------------------------------------------


def run_sample_command(root: str | Path | None = None, *,
                       ffmpeg_bin: str | None = None,
                       ffprobe_bin: str | None = None) -> dict[str, Any]:
    from .pipeline import run_conversion

    root = Path(root) if root else DEFAULT_SAMPLE_DIR
    ws = build_sample_workspace(root, full=True, ffmpeg_bin=ffmpeg_bin)

    cmd_main = (f"python3 -m chaptertool convert --video {ws.video} "
                f"--chapters {ws.chapters_path} --segments {ws.segments_path} "
                f"--outdir {root/'build'} --copy {root/'build'/'final.chaptered.mp4'} "
                f"--include-transitions")
    result = run_conversion(
        video=ws.video, chapters=ws.chapters_path, segments=ws.segments_path,
        outdir=root / "build", copy=root / "build" / "final.chaptered.mp4",
        ffmpeg_bin=ffmpeg_bin, ffprobe_bin=ffprobe_bin,
        include_transitions=True, command=cmd_main,
    )
    if result["status"] != "ok":
        raise ChapterToolError(
            f"样片主流水线状态 {result['status']}；见 {root/'build'/'report.md'}\n"
            + (result.get("copy_error") or ""))
    ver = result.get("verification") or {}
    if not ver.get("ok"):
        raise ChapterToolError(f"样片副本核对失败: {ver.get('errors')}")

    anchor_errors = check_plan_against_anchors(result["plan"], ws.anchors)
    if anchor_errors:
        raise ChapterToolError("样片锚点自检失败:\n  - " + "\n  - ".join(anchor_errors))

    # 非零起点变体
    cmd_off = (f"python3 -m chaptertool convert --video {ws.offset_video} "
               f"--chapters {ws.chapters_path} --segments {ws.segments_path} "
               f"--outdir {root/'build_offset'} --copy {root/'build_offset'/'final_offset.chaptered.mp4'}")
    result_off = run_conversion(
        video=ws.offset_video, chapters=ws.chapters_path, segments=ws.segments_path,
        outdir=root / "build_offset", copy=root / "build_offset" / "final_offset.chaptered.mp4",
        ffmpeg_bin=ffmpeg_bin, ffprobe_bin=ffprobe_bin,
        include_transitions=True, command=cmd_off,
    )
    if result_off["status"] != "ok" or not (result_off.get("verification") or {}).get("ok"):
        raise ChapterToolError(f"非零起点变体流水线失败: {result_off.get('copy_error')}")
    off_errors = check_plan_against_anchors(result_off["plan"], ws.anchors, offset_base=1.25)
    if off_errors:
        raise ChapterToolError("非零起点变体锚点自检失败:\n  - " + "\n  - ".join(off_errors))

    # 导出关键锚点帧 PNG（报告定位的实物证据）
    locate_dir = root / "build" / "locate"
    a = ws.anchors
    key_frames = {
        "01_same_frame_titles": a["same_frame_zero"],
        "02_sourceless_transition": a["transition_frame"],
        "03_host_chapter": a["host_first"],
        "04_encore_first_occurrence": a["enc1_first"],
        "05_encore_last_frame_boundary": a["enc1_last"],
        "06_finale_chapter": a["finale_first"],
        "07_credits_frame": a["credits_frame"],
        "08_replay_occurrence": a["replay_first"],
        "09_whole_film_last_frame": a["replay_last"],
    }
    ffmpeg = ffmpeg_bin or find_binary("ffmpeg")
    located: dict[str, str] = {}
    for name, idx in key_frames.items():
        png = locate_dir / f"{name}_f{idx:04d}.png"
        extract_frame(ws.video, idx, png, ffmpeg)
        located[name] = str(png)

    return {
        "root": str(root),
        "main_status": result["status"],
        "offset_status": result_off["status"],
        "export_chapters": result["plan"]["counts"]["export_chapters"],
        "pieces": result["plan"]["counts"]["mapping_pieces"],
        "anchors": ws.anchors,
        "located_frames": located,
        "report_md": result["report_md"],
        "copy": result["copy"],
    }
