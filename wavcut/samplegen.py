"""小型确定性 WAV 样本生成器（测试与仓库示例样本共用）。

每个样本都刻意包含验证所需的要素：

- 不同位深 / 声道：16-bit 单声道、16-bit 立体声、24-bit 单声道、24-bit 立体声；
- 首帧与尾帧附近的 cue 标记及 ``LIST/adtl/labl`` 名称（含中文）；
- ``LIST/INFO`` 非音频信息块（INAM/IART/ICMT）和一个自定义 ``note `` 块，
  且分别位于 data 前后，用来检验块扫描与定位；
- 波形含明显负值（正弦 + cue 锚点采样），24-bit 走真实有符号 3 字节编码。

生成过程无随机数、无时间戳，重复生成得到逐字节相同的文件。
"""

from __future__ import annotations

import math
import struct
from dataclasses import dataclass, field
from pathlib import Path

from .riff import build_cue_payload, chunk_bytes

__all__ = [
    "FixtureSpec",
    "build_fixture_wav",
    "write_fixture",
    "standard_fixture_specs",
    "generate_standard_fixtures",
]


@dataclass(frozen=True)
class FixtureSpec:
    filename: str
    channels: int
    sample_rate: int
    bits_per_sample: int
    frames: int
    #: (cue_id, 源文件采样帧, 名称)
    cues: tuple[tuple[int, int, str], ...]
    info: dict[str, str] = field(default_factory=dict)
    #: (块 ID, 载荷)；放在 data 之后
    custom_chunk: tuple[bytes, bytes] | None = None


def _frame_value(spec: FixtureSpec, frame: int, channel: int) -> float:
    """返回 [-1, 1] 的确定性波形幅值；cue 帧上放置可识别的锚点值。"""
    for cue_id, cue_frame, _name in spec.cues:
        if frame == cue_frame:
            # 不同 cue 用不同的确定性锚点，且包含负值。
            anchors = {1: -0.90, 2: 0.80, 3: -0.375, 4: 0.625}
            value = anchors.get(cue_id, 0.5)
            # 立体声各声道锚点符号相反，便于核对声道顺序。
            return value if channel == 0 else -value
    t = frame / spec.sample_rate
    value = 0.42 * math.sin(2.0 * math.pi * 220.0 * t)
    value += 0.22 * math.sin(
        2.0 * math.pi * (330.0 + 110.0 * channel) * t + 0.7 * channel
    )
    # 逐帧、逐声道不同的小幅项，保证任意帧字节可区分、声道顺序可验证。
    value += 0.12 * (((frame * 31 + channel * 17) % 97) / 97.0 - 0.5)
    return max(-1.0, min(1.0, value))


def _encode_sample(value: float, bits: int) -> bytes:
    if bits == 16:
        q = int(round(value * 32767.0))
        q = max(-32768, min(32767, q))
        return struct.pack("<h", q)
    if bits == 24:
        q = int(round(value * 8388607.0))
        q = max(-8388608, min(8388607, q))
        return int(q).to_bytes(3, byteorder="little", signed=True)
    raise ValueError(f"不支持的位深: {bits}")


def build_fixture_wav(spec: FixtureSpec) -> bytes:
    """按规格在内存中构造完整 WAV 字节（样本很小，仅用于测试夹具）。"""
    block_align = spec.channels * spec.bits_per_sample // 8
    byte_rate = spec.sample_rate * block_align
    fmt_payload = struct.pack(
        "<HHIIHH",
        1,  # PCM
        spec.channels,
        spec.sample_rate,
        byte_rate,
        block_align,
        spec.bits_per_sample,
    )

    chunks: list[bytes] = [chunk_bytes(b"fmt ", fmt_payload)]

    if spec.info:
        info_body = b"INFO" + b"".join(
            chunk_bytes(tag.encode("ascii"), text.encode("utf-8") + b"\x00")
            for tag, text in spec.info.items()
        )
        chunks.append(chunk_bytes(b"LIST", info_body))

    if spec.cues:
        cue_payload = build_cue_payload(
            [(cue_id, frame) for cue_id, frame, _name in spec.cues]
        )
        chunks.append(chunk_bytes(b"cue ", cue_payload))
        labl_payload = b"".join(
            chunk_bytes(
                b"labl",
                struct.pack("<I", cue_id) + name.encode("utf-8") + b"\x00",
            )
            for cue_id, _frame, name in spec.cues
        )
        chunks.append(chunk_bytes(b"LIST", b"adtl" + labl_payload))

    audio = bytearray()
    for frame in range(spec.frames):
        for channel in range(spec.channels):
            audio.extend(_encode_sample(_frame_value(spec, frame, channel), spec.bits_per_sample))
    chunks.append(chunk_bytes(b"data", bytes(audio)))

    if spec.custom_chunk is not None:
        chunk_id, payload = spec.custom_chunk
        chunks.append(chunk_bytes(chunk_id, payload))

    riff_body = b"WAVE" + b"".join(chunks)
    return b"RIFF" + struct.pack("<I", len(riff_body)) + riff_body


def write_fixture(spec: FixtureSpec, dest_dir: str | Path) -> Path:
    dest_dir = Path(dest_dir)
    dest_dir.mkdir(parents=True, exist_ok=True)
    path = dest_dir / spec.filename
    path.write_bytes(build_fixture_wav(spec))
    return path


def standard_fixture_specs() -> list[FixtureSpec]:
    """仓库 ``samples/`` 下的四组标准样本（体积都在几十 KB 内）。"""
    common_info = {
        "INAM": "wavcut 批量取样基线样本",
        "IART": "wavcut sample generator",
        "ICMT": "含 cue/labl 标记、LIST/INFO 信息块、自定义 note 块与负值采样",
    }
    custom = (b"note", b"wavcut-fixture-custom-chunk\x00")

    return [
        FixtureSpec(
            filename="field_16mono_8k.wav",
            channels=1,
            sample_rate=8000,
            bits_per_sample=16,
            frames=4000,
            cues=(
                (1, 0, "开头标记 HEAD"),
                (2, 1999, "中点标记 MID"),
                (3, 3999, "结尾标记 TAIL"),
            ),
            info=dict(common_info),
            custom_chunk=custom,
        ),
        FixtureSpec(
            filename="field_16stereo_8k.wav",
            channels=2,
            sample_rate=8000,
            bits_per_sample=16,
            frames=3200,
            cues=(
                (1, 0, "首声道起点 L-START"),
                (2, 1600, "立体声中点 STEREO-MID"),
                (3, 3199, "末采样 TAIL-END"),
            ),
            info=dict(common_info),
            custom_chunk=custom,
        ),
        FixtureSpec(
            filename="field_24mono_16k.wav",
            channels=1,
            sample_rate=16000,
            bits_per_sample=24,
            frames=2400,
            cues=(
                (1, 0, "24bit 开头 CUE-START"),
                (2, 1200, "24bit 中点 CUE-MID"),
                (3, 2399, "24bit 结尾 CUE-END"),
            ),
            info=dict(common_info),
            custom_chunk=custom,
        ),
        FixtureSpec(
            filename="field_24stereo_16k.wav",
            channels=2,
            sample_rate=16000,
            bits_per_sample=24,
            frames=2000,
            cues=(
                (1, 0, "24bit 立体声首 CUE-L0"),
                (2, 1000, "24bit 立体声中 CUE-MID24"),
                (3, 1999, "24bit 立体声尾 CUE-LAST"),
            ),
            info=dict(common_info),
            custom_chunk=custom,
        ),
    ]


def generate_standard_fixtures(dest_dir: str | Path) -> list[Path]:
    """生成全部标准样本，返回写出的路径列表。"""
    return [write_fixture(spec, dest_dir) for spec in standard_fixture_specs()]
