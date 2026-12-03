# Offline Keyboard Sampler Renderer

Turns a time-stamped list of key presses and releases into a mixed WAV file,
using a bank of layered samples. Pure Python standard library — no numpy, no
third-party packages, no network access.

## Layout

```
sampler/
├── run.py                 # CLI launcher (also works under `python -I`)
├── run_tests.py           # unittest runner
├── src/sampler/
│   ├── wavio.py           # PCM WAV read (8/16/24/32-bit) / write (16-bit)
│   ├── manifest.py        # manifest + event CSV parsing and validation
│   ├── resolution.py      # explainable layer / pitch-substitution rules
│   ├── engine.py          # block-streaming render engine, voices, fades
│   ├── makedemo.py        # deterministic sine/noise fixture generator
│   └── cli.py             # render / explain / make-samples commands
├── tests/test_renderer.py # 27 stdlib unittest cases
├── examples/              # hand-written minimal manifest/event examples
└── build/                 # generated fixtures and output (git-ignored)
```

## Quick start

```sh
# 1. generate the short sine/noise sample bank and the check event table
python3 -I run.py make-samples build

# 2. render the performance to a WAV plus a JSON event report
python3 -I run.py render build/manifest.json build/events.csv build/out.wav

# 3. inspect the decision for one trigger without rendering
python3 -I run.py explain build/manifest.json press 60 64

# run the tests
python3 -I run_tests.py
```

Python 3.10+ is sufficient (uses `X | Y` type annotations).

## Input formats

### Manifest (JSON)

Relative sample paths resolve against the manifest's directory. Every sample
must share the manifest's `sample_rate` and be mono or stereo integer PCM.

| Key | Required | Meaning |
|---|---|---|
| `sample_rate` | yes | shared sample rate of all WAV files |
| `samples[].path` | yes | WAV path relative to the manifest |
| `samples[].purpose` | yes | `press` (key-down) or `release` (key-up) |
| `samples[].pitch` | yes | MIDI note number the sample was recorded at |
| `samples[].vel_min` / `vel_max` | yes | closed velocity range, 1..127 |
| `max_pitch_shift_semitones` | no | substitution limit, default `0` |
| `release_fade_ms` | no | key-off/voice-steal fade, default `5` |
| `end_fade_ms` | no | natural sample-end fade, default `5` |
| `peak_limit` | no | absolute mix level treated as over-peak, default `1.0` |
| `on_peak_overflow` | no | `clip` (default) / `scale` / `error` / `ignore` |
| `max_voices` | no | polyphony cap; `0`/absent means unlimited |
| `output_channels` | no | force `1` or `2`; default follows the samples |

### Events (CSV, times in sample frames)

Header required; rows must be ordered by non-decreasing `time`.

```csv
time,type,id,pitch,velocity
0,note_on,soft60,60,40
9600,note_off,soft60,60,
```

`velocity` is optional on `note_off` (the matching note-on velocity is used).
Every note-on carries its own `id`, which is what makes overlapping presses of
the same pitch distinguishable.

## Selection rules (all visible in the report)

### Velocity layers

1. Every layer whose closed range `vel_min..vel_max` covers the event
   velocity is a candidate. With overlapping candidates, the layer with the
   **highest `vel_min`** wins; manifest order breaks ties. Boundary velocities
   are therefore deterministic — for adjacent layers `1..50` and `65..127`,
   velocity 65 takes the hard layer exactly at its entry point.
2. If no layer covers the velocity, the layer with the nearest range endpoint
   is used and the event is flagged `velocity_out_of_range_fallback`, with the
   numeric distance recorded. On a distance tie the lower-velocity layer wins.
   The generated fixture leaves a deliberate 51..64 gap to demonstrate this:
   velocity 60 is 5 from the hard layer (65..127) and 10 from the soft one
   (1..50), so it falls back to hard with `velocity_distance: 5`.

### Pitch substitution

* The nearest recorded pitch for the requested purpose is used; a distance
  tie prefers the lower pitch. The playback ratio is
  `2 ** ((event_pitch - recorded_pitch) / 12)` with linear interpolation.
* When the required shift exceeds `max_pitch_shift_semitones`, the event is
  flagged `pitch_shift_exceeded` and **no sample is played**; the report names
  the offending event and the nearest pitch.

## Concurrency and release semantics

* Each note-on creates a voice keyed by its event id. Two overlapping
  note-ons of the same pitch are independent: a note-off fades and removes
  only the matching voice while the other keeps sounding.
* A release (key-up) sample, when available, is layered on top at note-off.
  Readers are created once per dispatched event — there is no stream being
  re-read per audio block — so a release can never re-trigger. Duplicate
  note-offs, unknown ids and note-offs of evicted voices are ignored and
  reported rather than producing sound.
* When `max_voices` is reached, the **oldest active voice** (earliest
  note-on frame, insertion order as tie breaker) is evicted with the
  configured release fade. An evicted voice's later note-off cannot spawn a
  release sample; the report records both the steal and the ignored note-off.

## Fades

Both fades are computed from absolute output-frame positions, so rendering the
same events with different block sizes produces sample-identical output:

* `release_fade_ms`: applied at note-off and at voice eviction;
* `end_fade_ms`: applied automatically at the natural end of every sample,
  including release tails.

An explicit note-off supersedes a natural-end fade that has not yet started.

## Peak handling

The report always records `peak_amplitude`, the configured `peak_limit` and the
number of over-peak frames. Behavior is parameter-controlled:

* `clip` — float mix untouched; int16 conversion hard-clamps (default);
* `scale` — the whole mix is multiplied by `peak_limit / peak`;
* `error` — no WAV is written and the CLI exits non-zero;
* `ignore` — values pass through; the int16 writer still clamps at +/-1.

## Event report

Written next to the WAV as `<output>.report.json` (override with `--report`).
For every event it records the status (`rendered` / `rejected` / `ignored`),
warnings, a human-readable rule note, and the full resolution trail:
manifest index, sample path, recorded pitch, velocity range and match kind,
pitch shift in semitones and the playback ratio. Voice records additionally
carry release/steal frames and the release sample's own resolution, so every
truncated or substituted event can be traced back to the material used.
