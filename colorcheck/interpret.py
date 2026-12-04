"""色彩解释的裁决：两层标记比对、sidecar 标记文件、人工覆盖。

优先级（高 -> 低）:
1. 命令行 --matrix / --range 人工覆盖；
2. sidecar 标记文件中针对该帧号的覆盖；
3. sidecar 全局 interpretation；
4. 容器/码流两层标记（要求两层都在且一致才算“已确认”）。

标记缺失或两层冲突、且没有 sidecar/CLI 给出明确选择时，绝不把
任何默认猜测标成 confirmed——状态记为 intervention_required。
四格对照预览照常产出，但报告里 canonical 解释为空。
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass, field

from .color import MATRIX_BT601, MATRIX_BT709, RANGE_FULL, RANGE_LIMITED
from .ffmpeg_io import ColorTags, VideoInfo

VALID_MATRICES = {MATRIX_BT601, MATRIX_BT709}
VALID_RANGES = {RANGE_LIMITED, RANGE_FULL}

STATUS_CONFIRMED = "confirmed"
STATUS_OVERRIDE = "override"
STATUS_SIDECAR = "sidecar"
STATUS_INTERVENTION = "intervention_required"


@dataclass
class FieldResolution:
    field: str
    value: str | None
    source: str                       # cli/sidecar:frame/sidecar:global/tag/...
    status: str
    detail: str = ""


@dataclass
class Interpretation:
    matrix: FieldResolution
    sample_range: FieldResolution
    canonical: dict | None            # 仅当两字段都有明确值时非 None
    status: str
    issues: list[str] = field(default_factory=list)
    sidecar_used: str | None = None


def _compare_layers(field_name: str, stream_tags: ColorTags,
                    frame_tags: ColorTags) -> FieldResolution:
    s_val = getattr(stream_tags, field_name)
    f_val = getattr(frame_tags, field_name)
    s_raw = getattr(stream_tags,
                    "matrix_raw" if field_name == "matrix" else "range_raw")
    f_raw = getattr(frame_tags,
                    "matrix_raw" if field_name == "matrix" else "range_raw")

    if s_val is None and f_val is None:
        return FieldResolution(
            field_name, None, "tag:none", STATUS_INTERVENTION,
            f"流级与帧级均未声明（stream={s_raw!r}, frame={f_raw!r}）",
        )
    if s_val is not None and f_val is not None:
        if s_val == f_val:
            return FieldResolution(
                field_name, s_val, "tag:stream+frame", STATUS_CONFIRMED,
                f"两层标记一致（{s_raw}）",
            )
        return FieldResolution(
            field_name, None, "tag:conflict", STATUS_INTERVENTION,
            f"两层标记冲突：stream={s_raw!r}({s_val}) vs "
            f"frame={f_raw!r}({f_val})",
        )
    # 只有一层有
    layer = "stream" if s_val is not None else "frame"
    val = s_val if s_val is not None else f_val
    raw = s_raw if s_val is not None else f_raw
    return FieldResolution(
        field_name, val, f"tag:{layer}", STATUS_INTERVENTION,
        f"仅 {layer} 层声明 {raw!r}，另一层缺失，不能视为已确认",
    )


def load_sidecar(video_path: str, sidecar_path: str | None,
                 frame_index: int) -> tuple[dict | None, str | None]:
    """加载 sidecar。显式路径优先；否则尝试同目录 <视频名>.colorcheck.json。"""
    candidates = []
    if sidecar_path:
        candidates.append(sidecar_path)
    else:
        candidates.append(video_path + ".colorcheck.json")
    for cand in candidates:
        if cand and os.path.isfile(cand):
            with open(cand, "r", encoding="utf-8") as fh:
                data = json.load(fh)
            if not isinstance(data, dict):
                raise ValueError(f"sidecar {cand} 顶层必须是 JSON 对象")
            return data, cand
    return None, None


def _validate(value: str, allowed: set[str], field_name: str,
              source: str) -> str:
    if value not in allowed:
        raise ValueError(
            f"{source} 给出的 {field_name}={value!r} 无效，"
            f"允许值：{sorted(allowed)}"
        )
    return value


def resolve_interpretation(
    info: VideoInfo,
    cli_matrix: str | None,
    cli_range: str | None,
    sidecar: dict | None,
    sidecar_path: str | None,
) -> Interpretation:
    issues: list[str] = []

    tag_matrix = _compare_layers("matrix", info.stream_tags, info.frame_tags)
    tag_range = _compare_layers("sample_range", info.stream_tags,
                                info.frame_tags)

    # sidecar：帧级条目优先于全局
    sc_frame = {}
    sc_global = {}
    if sidecar:
        sc_global = sidecar.get("interpretation") or {}
        frames = sidecar.get("frames") or {}
        sc_frame = frames.get(str(info.frame_index)) or {}
        if not isinstance(sc_global, dict) or not isinstance(sc_frame, dict):
            raise ValueError("sidecar 的 interpretation/frames 条目必须是对象")

    def resolve_one(field_name: str, cli_val, tag_res, allowed):
        if cli_val is not None:
            val = _validate(cli_val, allowed, field_name, "命令行覆盖")
            return FieldResolution(
                field_name, val, "cli", STATUS_OVERRIDE,
                f"命令行人工覆盖，忽略标记（{tag_res.detail}）",
            )
        if sc_frame.get(field_name) is not None:
            val = _validate(str(sc_frame[field_name]), allowed,
                            field_name, f"sidecar 帧 {info.frame_index}")
            return FieldResolution(
                field_name, val, "sidecar:frame", STATUS_SIDECAR,
                f"sidecar 帧级条目指定（标记情况：{tag_res.detail}）",
            )
        if sc_global.get(field_name) is not None:
            val = _validate(str(sc_global[field_name]), allowed,
                            field_name, "sidecar 全局")
            return FieldResolution(
                field_name, val, "sidecar:global", STATUS_SIDECAR,
                f"sidecar 全局 interpretation 指定（标记情况：{tag_res.detail}）",
            )
        return tag_res

    matrix_res = resolve_one("matrix", cli_matrix, tag_matrix, VALID_MATRICES)
    range_res = resolve_one("range", cli_range, tag_range, VALID_RANGES)

    # 标记里出现本工具四宫格不涵盖的矩阵（BT.2020 等）时单独提示
    for res, raw in ((tag_matrix, "matrix"),):
        declared = res.value
        if declared and declared not in VALID_MATRICES:
            issues.append(
                f"文件声明的矩阵 {declared} 不属于 BT.601/BT.709，"
                "四宫格仅做 601/709 对照，不能作为该 HDR 内容的正确解释"
            )

    # 矩阵与 primaries/transfer 不自洽（常见错标特征）
    st, ft = info.stream_tags, info.frame_tags
    declared_matrix = matrix_res.value
    declared_prim = st.primaries or ft.primaries
    if declared_matrix and declared_prim:
        pair_ok = (
            (declared_matrix == MATRIX_BT709 and declared_prim == "bt709")
            or (declared_matrix == MATRIX_BT601
                and declared_prim in ("smpte170m", "bt470bg"))
        )
        if not pair_ok:
            issues.append(
                f"矩阵 {declared_matrix} 与原色标记 {declared_prim} "
                "不属于同一标准体系，标签组合不自洽，建议回查输出工序"
            )

    if matrix_res.status == STATUS_INTERVENTION:
        issues.append(f"matrix 待人工确认：{matrix_res.detail}")
    if range_res.status == STATUS_INTERVENTION:
        issues.append(f"range 待人工确认：{range_res.detail}")

    ready = (matrix_res.value is not None and range_res.value is not None)
    if ready:
        canonical = {
            "matrix": matrix_res.value,
            "range": range_res.value,
        }
        if (matrix_res.status == STATUS_OVERRIDE
                or range_res.status == STATUS_OVERRIDE):
            status = STATUS_OVERRIDE
        elif (matrix_res.status == STATUS_SIDECAR
                or range_res.status == STATUS_SIDECAR):
            status = STATUS_SIDECAR
        else:
            status = STATUS_CONFIRMED
    else:
        canonical = None
        status = STATUS_INTERVENTION

    return Interpretation(
        matrix=matrix_res,
        sample_range=range_res,
        canonical=canonical,
        status=status,
        issues=issues,
        sidecar_used=sidecar_path,
    )
