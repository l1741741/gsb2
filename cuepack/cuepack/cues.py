"""提示音规格解析、定点脉冲合成与混音。

提示音有三种来源：

1. 内置预置（``beep`` / ``high`` / ``low`` / ``double`` / ``chime``）；
2. 显式合成规格 ``tone:<频率Hz>[:<时长秒>[:<增益0-1>]]``；
3. 自定义音频文件（``.wav/.m4a/.mp3/...``，相对表格目录解析，经 ffmpeg 解码）。

合成的脉冲按样本网格定点放置，带极短淡入淡出避免咔哒声；
混音在 int16 轨道上做饱和相加，保证成品是标准 16-bit PCM WAV。
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional

from . import audio as audio_mod
from .config import CueDefaults
from .errors import ItemBuildError
from .timeutil import to_samples

CUE_FILE_SUFFIXES = {".wav", ".wave", ".m4a", ".mp3", ".aac", ".flac", ".ogg", ".aif", ".aiff"}


@dataclass
class CueAtom:
    offset_sec: float
    freq: float
    dur_sec: float
    gain: float = 0.85
    fade_sec: float = 0.006


@dataclass
class TonePattern:
    atoms: list[CueAtom] = field(default_factory=list)
    detect_freq: float = 880.0

    @property
    def total_sec(self) -> float:
        return max((a.offset_sec + a.dur_sec for a in self.atoms), default=0.0)

    def span_samples(self, sample_rate: int) -> int:
        return max(
            (to_samples(a.offset_sec + a.dur_sec, sample_rate) for a in self.atoms),
            default=0,
        )


@dataclass
class CueSound:
    kind: str  # "tone" | "file"
    raw: str
    pattern: Optional[TonePattern] = None
    path: Optional[Path] = None


def _preset_pattern(name: str, defaults: CueDefaults) -> TonePattern:
    g = defaults.gain
    fade = defaults.fade_ms / 1000.0
    table = {
        "beep": [CueAtom(0.0, defaults.freq, defaults.duration, g, fade)],
        "ping": [CueAtom(0.0, 1320.0, 0.15, g, fade)],
        "high": [CueAtom(0.0, 1320.0, 0.15, g, fade)],
        "ding": [CueAtom(0.0, 1568.0, 0.22, g, fade)],
        "low": [CueAtom(0.0, 440.0, 0.25, g, fade)],
        "buzz": [CueAtom(0.0, 220.0, 0.30, g, fade)],
        # 两声短脉冲：用于测试/演示「一条轨上多个提示点」
        "double": [
            CueAtom(0.0, 990.0, 0.12, g, fade),
            CueAtom(0.18, 990.0, 0.12, g, fade),
        ],
        "chime": [
            CueAtom(0.0, 1046.5, 0.18, g, fade),
            CueAtom(0.10, 1568.0, 0.30, g * 0.9, fade),
        ],
    }
    key = name.strip().lower()
    if key not in table:
        known = ", ".join(sorted(table))
        raise ValueError(f"未知提示音预置 {name!r}；可选: {known}；或使用 tone:频率:时长")
    atoms = table[key]
    return TonePattern(atoms=atoms, detect_freq=atoms[0].freq)


def parse_cue_spec(spec: str, table_dir: Path, defaults: CueDefaults) -> CueSound:
    """把表格里的提示音字符串解析成 :class:`CueSound`。

    文件路径优先按「相对表格目录」解析；若字符串本身是已存在的文件
    或带音频后缀，也按文件处理。
    """
    text = (spec or "").strip()
    if not text or text.lower() in ("none", "null", "无", "空"):
        raise ValueError("提示音规格为空")

    low = text.lower()
    if low.startswith("tone:") or low.startswith("sine:"):
        parts = text.split(":")
        if len(parts) < 2 or not parts[1].strip():
            raise ValueError(f"tone 规格缺少频率: {spec!r}（示例 tone:1000:0.2）")
        try:
            freq = float(parts[1])
            dur = float(parts[2]) if len(parts) >= 3 and parts[2].strip() else defaults.duration
            gain = float(parts[3]) if len(parts) >= 4 and parts[3].strip() else defaults.gain
        except ValueError as exc:
            raise ValueError(f"tone 规格数值非法: {spec!r}") from exc
        if freq <= 0 or dur <= 0 or not (0 < gain <= 1.5):
            raise ValueError(f"tone 规格参数越界: {spec!r}（freq>0, dur>0, 0<gain<=1.5）")
        pattern = TonePattern(
            atoms=[CueAtom(0.0, freq, dur, min(gain, 1.0), defaults.fade_ms / 1000.0)],
            detect_freq=freq,
        )
        return CueSound(kind="tone", raw=text, pattern=pattern)

    # 文件型提示音
    candidate = Path(text)
    if not candidate.is_absolute():
        rel = table_dir / text
        if rel.exists():
            candidate = rel
        else:
            candidate = Path.cwd() / text
    if candidate.exists() and candidate.is_file():
        return CueSound(kind="file", raw=text, path=candidate.resolve())
    if candidate.suffix.lower() in CUE_FILE_SUFFIXES:
        raise ValueError(f"提示音文件不存在: {candidate}")

    # 否则当作预置名
    pattern = _preset_pattern(text, defaults)
    return CueSound(kind="tone", raw=text, pattern=pattern)


def render_pattern_mono(pattern: TonePattern, sample_rate: int) -> list[float]:
    """把脉冲模式渲染成单声道 float 样本（满刻度 ≈ 1.0），按样本定点。"""
    span = pattern.span_samples(sample_rate)
    buf = [0.0] * span
    fade_samples = max(1, to_samples(0.006, sample_rate))
    for atom in pattern.atoms:
        start = to_samples(atom.offset_sec, sample_rate)
        n = to_samples(atom.dur_sec, sample_rate)
        fade_n = min(fade_samples, n // 2) if atom.fade_sec > 0 else 0
        fade_n = min(fade_n, to_samples(atom.fade_sec, sample_rate), n // 2)
        for i in range(n):
            idx = start + i
            if idx >= span:
                break
            env = 1.0
            if fade_n > 0:
                if i < fade_n:
                    env = math.sin(0.5 * math.pi * i / fade_n)  # 线性起点的余弦淡入
                elif i >= n - fade_n:
                    env = math.sin(0.5 * math.pi * (n - i) / fade_n)  # 淡出
            phase = 2.0 * math.pi * atom.freq * i / sample_rate
            buf[idx] += atom.gain * env * math.sin(phase)
    return buf


def _saturate16(value: float) -> int:
    v = int(round(value))
    if v > 32767:
        return 32767
    if v < -32768:
        return -32768
    return v


@dataclass
class CuePayload:
    """一条提示音渲染后的可混合载荷。

    ``is_mono_float=True`` 时 ``data`` 是单声道 float（满刻度 1.0），
    混音时复制到所有输出声道；否则 ``data`` 是与输出同声道数的交错 s16。
    """

    span_frames: int
    detect_freq: float
    is_mono_float: bool
    data: object


def prepare_payload(
    sound: CueSound,
    sample_rate: int,
    channels: int,
    ffmpeg_bin: str,
) -> CuePayload:
    """把提示音规格渲染/解码成统一的混合载荷（不触碰成品轨）。"""
    if sound.kind == "tone":
        assert sound.pattern is not None
        mono = render_pattern_mono(sound.pattern, sample_rate)
        return CuePayload(
            span_frames=len(mono),
            detect_freq=sound.pattern.detect_freq,
            is_mono_float=True,
            data=mono,
        )
    assert sound.path is not None
    cue = audio_mod.decode_audio_raw(sound.path, sample_rate, channels, ffmpeg_bin)
    cue_frames = len(cue) // channels
    detect_freq = audio_mod.estimate_dominant_freq(cue, channels, sample_rate)
    return CuePayload(
        span_frames=cue_frames,
        detect_freq=detect_freq,
        is_mono_float=False,
        data=cue,
    )


def mix_payload(
    track: "array",  # noqa: F821 - array('h') 交错 s16
    channels: int,
    local_frame: int,
    payload: CuePayload,
) -> None:
    """把已渲染的提示音载荷饱和相加进成品轨 ``local_frame`` 处。"""
    base = local_frame * channels
    if payload.is_mono_float:
        mono = payload.data
        for f, value in enumerate(mono):
            idx = base + f * channels
            if idx + channels > len(track):
                break
            add = float(value) * 32767.0
            for c in range(channels):
                pos = idx + c
                track[pos] = _saturate16(int(track[pos]) + add)
        return

    cue = payload.data
    cue_frames = payload.span_frames
    for f in range(cue_frames):
        out_idx = base + f * channels
        if out_idx + channels > len(track):
            break
        for c in range(channels):
            pos = out_idx + c
            cue_idx = f * channels + c
            track[pos] = _saturate16(int(track[pos]) + int(cue[cue_idx]))


def mix_cue_into(
    track: "array",  # noqa: F821 - array('h') 交错 s16
    channels: int,
    sample_rate: int,
    local_frame: int,
    sound: CueSound,
    ffmpeg_bin: str,
) -> tuple[int, float]:
    """便捷封装：解析渲染并混合一条提示音，返回 ``(跨度帧数, 检测主频)``。"""
    payload = prepare_payload(sound, sample_rate, channels, ffmpeg_bin)
    mix_payload(track, channels, local_frame, payload)
    return payload.span_frames, payload.detect_freq


def check_cue_conflicts(
    placements: list[tuple[str, int, int]], policy: str
) -> None:
    """检查同一轨内多条提示音的时间区间是否重叠。

    ``placements`` 为 ``(cue_id, start_frame, span_frames)``。
    策略为 ``error`` 时抛 :class:`ItemBuildError`；``mix`` 时允许重叠
    （混音本身按饱和相加处理）。
    """
    if policy != "error":
        return
    ordered = sorted(placements, key=lambda p: p[1])
    for (id_a, s_a, n_a), (id_b, s_b, n_b) in zip(ordered, ordered[1:]):
        end_a = s_a + n_a
        if s_b < end_a:
            raise ItemBuildError(
                id_b,
                f"提示音时间冲突: {id_a} 结束于样本 {end_a}（{end_a / 48000:.3f}s），"
                f"而 {id_b} 始于样本 {s_b}（{s_b / 48000:.3f}s）；"
                f"请拉开提示位置、缩短提示音，或把 cue_overlap 设为 mix",
                code="cue-overlap",
            )
