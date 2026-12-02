"""wavecache — offline multi-level waveform cache for PCM WAV files.

Commands:
  build   Build/rebuild the multi-level cache.
  verify  Check cache checksums and (optionally) the source hash.
  query   Query an arbitrary interval and pixel/zoom budget as JSON.
  serve   Start the local Canvas viewer + JSON API.
  info    Print WAV metadata.
"""

from __future__ import annotations

import argparse
import json
import resource
import sys

from .builder import (
    DEFAULT_BASE_BUCKET_FRAMES,
    DEFAULT_CHUNK_FRAMES,
    DEFAULT_MAX_LEVELS,
    build_cache,
)
from .store import CacheError, CacheStore, SourceChanged, cache_dir_for
from .wavio import read_wav_info


def _peak_rss_mb() -> float:
    usage = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    if sys.platform == "darwin":
        return usage / (1024.0 * 1024.0)  # macOS reports bytes
    return usage / 1024.0  # Linux reports KiB


def _cmd_build(args: argparse.Namespace) -> int:
    result = build_cache(
        args.wav,
        args.cache_dir,
        base_bucket_frames=args.base_bucket,
        chunk_frames=args.chunk_frames,
        max_levels=args.max_levels,
        progress=lambda msg: print(msg, file=sys.stderr, flush=True),
    )
    print(f"cache_dir={result.cache_dir}")
    print(f"wav={result.wav_path}")
    print(
        f"frames={result.total_frames} rate={result.sample_rate} "
        f"channels={result.channels} levels={len(result.levels)} "
        f"elapsed={result.elapsed_seconds:.2f}s"
    )
    for lv in result.levels:
        print(
            f"  L{lv['level']:02d} width={lv['bucket_frames']:>8d} frames "
            f"buckets={lv['buckets']:>8d} bytes={lv['bytes']:>10d} "
            f"sha256={lv['sha256'][:16]}..."
        )
    print(f"source_sha256={result.source_sha256}")
    print(f"PEAK_RSS_MB={_peak_rss_mb():.1f}")
    return 0


def _cmd_verify(args: argparse.Namespace) -> int:
    target = cache_dir_for(args.wav, args.cache_dir)
    try:
        store = CacheStore.open(cache_dir=target, verify_checksums=True)
        store.check_source()
        if args.strong:
            store.verify_source_hash()
        n_levels = len(store.manifest["levels"])
        print(f"OK cache valid: {target} ({n_levels} levels)")
        print(f"source: {store.wav_path}")
        if args.strong:
            print("OK source SHA-256 matches manifest")
        else:
            print("stat signature matches (use --strong to re-hash source)")
        return 0
    except CacheError as exc:
        print(f"INVALID: {exc}", file=sys.stderr)
        return 1


def _cmd_query(args: argparse.Namespace) -> int:
    target = cache_dir_for(args.wav, args.cache_dir)
    store = CacheStore.open(cache_dir=target, verify_checksums=not args.no_checksum)
    info = read_wav_info(args.wav)
    if args.start is not None or args.end is not None:
        start_sec = args.start if args.start is not None else 0.0
        end_sec = args.end if args.end is not None else info.duration
        start = int(round(start_sec * info.sample_rate))
        end = int(round(end_sec * info.sample_rate))
    else:
        start = args.start_frame or 0
        end = args.end_frame or info.total_frames
    envelope = store.query(
        start, end, args.pixels,
        exact_edges=not args.no_exact_edges,
        check_source=not args.no_check_source,
    )
    print(json.dumps(envelope.to_dict(), ensure_ascii=False))
    return 0


def _cmd_serve(args: argparse.Namespace) -> int:
    from .server import serve_forever

    serve_forever(
        args.wav,
        host=args.host,
        port=args.port,
        cache_dir=args.cache_dir,
    )
    return 0


def _cmd_info(args: argparse.Namespace) -> int:
    info = read_wav_info(args.wav)
    print(json.dumps({
        "path": info.path,
        "sample_rate": info.sample_rate,
        "channels": info.channels,
        "bits_per_sample": info.bits_per_sample,
        "encoding": info.encoding,
        "data_offset": info.data_offset,
        "data_bytes": info.data_bytes,
        "block_align": info.block_align,
        "total_frames": info.total_frames,
        "duration_seconds": round(info.duration, 6),
        "cache_dir": cache_dir_for(info.path, args.cache_dir),
    }, ensure_ascii=False, indent=2))
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="wavecache",
        description="离线多级波形缓存工具：分块读取 PCM WAV，生成保留尖峰的多级 min/max 缓存，"
        "提供任意区间/倍率查询与本地 Canvas 查看器。",
    )
    parser.add_argument("--version", action="version", version="wavecache 1.0.0")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_build = sub.add_parser("build", help="构建多级缓存")
    p_build.add_argument("wav", help="本地 PCM WAV 路径")
    p_build.add_argument("--cache-dir", default=None, help="缓存目录（默认 <wav>.wavecache）")
    p_build.add_argument("--base-bucket", type=int, default=DEFAULT_BASE_BUCKET_FRAMES,
                         help="最细一级每桶帧数（默认 128）")
    p_build.add_argument("--chunk-frames", type=int, default=DEFAULT_CHUNK_FRAMES,
                         help="读取分块帧数，决定内存上限（默认 65536）")
    p_build.add_argument("--max-levels", type=int, default=DEFAULT_MAX_LEVELS)
    p_build.set_defaults(func=_cmd_build)

    p_verify = sub.add_parser("verify", help="校验缓存完整性与源文件签名")
    p_verify.add_argument("wav")
    p_verify.add_argument("--cache-dir", default=None)
    p_verify.add_argument("--strong", action="store_true", help="重新计算源文件 SHA-256")
    p_verify.set_defaults(func=_cmd_verify)

    p_query = sub.add_parser("query", help="查询区间波形（JSON）")
    p_query.add_argument("wav")
    p_query.add_argument("--cache-dir", default=None)
    p_query.add_argument("--start", type=float, default=None, help="起始秒")
    p_query.add_argument("--end", type=float, default=None, help="结束秒")
    p_query.add_argument("--start-frame", type=int, default=None)
    p_query.add_argument("--end-frame", type=int, default=None)
    p_query.add_argument("--pixels", type=int, default=1200, help="目标像素/桶预算")
    p_query.add_argument("--no-checksum", action="store_true", help="打开时跳过逐文件校验和")
    p_query.add_argument("--no-check-source", action="store_true", help="跳过源文件签名检查")
    p_query.add_argument("--no-exact-edges", action="store_true", help="边缘不回读 PCM 精确化")
    p_query.set_defaults(func=_cmd_query)

    p_serve = sub.add_parser("serve", help="启动本地查看器（HTTP + Canvas）")
    p_serve.add_argument("wav")
    p_serve.add_argument("--cache-dir", default=None)
    p_serve.add_argument("--host", default="127.0.0.1")
    p_serve.add_argument("--port", type=int, default=8765)
    p_serve.set_defaults(func=_cmd_serve)

    p_info = sub.add_parser("info", help="打印 WAV 元数据")
    p_info.add_argument("wav")
    p_info.add_argument("--cache-dir", default=None)
    p_info.set_defaults(func=_cmd_info)

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return int(args.func(args))
    except SourceChanged as exc:
        print(f"SOURCE CHANGED: {exc}", file=sys.stderr)
        return 2
    except CacheError as exc:
        print(f"CACHE INVALID: {exc}", file=sys.stderr)
        return 1
    except (FileNotFoundError, ValueError, OSError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
