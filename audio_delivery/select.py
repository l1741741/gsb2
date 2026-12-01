"""逐段音轨归并与裁决。

对每个 (片段, 输出轨) 产出一条 :class:`ResolvedTrack`:

* ``selected``      —— 找到了确定的源音轨(自动或显式);
* ``silence_fill``  —— 缺轨且清单策略为 silence, 将渲染等长静音;
* 若遇到同语言多轨 / 无标签候选 / 显式选择越界 / 语言冲突 / 缺轨且策略 stop,
  则记录 error 级 issue, 由上层中止交付并写出报告。

本模块**不读取母版 default disposition 参与选择**; 它只把源轨默认标记记入
来源表供审计 —— 这是“母版默认轨不统一也不会把讲解送错位置”的根本保证。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from .errors import SelectionBlocked, issue
from .ffmpeg_tools import MediaInfo, StreamInfo, probe
from .manifest import (
    Manifest,
    SegmentSpec,
    TrackSpec,
    normalize_language,
    role_matches,
    role_text_of,
)


@dataclass
class ResolvedTrack:
    track_id: str
    segment_id: str
    status: str                 # "selected" | "silence_fill"
    mode: str                   # 选择方式
    stream_index: int | None    # 绝对流索引
    audio_ordinal: int | None   # 音频流序号(0 基)
    source_file: str
    source_language: str | None
    source_language_key: str | None
    source_title: str | None
    source_role_text: str
    source_is_default: bool
    source_sample_rate: int | None
    source_channels: int | None
    source_duration: float | None
    source_start_time: float | None
    source_trim: float
    slot_offset: float
    notes: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return dict(self.__dict__)


@dataclass
class SegmentPlan:
    segment: SegmentSpec
    media: MediaInfo
    resolutions: list[ResolvedTrack]

    def resolution(self, track_id: str) -> ResolvedTrack:
        for r in self.resolutions:
            if r.track_id == track_id:
                return r
        raise KeyError(track_id)


@dataclass
class Plan:
    manifest: Manifest
    segments: list[SegmentPlan]
    issues: list[dict[str, Any]] = field(default_factory=list)

    @property
    def blocking_issues(self) -> list[dict[str, Any]]:
        return [i for i in self.issues if i.get("severity", "error") == "error"]

    def all_resolutions(self) -> list[ResolvedTrack]:
        out: list[ResolvedTrack] = []
        for sp in self.segments:
            out.extend(sp.resolutions)
        return out

    def to_dict(self) -> dict[str, Any]:
        return {
            "project": self.manifest.project,
            "issues": self.issues,
            "segments": [
                {
                    "id": sp.segment.id,
                    "file": str(sp.segment.file),
                    "duration_override": sp.segment.duration,
                    "missing_policy": sp.segment.missing_policy or self.manifest.missing_track,
                    "streams": [
                        {
                            "index": s.index,
                            "codec_type": s.codec_type,
                            "codec_name": s.codec_name,
                            "audio_ordinal": (
                                next((k for k, a in enumerate(sp.media.audio_streams)
                                      if a.index == s.index), None)
                                if s.codec_type == "audio" else None
                            ),
                            "language": s.language_raw,
                            "title": s.tag("title", "name"),
                            "role_text": role_text_of(s.tags),
                            "default_disposition": s.is_default_disposition,
                            "sample_rate": s.sample_rate,
                            "channels": s.channels,
                            "duration": s.duration,
                        }
                        for s in sp.media.streams
                    ],
                    "resolutions": [r.to_dict() for r in sp.resolutions],
                }
                for sp in self.segments
            ],
        }


def _stream_brief(s: StreamInfo, audio_ordinal: int | None = None) -> dict[str, Any]:
    return {
        "stream_index": s.index,
        "audio_ordinal": audio_ordinal,
        "language": s.language_raw,
        "language_key": normalize_language(s.language_raw),
        "title": s.tag("title", "name"),
        "role_text": role_text_of(s.tags)[:200],
        "is_default": s.is_default_disposition,
        "sample_rate": s.sample_rate,
        "channels": s.channels,
    }


def _make_resolution(
    track: TrackSpec,
    seg: SegmentSpec,
    stream: StreamInfo | None,
    *,
    status: str,
    mode: str,
    trim: float,
    offset: float,
    ordinal_by_index: dict[int, int] | None = None,
    notes: list[str] | None = None,
) -> ResolvedTrack:
    if stream is None:
        return ResolvedTrack(
            track_id=track.id, segment_id=seg.id, status=status, mode=mode,
            stream_index=None, audio_ordinal=None, source_file=str(seg.file),
            source_language=None, source_language_key=None, source_title=None,
            source_role_text="", source_is_default=False,
            source_sample_rate=None, source_channels=None, source_duration=None,
            source_start_time=None, source_trim=trim, slot_offset=offset,
            notes=notes or [],
        )
    ordinal = ordinal_by_index.get(stream.index) if ordinal_by_index else None
    return ResolvedTrack(
        track_id=track.id, segment_id=seg.id, status=status, mode=mode,
        stream_index=stream.index, audio_ordinal=ordinal, source_file=str(seg.file),
        source_language=stream.language_raw,
        source_language_key=normalize_language(stream.language_raw),
        source_title=stream.tag("title", "name"),
        source_role_text=role_text_of(stream.tags),
        source_is_default=stream.is_default_disposition,
        source_sample_rate=stream.sample_rate, source_channels=stream.channels,
        source_duration=stream.duration, source_start_time=stream.start_time,
        source_trim=trim, slot_offset=offset, notes=notes or [],
    )


def resolve_segment(manifest: Manifest, seg: SegmentSpec, media: MediaInfo,
                    issues: list[dict[str, Any]]) -> list[ResolvedTrack]:
    ordinal_by_index = {a.index: k for k, a in enumerate(media.audio_streams)}
    resolutions: list[ResolvedTrack] = []
    used_stream_indexes: dict[int, str] = {}

    for track in manifest.tracks:
        pick = seg.picks.get(track.id)
        trim = pick.source_trim if pick else 0.0
        offset = pick.slot_offset if pick else 0.0
        notes: list[str] = []
        rt: ResolvedTrack | None = None

        # ---- 1) 显式选择器 ----
        if pick is not None and pick.has_selector:
            stream: StreamInfo | None = None
            mode = "explicit"

            if pick.audio_ordinal is not None:
                ordn = pick.audio_ordinal
                if ordn >= len(media.audio_streams):
                    issues.append(issue(
                        "pick_stream_not_found",
                        f"片段 {seg.id} 输出轨 {track.id}: 指定 audio_stream={ordn}, "
                        f"但该文件只有 {len(media.audio_streams)} 条音频流",
                        segment=seg.id, track=track.id,
                        candidates=[_stream_brief(a, k) for k, a in enumerate(media.audio_streams)],
                        severity="error",
                    ))
                    rt = _make_resolution(track, seg, None, status="silence_fill",
                                          mode="explicit_failed", trim=trim, offset=offset)
                    resolutions.append(rt)
                    continue
                stream = media.audio_streams[ordn]
                mode = f"explicit_audio_stream_{ordn}"

            elif pick.abs_index is not None:
                idx = pick.abs_index
                stream = next((s for s in media.audio_streams if s.index == idx), None)
                if stream is None:
                    issues.append(issue(
                        "pick_stream_not_found",
                        f"片段 {seg.id} 输出轨 {track.id}: 指定 stream={idx} 不是音频流"
                        f"(音频绝对索引: {[a.index for a in media.audio_streams]})",
                        segment=seg.id, track=track.id,
                        candidates=[_stream_brief(a, k) for k, a in enumerate(media.audio_streams)],
                        severity="error",
                    ))
                    rt = _make_resolution(track, seg, None, status="silence_fill",
                                          mode="explicit_failed", trim=trim, offset=offset)
                    resolutions.append(rt)
                    continue
                mode = f"explicit_stream_index_{idx}"

            else:
                # 显式匹配器
                mlang = pick.matcher_lang
                mpurpose = pick.matcher_purpose or track.purpose
                lang_cands = [a for a in media.audio_streams
                              if normalize_language(a.language_raw) == mlang]
                cands = [a for a in lang_cands
                         if role_matches(role_text_of(a.tags), [mpurpose] + track.role_aliases)]
                if not cands:
                    issues.append(issue(
                        "pick_matcher_no_match",
                        f"片段 {seg.id} 输出轨 {track.id}: 显式匹配器 "
                        f"language={mlang} purpose={mpurpose} 未命中任何音轨",
                        segment=seg.id, track=track.id,
                        candidates=[_stream_brief(a, k) for k, a in enumerate(media.audio_streams)],
                        severity="error",
                    ))
                    rt = _make_resolution(track, seg, None, status="silence_fill",
                                           mode="matcher_failed", trim=trim, offset=offset)
                    resolutions.append(rt)
                    continue
                if len(cands) > 1:
                    issues.append(issue(
                        "ambiguous_candidates",
                        f"片段 {seg.id} 输出轨 {track.id}: 显式匹配器仍命中 {len(cands)} 条音轨, "
                        f"请改用 audio_stream/stream 指定唯一流",
                        segment=seg.id, track=track.id,
                        candidates=[_stream_brief(a, k) for k, a in enumerate(cands)],
                        severity="error",
                    ))
                    rt = _make_resolution(track, seg, None, status="silence_fill",
                                           mode="matcher_ambiguous", trim=trim, offset=offset)
                    resolutions.append(rt)
                    continue
                stream = cands[0]
                mode = "explicit_matcher"

            assert stream is not None
            src_lang_key = normalize_language(stream.language_raw)
            if src_lang_key is None:
                notes.append("显式选择了无语言标签(und/缺失)的音轨, 已按用户确认使用")
            elif src_lang_key != track.lang_key and not manifest.allow_language_mismatch:
                issues.append(issue(
                    "language_mismatch",
                    f"片段 {seg.id} 输出轨 {track.id}(要求语言 {track.lang_key}/"
                    f"{track.language_raw}) 显式选中的流 #{stream.index} 标签语言为 "
                    f"{stream.language_raw}({src_lang_key}); 不得借用其他语言。"
                    f"如确属母版错标且要按显式选择交付, 请在清单设 "
                    f"allow_language_mismatch=true(报告会记录)",
                    segment=seg.id, track=track.id,
                    picked=_stream_brief(stream, ordinal_by_index.get(stream.index)),
                    severity="error",
                ))
            elif src_lang_key != track.lang_key:
                notes.append(
                    f"警告: 显式选择的源轨语言 {src_lang_key} 与目标 {track.lang_key} 不一致, "
                    f"因 allow_language_mismatch=true 放行")
            if stream.is_default_disposition:
                notes.append("该源轨在母版中是 default 轨; 本工具按清单选择, 不受母版默认标记影响")
            rt = _make_resolution(track, seg, stream, status="selected", mode=mode,
                                  trim=trim, offset=offset,
                                  ordinal_by_index=ordinal_by_index, notes=notes)

        # ---- 2) 自动归并(无选择器; pick 可能只带偏移) ----
        else:
            lang_cands = [a for a in media.audio_streams
                          if normalize_language(a.language_raw) == track.lang_key]
            role_kws = track.role_keywords()
            role_cands = [a for a in lang_cands if role_matches(role_text_of(a.tags), role_kws)]

            if len(role_cands) == 1:
                stream = role_cands[0]
                notes.append("按 语言+用途 唯一匹配")
                if stream.is_default_disposition:
                    notes.append("该源轨恰为母版 default 轨(选择依据是标签而非 default)")
                rt = _make_resolution(track, seg, stream, status="selected",
                                       mode="auto_language_purpose", trim=trim, offset=offset,
                                       ordinal_by_index=ordinal_by_index, notes=notes)
            elif len(role_cands) >= 2:
                issues.append(issue(
                    "ambiguous_candidates",
                    f"片段 {seg.id} 的输出轨 {track.id}({track.lang_key}/"
                    f"{track.purpose}) 匹配到 {len(role_cands)} 条“同语言且同用途”音轨, "
                    f"必须在 segments[{seg.id!r}].picks.{track.id} 用 "
                    f"audio_stream(音频流序号, 0 基) 或 stream(绝对流索引) 明确选择",
                    segment=seg.id, track=track.id,
                    candidates=[_stream_brief(a, k) for k, a in enumerate(role_cands)],
                    severity="error",
                ))
                rt = _make_resolution(track, seg, None, status="silence_fill",
                                      mode="ambiguous", trim=trim, offset=offset)
            elif len(lang_cands) == 1:
                stream = lang_cands[0]
                notes.append(
                    "按语言唯一匹配, 但源轨缺少可识别的用途标记; 已自动采用。"
                    "若该片段同语言还有其他用途轨, 请改用显式 pick 确认")
                rt = _make_resolution(track, seg, stream, status="selected",
                                       mode="auto_language_only", trim=trim, offset=offset,
                                       ordinal_by_index=ordinal_by_index, notes=notes)
            elif len(lang_cands) >= 2:
                issues.append(issue(
                    "ambiguous_candidates",
                    f"片段 {seg.id} 的输出轨 {track.id} 需要语言 {track.lang_key}, "
                    f"但有 {len(lang_cands)} 条同语言音轨且用途无法区分; 必须显式选择",
                    segment=seg.id, track=track.id,
                    candidates=[_stream_brief(a, k) for k, a in enumerate(lang_cands)],
                    severity="error",
                ))
                rt = _make_resolution(track, seg, None, status="silence_fill",
                                      mode="ambiguous_language", trim=trim, offset=offset)
            else:
                untagged = [a for a in media.audio_streams
                            if normalize_language(a.language_raw) is None]
                if untagged:
                    issues.append(issue(
                        "untagged_requires_pick",
                        f"片段 {seg.id} 没有标签为 {track.lang_key} 的音轨, 但存在 "
                        f"{len(untagged)} 条无语言标签(或 und)音轨; 无标签轨必须在清单 "
                        f"segments[{seg.id!r}].picks.{track.id} 中显式指定 audio_stream/stream, "
                        f"工具不会猜测或自动认领",
                        segment=seg.id, track=track.id,
                        candidates=[_stream_brief(a, k) for k, a in enumerate(untagged)],
                        severity="error",
                    ))
                    rt = _make_resolution(track, seg, None, status="silence_fill",
                                          mode="untagged_needs_pick", trim=trim, offset=offset)
                else:
                    policy = seg.missing_policy or manifest.missing_track
                    if policy == "silence":
                        notes.append(
                            f"片段缺少 {track.lang_key}/{track.purpose} 音轨; "
                            f"按清单 missing_track=silence 补等长静音(不借用其他语言)")
                        rt = _make_resolution(track, seg, None, status="silence_fill",
                                              mode="missing_silence", trim=trim, offset=offset,
                                              notes=notes)
                    else:
                        issues.append(issue(
                            "missing_track",
                            f"片段 {seg.id} 缺少输出轨 {track.id} 所需的 "
                            f"{track.lang_key}/{track.purpose} 音轨; 清单策略为 stop, "
                            f"交付中止。可将该段 missing_track 或顶层 missing_track 改为 "
                            f"'silence' 以补静音(报告会逐段指出)",
                            segment=seg.id, track=track.id,
                            available=[_stream_brief(a, k) for k, a in enumerate(media.audio_streams)],
                            severity="error",
                        ))
                        rt = _make_resolution(track, seg, None, status="silence_fill",
                                              mode="missing_stop", trim=trim, offset=offset)

        assert rt is not None
        if rt.stream_index is not None:
            owner = used_stream_indexes.get(rt.stream_index)
            if owner is not None:
                issues.append(issue(
                    "duplicate_source_stream",
                    f"片段 {seg.id} 的输出轨 {track.id} 与 {owner} 选中了同一条源流 "
                    f"#{rt.stream_index}; 一条源音轨不能同时归并到两条输出轨",
                    segment=seg.id, track=track.id, stream_index=rt.stream_index,
                    severity="error",
                ))
            else:
                used_stream_indexes[rt.stream_index] = track.id
        resolutions.append(rt)

    return resolutions


def build_plan(manifest: Manifest) -> Plan:
    """探测全部片段并完成裁决; 不产生任何渲染产物。"""
    issues: list[dict[str, Any]] = []
    segment_plans: list[SegmentPlan] = []
    for seg in manifest.segments:
        try:
            media = probe(seg.file)
        except Exception as exc:  # ProbeError 等
            issues.append(issue("probe_failed", f"片段 {seg.id} 探测失败: {exc}",
                                segment=seg.id, file=str(seg.file), severity="error"))
            media = MediaInfo(path=seg.file, format_duration=None)
        if not media.audio_streams:
            issues.append(issue(
                "no_audio_stream",
                f"片段 {seg.id} 的母版 {seg.file.name} 中没有任何音频流; "
                f"所有输出轨都将缺轨(按缺轨策略处理)",
                segment=seg.id, file=str(seg.file), severity="warning",
            ))
        resolutions = resolve_segment(manifest, seg, media, issues)
        segment_plans.append(SegmentPlan(segment=seg, media=media, resolutions=resolutions))
    return Plan(manifest=manifest, segments=segment_plans, issues=issues)


def assert_no_blocking(plan: Plan) -> None:
    if plan.blocking_issues:
        codes = sorted({i["code"] for i in plan.blocking_issues})
        lines = [f"选轨裁决未通过({len(plan.blocking_issues)} 个阻断问题, codes={codes}):"]
        for i in plan.blocking_issues:
            lines.append(
                f"  - [{i['code']}] {i.get('segment', '-')}/{i.get('track', '-')}: {i['message']}")
        raise SelectionBlocked("\n".join(lines), issues=plan.blocking_issues)
