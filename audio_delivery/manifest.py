"""片段清单的加载、校验与领域模型。

清单为纯 JSON(UTF-8), 顶层结构见 ``examples/manifest.example.json`` 与
``audio_delivery/README.md``。核心概念:

* ``tracks``: 期望产出的音轨(每条 = 输出轨), 由 ``language`` + ``purpose``
  (用途) 唯一描述, 并指定哪一条是默认轨。
* ``segments``: 母版片段, 每个片段一个视频文件(内含若干音轨)。
* ``segments[].picks``: 对个别输出轨的**显式选择**(按音频流序号/绝对流索引/
  匹配器), 以及起点偏移 ``source_trim`` 与槽内偏移 ``slot_offset``。
* ``missing_track``: 某段缺某语言轨时的全局策略 ``silence``(补等长静音)或
  ``stop``(中止交付); 可在片段上用同名键覆盖。

安全原则: 自动归并只按语言标签 + 用途匹配; **绝不**依据母版的 default
 disposition 选轨, 也**绝不**借用其他语言的音轨补位。
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from . import SCHEMA_NAME
from .errors import ManifestError

# ---------------------------------------------------------------------------
# 语言归一化
# ---------------------------------------------------------------------------

# 各种写法 -> 内部语言键(ISO 639-1 风格)。None 表示“无有效语言标签”。
_LANG_KEY_ALIASES: dict[str, str | None] = {
    "": None,
    "und": None,
    "undefined": None,
    "unknown": None,
    "zxx": None,  # 无语言内容
    "zh": "zh",
    "zho": "zh",
    "chi": "zh",
    "cmn": "zh",
    "yue": "yue",
    "cantonese": "yue",
    "en": "en",
    "eng": "en",
    "english": "en",
    "ja": "ja",
    "jpn": "ja",
    "japanese": "ja",
    "ko": "ko",
    "kor": "ko",
    "korean": "ko",
    "fr": "fr",
    "fra": "fr",
    "fre": "fr",
    "french": "fr",
    "de": "de",
    "deu": "de",
    "ger": "de",
    "german": "de",
    "es": "es",
    "spa": "es",
    "spanish": "es",
    "ru": "ru",
    "rus": "ru",
    "russian": "ru",
    "it": "it",
    "ita": "it",
    "pt": "pt",
    "por": "pt",
    "ar": "ar",
    "ara": "ar",
    "hi": "hi",
    "hin": "hi",
}

# 内部键 -> 写入 MP4 元数据的 ISO 639-2 三字母码(ffmpeg/mov 约定)。
_CANON_LANG_TAG: dict[str, str] = {
    "zh": "chi",
    "yue": "yue",
    "en": "eng",
    "ja": "jpn",
    "ko": "kor",
    "fr": "fra",
    "de": "deu",
    "es": "spa",
    "ru": "rus",
    "it": "ita",
    "pt": "por",
    "ar": "ara",
    "hi": "hin",
}

_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_ASCII_WORD_RE_CACHE: dict[str, re.Pattern[str]] = {}


def normalize_language(raw: str | None) -> str | None:
    """把任意语言标签归一化为内部键; 无标签/``und`` 返回 None。

    接受 ``zh`` / ``chi`` / ``zho`` / ``zh-CN`` / ``English`` 等写法。
    """
    if raw is None:
        return None
    text = str(raw).strip().lower().replace("_", "-")
    if not text:
        return None
    primary = text.split("-", 1)[0].strip()
    if primary in _LANG_KEY_ALIASES:
        return _LANG_KEY_ALIASES[primary]
    # 未登记的三字母码: 原样作为键(仍可与同标签的源轨匹配)
    if re.fullmatch(r"[a-z]{2,3}", primary):
        return primary
    return None


def language_tag_for_mux(language_raw: str) -> str:
    """产出轨写入容器的语言标签(优先规范三字母码)。"""
    key = normalize_language(language_raw)
    if key is None:
        # 用户显式给了无法归一化的值(理论上校验已拦), 原样截断
        return str(language_raw).strip().lower()[:3] or "und"
    return _CANON_LANG_TAG.get(key, key[:3])


def role_text_of(tags: dict[str, str]) -> str:
    """从 ffprobe 标签中汇总可用于判断“用途”的文本。"""
    parts: list[str] = []
    for key, value in tags.items():
        if key.lower() in {
            "purpose",
            "role",
            "title",
            "name",
            "handler_name",
            "comment",
            "description",
            "desc",
        } and value:
            parts.append(str(value))
    return " ␟ ".join(parts).lower()


def role_matches(role_text: str, keywords: list[str]) -> bool:
    """用途关键词匹配: 中文做子串, 拉丁词做整词边界匹配。"""
    text = role_text.lower()
    for kw in keywords:
        k = kw.strip().lower()
        if not k:
            continue
        if re.search(r"[一-鿿]", k):
            if k in text:
                return True
        else:
            pat = _ASCII_WORD_RE_CACHE.get(k)
            if pat is None:
                pat = re.compile(r"(?<![a-z0-9])" + re.escape(k) + r"(?![a-z0-9])")
                _ASCII_WORD_RE_CACHE[k] = pat
            if pat.search(text):
                return True
    return False


# ---------------------------------------------------------------------------
# 领域模型
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class TrackSpec:
    """一条期望产出的音轨。"""

    id: str
    language_raw: str
    lang_key: str
    lang_tag: str  # 写入容器的三字母标签
    label: str
    purpose: str
    role_aliases: list[str]
    title: str
    default: bool

    def role_keywords(self) -> list[str]:
        """用于在源轨标签里识别本用途的关键词(含用途本身)。"""
        kws = [self.purpose] + list(self.role_aliases)
        # 去重并保序
        seen: set[str] = set()
        out: list[str] = []
        for k in kws:
            kk = str(k).strip()
            if kk and kk not in seen:
                seen.add(kk)
                out.append(kk)
        return out


@dataclass(frozen=True)
class PickSpec:
    """片段内对某输出轨的显式选择与偏移参数。

    三种选择器互斥(都不填表示“自动归并, 仅应用偏移参数”):
      audio_ordinal: 第 N 条**音频流**(0 基, 按文件中音频流顺序)
      abs_index:     ffprobe 的绝对流索引(视频通常是 0)
      matcher_lang/matcher_purpose: 显式匹配器, 仍要求唯一命中
    """

    audio_ordinal: int | None = None
    abs_index: int | None = None
    matcher_lang: str | None = None  # 已归一化
    matcher_purpose: str | None = None
    source_trim: float = 0.0
    slot_offset: float = 0.0
    has_selector: bool = False
    raw: dict[str, Any] = field(default_factory=dict, compare=False)


@dataclass(frozen=True)
class SegmentSpec:
    id: str
    file: Path  # 已解析为绝对路径
    duration: float | None
    missing_policy: str | None  # None = 用全局策略
    picks: dict[str, PickSpec]
    raw: dict[str, Any] = field(default_factory=dict, compare=False)


@dataclass(frozen=True)
class Manifest:
    path: Path
    root: Path  # 清单所在目录, 所有相对路径基于它
    project: str
    out_dir: Path
    video_out: Path
    audio_master_dir: Path
    report_dir: Path
    work_dir: Path
    missing_track: str  # "silence" | "stop"
    allow_language_mismatch: bool
    sample_rate: int
    channels: int
    fps: int
    canvas_width: int | None
    canvas_height: int | None
    audio_codec: str
    audio_bitrate: str
    video_crf: int
    video_preset: str
    embed_chapters: bool
    tracks: list[TrackSpec]
    segments: list[SegmentSpec]

    def segment(self, seg_id: str) -> SegmentSpec:
        for s in self.segments:
            if s.id == seg_id:
                return s
        raise KeyError(seg_id)


# ---------------------------------------------------------------------------
# 加载与校验
# ---------------------------------------------------------------------------


def _require_dict(obj: Any, where: str) -> dict[str, Any]:
    if not isinstance(obj, dict):
        raise ManifestError(f"{where} 必须是 JSON 对象")
    return obj


def _opt_float(d: dict[str, Any], key: str, where: str, *, default: float | None = None,
               minimum: float = 0.0) -> float | None:
    if key not in d or d[key] is None:
        return default
    val = d[key]
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        raise ManifestError(f"{where}.{key} 必须是数字")
    fv = float(val)
    if fv < minimum:
        raise ManifestError(f"{where}.{key} 不能小于 {minimum}")
    return fv


def _opt_int(d: dict[str, Any], key: str, where: str, *, default: int,
            minimum: int = 1, maximum: int | None = None) -> int:
    if key not in d or d[key] is None:
        return default
    val = d[key]
    if isinstance(val, bool) or not isinstance(val, int):
        raise ManifestError(f"{where}.{key} 必须是整数")
    if val < minimum or (maximum is not None and val > maximum):
        rng = f"[{minimum}, {maximum}]" if maximum is not None else f">= {minimum}"
        raise ManifestError(f"{where}.{key} 超出允许范围 {rng}")
    return val


def _parse_pick(raw: Any, where: str, track_ids: set[str]) -> dict[str, PickSpec]:
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise ManifestError(f"{where} 必须是对象")
    out: dict[str, PickSpec] = {}
    for track_id, pick_raw in raw.items():
        if track_id not in track_ids:
            raise ManifestError(
                f"{where} 中的 pick 键 '{track_id}' 不在 tracks 列表中; "
                f"可选输出轨: {', '.join(sorted(track_ids))}"
            )
        p = _require_dict(pick_raw, f"{where}.{track_id}")
        ordinal = p.get("audio_stream")
        abs_idx = p.get("stream")
        m_lang = p.get("language")
        m_purpose = p.get("purpose")
        if ordinal is not None and abs_idx is not None:
            raise ManifestError(
                f"{where}.{track_id}: 'audio_stream' 与 'stream' 不能同时指定"
            )
        parsed_ord: int | None = None
        parsed_abs: int | None = None
        if ordinal is not None:
            if isinstance(ordinal, bool) or not isinstance(ordinal, int) or ordinal < 0:
                raise ManifestError(f"{where}.{track_id}.audio_stream 必须是非负整数(音频流序号)")
            parsed_ord = ordinal
        if abs_idx is not None:
            if isinstance(abs_idx, bool) or not isinstance(abs_idx, int) or abs_idx < 0:
                raise ManifestError(f"{where}.{track_id}.stream 必须是非负整数(ffprobe 绝对流索引)")
            parsed_abs = abs_idx
        parsed_mlang = normalize_language(str(m_lang)) if m_lang is not None else None
        if m_lang is not None and parsed_mlang is None:
            raise ManifestError(f"{where}.{track_id}.language='{m_lang}' 无法识别")
        parsed_mpurpose = str(m_purpose).strip() if m_purpose is not None else None
        if m_purpose is not None and not parsed_mpurpose:
            raise ManifestError(f"{where}.{track_id}.purpose 不能为空")
        if m_lang is not None and m_purpose is None:
            raise ManifestError(f"{where}.{track_id}: 显式匹配器需要同时给 language 和 purpose")
        trim = _opt_float(p, "source_trim", f"{where}.{track_id}", default=0.0) or 0.0
        offset = _opt_float(p, "slot_offset", f"{where}.{track_id}", default=0.0) or 0.0
        has_selector = any(v is not None for v in (parsed_ord, parsed_abs, parsed_mlang, parsed_mpurpose))
        out[track_id] = PickSpec(
            audio_ordinal=parsed_ord,
            abs_index=parsed_abs,
            matcher_lang=parsed_mlang,
            matcher_purpose=parsed_mpurpose,
            source_trim=trim,
            slot_offset=offset,
            has_selector=has_selector,
            raw=dict(p),
        )
    return out


def load_manifest(path: str | Path) -> Manifest:
    """读取并校验清单, 返回解析后的 :class:`Manifest`。"""
    mpath = Path(path).expanduser().resolve()
    if not mpath.is_file():
        raise ManifestError(f"清单文件不存在: {mpath}")
    try:
        data = json.loads(mpath.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise ManifestError(f"清单 JSON 解析失败(第 {exc.lineno} 行第 {exc.colno} 列): {exc.msg}") from exc
    except OSError as exc:
        raise ManifestError(f"清单读取失败: {exc}") from exc
    if not isinstance(data, dict):
        raise ManifestError("清单顶层必须是 JSON 对象")

    root = mpath.parent
    project = str(data.get("project") or mpath.stem)
    if not _ID_RE.match(project) and not re.search(r"[一-鿿]", project):
        # 项目名允许中文; 仅拦截明显的路径分隔/控制字符
        if any(ch in project for ch in '/\\\n\r\t'):
            raise ManifestError(f"project 名称非法: {project!r}")

    # ---- output 配置 ----
    out_cfg = _require_dict(data.get("output", {}), "output") if "output" in data else {}
    out_dir = (root / str(out_cfg.get("dir", "delivery_out"))).resolve()
    video_file = str(out_cfg.get("video_file", f"{project}.multitrack.mp4"))
    video_out = Path(video_file)
    if not video_out.is_absolute():
        video_out = (out_dir / video_file).resolve()
    audio_master_dir = (out_dir / str(out_cfg.get("audio_dir", "audio"))).resolve()
    report_dir = (out_dir / str(out_cfg.get("report_dir", "report"))).resolve()
    work_dir = (out_dir / str(out_cfg.get("work_dir", ".work"))).resolve()

    missing_track = str(data.get("missing_track", "stop")).strip().lower()
    if missing_track not in ("silence", "stop"):
        raise ManifestError("missing_track 只支持 'silence'(补静音) 或 'stop'(中止)")
    allow_mm = bool(data.get("allow_language_mismatch", False))

    audio_cfg = _require_dict(data.get("audio", {}), "audio") if "audio" in data else {}
    sr = _opt_int(audio_cfg, "sample_rate", "audio", default=48000, minimum=8000, maximum=192000)
    channels = _opt_int(audio_cfg, "channels", "audio", default=2, minimum=1, maximum=2)
    if audio_cfg.get("sample_fmt", "s16") not in ("s16",):
        raise ManifestError("audio.sample_fmt 目前仅支持 's16'(交付中间与主轨均为 PCM s16)")

    video_cfg = _require_dict(data.get("video", {}), "video") if "video" in data else {}
    fps = _opt_int(video_cfg, "fps", "video", default=30, minimum=1, maximum=120)
    cw = video_cfg.get("width")
    ch = video_cfg.get("height")
    canvas_w = _opt_int(video_cfg, "width", "video", default=0, minimum=0, maximum=7680) or None
    canvas_h = _opt_int(video_cfg, "height", "video", default=0, minimum=0, maximum=4320) or None
    if (canvas_w is None) != (canvas_h is None):
        raise ManifestError("video.width 与 video.height 必须同时给出(统一画布)或都省略(保持各段尺寸)")
    fit = str(video_cfg.get("fit", "contain")).lower()
    if fit not in ("contain", "cover", "stretch"):
        raise ManifestError("video.fit 只支持 contain / cover / stretch")

    audio_codec = str(out_cfg.get("audio_codec", "aac")).lower()
    if audio_codec not in ("aac", "pcm_s16le"):
        raise ManifestError("output.audio_codec 仅支持 'aac' 或 'pcm_s16le'")
    audio_bitrate = str(out_cfg.get("audio_bitrate", "192k"))
    crf = _opt_int(out_cfg, "video_crf", "output", default=20, minimum=0, maximum=51)
    preset = str(out_cfg.get("video_preset", "veryfast"))
    embed_chapters = bool(out_cfg.get("embed_chapters", True))

    # ---- tracks ----
    raw_tracks = data.get("tracks")
    if not isinstance(raw_tracks, list) or not raw_tracks:
        raise ManifestError("tracks 必须是非空数组(至少定义一条输出音轨)")
    tracks: list[TrackSpec] = []
    track_ids: set[str] = set()
    default_count = 0
    for i, t_raw in enumerate(raw_tracks):
        t = _require_dict(t_raw, f"tracks[{i}]")
        tid = str(t.get("id", "")).strip()
        if not _ID_RE.match(tid):
            raise ManifestError(f"tracks[{i}].id='{tid}' 非法; 需匹配 {_ID_RE.pattern}")
        if tid in track_ids:
            raise ManifestError(f"输出轨 id 重复: {tid}")
        track_ids.add(tid)
        lang_raw = str(t.get("language", "")).strip()
        if not lang_raw:
            raise ManifestError(f"tracks[{i}] ({tid}): language 必填(如 'zh'/'chi'/'en'/'eng')")
        lang_key = normalize_language(lang_raw)
        if lang_key is None:
            raise ManifestError(f"tracks[{i}] ({tid}): language='{lang_raw}' 无法识别为语言代码")
        purpose = str(t.get("purpose", "")).strip()
        if not purpose:
            raise ManifestError(f"tracks[{i}] ({tid}): purpose(用途) 必填, 如 narration/translation/music")
        aliases_raw = t.get("role_aliases", [])
        if aliases_raw is None:
            aliases_raw = []
        if not isinstance(aliases_raw, list) or not all(isinstance(x, str) for x in aliases_raw):
            raise ManifestError(f"tracks[{i}] ({tid}): role_aliases 必须是字符串数组")
        label = str(t.get("label", "") or tid).strip()
        title = str(t.get("title", "") or f"{tid} | {purpose} | {label}").strip()
        is_default = bool(t.get("default", False))
        if is_default:
            default_count += 1
        tracks.append(TrackSpec(
            id=tid, language_raw=lang_raw, lang_key=lang_key,
            lang_tag=language_tag_for_mux(lang_raw), label=label,
            purpose=purpose, role_aliases=[a.strip() for a in aliases_raw if a.strip()],
            title=title, default=is_default,
        ))
    if default_count == 0:
        raise ManifestError("必须在某一条 track 上设置 \"default\": true 作为交付默认轨")
    if default_count > 1:
        raise ManifestError("只能有一条 track 设置 \"default\": true(默认轨不唯一)")

    # ---- segments ----
    raw_segs = data.get("segments")
    if not isinstance(raw_segs, list) or not raw_segs:
        raise ManifestError("segments 必须是非空数组(按拼接顺序排列)")
    segments: list[SegmentSpec] = []
    seg_ids: set[str] = set()
    for i, s_raw in enumerate(raw_segs):
        s = _require_dict(s_raw, f"segments[{i}]")
        sid = str(s.get("id", "")).strip()
        if not _ID_RE.match(sid):
            raise ManifestError(f"segments[{i}].id='{sid}' 非法; 需匹配 {_ID_RE.pattern}")
        if sid in seg_ids:
            raise ManifestError(f"片段 id 重复: {sid}")
        seg_ids.add(sid)
        file_raw = s.get("file")
        if not isinstance(file_raw, str) or not file_raw.strip():
            raise ManifestError(f"segments[{i}] ({sid}): file 必填(母版视频路径, 相对清单目录)")
        seg_file = (root / file_raw).resolve() if not Path(file_raw).is_absolute() else Path(file_raw).resolve()
        if not seg_file.is_file():
            raise ManifestError(f"segments[{i}] ({sid}): 母版文件不存在: {seg_file}")
        dur = _opt_float(s, "duration", f"segments[{i}] ({sid})", default=None, minimum=0.01)
        pol = s.get("missing_track")
        if pol is not None:
            pol = str(pol).strip().lower()
            if pol not in ("silence", "stop"):
                raise ManifestError(f"segments[{i}] ({sid}).missing_track 只支持 'silence'/'stop'")
        picks = _parse_pick(s.get("picks", {}), f"segments[{i}] ({sid}).picks", track_ids)
        segments.append(SegmentSpec(
            id=sid, file=seg_file, duration=dur, missing_policy=pol, picks=picks, raw=dict(s),
        ))

    return Manifest(
        path=mpath, root=root, project=project, out_dir=out_dir, video_out=video_out,
        audio_master_dir=audio_master_dir, report_dir=report_dir, work_dir=work_dir,
        missing_track=missing_track, allow_language_mismatch=allow_mm,
        sample_rate=sr, channels=channels, fps=fps, canvas_width=canvas_w, canvas_height=canvas_h,
        audio_codec=audio_codec, audio_bitrate=audio_bitrate, video_crf=crf,
        video_preset=preset, embed_chapters=embed_chapters, tracks=tracks, segments=segments,
    )
