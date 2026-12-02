"""Command-line interface for the offline audio-delivery checker."""

from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
import tempfile
from typing import Sequence

from .errors import AvDeliveryError
from .manifest import load_manifest
from .media import Tools
from .planner import build_plan
from .render import render
from .report import (build_report, render_text_summary, write_csv_source_table,
                     write_report)
from .selftest import run_selftest
from .verify import require_ok, verify_output


def _default_output_path(manifest_path: str, container: str) -> str:
    base = os.path.splitext(os.path.abspath(manifest_path))[0]
    return f"{base}.{container}"


def _report_paths(output_path: str) -> tuple[str, str]:
    stem, _extension = os.path.splitext(output_path)
    return f"{stem}.report.json", f"{stem}.sources.csv"


def _print_plan(plan) -> None:
    manifest = plan.manifest
    print(f"clips    : {len(plan.clips)}")
    print(f"timeline : {plan.total_frames} frames / {plan.total_samples} samples "
          f"({plan.total_samples / plan.sample_rate:.6f}s)")
    for track in manifest.tracks:
        role = "default" if track.is_default else "optional"
        print(f"track    : {track.key:12s} {track.tag:4s} {role:8s} "
              f"title={track.title!r} purpose={track.purpose!r}")
        for index, resolution in enumerate(plan.resolution_for(track.key)):
            clip = plan.clips[index]
            source = ("SILENCE" if resolution.source_path is None
                      else f"{os.path.basename(resolution.source_path)} "
                           f"stream {resolution.stream_index} "
                           f"[{resolution.source_language.raw if resolution.source_language else 'unlabelled'}]")
            print(f"           {clip.clip_id:16s} {source}"
                  f"  frames {clip.start_frame}-{clip.end_frame}"
                  f"  samples {clip.start_sample}-{clip.end_sample}"
                  f"  delay={resolution.delay_samples} trim={resolution.trim_samples}")
    if plan.missing_segments():
        print("missing  :")
        for resolution in plan.missing_segments():
            print(f"           {resolution.clip_id} / {resolution.language_tag}: "
                  f"{resolution.missing_policy}")
    if plan.warnings:
        print("warnings :")
        for warning in plan.warnings:
            print(f"           - {warning}")


def _cmd_plan(args: argparse.Namespace) -> int:
    tools = Tools.discover(args.ffmpeg_bin, args.ffprobe_bin)
    manifest = load_manifest(args.manifest)
    plan = build_plan(manifest, tools)
    _print_plan(plan)
    if args.json_out:
        payload = build_report(plan, None, None)
        write_report(payload, args.json_out)
        print(f"wrote {args.json_out}")
    return 0


def _cmd_run(args: argparse.Namespace) -> int:
    tools = Tools.discover(args.ffmpeg_bin, args.ffprobe_bin)
    manifest = load_manifest(args.manifest)
    plan = build_plan(manifest, tools)
    _print_plan(plan)

    output_path = args.output or manifest.output_path \
        or _default_output_path(args.manifest, manifest.output_container)
    output_path = os.path.abspath(output_path)
    if os.path.exists(output_path) and not args.force:
        raise AvDeliveryError(
            f"output already exists: {output_path} (use --force to replace)",
            code="output_exists",
            details={"path": output_path},
        )
    if os.path.exists(output_path) and args.force:
        os.remove(output_path)

    work_dir = args.work_dir
    if work_dir:
        os.makedirs(work_dir, exist_ok=True)
    render_result = render(plan, tools, output_path, work_dir=work_dir,
                           keep_work=bool(work_dir))
    print(f"rendered : {render_result.output_path}")

    verification = verify_output(manifest, tools, output_path)
    report = build_report(plan, render_result, verification)

    report_path, csv_path = _report_paths(output_path)
    if args.report:
        report_path = args.report
    if args.sources_csv:
        csv_path = args.sources_csv
    write_report(report, report_path)
    write_csv_source_table(report["source_table"], csv_path)

    print(render_text_summary(report))
    print(f"report   : {report_path}")
    print(f"sources  : {csv_path}")

    try:
        require_ok(verification)
    except AvDeliveryError as exc:
        print(exc.message, file=sys.stderr)
        return 3
    return 0


def _cmd_verify(args: argparse.Namespace) -> int:
    tools = Tools.discover(args.ffmpeg_bin, args.ffprobe_bin)
    manifest = load_manifest(args.manifest)
    verification = verify_output(manifest, tools, args.file)
    payload = verification.as_dict()
    if args.json_out:
        write_report(payload, args.json_out)
        print(f"wrote {args.json_out}")
    status = "PASS" if verification.ok else "FAIL"
    print(f"verify: {status} ({len(verification.checks)} checks)")
    for check in verification.checks:
        marker = "ok  " if check.ok else "FAIL"
        print(f"  {marker} {check.name}: {check.detail}")
    return 0 if verification.ok else 3


def _cmd_selftest(args: argparse.Namespace) -> int:
    tools = Tools.discover(args.ffmpeg_bin, args.ffprobe_bin)
    work_root = args.work_dir
    temporary = work_root is None
    if temporary:
        work_root = tempfile.mkdtemp(prefix="avdelivery-selftest-")
    else:
        os.makedirs(work_root, exist_ok=True)
    try:
        result = run_selftest(tools, work_root)
    finally:
        if temporary:
            shutil.rmtree(work_root, ignore_errors=True)
    if args.json_out:
        write_report(result, args.json_out)
        print(f"wrote {args.json_out}")
    for scenario in result["scenarios"]:
        status = "PASS" if scenario["ok"] else "FAIL"
        print(f"[{status}] {scenario['scenario']}")
        if scenario.get("error"):
            print(f"        error: {scenario['error']}")
        for check in scenario["checks"]:
            marker = "ok  " if check["ok"] else "FAIL"
            print(f"  {marker} {check['check']}: {check['detail']}")
    if args.work_dir:
        print(f"artefacts: {work_root}")
    print("SELFTEST PASS" if result["ok"] else "SELFTEST FAIL")
    return 0 if result["ok"] else 4


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="avdelivery",
        description=("Offline delivery checks for teaching videos with multiple "
                     "audio tracks: resolve languages, align cut points, mux, "
                     "and read the result back."),
    )
    parser.add_argument("--ffmpeg-bin", default=None,
                        help="path to ffmpeg (default: PATH)")
    parser.add_argument("--ffprobe-bin", default=None,
                        help="path to ffprobe (default: PATH)")
    subparsers = parser.add_subparsers(dest="command", required=True)

    plan_parser = subparsers.add_parser(
        "plan", help="probe sources and print the resolved plan without writing media")
    plan_parser.add_argument("manifest")
    plan_parser.add_argument("--json-out", default=None)
    plan_parser.set_defaults(func=_cmd_plan)

    run_parser = subparsers.add_parser(
        "run", help="render the deliverable and verify it")
    run_parser.add_argument("manifest")
    run_parser.add_argument("--output", "-o", default=None,
                            help="output media path")
    run_parser.add_argument("--force", action="store_true",
                            help="replace an existing output file")
    run_parser.add_argument("--work-dir", default=None,
                            help="keep intermediates in this directory")
    run_parser.add_argument("--report", default=None,
                            help="path for the JSON report")
    run_parser.add_argument("--sources-csv", default=None,
                            help="path for the per-segment source table")
    run_parser.set_defaults(func=_cmd_run)

    verify_parser = subparsers.add_parser(
        "verify", help="read an existing deliverable back and check its tracks")
    verify_parser.add_argument("manifest")
    verify_parser.add_argument("--file", required=True,
                               help="rendered media file to verify")
    verify_parser.add_argument("--json-out", default=None)
    verify_parser.set_defaults(func=_cmd_verify)

    selftest_parser = subparsers.add_parser(
        "selftest", help="generate marker-tone samples and test the pipeline end to end")
    selftest_parser.add_argument("--work-dir", default=None,
                                 help="keep generated clips here")
    selftest_parser.add_argument("--json-out", default=None)
    selftest_parser.set_defaults(func=_cmd_selftest)
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return args.func(args)
    except AvDeliveryError as exc:
        payload = {"error": exc.as_dict()}
        print(json.dumps(payload, ensure_ascii=False, indent=2), file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        print("interrupted", file=sys.stderr)
        return 130


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
