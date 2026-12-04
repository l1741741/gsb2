"""命令行入口：

    python -m colorcheck.cli INPUT [-f 帧号] [--matrix ...] [--range ...]
        [--sidecar FILE] [--probe x,y | x0,y0,x1,y1]...
        [--out-dir DIR] [--base NAME] [--singles]

退出码:
    0  成功，canonical 解释已确认（标签一致 / sidecar / 人工覆盖）
    2  标记缺失或冲突且无人选择（intervention_required），
       四宫格与报告仍会产出，但没有 canonical
    3  输入不受支持或参数错误
"""

from __future__ import annotations

import argparse
import os
import sys

from . import __version__
from .chroma import upsample_plane
from .color import MATRIX_LABELS, RANGE_LABELS
from .ffmpeg_io import (
    UnsupportedInputError,
    decode_frame_raw,
    probe_video,
)
from .interpret import (
    STATUS_INTERVENTION,
    load_sidecar,
    resolve_interpretation,
)
from .report import (
    PANEL_NAMES,
    PANEL_ORDER,
    ProbeSpecError,
    build_all_interpretations,
    parse_probe,
    probe_readings,
    validate_probe,
    write_outputs,
    write_report,
)

EXIT_OK = 0
EXIT_INTERVENTION = 2
EXIT_USAGE = 3


def _layer_tags_dict(tags) -> dict:
    return {
        "matrix_raw": tags.matrix_raw,
        "matrix_normalized": tags.matrix,
        "range_raw": tags.range_raw,
        "range_normalized": tags.sample_range,
        "primaries_raw": tags.primaries_raw,
        "primaries_normalized": tags.primaries,
        "transfer_raw": tags.transfer_raw,
        "transfer_normalized": tags.transfer,
        "chroma_location_raw": tags.chroma_location_raw,
        "field_order": tags.field_order,
        "missing": tags.missing_fields(),
    }


def _conflicts_and_missing(info) -> tuple[list[str], dict]:
    st, ft = info.stream_tags, info.frame_tags
    conflicts, missing = [], {}
    for name, s_val, f_val, s_raw, f_raw in (
        ("matrix", st.matrix, ft.matrix, st.matrix_raw, ft.matrix_raw),
        ("range", st.sample_range, ft.sample_range, st.range_raw, ft.range_raw),
        ("primaries", st.primaries, ft.primaries,
         st.primaries_raw, ft.primaries_raw),
        ("transfer", st.transfer, ft.transfer,
         st.transfer_raw, ft.transfer_raw),
    ):
        if s_val is None and f_val is None:
            missing[name] = {"stream": s_raw, "frame": f_raw,
                             "reason": "两层均未声明"}
        elif s_val is not None and f_val is not None and s_val != f_val:
            conflicts.append(
                f"{name}: stream={s_raw!r}({s_val}) 与 "
                f"frame={f_raw!r}({f_val}) 冲突"
            )
        elif s_val is None or f_val is None:
            layer = "stream" if s_val is not None else "frame"
            missing[name] = {
                "stream": s_raw, "frame": f_raw,
                "reason": f"仅 {layer} 层有声明，另一层缺失",
            }
    return conflicts, missing


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="colorcheck",
        description="视频色彩核图：同一解码帧上的 BT.601/BT.709 x "
                    "有限/全范围四解释对照工具（8 位 SDR, YUV 4:2:0）",
    )
    p.add_argument("input", help="输入视频（.mp4 / .mov）")
    p.add_argument("-f", "--frame", type=int, default=0,
                   help="显示顺序帧号（从 0 开始，默认 0）")
    p.add_argument("--matrix", choices=["bt601", "bt709"],
                   help="人工覆盖色彩矩阵")
    p.add_argument("--range", dest="sample_range",
                   choices=["limited", "full"],
                   help="人工覆盖色彩范围（limited=16-235, full=0-255）")
    p.add_argument("--sidecar",
                   help="标记文件路径（默认自动查找 <视频>.colorcheck.json）")
    p.add_argument("--probe", action="append", default=[],
                   help="探针，可重复：像素 x,y 或矩形 x0,y0,x1,y1（含端点）")
    p.add_argument("--out-dir", default="colorcheck_out",
                   help="输出目录（默认 ./colorcheck_out）")
    p.add_argument("--base", default=None,
                   help="输出文件名前缀（默认 视频名_f帧号）")
    p.add_argument("--singles", action="store_true",
                   help="同时无缩放导出四个单格 PNG")
    p.add_argument("--probe-limit", type=int, default=5000,
                   help="ffprobe 限量探测帧数，目标帧超出后自动全量（默认 5000）")
    p.add_argument("--version", action="version",
                   version=f"colorcheck {__version__}")
    return p


def run(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    if args.frame < 0:
        print("错误：帧号必须 >= 0", file=sys.stderr)
        return EXIT_USAGE

    try:
        probes = [parse_probe(t) for t in args.probe]
    except ProbeSpecError as exc:
        print(f"探针参数错误：{exc}", file=sys.stderr)
        return EXIT_USAGE

    try:
        info = probe_video(args.input, args.frame, args.probe_limit)
        for pr in probes:
            validate_probe(pr, info.width, info.height)
    except UnsupportedInputError as exc:
        print(f"不支持的输入：{exc}", file=sys.stderr)
        return EXIT_USAGE
    except ProbeSpecError as exc:
        print(f"探针参数错误：{exc}", file=sys.stderr)
        return EXIT_USAGE

    try:
        sidecar, sidecar_path = load_sidecar(
            args.input, args.sidecar, args.frame
        )
        interp = resolve_interpretation(
            info, args.matrix, args.sample_range, sidecar, sidecar_path
        )
    except (ValueError, OSError) as exc:
        print(f"sidecar 错误：{exc}", file=sys.stderr)
        return EXIT_USAGE

    # 只解码一次；四种解释共享同一份 Y/Cb/Cr
    y, cb, cr = decode_frame_raw(info)
    cb_up = upsample_plane(cb, info.width, info.height,
                           info.chroma_location_effective)
    cr_up = upsample_plane(cr, info.width, info.height,
                           info.chroma_location_effective)
    interpretations = build_all_interpretations(y, cb_up, cr_up)

    canonical_key = None
    if interp.canonical is not None:
        canonical_key = (interp.canonical["matrix"], interp.canonical["range"])

    base = args.base or (
        f"{os.path.splitext(os.path.basename(args.input))[0]}_f{args.frame}"
    )
    outputs = write_outputs(
        interpretations, args.out_dir, base,
        canonical_key=canonical_key, export_singles=args.singles,
        frame_index=args.frame,
        source_name=os.path.basename(args.input),
    )

    grid = []
    for key in PANEL_ORDER:
        res = interpretations[key]
        grid.append({
            "name": PANEL_NAMES[key],
            "matrix": key[0],
            "range": key[1],
            "label": f"{MATRIX_LABELS[key[0]]} / {RANGE_LABELS[key[1]]}",
            "is_canonical": canonical_key == key,
            "clipping": res["clipping"],
        })

    probe_reports = [
        probe_readings(pr, y, cb, cr, cb_up, cr_up,
                       interpretations, info.chroma_location_effective)
        for pr in probes
    ]

    conflicts, missing = _conflicts_and_missing(info)
    report = {
        "tool": "colorcheck",
        "version": __version__,
        "input": {
            "path": os.path.abspath(args.input),
            "container_ext": os.path.splitext(args.input)[1].lower(),
            "codec": info.codec_name,
            "width": info.width,
            "height": info.height,
            "dimensions_odd": [info.width % 2 == 1, info.height % 2 == 1],
            "pix_fmt": info.pix_fmt,
            "bits_per_raw_sample": info.bits_per_raw_sample or 8,
            "chroma_subsampling": "4:2:0",
            "chroma_location_effective": info.chroma_location_effective,
        },
        "frame": {
            "requested_display_index": args.frame,
            "pts": info.frame_pts,
            "pts_time": info.frame_pts_time,
            "pict_type": info.pict_type,
            "keyframe": info.keyframe,
            "frames_visible_in_probe": info.frame_count_probed,
            "stream_nb_frames": info.nb_frames_stream,
        },
        "tags": {
            "stream": _layer_tags_dict(info.stream_tags),
            "frame": _layer_tags_dict(info.frame_tags),
            "format_level_tags": info.format_tags,
            "conflicts": conflicts,
            "missing": missing,
        },
        "interpretation": {
            "status": interp.status,
            "canonical": interp.canonical,
            "fields": {
                "matrix": interp.matrix.__dict__,
                "range": interp.sample_range.__dict__,
            },
            "sidecar_used": interp.sidecar_used,
            "issues": interp.issues,
        },
        "grid": grid,
        "probes": probe_reports,
        "outputs": {
            "montage": os.path.abspath(outputs["montage"]),
            "singles": {k: os.path.abspath(v)
                        for k, v in outputs["singles"].items()},
        },
        "warnings": info.warnings,
        "notes": [
            "四宫格均来自同一份已解码 YUV，未重复解码；",
            "RGB 为 Python 侧按 8 位量化常数直接计算，未经过显示设备"
            "色彩管理；",
            "报告 RGB 与 PNG 像素同源（同一取整结果）。",
        ],
    }
    report_path = os.path.join(args.out_dir, f"{base}_report.json")
    write_report(report, report_path)

    # 控制台摘要
    print(f"== 色彩核图: {args.input}  显示帧 #{args.frame} ==")
    print(f"解码: {info.codec_name} {info.width}x{info.height} "
          f"{info.pix_fmt}  chroma_location={info.chroma_location_effective}")
    st, ft = info.stream_tags, info.frame_tags
    print(f"流级标记: matrix={st.matrix_raw} range={st.range_raw} "
          f"primaries={st.primaries_raw} transfer={st.transfer_raw}")
    print(f"帧级标记: matrix={ft.matrix_raw} range={ft.range_raw} "
          f"primaries={ft.primaries_raw} transfer={ft.transfer_raw}")
    if conflicts:
        for c in conflicts:
            print(f"  [冲突] {c}")
    if missing:
        for name, m in missing.items():
            print(f"  [缺失] {name}: {m['reason']} "
                  f"(stream={m['stream']!r}, frame={m['frame']!r})")
    for w in info.warnings:
        print(f"  [警告] {w}")
    for iss in interp.issues:
        print(f"  [提示] {iss}")
    print(f"解释状态: {interp.status}")
    if interp.canonical:
        print(f"  canonical = matrix={interp.canonical['matrix']} "
              f"range={interp.canonical['range']} "
              f"(matrix 来源={interp.matrix.source}, "
              f"range 来源={interp.sample_range.source})")
    else:
        print("  无 canonical：标记不足且未提供 sidecar/--matrix/--range，"
              "猜测不会被当作已确认；请人工选择后重跑")
    for g in grid:
        c = g["clipping"]
        print(f"  {g['name']:14s} 截断像素 "
              f"{c['pixels_with_any_clipped_channel']}/{c['total_pixels']}"
              f"{'  [CANONICAL]' if g['is_canonical'] else ''}")
    print(f"输出: {os.path.abspath(outputs['montage'])}")
    print(f"      {os.path.abspath(report_path)}")
    for name, path in outputs["singles"].items():
        print(f"      {name}: {os.path.abspath(path)}")

    return EXIT_INTERVENTION if interp.status == STATUS_INTERVENTION \
        else EXIT_OK


def main() -> None:
    sys.exit(run())


if __name__ == "__main__":
    main()
