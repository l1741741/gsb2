"""Command-line entry point.

    python -m audiocutter build sheet.json [--only t1,t2] [--force]
    python -m audiocutter verify sheet.json
    python -m audiocutter init sheet.json
"""

from __future__ import annotations

import argparse
import sys

from .pipeline import run_batch
from .render import (
    STATUS_SUCCESS,
    file_sha256,
    load_manifest,
    verify_task,
)
from .planner import plan_tasks
from .pcm import decode_source
from .sheet import load_config, write_example_sheet


def _build(args: argparse.Namespace) -> int:
    config = load_config(args.sheet, args.source, args.output_dir)
    only = {item.strip() for item in args.only.split(",") if item.strip()} or None
    if only:
        known = {task.id for task in config.tasks}
        unknown = only - known
        if unknown:
            print(f"error: unknown task id(s): {', '.join(sorted(unknown))}", file=sys.stderr)
            return 2
    summary = run_batch(config, only=only, force=args.force)
    print(
        f"tasks={summary.total} success={summary.success} "
        f"failed={summary.failed} skipped={summary.skipped}"
    )
    print(f"manifest: {summary.manifest}")
    for task_id, result in sorted(load_manifest(config)["results"].items()):
        if result.get("status") == "failed":
            detail = "; ".join(result.get("errors") or [result.get("error", "unknown error")])
            print(f"  FAIL {task_id}: {detail}", file=sys.stderr)
    return 0 if summary.ok else 1


def _verify(args: argparse.Namespace) -> int:
    config = load_config(args.sheet, args.source, args.output_dir)
    pcm = decode_source(
        config.source,
        config.output_dir / ".cache",
        config.sample_rate,
        config.channels,
    )
    plans = {plan.task.id: plan for plan in plan_tasks(config, pcm.frame_count)}
    manifest = load_manifest(config)
    failures = 0
    for task_id, result in sorted(manifest.get("results", {}).items()):
        if result.get("status") != STATUS_SUCCESS or task_id not in plans:
            failures += 1
            print(f"FAIL {task_id}: no successful render recorded")
            continue
        wav_path = config.output_dir / result["wav"]
        if not wav_path.exists():
            failures += 1
            print(f"FAIL {task_id}: missing {wav_path}")
            continue
        digest_now = file_sha256(wav_path)
        if digest_now != result["sha256"]:
            failures += 1
            print(f"FAIL {task_id}: sha256 mismatch (file changed after render)")
            continue
        checks = verify_task(config, plans[task_id], wav_path)
        if not checks["passed"]:
            failures += 1
            print(f"FAIL {task_id}: verification {checks}")
        else:
            print(f"OK   {task_id}: {wav_path.name} sha256={digest_now[:12]}…")
    return 1 if failures else 0


def _init(args: argparse.Namespace) -> int:
    path = write_example_sheet(args.sheet)
    print(f"wrote example sheet: {path}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="audiocutter",
        description="Cut practice-interval audio tracks with generated cue tones.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    build = sub.add_parser("build", help="render tracks described by a cue sheet")
    build.add_argument("sheet", help="path to JSON or CSV cue sheet")
    build.add_argument(
        "--source",
        default=None,
        help="source media path (required for CSV sheets without a source column)",
    )
    build.add_argument(
        "--output-dir",
        default=None,
        help="output directory override (default: sheet-local 'out')",
    )
    build.add_argument(
        "--only",
        default="",
        help="comma-separated task ids to (re)build; other results stay untouched",
    )
    build.add_argument("--force", action="store_true", help="rebuild even verified tracks")
    build.set_defaults(func=_build)

    verify = sub.add_parser("verify", help="re-check recorded WAVs against the plan")
    verify.add_argument("sheet")
    verify.add_argument("--source", default=None)
    verify.add_argument("--output-dir", default=None)
    verify.set_defaults(func=_verify)

    init = sub.add_parser("init", help="write an annotated example cue sheet")
    init.add_argument("sheet")
    init.set_defaults(func=_init)
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return args.func(args)
    except FileNotFoundError as exc:
        print(f"error: file not found: {exc.filename}", file=sys.stderr)
        return 2
    except Exception as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
