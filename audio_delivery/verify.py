"""交付视频的读回验证。

用 ffprobe 重新打开最终 MP4, 核对:

* 恰好 1 条视频流 + 与清单一致数量的音频流;
* 每条输出音频流的语言标签、标题中的轨 id 与清单选择一致;
* ``disposition.default`` 只落在清单 ``default: true`` 的那条轨上
  (可选轨全部 default=0);
* 各音频流时长与视频/时间线槽位总量在容差内(AAC 编码有帧级 priming)。

标识音层面的顺序/切点核对在 :mod:`audio_delivery.tones` + 自检场景中完成。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from .ffmpeg_tools import probe
from .manifest import Manifest, normalize_language


@dataclass
class Check:
    name: str
    ok: bool
    detail: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {"name": self.name, "ok": self.ok, "detail": self.detail}


@dataclass
class VerifyResult:
    video: str
    ok: bool
    checks: list[Check] = field(default_factory=list)
    streams: list[dict[str, Any]] = field(default_factory=list)
    duration_video: float | None = None
    duration_audio: dict[str, float | None] = field(default_factory=dict)
    expected_total_sec: float | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "video": self.video,
            "ok": self.ok,
            "expected_total_sec": self.expected_total_sec,
            "duration_video": self.duration_video,
            "duration_audio": self.duration_audio,
            "checks": [c.to_dict() for c in self.checks],
            "streams": self.streams,
        }


def verify_output(manifest: Manifest, video_path: str, *,
                  expected_total_sec: float | None = None,
                  duration_tol: float = 0.25) -> VerifyResult:
    """对最终交付文件做结构/标签/默认轨读回核对。"""
    info = probe(video_path)
    result = VerifyResult(video=str(video_path), ok=True,
                          expected_total_sec=expected_total_sec)
    checks = result.checks

    vstreams = info.video_streams
    astreams = info.audio_streams
    result.duration_video = vstreams[0].duration if vstreams and vstreams[0].duration else info.format_duration

    checks.append(Check(
        "video_stream_present", bool(vstreams),
        f"视频流 {len(vstreams)} 条" if vstreams else "缺少视频流"))
    if not vstreams:
        result.ok = False

    checks.append(Check(
        "audio_stream_count", len(astreams) == len(manifest.tracks),
        f"音频流 {len(astreams)} 条, 清单输出轨 {len(manifest.tracks)} 条"))
    if len(astreams) != len(manifest.tracks):
        result.ok = False

    # 默认轨唯一性(读回实际 disposition)
    default_audio_indexes = [i for i, s in enumerate(astreams) if s.is_default_disposition]
    expected_default_k = next((k for k, t in enumerate(manifest.tracks) if t.default), 0)
    checks.append(Check(
        "default_track_unique", len(default_audio_indexes) == 1,
        f"带 default 标记的音频流序号(输出序): {default_audio_indexes}"))
    if len(default_audio_indexes) != 1:
        result.ok = False

    for k, track in enumerate(manifest.tracks):
        rec: dict[str, Any] = {"output_index": k, "track_id": track.id}
        if k >= len(astreams):
            checks.append(Check(f"track:{track.id}:present", False, "输出中不存在该音频流"))
            result.ok = False
            result.streams.append(rec)
            continue
        s = astreams[k]
        rec.update({
            "stream_index": s.index, "codec": s.codec_name,
            "language_tag": s.language_raw, "title": s.tag("title", "name"),
            "default_disposition": s.is_default_disposition,
            "duration": s.duration, "sample_rate": s.sample_rate, "channels": s.channels,
        })
        result.duration_audio[track.id] = s.duration
        result.streams.append(rec)

        # 语言一致(归一化后比较)
        readback_lang = normalize_language(s.language_raw)
        lang_ok = readback_lang == track.lang_key
        checks.append(Check(
            f"track:{track.id}:language", lang_ok,
            f"读回 language={s.language_raw!r} -> {readback_lang}; "
            f"清单要求 {track.language_raw!r} -> {track.lang_key}(写入标签 {track.lang_tag})"))
        if not lang_ok:
            result.ok = False

        # 标题中应包含轨 id(我们写入的 title 含 id; MP4 回读键可能是 name)
        title_back = s.tag("title", "name") or ""
        title_ok = track.id in title_back
        checks.append(Check(
            f"track:{track.id}:title_marker", title_ok,
            f"读回标题/name={title_back!r}; 应包含轨 id {track.id!r}"))
        if not title_ok:
            result.ok = False

        # 默认轨与用户选择一致
        want_default = bool(track.default)
        got_default = s.is_default_disposition
        checks.append(Check(
            f"track:{track.id}:default_flag", got_default == want_default,
            f"清单 default={want_default}; 读回 disposition.default={got_default}"))
        if got_default != want_default:
            result.ok = False

        # 时长与总槽位对齐
        if expected_total_sec is not None and s.duration is not None:
            delta = abs(s.duration - expected_total_sec)
            dur_ok = delta <= duration_tol
            checks.append(Check(
                f"track:{track.id}:duration_aligned", dur_ok,
                f"音频时长 {s.duration:.3f}s vs 时间线总长 {expected_total_sec:.3f}s "
                f"(差 {delta * 1000:.0f}ms, 容差 {duration_tol * 1000:.0f}ms)"))
            if not dur_ok:
                result.ok = False

    # 视频时长也与总槽位核对
    if expected_total_sec is not None and result.duration_video is not None:
        delta = abs(result.duration_video - expected_total_sec)
        checks.append(Check(
            "video:duration_aligned", delta <= duration_tol,
            f"视频时长 {result.duration_video:.3f}s vs 时间线总长 "
            f"{expected_total_sec:.3f}s (差 {delta * 1000:.0f}ms)"))
        if delta > duration_tol:
            result.ok = False

    # 额外音频流(清单外)不应出现 —— 数量检查已覆盖, 这里再确认无未知流
    return result
