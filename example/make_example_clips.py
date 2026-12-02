#!/usr/bin/env python3
"""Create small placeholder clips for ``example/manifest.json``.

The example manifest is deliberately shaped like a real delivery (mixed
container types, per-clip stream overrides, one clip that stops if English is
missing) but ships without media.  Run this script to synthesise a matching
``example/clips/`` directory, then:

    python3 -m avdelivery plan        example/manifest.json
    python3 -m avdelivery run         example/manifest.json -o example/out.mp4
    python3 -m avdelivery verify      example/manifest.json --file example/out.mp4

The last clip intentionally has no English track, so with ``missing: stop`` in
the manifest the run stops and reports which clip/language is missing.  Pass
``--allow-missing`` to build it with the manifest's default policy instead.
"""

from __future__ import annotations

import argparse
import math
import os
import struct
import subprocess
import sys
import wave

FPS = "30000/1001"
SAMPLE_RATE = 48000


def write_tone(path: str, duration: float, frequency: float) -> None:
    frames = int(round(SAMPLE_RATE * duration))
    burst_start = frames // 5
    burst_end = min(frames, burst_start + frames // 5)
    samples = [0.0] * frames
    for index in range(burst_start, burst_end):
        samples[index] = 0.45 * math.sin(
            2 * math.pi * frequency * index / SAMPLE_RATE
        )
    with wave.open(path, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(SAMPLE_RATE)
        handle.writeframes(b"".join(
            struct.pack("<h", max(-32767, min(32767, int(value * 32767))))
            for value in samples
        ))


def make_clip(path: str, frames: int, tracks: list[tuple[str, str, float]]) -> None:
    """``tracks`` is a list of (language_tag, title, frequency)."""
    duration = frames * 1001 / 30000
    args = ["ffmpeg", "-nostdin", "-v", "error", "-y", "-f", "lavfi",
            "-i", f"color=c=0x2a3440:s=320x180:r={FPS}:d={duration:.6f}"]
    for index, (_tag, _title, frequency) in enumerate(tracks):
        wav = f"{path}.{index}.wav"
        write_tone(wav, duration, frequency)
        args += ["-i", wav]
    args += ["-map", "0:v"]
    for index in range(len(tracks)):
        args += ["-map", f"{index + 1}:a"]
    args += ["-frames:v", str(frames), "-c:v", "libx264", "-preset", "veryfast",
             "-crf", "30", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k"]
    for index, (tag, title, _frequency) in enumerate(tracks):
        args += [f"-metadata:s:a:{index}", f"language={tag}",
                 f"-metadata:s:a:{index}", f"title={title}"]
    args += ["-y", path]
    subprocess.run(args, check=True, stdout=subprocess.DEVNULL,
                   stderr=subprocess.PIPE)
    for index in range(len(tracks)):
        os.remove(f"{path}.{index}.wav")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", default=os.path.join(
        os.path.dirname(os.path.abspath(__file__)), "clips"))
    parser.add_argument("--allow-missing", action="store_true",
                        help="give every clip both languages (no stop case)")
    args = parser.parse_args(argv)
    os.makedirs(args.output_dir, exist_ok=True)

    english = (not args.allow_missing)
    # intro: zh + en, en is the second stream
    make_clip(os.path.join(args.output_dir, "intro.mkv"), 750, [
        ("zho", "中文讲解", 500.0),
        ("eng", "English narration", 1500.0),
    ])
    # board: English first, Chinese second; the manifest selects by title/index
    make_clip(os.path.join(args.output_dir, "board.mp4"), 1800, [
        ("eng", "English", 1520.0),
        ("zho", "中文", 520.0),
    ])
    # summary: intentionally no English unless --allow-missing
    summary_tracks = [("zho", "中文讲解", 540.0)]
    if not english:
        summary_tracks.append(("eng", "English", 1540.0))
    make_clip(os.path.join(args.output_dir, "summary.mkv"), 600, summary_tracks)
    print(f"wrote clips to {args.output_dir}")
    if not args.allow_missing:
        print("note: summary has no English track; the example manifest stops there")
    return 0


if __name__ == "__main__":
    sys.exit(main())
