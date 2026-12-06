# xover — two-way crossover preview tool

A dependency-free Python tool for auditioning a two-way loudspeaker crossover.
It takes a mono PCM WAV, splits it into a low and a high branch with a
Linkwitz-Riley crossover, applies per-branch gain, polarity and (optionally
sub-sample) delay, and exports the two branches plus their complex sum on one
shared timeline. It also writes a response table so a dip at the crossover can
be told apart from a level trim or a reversed/tardy branch.

## Requirements

- Python 3.10 or newer. No third-party packages.
- Input: mono PCM WAV, 16-bit or 24-bit, 44.1 kHz or 48 kHz.

## Quick start

```sh
# Impulse example: 2 kHz LR4, exports full_low.wav, full_high.wav, full_sum.wav
python3 -m xover --impulse -o out/impulse -f 2000 --order 24 --save-input

# Sweep example with a reversed high branch and a 1 ms delay on the low branch
python3 -m xover --sweep -o out/sweep -f 2000 --order 24 \
  --high-polarity -1 --low-delay-ms 1.0

# real file: preview only the 2.0-2.5 s window
python3 -m xover -i input.wav -o out/file -f 2500 --order 24 \
  --low-gain-db -1.5 --high-gain-db +1.0 --start-s 2.0 --duration-s 0.5
```

Every run writes:

- `full_*.wav` / `preview_*.wav` — low, high and sum, all the same length and
  on the same sample grid.
- `response.csv` — low/high/sum magnitude and phase, including the crossover
  and points on both sides; the last two columns give the sum with the high
  branch flipped for comparison.
- `summary.txt`, `report.json` — the same data with a readable diagnostic.
- `input.wav` with `--save-input` for generated sources.

Self-checks:

```sh
python3 -m xover --verify -o out/check
```

## Choices and behaviour

**Filter.** 12 dB/oct is an LR2 (two cascaded first-order Butterworth sections);
24 dB/oct is an LR4 (two cascaded second-order biquads). Sections are designed
with the bilinear transform and pre-warped at the crossover. The default high
polarity follows the order: LR2 needs the high branch inverted, LR4 does not —
so the default sum is flat at the crossover. Any branch can be flipped with
`--low-polarity` / `--high-polarity`. With the defaults both alignments sum
flat across the audio band (checked in `--verify`); choosing the non-default
polarity is what produces the notch at the crossover that the response table
reports.

**Frequency range.** The crossover must stay below Nyquist, and the tool refuses
frequencies above 0.95 × Nyquist because bilinear designs are ill-conditioned
there. For 44.1 kHz that is 20.9 kHz; for 48 kHz, 22.8 kHz. An out-of-range
request exits with a message naming Nyquist for the current rate.

**Delay.** `--low-delay-ms` / `--high-delay-ms` accept fractions of a sample
(e.g. `0.0104` ms is half a sample at 48 kHz). Whole samples are a shift; the
fractional part is a Blackman-windowed sinc FIR (33 taps), centred so the
onset lands exactly at the requested delay. The response table evaluates the
actual kernel, so its phase reflects what is rendered.

**Timeline.** Both branches and the sum have the same length:
source frames + `--tail-ms` + the longest branch delay (rounded up to a frame).
Every file starts at the source's frame 0 and holds the same frame indices,
so the branches can be fed independently to two amps and compared
sample-aligned. The filter tail keeps the decay of the last source sample, and
the extra delay frames keep the tail of the delayed branch, rather than
truncating either.

**Preview.** `--start-s` / `--duration-s` slice a completed full render. A
preview that starts mid-file is bit-for-bit identical to the same window taken
from a from-the-start export, because nothing is re-rendered and the filters
are causal with zero initial state. This is checked at the integer WAV-sample
level by `--verify`.

**Levels.** Gains are set in dB per branch (`--low-gain-db`,
`--high-gain-db`). If quantising to 16 or 24 bit would clip, the tool names the
offending branch (low, high, or sum) and its peak level and frame, and prints
the exact `--attenuate-db` value that would fit; it then exits without writing
the branches rather than silently clipping. Pass that attenuation (or your own)
to apply one factor to both branches and the sum, preserving their relative
level — or pass `--allow-clipping` to write clamped output anyway. The check
runs after any explicit attenuation, so the message always reflects the files
that would be written.

**Diagnosing a crossover dip.** The sum column is a complex sum, not a
magnitude sum. `response.csv` and `summary.txt` show, around the crossover,
the low and high levels, their phases, the sum level, and the sum with the high
branch flipped. Reading it:

- Sum close to 0 dB with both branches near their crossover level → in phase.
- Sum down while both branches stay up → cancellation (flip a branch or trim
  the delay); the table's flip column usually recovers it.
- Sum down by the same amount both branches were trimmed → a gain trim.

## API

The command line wraps a small importable package:

```python
from xover import RenderSettings, render, analyze, build_crossover

settings = RenderSettings(
    sample_rate=48000, frequency=2000.0, order_db_per_oct=24,
    low_gain=0.8, high_gain=1.0, high_delay_ms=0.0104,
)
result = render(samples, settings)          # result.low/high/summed share one grid
table = analyze(result.crossover, [500, 1000, 2000, 4000], high_delay_ms=0.0104)
```

`xover` uses only the standard library, so `python3 -m unittest discover -s
tests` runs anywhere Python 3.10+ is installed.
