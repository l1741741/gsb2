"""Command line interface for the offline tile tool.

Subcommands
-----------
build   Build tile pyramids for one or more local PNGs (each in its own
        directory) and write ``build-report.json``.
verify  Compare a built pyramid against ground truth re-rendered from the
        source PNG.
query   Look up the tiles covering a source rectangle at a given level and
        optionally stitch them back into a PNG for inspection.

Examples are in README.md; ``python3 -m tiletool demo`` runs the
self-contained acceptance image (odd dimensions, transparency, overlap,
a rectangle crossing four tiles).
"""

from __future__ import annotations

import argparse
import json
import os
import sys

from . import pngio, pyramid
from .layout import build_layouts


def _safe_stem(path):
    stem = os.path.splitext(os.path.basename(path))[0] or "image"
    cleaned = "".join(ch if ch.isalnum() or ch in "-_." else "_" for ch in stem)
    return cleaned or "image"


def _unique_dir(root, stem, used):
    name = stem
    counter = 2
    while name in used or os.path.exists(os.path.join(root, name)):
        name = f"{stem}-{counter}"
        counter += 1
    used.add(name)
    return name


def cmd_build(args):
    sources = [os.path.abspath(p) for p in args.images]
    root = os.path.abspath(args.output)
    os.makedirs(root, exist_ok=True)
    used = set()
    report = {"tool": "tiletool", "version": pyramid.TOOL_VERSION, "output": root,
              "tile_size": args.tile_size, "overlap": args.overlap,
              "images": []}

    failures = 0
    for source in sources:
        stem = _safe_stem(source)
        image_dir = os.path.join(root, _unique_dir(root, stem, used))
        entry = {"source": source, "output_dir": image_dir, "status": "ok",
                 "levels": {}, "error": None}
        try:
            result = pyramid.build_pyramid(
                source, image_dir, tile_size=args.tile_size, overlap=args.overlap
            )
            entry["levels"] = {
                str(layout.index): {
                    "width": layout.width,
                    "height": layout.height,
                    "columns": layout.columns,
                    "rows": layout.rows,
                }
                for layout in build_layouts(
                    result.manifest["source"]["width"],
                    result.manifest["source"]["height"],
                    args.tile_size,
                    args.overlap,
                )
            }
        except (pyramid.LevelError, pngio.PngError, OSError) as exc:
            failures += 1
            entry["status"] = "failed"
            if isinstance(exc, pyramid.LevelError):
                entry["error"] = {
                    "level": exc.level_index,
                    "message": exc.message,
                    "source": exc.source,
                }
            else:
                # Unreadable source / writable check: no level is to blame.
                entry["error"] = {
                    "level": None,
                    "message": f"{type(exc).__name__}: {exc}",
                    "source": source,
                }
            entry["partial_output_kept"] = os.path.isdir(image_dir)
        except Exception as exc:  # noqa: BLE001 - per-image isolation
            failures += 1
            entry["status"] = "failed"
            entry["error"] = {"level": None, "message": f"{type(exc).__name__}: {exc}"}
        report["images"].append(entry)
        print(
            f"[{entry['status']}] {source}"
            + (f"  <- level {entry['error']['level']}: {entry['error']['message']}"
               if entry["error"] else f"  -> {image_dir}"),
            file=sys.stderr,
        )

    report_path = os.path.join(root, "build-report.json")
    pyramid._atomic_write_json(report_path, report)

    if args.verify:
        all_ok = True
        for entry in report["images"]:
            if entry["status"] != "ok":
                continue
            verdict = pyramid.verify_pyramid(entry["source"], entry["output_dir"])
            entry["verify"] = {
                "ok": verdict["ok"],
                "checks": verdict["checks"],
                "problems": verdict["problems"][:10],
            }
            if not verdict["ok"]:
                all_ok = False
                failures += 1
                print(f"[verify failed] {entry['source']}: {verdict['problems'][:2]}",
                      file=sys.stderr)
        pyramid._atomic_write_json(report_path, report)
        if not all_ok:
            return 1

    if failures:
        print(f"{failures} image(s) failed; originals untouched, completed "
              f"directories kept.", file=sys.stderr)
        return 1
    return 0


def cmd_verify(args):
    directory = os.path.abspath(args.directory)
    manifest = pyramid.read_manifest(directory)
    source = args.source or manifest["source"]["path"]
    verdict = pyramid.verify_pyramid(source, directory, whole_level_limit=args.whole_level_limit)
    payload = {
        "source": source,
        "directory": directory,
        "ok": verdict["ok"],
        "checks": verdict["checks"],
        "problems": verdict["problems"],
    }
    if args.json:
        print(json.dumps(payload, indent=2, ensure_ascii=False))
    else:
        print(f"ok={verdict['ok']} tiles={verdict['checks']['tiles']} "
              f"levels={verdict['checks']['levels']}")
        for problem in verdict["problems"]:
            print(f"  FAIL {problem}")
    return 0 if verdict["ok"] else 1


def cmd_query(args):
    directory = os.path.abspath(args.directory)
    manifest = pyramid.read_manifest(directory)
    layout = pyramid.level_layout_for_source(
        manifest["source"]["width"], manifest["source"]["height"], manifest, args.level
    )
    query = {"x": args.x, "y": args.y, "width": args.width, "height": args.height}
    tiles = pyramid.find_tiles(
        layout, directory, manifest["source"]["width"], manifest["source"]["height"], query
    )
    if args.json:
        print(json.dumps(
            {"level": args.level, "query": query,
             "tiles": [t["path"] for t in tiles]},
            indent=2,
        ))
    else:
        print(f"level {layout.index} ({layout.width}x{layout.height}) tiles:")
        for record in tiles:
            print(f"  {record['path']}  content={record['content_rect']} "
                  f"file={record['file_rect']} origin={record['origin']} "
                  f"margins={record['overlap_margins']}")
        if not tiles:
            print("  (none: rectangle lies outside the source image)")
    if args.stitch:
        image = pyramid.stitch_source_rect(
            layout, directory, manifest["source"]["width"],
            manifest["source"]["height"], query
        )
        if image is None:
            print("nothing to stitch: rectangle is outside the image", file=sys.stderr)
            return 3
        pngio.write_png(args.stitch, image)
        print(f"stitched {image.width}x{image.height} -> {args.stitch}", file=sys.stderr)
    return 0 if tiles else 3


def cmd_demo(args):
    from . import demo

    return demo.run(args.json, keep=args.keep)


def build_parser():
    parser = argparse.ArgumentParser(
        prog="python3 -m tiletool",
        description="Offline transparent-PNG tile pyramid builder and verifier.",
    )
    parser.add_argument("--version", action="version", version=f"tiletool {pyramid.TOOL_VERSION}")
    sub = parser.add_subparsers(dest="command", required=True)

    build = sub.add_parser("build", help="build pyramids for one or more PNGs")
    build.add_argument("images", nargs="+", help="local RGB/RGBA PNG files")
    build.add_argument("-o", "--output", default="tiles", help="output root directory")
    build.add_argument("-s", "--tile-size", type=int, default=256)
    build.add_argument("-m", "--overlap", type=int, default=0,
                       help="extra edge pixels stored around each tile")
    build.add_argument("--verify", action="store_true",
                       help="verify every built pyramid against the source")
    build.set_defaults(func=cmd_build)

    verify = sub.add_parser("verify", help="verify a built pyramid directory")
    verify.add_argument("directory")
    verify.add_argument("--source", default=None, help="override manifest source path")
    verify.add_argument("--whole-level-limit", type=int, default=8_000_000,
                        help="skip whole-level reassembly above this pixel count")
    verify.add_argument("--json", action="store_true")
    verify.set_defaults(func=cmd_verify)

    query = sub.add_parser("query", help="find tiles covering a source rectangle")
    query.add_argument("directory")
    query.add_argument("--level", type=int, required=True)
    query.add_argument("--x", type=int, required=True)
    query.add_argument("--y", type=int, required=True)
    query.add_argument("--width", type=int, required=True)
    query.add_argument("--height", type=int, required=True)
    query.add_argument("--stitch", default=None, help="write the stitched pixels to this PNG")
    query.add_argument("--json", action="store_true")
    query.set_defaults(func=cmd_query)

    demo = sub.add_parser("demo", help="run the built-in acceptance scenario")
    demo.add_argument("--json", action="store_true")
    demo.add_argument("--keep", action="store_true",
                      help="keep the generated image and tile directory")
    demo.set_defaults(func=cmd_demo)
    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    try:
        return args.func(args)
    except FileNotFoundError as exc:
        print(f"error: file not found: {exc.filename or exc}", file=sys.stderr)
        return 2
    except pngio.PngError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    except KeyError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
