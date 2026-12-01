"""自检样例母版与清单的生成器(全部用本机 ffmpeg + 标准库合成)。

``create_rich_fixture`` 生成 4 个教学片段母版, 刻意制造交付现场的各种不一致:

* s1: 音频流顺序 [中文, 英文]; 英文源带 0.4s 头部偏移(标识音在 0.6s),
  清单用 ``source_trim=0.4`` 处理; 母版 default 指向中文。
* s2: 顺序 [英文(母版 default), 中文A, 中文B(备选)] —— 两条同语言同用途中文轨;
  中文B 是 44.1k 单声道且较短(1.8s < 槽位 2.4s, 测补尾静音), 清单显式选
  第 2 条音频序并加 0.15s 槽内偏移; 英文源比槽位长(2.9s), 尾部 2.55s 处有
  一个“切尾音”(1568Hz), 必须被槽位切点裁掉。
* s3: 顺序 [中文(带 0.3s 槽内偏移), 英文(**无语言标签**)], 英文必须显式选择。
* s4: 只有中文, 英文轨缺失 —— 用于 silence/stop 两种策略场景。

每个源轨的 ID 标识音频率按 (片段, 逻辑轨) 唯一, 另设备选/切尾禁用频率。
"""

from __future__ import annotations

import json
import shutil
import subprocess
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .ffmpeg_tools import FFMPEG_BIN
from .tones import render_id_track_wav

# ---- 码本频率(Hz): 彼此间隔足够大, Goertzel 易区分 ----
F_ZH = {1: 660.0, 2: 740.0, 3: 784.0, 4: 880.0}
F_EN = {1: 990.0, 2: 1046.5, 3: 1174.7}
F_ZH_DECOY_S2 = 830.6     # s2 第二条中文(显式选中的备选)
F_TAIL_S2_EN = 1568.0     # s2 英文尾部应被裁掉的音

F_ORDER_ZH = [523.25, 587.33, 659.25]
F_ORDER_EN = [1046.5, 1174.7, 1318.5]

ALL_CODEBOOK = sorted(set(
    list(F_ZH.values()) + list(F_EN.values()) + [F_ZH_DECOY_S2, F_TAIL_S2_EN]
    + F_ORDER_ZH + F_ORDER_EN
))


@dataclass
class ToneDef:
    start: float
    dur: float
    freq: float
    code: str = ""


@dataclass
class SrcTrackDef:
    key: str
    sr: int
    channels: int
    duration: float
    tones: list[ToneDef]
    lang: str | None            # 写入母版的语言标签; None = 无标签
    title: str | None
    default_source: bool        # 母版 disposition.default
    target: str | None = None   # happy 清单中喂给哪条输出轨
    pick: dict[str, Any] | None = None
    marker_index: int = 0

    def marker_local_chunk_time(self) -> float:
        """该轨被选中后, ID 标识音在规范化槽位内的期望起播秒。"""
        t = self.tones[self.marker_index]
        trim = float((self.pick or {}).get("source_trim", 0.0))
        offset = float((self.pick or {}).get("slot_offset", 0.0))
        return max(0.0, t.start - trim) + offset


@dataclass
class SegDef:
    id: str
    duration: float
    video_fps: int
    size: tuple[int, int]
    tracks: list[SrcTrackDef] = field(default_factory=list)


def rich_segments() -> list[SegDef]:
    return [
        SegDef(
            id="s1", duration=3.0, video_fps=25, size=(640, 360),
            tracks=[
                SrcTrackDef(
                    key="zh", sr=48000, channels=2, duration=3.0,
                    tones=[ToneDef(0.25, 0.30, F_ZH[1], "s1/zh")],
                    lang="chi", title="中文讲解 第1段", default_source=True,
                    target="zh", pick={}),
                SrcTrackDef(
                    key="en", sr=44100, channels=1, duration=3.0,
                    tones=[ToneDef(0.60, 0.30, F_EN[1], "s1/en")],
                    lang="eng", title="English narration seg1", default_source=False,
                    target="en", pick={"source_trim": 0.4}),
            ],
        ),
        SegDef(
            id="s2", duration=2.4, video_fps=25, size=(640, 360),
            tracks=[
                SrcTrackDef(
                    key="en", sr=48000, channels=2, duration=2.9,
                    tones=[
                        ToneDef(0.20, 0.30, F_EN[2], "s2/en"),
                        ToneDef(2.55, 0.25, F_TAIL_S2_EN, "s2/en-tail"),
                    ],
                    lang="eng", title="English narration seg2", default_source=True,
                    target="en", pick={}),
                SrcTrackDef(
                    key="zhcanon", sr=48000, channels=2, duration=2.4,
                    tones=[ToneDef(0.20, 0.30, F_ZH[2], "s2/zh-canon")],
                    lang="chi", title="中文讲解 第2段A", default_source=False,
                    target=None),
                SrcTrackDef(
                    key="zhdecoy", sr=44100, channels=1, duration=1.8,
                    tones=[ToneDef(1.40, 0.30, F_ZH_DECOY_S2, "s2/zh-decoy")],
                    lang="chi", title="中文讲解 第2段B(备选轨)", default_source=False,
                    target="zh",
                    pick={"audio_stream": 2, "slot_offset": 0.15}),
            ],
        ),
        SegDef(
            id="s3", duration=3.2, video_fps=25, size=(640, 360),
            tracks=[
                SrcTrackDef(
                    key="zh", sr=48000, channels=2, duration=3.2,
                    tones=[ToneDef(0.20, 0.30, F_ZH[3], "s3/zh")],
                    lang="chi", title="中文讲解 第3段", default_source=True,
                    target="zh", pick={"slot_offset": 0.3}),
                SrcTrackDef(
                    key="enuntag", sr=32000, channels=1, duration=3.2,
                    tones=[ToneDef(0.20, 0.30, F_EN[3], "s3/en-untagged")],
                    lang=None, title=None, default_source=False,
                    target="en", pick={"audio_stream": 1}),
            ],
        ),
        SegDef(
            id="s4", duration=2.0, video_fps=25, size=(640, 360),
            tracks=[
                SrcTrackDef(
                    key="zh", sr=48000, channels=2, duration=2.0,
                    tones=[ToneDef(0.20, 0.30, F_ZH[4], "s4/zh")],
                    lang="chi", title="中文讲解 第4段", default_source=True,
                    target="zh", pick={}),
            ],
        ),
    ]


def _mux_master(out: Path, seg: SegDef, wav_paths: list[Path]) -> None:
    """把视频 lavfi 与若干 WAV 按给定顺序封装成多音轨母版 MP4。"""
    w, h = seg.size
    cmd = [
        FFMPEG_BIN, "-y", "-v", "error",
        "-f", "lavfi", "-i",
        f"testsrc2=duration={seg.duration}:size={w}x{h}:rate={seg.video_fps}",
    ]
    for wp in wav_paths:
        cmd += ["-i", str(wp)]
    cmd += ["-map", "0:v:0"]
    for ordn in range(len(wav_paths)):
        cmd += ["-map", f"{1 + ordn}:a:0"]
    cmd += ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "veryfast", "-crf", "23"]
    cmd += ["-c:a", "aac", "-b:a", "128k"]
    for ordn, t in enumerate(seg.tracks):
        if t.lang:
            cmd += ["-metadata:s:a:%d" % ordn, f"language={t.lang}"]
        if t.title:
            cmd += ["-metadata:s:a:%d" % ordn, f"title={t.title}"]
        cmd += ["-disposition:a:%d" % ordn, "default" if t.default_source else "0"]
    cmd += [str(out)]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=600, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"生成母版失败 {out}:\n{proc.stderr[-2000:]}")


@dataclass
class RichFixture:
    root: Path
    segs: list[SegDef]
    # (track_id, seg_id) -> 实际被显式清单选中的源轨定义
    selection: dict[tuple[str, str], SrcTrackDef] = field(default_factory=dict)

    def master_path(self, seg: SegDef) -> Path:
        return self.root / "masters" / f"{seg.id}.mp4"

    def expected_events(self, cuts_by_seg: dict[str, dict[str, float]]):
        """根据 markers 的实际切点生成期望标识音事件。

        cuts_by_seg: seg_id -> {"start_sec": float, ...}
        返回 {track_id: [ToneEvent-like dict]} 与禁用码列表。
        """
        from .tones import ToneEvent
        events: dict[str, list[ToneEvent]] = {"zh": [], "en": []}
        for (tid, sid), src in self.selection.items():
            cut = cuts_by_seg[sid]
            tone = src.tones[src.marker_index]
            local = src.marker_local_chunk_time()
            events[tid].append(ToneEvent(
                id=f"{sid}/{tid}:{src.key}",
                freq=tone.freq,
                expected=cut["start_sec"] + local,
            ))
        for tid in events:
            events[tid].sort(key=lambda e: e.expected)
        forbidden: list[dict[str, Any]] = []
        # s2 未被选中的中文 A 轨频率不应出现在 zh 输出
        s2 = next(s for s in self.segs if s.id == "s2")
        canon = s2.tracks[1]
        forbidden.append({
            "freq": canon.tones[0].freq, "seg": "s2", "track": "zh",
            "window": (cuts_by_seg["s2"]["start_sec"], cuts_by_seg["s2"]["end_sec"]),
            "why": "s2 中文A(未选的同语言轨)不得混入 zh 输出",
        })
        # s2 英文尾部切尾音不应残留
        en_s2 = s2.tracks[0]
        tail = en_s2.tones[1]
        forbidden.append({
            "freq": tail.freq, "seg": "s2", "track": "en",
            "window": (cuts_by_seg["s2"]["start_sec"], cuts_by_seg["s2"]["end_sec"] + 0.5),
            "why": "s2 英文源超出槽位的尾部音必须被切点裁掉",
        })
        return events, forbidden


def create_rich_fixture(root: str | Path) -> RichFixture:
    """生成完整富场景夹具(母版 + 源 WAV), 不写清单。"""
    root = Path(root)
    (root / "masters").mkdir(parents=True, exist_ok=True)
    src_dir = root / "_srcwav"
    src_dir.mkdir(parents=True, exist_ok=True)
    segs = rich_segments()
    for seg in segs:
        wav_paths: list[Path] = []
        for t in seg.tracks:
            wp = src_dir / f"{seg.id}__{t.key}.wav"
            render_id_track_wav(
                wp, [(tn.start, tn.dur, tn.freq) for tn in t.tones],
                sample_rate=t.sr, channels=t.channels, duration=t.duration)
            wav_paths.append(wp)
        _mux_master(root / "masters" / f"{seg.id}.mp4", seg, wav_paths)
    fx = RichFixture(root=root, segs=segs)
    # 显式清单下的选择映射
    for seg in segs:
        for t in seg.tracks:
            if t.target is not None and t.pick is not None:
                fx.selection[(t.target, seg.id)] = t
    return fx


def rich_tracks_spec() -> list[dict[str, Any]]:
    return [
        {
            "id": "zh",
            "language": "chi",
            "label": "中文讲解",
            "purpose": "narration",
            "role_aliases": ["讲解", "解说", "旁白", "中文"],
            "title": "zh | narration | 中文讲解",
            "default": True,
        },
        {
            "id": "en",
            "language": "eng",
            "label": "English narration",
            "purpose": "narration",
            "role_aliases": ["narration", "commentary", "voiceover", "english"],
            "title": "en | narration | English narration",
            "default": False,
        },
    ]


def rich_manifest_dict(fx: RichFixture, *, policy: str = "silence",
                        picks_mode: str = "explicit",
                        project: str = "rich-fixture",
                        out_dir: str = "delivery_out") -> dict[str, Any]:
    """构造富场景清单。

    picks_mode:
      explicit      —— 按设计显式选择歧义/无标签轨(可成功构建);
      auto_blocked  —— 去掉所有选择器, 保留纯偏移; 触发歧义+无标签阻断;
      crosslang     —— explicit 基础上让 s4 的 en 显式选唯一中文流(语言冲突)。
    """
    seg_entries: list[dict[str, Any]] = []
    for seg in fx.segs:
        picks: dict[str, Any] = {}
        for t in seg.tracks:
            if t.target is None or t.pick is None:
                continue
            pick = dict(t.pick)
            has_selector = any(k in pick for k in ("audio_stream", "stream", "language"))
            if picks_mode == "auto_blocked":
                if has_selector:
                    continue  # 关键: 不给歧义/无标签轨显式选择
                # 纯偏移 pick 保留
            picks[t.target] = pick
        entry: dict[str, Any] = {
            "id": seg.id,
            "file": f"masters/{seg.id}.mp4",
            "duration": seg.duration,
            "picks": picks,
        }
        seg_entries.append(entry)
    if picks_mode == "crosslang":
        s4 = next(e for e in seg_entries if e["id"] == "s4")
        s4["picks"]["en"] = {"audio_stream": 0}  # s4 唯一音频是中文
    return {
        "schema": "audio-delivery-manifest/1",
        "project": project,
        "missing_track": policy,
        "output": {"dir": out_dir, "embed_chapters": True,
                   "audio_codec": "aac", "audio_bitrate": "128k"},
        "audio": {"sample_rate": 48000, "channels": 2},
        "video": {"fps": 30},
        "tracks": rich_tracks_spec(),
        "segments": seg_entries,
    }


def write_manifest(path: str | Path, data: dict[str, Any]) -> Path:
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    return p


# ---------------------------------------------------------------------------
# 顺序不变性夹具: 同样的中英两轨, 不同片段流顺序互换, 纯自动按标签归并
# ---------------------------------------------------------------------------


@dataclass
class OrderProject:
    root: Path
    manifest: Path
    variant: str
    seg_ids: list[str]
    zh_freqs: list[float]
    en_freqs: list[float]


def _order_segments(variant: str) -> list[SegDef]:
    durs = [1.2, 1.6, 1.0]
    ids = ["o0", "o1", "o2"]
    segs: list[SegDef] = []
    for i, sid in enumerate(ids):
        zh = SrcTrackDef(
            key="zh", sr=48000, channels=2, duration=durs[i],
            tones=[ToneDef(0.25, 0.25, F_ORDER_ZH[i], f"{sid}/zh")],
            lang="chi", title=f"中文讲解 {sid}", default_source=True)
        en = SrcTrackDef(
            key="en", sr=48000, channels=2, duration=durs[i],
            tones=[ToneDef(0.25, 0.25, F_ORDER_EN[i], f"{sid}/en")],
            lang="eng", title=f"English narration {sid}", default_source=False)
        if variant == "mixed":
            order = [zh, en] if i in (0, 2) else [en, zh]
        elif variant == "swapped":
            order = [en, zh] if i in (0, 2) else [zh, en]
        else:
            raise ValueError(variant)
        # 让“母版默认”始终挂在中文轨上(即使它不在 audio_stream 0)
        for t in order:
            t.default_source = (t.key == "zh")
        segs.append(SegDef(id=sid, duration=durs[i], video_fps=25,
                           size=(320, 240), tracks=order))
    return segs


def create_order_project(base: str | Path, variant: str) -> OrderProject:
    root = Path(base) / f"order_{variant}"
    (root / "masters").mkdir(parents=True, exist_ok=True)
    src_dir = root / "_srcwav"
    src_dir.mkdir(parents=True, exist_ok=True)
    segs = _order_segments(variant)
    for seg in segs:
        wavs = []
        for t in seg.tracks:
            wp = src_dir / f"{seg.id}__{t.key}.wav"
            render_id_track_wav(wp, [(tn.start, tn.dur, tn.freq) for tn in t.tones],
                                sample_rate=t.sr, channels=t.channels, duration=t.duration)
            wavs.append(wp)
        _mux_master(root / "masters" / f"{seg.id}.mp4", seg, wavs)
    manifest = {
        "schema": "audio-delivery-manifest/1",
        "project": f"order-{variant}",
        "missing_track": "silence",
        "output": {"dir": "delivery_out"},
        "audio": {"sample_rate": 48000, "channels": 2},
        "video": {"fps": 30},
        "tracks": rich_tracks_spec(),
        "segments": [
            {"id": s.id, "file": f"masters/{s.id}.mp4", "duration": s.duration, "picks": {}}
            for s in segs
        ],
    }
    mpath = write_manifest(root / "manifest.json", manifest)
    return OrderProject(root=root, manifest=mpath, variant=variant,
                        seg_ids=[s.id for s in segs],
                        zh_freqs=list(F_ORDER_ZH), en_freqs=list(F_ORDER_EN))


def create_demo_project(base: str | Path) -> Path:
    """``make-fixtures`` CLI 用: 生成可直接 build 的演示项目(含三份清单)。"""
    base = Path(base)
    fx = create_rich_fixture(base)
    write_manifest(base / "manifest.json",
                   rich_manifest_dict(fx, policy="silence", picks_mode="explicit",
                                      project="demo-rich", out_dir="delivery_out"))
    write_manifest(base / "manifest.stop.json",
                   rich_manifest_dict(fx, policy="stop", picks_mode="explicit",
                                      project="demo-stop", out_dir="delivery_stop"))
    write_manifest(base / "manifest.blocked.json",
                   rich_manifest_dict(fx, policy="silence", picks_mode="auto_blocked",
                                      project="demo-blocked", out_dir="delivery_blocked"))
    create_order_project(base, "mixed")
    create_order_project(base, "swapped")
    return base


def ffmpeg_available() -> bool:
    return bool(shutil.which(FFMPEG_BIN) or Path(FFMPEG_BIN).exists())
