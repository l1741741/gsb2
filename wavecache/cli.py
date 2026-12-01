"""Command line interface: build / info / query / serve / sample."""

from __future__ import annotations

import argparse
import json
import struct
import sys
from pathlib import Path
from typing import List, Optional

from . import __version__
from .cache import (
    CacheError,
    build_cache,
    cache_dir_for,
    validate_cache,
)
from .query import query_peaks
from .wav import WavReader


def _print_progress(stage: str, done: int, total: int) -> None:
    if stage.startswith("level-") and total > 0 and stage == "level-0":
        pct = min(100, int(100 * done / total))
        print(f"\r  building finest level ... {pct:3d}%", end="", file=sys.stderr)
        if done >= total:
            print("", file=sys.stderr)
    else:
        print(f"  {stage}: {done}/{total}", file=sys.stderr)


def _cmd_build(args: argparse.Namespace) -> int:
    try:
        result = build_cache(
            args.wav,
            args.cache_dir,
            base_bucket=args.base_bucket,
            chunk_frames=args.chunk_frames,
            progress=_print_progress if not args.quiet else None,
        )
    except (OSError, ValueError, struct.error, CacheError) as exc:
        print(f"build failed: {exc}", file=sys.stderr)
        return 1
    n_levels = len(result.manifest["levels"])
    total_bytes = sum(int(lv["size"]) for lv in result.manifest["levels"])
    print(f"cache written: {result.cache_dir}")
    print(f"  levels={n_levels}  files={total_bytes/1024:.1f} KiB  "
          f"source_sha256={result.source_sha256[:16]}...  "
          f"elapsed={result.elapsed_sec:.2f}s")
    return 0


def _cmd_info(args: argparse.Namespace) -> int:
    try:
        manifest = validate_cache(args.wav, args.cache_dir)
    except CacheError as exc:
        print(f"CACHE INVALID: {exc}", file=sys.stderr)
        print("Fix: python3 -m wavecache.cli build "
              f"{args.wav}{' --cache-dir ' + args.cache_dir if args.cache_dir else ''}",
              file=sys.stderr)
        return 2
    if args.json:
        print(json.dumps(manifest, ensure_ascii=False, indent=2))
        return 0
    audio = manifest["audio"]
    src = manifest["source"]
    print(f"source : {src['path']}")
    print(f"audio  : {audio['channels']} ch, {audio['sample_rate']} Hz, "
          f"{audio['sampwidth']*8}-bit {audio['encoding']}, "
          f"{audio['frames']} frames ({audio['frames']/audio['sample_rate']:.3f} s)")
    print(f"cache  : {args.cache_dir or cache_dir_for(args.wav)}")
    print(f"base   : {manifest['base_bucket']} frames/bucket")
    print("levels :")
    for lv in manifest["levels"]:
        print(f"  L{lv['index']:02d}  span={lv['span']:>8d} frames  "
              f"buckets={lv['buckets']:>9d}  {lv['file']}  "
              f"{int(lv['size'])/1024:>9.1f} KiB")
    print("status : OK (source SHA-256 and all level hashes verified)")
    return 0


def _cmd_query(args: argparse.Namespace) -> int:
    cache_dir = args.cache_dir
    try:
        manifest = validate_cache(args.wav, cache_dir)
    except CacheError as exc:
        if args.auto_build:
            print(f"cache not usable ({exc}); building ...", file=sys.stderr)
            try:
                manifest = build_cache(
                    args.wav, cache_dir,
                    base_bucket=args.base_bucket,
                    chunk_frames=args.chunk_frames,
                ).manifest
            except (OSError, ValueError, struct.error, CacheError) as build_exc:
                print(f"build failed: {build_exc}", file=sys.stderr)
                return 1
        else:
            print(f"CACHE INVALID: {exc}", file=sys.stderr)
            print("Run `wavecache build <wav>` first, or pass --auto-build.",
                  file=sys.stderr)
            return 2

    with WavReader(args.wav) as wav:
        try:
            result = query_peaks(
                wav,
                manifest,
                start_sec=args.start,
                end_sec=args.end,
                columns=args.columns,
                exact=args.exact,
                cache_dir=cache_dir,
            )
        except ValueError as exc:
            print(f"query failed: {exc}", file=sys.stderr)
            return 1

    payload = {
        "ok": True,
        "query": {
            "start_frame": result.start_frame,
            "end_frame": result.end_frame,
            "start_sec": round(result.start_frame / result.sample_rate, 6),
            "end_sec": round(result.end_frame / result.sample_rate, 6),
            "columns": result.columns,
            "mode": result.mode,
            "level": result.level,
            "span_frames": result.span,
            "sample_rate": result.sample_rate,
        },
        "channels": result.normalized(),
    }
    print(json.dumps(payload, ensure_ascii=False))
    return 0


def _cmd_serve(args: argparse.Namespace) -> int:
    from .server import create_server

    cache_dir = args.cache_dir
    try:
        validate_cache(args.wav, cache_dir)
    except CacheError as exc:
        if args.no_build:
            print(f"CACHE INVALID: {exc}", file=sys.stderr)
            return 2
        print(f"cache not usable ({exc})", file=sys.stderr)
        print("building multi-level cache ...", file=sys.stderr)
        try:
            build_cache(
                args.wav, cache_dir,
                base_bucket=args.base_bucket,
                chunk_frames=args.chunk_frames,
                progress=_print_progress,
            )
        except (OSError, ValueError, struct.error, CacheError) as exc:
            print(f"build failed: {exc}", file=sys.stderr)
            return 1

    try:
        httpd, state = create_server(
            args.wav, host=args.host, port=args.port, cache_dir=cache_dir
        )
    except (CacheError, OSError, ValueError) as exc:
        print(f"server failed: {exc}", file=sys.stderr)
        return 1

    host, port = httpd.server_address[:2]
    url = f"http://{host}:{port}/"
    print(f"WaveCache viewer serving: {url}")
    print(f"source: {state.wav.info.path}")
    print("Press Ctrl-C to stop.")
    try:
        httpd.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:
        print("\nstopping ...", file=sys.stderr)
    finally:
        httpd.shutdown()
        httpd.server_close()
        state.close()
    return 0


def _cmd_sample(args: argparse.Namespace) -> int:
    from . import synth

    out = Path(args.out)
    if args.kind == "pulses":
        fx = synth.pulse_fixture(out)
    elif args.kind == "long":
        fx = synth.long_pulse_fixture(out, seconds=args.seconds)
    else:
        fx = synth.demo_fixture(out, seconds=args.seconds)
    print(f"wrote {fx.path}  ({fx.frames} frames, {fx.rate} Hz, "
          f"{fx.channels} ch, {fx.frames/fx.rate:.2f} s)")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="wavecache",
        description="Offline multi-level waveform cache for local PCM WAV.",
    )
    parser.add_argument("--version", action="version", version=f"wavecache {__version__}")
    sub = parser.add_subparsers(dest="command", required=True)

    p_build = sub.add_parser("build", help="build the multi-level cache")
    p_build.add_argument("wav", help="input PCM WAV path")
    p_build.add_argument("--cache-dir", default=None,
                         help="cache directory (default: <wav>.wavecache)")
    p_build.add_argument("--base-bucket", type=int, default=128,
                         help="frames per finest bucket (default 128)")
    p_build.add_argument("--chunk-frames", type=int, default=16384,
                         help="streaming chunk size in frames (default 16384)")
    p_build.add_argument("--quiet", action="store_true")
    p_build.set_defaults(func=_cmd_build)

    p_info = sub.add_parser("info", help="validate and describe the cache")
    p_info.add_argument("wav")
    p_info.add_argument("--cache-dir", default=None)
    p_info.add_argument("--json", action="store_true", help="dump manifest JSON")
    p_info.set_defaults(func=_cmd_info)

    p_query = sub.add_parser("query", help="query peaks for an interval/scale")
    p_query.add_argument("wav")
    p_query.add_argument("--start", type=float, default=None, help="start seconds")
    p_query.add_argument("--end", type=float, default=None, help="end seconds")
    p_query.add_argument("--columns", type=int, default=1000,
                        help="output columns (default 1000)")
    p_query.add_argument("--exact", action="store_true",
                         help="sample-exact streaming raw query (ignore cache levels)")
    p_query.add_argument("--cache-dir", default=None)
    p_query.add_argument("--auto-build", action="store_true",
                         help="build if the cache is missing/invalid")
    p_query.add_argument("--base-bucket", type=int, default=128)
    p_query.add_argument("--chunk-frames", type=int, default=16384)
    p_query.set_defaults(func=_cmd_query)

    p_serve = sub.add_parser("serve", help="start the local Canvas viewer")
    p_serve.add_argument("wav")
    p_serve.add_argument("--host", default="127.0.0.1")
    p_serve.add_argument("--port", type=int, default=8765)
    p_serve.add_argument("--cache-dir", default=None)
    p_serve.add_argument("--base-bucket", type=int, default=128)
    p_serve.add_argument("--chunk-frames", type=int, default=16384)
    p_serve.add_argument("--no-build", action="store_true",
                         help="fail instead of building when cache is invalid")
    p_serve.set_defaults(func=_cmd_serve)

    p_sample = sub.add_parser("sample", help="write a deterministic synthetic WAV")
    p_sample.add_argument("out", help="output WAV path")
    p_sample.add_argument("--kind", choices=["demo", "pulses", "long"],
                          default="demo")
    p_sample.add_argument("--seconds", type=int, default=60)
    p_sample.set_defaults(func=_cmd_sample)

    return parser


def main(argv: Optional[List[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
