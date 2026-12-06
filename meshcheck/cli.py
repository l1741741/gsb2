"""Command line entry points: inspect, repair, verify, demo."""

from __future__ import annotations

import argparse
import json
import sys
from dataclasses import asdict
from pathlib import Path
from typing import Optional

from .objio import ObjFormatError, append_face_normals, parse_obj, write_obj
from .preview import Camera, render, render_pair, side_by_side
from .repair import apply_repair, build_repair_plan
from .report import build_report, compare_models, render_markdown
from .topology import MeshTopology


def _camera_from_args(args: argparse.Namespace) -> Camera:
    return Camera(
        azimuth=args.azimuth,
        elevation=args.elevation,
        width=args.width,
        height=args.height,
    )


def _write_outputs(report: dict, markdown: Optional[str], json_path: Optional[str]) -> None:
    if markdown:
        path = Path(markdown)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(render_markdown(report), encoding="utf-8")
    if json_path:
        path = Path(json_path)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n",
                        encoding="utf-8")


def command_inspect(args: argparse.Namespace) -> int:
    model = parse_obj(args.obj)
    topology = MeshTopology(model)
    camera = _camera_from_args(args)
    report = build_report(model, None, topology, source_name=args.obj)

    if not args.no_preview:
        directory = Path(args.preview_dir)
        directory.mkdir(parents=True, exist_ok=True)
        stem = Path(args.obj).stem
        without, with_ = render_pair(model, camera)
        cull_off = directory / f"{stem}-original-cull-off.png"
        cull_on = directory / f"{stem}-original-cull-on.png"
        compare = directory / f"{stem}-original-compare.png"
        without.save(cull_off)
        with_.save(cull_on)
        side_by_side(without, with_).save(compare)
        report["preview"] = {
            "cull_off": str(cull_off),
            "cull_on": str(cull_on),
            "compare": str(compare),
            "stats": {"cull_off": without.stats, "cull_on": with_.stats},
        }
        report["camera"] = asdict(camera)

    _write_outputs(report, args.report, args.json)
    counts = report["issue_counts"]
    summary = report["summary"]
    print(f"{args.obj}: {summary['faces']} 个三角面，连通片 {summary['components']}，"
          f"边界边 {counts['boundary_edge']}，非流形边 {counts['non_manifold_edge']}，"
          f"绕序冲突 {counts['winding_conflict']}，退化面 {counts['degenerate_face']}")
    return 0


def command_repair(args: argparse.Namespace) -> int:
    model = parse_obj(args.obj)
    topology = MeshTopology(model)
    references = [int(value) for value in args.reference_face or []]
    plan = build_repair_plan(topology, reference_faces=references)
    repaired = apply_repair(model, plan)
    if args.add_normals and plan.flipped_faces:
        repaired = append_face_normals(repaired, plan.flipped_faces)

    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    write_obj(repaired, output, header=[
        f"meshcheck winding repair of {Path(args.obj).name}",
        "original order, groups and materials preserved; per-corner v/vt pairing preserved",
    ])

    repaired_topology = MeshTopology(repaired)
    # Verification checks v/vt pairing and the flip list; regenerated normals
    # for flipped faces are permitted when --add-normals was requested.
    comparison = compare_models(model, repaired, plan,
                                ignore_normals=args.add_normals)
    comparison["normals_regenerated_for"] = (
        list(plan.flipped_faces) if args.add_normals else []
    )

    camera = _camera_from_args(args)
    report = build_report(
        model, repaired, topology, repaired_topology,
        plan=plan, comparison=comparison, source_name=args.obj,
    )
    if not args.no_preview:
        directory = Path(args.preview_dir)
        directory.mkdir(parents=True, exist_ok=True)
        stem = Path(args.obj).stem
        without, with_ = render_pair(model, camera)
        repaired_cull_on = render(repaired, camera, cull_backfaces=True)
        cull_off = directory / f"{stem}-original-cull-off.png"
        cull_on = directory / f"{stem}-original-cull-on.png"
        after = directory / f"{stem}-repaired-cull-on.png"
        paired = directory / f"{stem}-before-after.png"
        without.save(cull_off)
        with_.save(cull_on)
        repaired_cull_on.save(after)
        side_by_side(with_, repaired_cull_on).save(paired)
        report["preview"] = {
            "original_cull_off": str(cull_off),
            "original_cull_on": str(cull_on),
            "repaired_cull_on": str(after),
            "before_after": str(paired),
            "stats": {
                "original_cull_off": without.stats,
                "original_cull_on": with_.stats,
                "repaired_cull_on": repaired_cull_on.stats,
            },
        }
        report["camera"] = asdict(camera)

    _write_outputs(report, args.report, args.json)

    print(f"修复完成：翻转 {len(plan.flipped_faces)} 个面 → {output}")
    if plan.unresolved_faces:
        print("未参与修复的面（非流形/无法一致定向/退化）: "
              + ", ".join(map(str, plan.unresolved_faces)))
    if not comparison["ok"]:
        for error in comparison["errors"]:
            print(f"复查错误: {error}", file=sys.stderr)
        return 1
    remaining = repaired_topology.summary()
    print(f"修复后：绕序冲突 {remaining['winding_conflicts']}，"
          f"边界边 {remaining['boundary_edges']}，非流形边 {remaining['non_manifold_edges']}，"
          f"退化面 {remaining['degenerate_faces']}")
    return 0


def command_verify(args: argparse.Namespace) -> int:
    original = parse_obj(args.obj)
    repaired = parse_obj(args.repaired)
    original_topology = MeshTopology(original)
    repaired_topology = MeshTopology(repaired)
    # A repair may legitimately have regenerated normals for flipped faces, so
    # standalone verification checks v/vt pairing and reports vn churn instead
    # of failing on it.  ``--strict-normals`` restores exact-corner checking.
    comparison = compare_models(original, repaired,
                                ignore_normals=not args.strict_normals)
    report = build_report(
        original, repaired, original_topology, repaired_topology,
        comparison=comparison, source_name=args.obj,
    )
    _write_outputs(report, args.report, args.json)
    if comparison["ok"]:
        print(f"复查通过：{len(repaired.faces)} 个面的顶点/纹理坐标配对与组/材质记录一致")
    else:
        for error in comparison["errors"]:
            print(f"复查失败: {error}", file=sys.stderr)
        return 1
    counts = report["after_issue_counts"]
    print(f"修复后绕序冲突 {counts['winding_conflict']}，边界边 {counts['boundary_edge']}，"
          f"非流形边 {counts['non_manifold_edge']}，退化面 {counts['degenerate_face']}")
    return 0


def command_demo(args: argparse.Namespace) -> int:
    from .runner import run_demo
    return run_demo(Path(args.output), Path(args.preview_dir), args)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="meshcheck",
        description="本地 OBJ 三角网格绕序检查与修复工具",
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    def add_camera(sub: argparse.ArgumentParser) -> None:
        sub.add_argument("--preview-dir", default="artifacts/preview",
                         help="预览 PNG 输出目录")
        sub.add_argument("--no-preview", action="store_true", help="跳过预览渲染")
        sub.add_argument("--width", type=int, default=640, help="预览宽度")
        sub.add_argument("--height", type=int, default=480, help="预览高度")
        sub.add_argument("--azimuth", type=float, default=0.6, help="相机方位角(弧度)")
        sub.add_argument("--elevation", type=float, default=0.35, help="相机仰角(弧度)")

    inspect_parser = subparsers.add_parser("inspect", help="报告拓扑问题")
    inspect_parser.add_argument("obj")
    inspect_parser.add_argument("--report", help="Markdown 报告路径")
    inspect_parser.add_argument("--json", help="JSON 报告路径")
    add_camera(inspect_parser)
    inspect_parser.set_defaults(func=command_inspect)

    repair_parser = subparsers.add_parser("repair", help="修复绕序并输出新 OBJ")
    repair_parser.add_argument("obj")
    repair_parser.add_argument("-o", "--output", required=True, help="修复后的 OBJ")
    repair_parser.add_argument("--report", help="Markdown 报告路径")
    repair_parser.add_argument("--json", help="JSON 报告路径")
    repair_parser.add_argument("--reference-face", action="append", type=int,
                               help="开放片保留朝向的参考面号(可重复)")
    repair_parser.add_argument("--add-normals", action="store_true",
                               help="为受影响的面重算并写回法线")
    add_camera(repair_parser)
    repair_parser.set_defaults(func=command_repair)

    verify_parser = subparsers.add_parser("verify", help="复查修复后的 OBJ")
    verify_parser.add_argument("obj")
    verify_parser.add_argument("repaired")
    verify_parser.add_argument("--report")
    verify_parser.add_argument("--json")
    verify_parser.add_argument("--strict-normals", action="store_true",
                               help="角法线索引也必须与反转后的原值完全一致")
    add_camera(verify_parser)
    verify_parser.set_defaults(func=command_verify)

    demo_parser = subparsers.add_parser("demo", help="生成示例网格并跑完整流程")
    demo_parser.add_argument("--output", default="artifacts/demo")
    demo_parser.add_argument("--preview-dir", default="artifacts/demo/preview")
    demo_parser.add_argument("--width", type=int, default=480)
    demo_parser.add_argument("--height", type=int, default=360)
    demo_parser.add_argument("--azimuth", type=float, default=0.6)
    demo_parser.add_argument("--elevation", type=float, default=0.35)
    demo_parser.set_defaults(func=command_demo, no_preview=False)

    return parser


def main(argv: Optional[list[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return args.func(args)
    except ObjFormatError as error:
        print(f"输入错误: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
