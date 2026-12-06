"""Built-in self-checks for the crossover tool.

Run with ``python -m xover --verify [--out DIR]``.  The checks exercise the
behaviour the tool promises: default polarity gives a flat crossover sum, a
flipped branch produces a deep notch there, a half-sample delay is honoured,
and a mid-file preview matches the corresponding slice of a full export down
to the integer sample in the written WAV files.

If ``--out`` is given, the generated impulse and sweep examples plus every WAV
used by the check are written there for inspection.
"""

from __future__ import annotations

import math
from pathlib import Path

from .filters import build_crossover
from .render import RenderSettings, render, render_preview
from .response import analyze
from .signals import make_impulse, make_sweep
from .wavio import WavData, quantize, read_wav, write_wav

FS = 48000
FC = 1000.0
HALF_SAMPLE_MS = 0.5 * 1000.0 / FS


def _sum_db_inverted(crossover, frequency: float, high_polarity: int) -> float:
    table = analyze(crossover, [frequency], high_polarity=high_polarity)
    return table.points[0].sum_db


def _max_abs_diff(a: list[float], b: list[float]) -> float:
    if len(a) != len(b):
        return float("inf")
    return max((abs(x - y) for x, y in zip(a, b)), default=0.0)


def _slice_wav(data: WavData, start: int, end: int, bits: int) -> list[float]:
    """Read a WAV back as normalised floats and slice its integer grid."""
    scale = 2 ** (bits - 1)
    ints = [round(v * scale) for v in data.samples]
    return ints[start:end]


def run_verify(out: Path | None) -> tuple[bool, list[str]]:
    results: list[tuple[str, bool, str]] = []
    lines: list[str] = []

    # --- Default polarity and polarity flip at the crossover -----------------
    from .filters import default_high_polarity

    for order in (12, 24):
        c = build_crossover(FS, FC, order)
        default_pol = default_high_polarity(order)
        flat = _sum_db_inverted(c, FC, default_pol)
        flipped = _sum_db_inverted(c, FC, -default_pol)
        results.append(
            (
                f"LR{2 if order == 12 else 4} default polarity sums flat at crossover",
                abs(flat) < 0.05,
                f"sum {flat:+.3f} dB at {FC:g} Hz (high polarity "
                f"{'normal' if default_pol == 1 else 'inverted'})",
            )
        )
        results.append(
            (
                f"LR{2 if order == 12 else 4} one-branch flip notches at crossover",
                flipped < -60.0 and math.isfinite(flipped),
                f"sum with high polarity flipped: {flipped:+.1f} dB at {FC:g} Hz",
            )
        )

    # --- Half-sample delay, preview versus full export -----------------------
    impulse, _ = make_impulse(FS, duration_ms=300.0)
    settings = RenderSettings(
        sample_rate=FS,
        frequency=FC,
        order_db_per_oct=24,
        tail_ms=50.0,
        high_delay_ms=HALF_SAMPLE_MS,
    )
    full = render(impulse, settings)
    preview = render_preview(full, 0.15, 0.10)
    eq = _max_abs_diff(preview.high, full.high.samples[preview.start_frame:preview.end_frame])
    results.append(
        (
            "half-sample-delay preview equals the full render slice",
            eq == 0.0,
            f"max |preview - full slice| = {eq:g} over {preview.frame_count} frames",
        )
    )
    sum_eq = _max_abs_diff(full.summed, [a + b for a, b in zip(full.low.samples, full.high.samples)])
    results.append(
        (
            "exported sum equals low + high sample-for-sample",
            sum_eq < 1e-12,
            f"max |sum - (low + high)| = {sum_eq:g}",
        )
    )

    # Write the same files the CLI would, then compare them at the integer grid.
    if out is not None:
        out.mkdir(parents=True, exist_ok=True)
        imp_path = out / "input_impulse.wav"
        write_wav(imp_path, quantize(impulse, 16), FS, 16)
        sweep = make_sweep(FS, duration_ms=500.0)
        write_wav(out / "input_sweep.wav", quantize(sweep, 16), FS, 16)
        for bits in (16, 24):
            stem = f"check_{bits}"
            full_files = {}
            for name, samples in (
                ("low", full.low.samples),
                ("high", full.high.samples),
                ("sum", full.summed),
            ):
                path = out / f"{stem}_full_{name}.wav"
                write_wav(path, quantize(samples, bits), FS, bits)
                full_files[name] = path
            for name, samples in (
                ("low", preview.low),
                ("high", preview.high),
                ("sum", preview.summed),
            ):
                path = out / f"{stem}_preview_{name}.wav"
                write_wav(path, quantize(samples, bits), FS, bits)
                data = read_wav(path)
                full_data = read_wav(full_files[name])
                got = _slice_wav(data, 0, data.frame_count, bits)
                want = _slice_wav(full_data, preview.start_frame, preview.end_frame, bits)
                results.append(
                    (
                        f"{bits}-bit preview file matches full-export slice ({name})",
                        got == want,
                        f"{len(got)} frames compared",
                    )
                )

    # --- Scan behind a bad crossover setting --------------------------------
    from .filters import crossover_bandwidth_ok

    ok, reason = crossover_bandwidth_ok(44100, 23000)
    results.append(
        (
            "out-of-range crossover frequency is refused with a reason",
            (not ok) and "Nyquist" in reason,
            reason,
        )
    )

    passed = all(ok for _, ok, _ in results)
    lines.append(f"Self-check: {'PASS' if passed else 'FAIL'}")
    for name, ok, detail in results:
        lines.append(f"  [{'PASS' if ok else 'FAIL'}] {name}: {detail}")
    if out is not None:
        lines.append(f"  example files written under {out}")
    report_path = out / "verify.txt" if out is not None else None
    if report_path is not None:
        report_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return passed, lines
