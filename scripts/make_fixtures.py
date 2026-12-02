#!/usr/bin/env python3
"""Generate synthetic stereo pulse WAV fixtures for manual viewer exploration.

Examples:
    python3 scripts/make_fixtures.py                 # -> tmp/wavecache-fixtures/
    python3 scripts/make_fixtures.py /path/to/dir --long-seconds 180

The generated files use only stdlib and are deterministic: a low stereo sine
bed plus full-scale single-sample pulses at non-bucket-aligned frames.
"""

from __future__ import annotations

import argparse
import os
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

from wavecache.synth import write_long_pulse_wav, write_pulse_wav  # noqa: E402


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("outdir", nargs="?",
                        default=os.path.join(tempfile.gettempdir(), "wavecache-fixtures"),
                        help="output directory (default: $TMPDIR/wavecache-fixtures)")
    parser.add_argument("--long-seconds", type=float, default=120.0)
    parser.add_argument("--short-seconds", type=float, default=2.0)
    args = parser.parse_args()

    os.makedirs(args.outdir, exist_ok=True)
    short = os.path.join(args.outdir, "pulse_stereo.wav")
    long = os.path.join(args.outdir, f"long_stereo_{int(args.long_seconds)}s.wav")
    write_pulse_wav(short, seconds=args.short_seconds)
    meta = write_long_pulse_wav(long, seconds=args.long_seconds)
    print(f"wrote {short}")
    print(f"wrote {long} ({meta['total_frames']} frames, "
          f"{len(meta['pulses'])} pulses at {meta['pulses'][:5]} ...)")
    print()
    print("Try:")
    print(f"  python3 -m wavecache.cli build {short}")
    print(f"  python3 -m wavecache.cli serve {short}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
