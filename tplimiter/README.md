# tplimiter — true-peak analysis and linked-group limiting

A dependency-free Python tool (standard library only, tested on Python 3.14)
for 16-bit or 24-bit integer PCM WAV files at 44.1 kHz or 48 kHz with 1 to 8
channels. It reports per-channel sample peaks and an inter-sample (true-peak)
estimate, and can limit the material so that a re-checked output sits under a
user-specified true-peak ceiling.

Everything runs locally: no network, no third-party packages, and no external
audio tools.

## Quick start

```sh
# 1. Generate deterministic validation samples
python3 run.py samples ./samples-out

# 2. Analyze (report only) — note the limit below the material's peak
python3 run.py analyze samples-out/intersample_only_48k_16bit.wav \
    --group mono=0 --limit-db -6

# 3. Limit and verify the output
python3 run.py limit samples-out/linked_groups_48k_16bit.wav limited.wav \
    --config examples/groups_8ch.json --limit-db -6 --report report.json

# 4. Run the tests
python3 -m unittest discover -s tplimiter/tests -t .
```

Exit status is `0` when the output verification passes, `2` when the written
file is still over the limit, and `1` for configuration or WAV errors.

## Why true peak

A peak-sampled meter only looks at the stored samples. When several sources are
summed, the continuous waveform **between** two samples can be higher than
either sample — a -3 dBFS sample reading can reconstruct to +0.3 dBTP. Feeding
that to a converter or a lossy encoder can clip audibly even though "nothing
was over". This tool therefore reports both:

- **sample peak** — the largest absolute stored sample, in dBFS; and
- **true peak** — the largest reconstructed value, in dBTP, estimated by
  band-limited interpolation at 8× the sample rate by default (4× minimum).

The report distinguishes the two cases explicitly:

| situation | `sample_peak_exceeded` | `true_peak_exceeded` | `intersample_only_exceeded` |
|---|---|---|---|
| both peaks under limit | false | false | false |
| samples under, reconstructed waveform over | false | true | **true** |
| samples themselves over | true | true | false |

## Configuration

A JSON config may be supplied with `--config`; every field can also be set on
the command line (CLI flags override the file). Defaults are shown.

```json
{
  "limit_db": -1.0,            // true-peak ceiling (dBFS, <= 0)
  "oversample": 8,             // interpolation factor, 4..16
  "half_width": 16,            // interpolation kernel half-width in samples
  "lookahead_ms": 5.0,         // attack look-ahead
  "release_ms": 100.0,         // release time
  "guard_db": 0.1,             // extra margin applied under the ceiling
  "merge_gap_ms": 10.0,        // merge over-limit intervals closer than this
  "channel_names": ["front-L", "front-R", "..."],
  "groups": [
    {"name": "front", "channels": [0, 1]},
    {"name": "rear",  "channels": [2, 3]}
  ]
}
```

Channels are **zero-based**. A channel may belong to at most one group; the
same channel appearing in two groups, a group with no channels, a duplicate
group name, or an out-of-range index is rejected with a clear error. Channels
left out of the config are each treated as their own single-channel group. The
8-channel example is in `examples/groups_8ch.json`.

On the command line, groups can be given directly:

```sh
--group front=0,1 --group rear=2-3 --group center=4
```

## Limiting rules

- **Linked groups.** Every channel in a group receives exactly the same gain
  at the same frame. The group's gain is driven by the largest true peak across
  its members, so a quiet channel linked to a loud one is attenuated identically
  (it never reduces the correction). Groups are completely independent: a
  group that does not exceed the limit is copied bit-for-bit.
- **Look-ahead / release.** With `L = lookahead_ms` and `R = release_ms`, the
  gain target for frame `n` is

  `t[n] = min(1, min_{n <= k <= n+L} (d[k] + (k-n)/L))`, with `d[k]` the gain
  frame `k` needs.

  The gain reaches exactly `d[n]` on the frame that needs it, falls by at most
  `1/L` per frame, and rises by at most `1/R` per frame. Two peaks closer than
  one look-ahead therefore cannot let the gain pop back up between them; both
  the attack ramp and the release slope are continuous.
- **No time shift.** Output frame `n` is `input[n] * gain[n]`. Channel order,
  sample rate, bit depth and frame count are preserved and the first/last
  frames stay at the same positions.

## Output and verification

`limit` writes the processed WAV, re-reads it, and meters it again with the
same estimator. The report's `verification` block contains the **post-processing**
true peak and an explicit pass/fail:

```json
"verification": {
  "checked": true,
  "limit_db": -6.0,
  "max_true_peak_dbtp": -6.09,
  "passed": true,
  "groups_over_limit": [],
  "channels": [...],
  "channel_groups": [...]
}
```

The console summary prints either `PASS (within limit)` or
`FAIL (still over limit: <groups>)`, and the process exits `2` on failure, so a
script cannot mistake an over-limit file for a good one. `analyze` never claims
to have verified an output it did not produce.

The JSON report also contains, per group:

- `members` (indices and labels), `configured` (whether it came from the config);
- `max_true_peak_dbtp`, `max_attenuation_db`;
- `intervals` — over-limit time ranges with `start_seconds`, `end_seconds`,
  `kind` (`sample`, `reconstructed`, or `mixed`), peak dBTP and frame counts.

Ranges closer than `merge_gap_ms` are reported as one interval, with
`merged_gap_frames` recording how much of the span was under the limit.

### Streaming and block size

Both metering and limiting read the file in blocks (`--block-frames`, default
8192). The estimator is causal with a fixed half-width, so a block boundary
never changes a frame's value; the limiter's look-ahead window is frame-exact.
Consequently the written file is byte-identical for block sizes from 1 frame to
the whole file (covered by a test). Long recordings are processed in bounded
memory apart from the per-frame gain queue, which is trimmed as it is consumed.

## Validation samples

`python3 run.py samples DIR` writes four deterministic files plus
`manifest.json`:

| file | demonstrates |
|---|---|
| `intersample_only_48k_16bit.wav` | stored samples peak ≈ -7.4 dBFS but the waveform reaches ≈ -3.7 dBTP; with `--limit-db -6` only the reconstructed peak is over |
| `linked_groups_48k_16bit.wav` | 8 channels, five groups; only `front=[0,1]` exceeds -6 dBFS, channel 1 is 12 dB quieter but linked, so both get the same gain; the other groups stay untouched |
| `clipped_24bit_44k1.wav` | stereo 44.1 kHz 24-bit sample-level clipping, both channels over a -1 dBFS limit |
| `intersample_only_44k1_24bit.wav` | the inter-sample case at 44.1 kHz / 24-bit |

`manifest.json` records each file's format, frame count and intended
expectations, so the samples can be checked without listening.

## Estimator notes and limits

- The true-peak estimate uses a Kaiser-windowed sinc kernel (half-width 16
  samples, Kaiser β 8.5) evaluated at 8× the sample rate. Away from the file
  edges it never over-reads a continuous sine by more than 0.01 dB, and it
  under-reads by at most ~0.1 dB for frequencies up to about 0.45× the sample
  rate. The worst case is the narrow band around 0.4× the sample rate (roughly
  19 kHz at 48 kHz), where the 4×-grid sampling can miss a crest by up to
  0.44 dB; `oversample` 8 reduces this to 0.09 dB. Raise it to 16 if measuring
  near-Nyquist material and you want that residual smaller.
- Near the very first/last samples the kernel has no neighbours beyond the file
  boundary; those windows are zero-padded, a slightly conservative
  approximation of the true end-of-file waveform. On a quarter-rate tone this
  can add a few tenths of a dB at the very start.
- The limiter computes gain against `limit_db - guard_db` so that quantisation
  and the small residual of the estimator do not push the written file back
  over the ceiling. With the default 0.1 dB guard, output lands about 0.05 dB
  under the limit for full-band material. If you set `guard_db` to 0, the
  output can sit exactly at or a few hundredths of a dB above the limit for
  energy very near Nyquist; use the reported `passed` field, not the intent,
  as the result.
- Very short files (shorter than the interpolation kernel) are still measured;
  their boundary approximation dominates the reading.

## Layout

```
run.py                       convenience entry point
tplimiter/
  dsp.py                     windowed-sinc kernels; peak/level helpers
  wavio.py                   PCM WAV probe, block decode, quantising writer
  config.py                  JSON config, groups, CLI override handling
  meter.py                   streaming true-peak meter and interval report
  limiter.py                 look-ahead grouped gain controller, streaming pass
  report.py                  JSON/console report construction
  samples.py                 deterministic validation signal generator
  cli.py                     argument parsing and command dispatch
  tests/test_tplimiter.py    unittest suite (26 tests)
examples/groups_8ch.json     8-channel linked-group example
```
