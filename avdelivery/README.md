# Audio-delivery checks for teaching video

`avdelivery` is an offline, standard-library-only Python tool that checks and
assembles **multi-language teaching-video masters** with the system `ffmpeg`.
It is aimed at the most common failure in batch export: a clip whose audio
track order or language tags differ from its neighbours, so that a naive
concatenation puts the wrong narration on the wrong language track.

The tool never guesses silently.  Where a track is ambiguous (two tracks in
the same language, only unlabelled tracks, or a different regional variant) it
stops and asks for an explicit choice.  Where a language is genuinely absent
it follows the manifest's `missing` policy, records the decision, and inserts
silence rather than borrowing another language.

## Requirements

- Python 3.11 or newer (no third-party packages).
- `ffmpeg` and `ffprobe` on `PATH` (or passed with `--ffmpeg-bin` /
  `--ffprobe-bin`).

## Quick start

```sh
python3 -m avdelivery plan  manifest.json          # inspect the resolved plan
python3 -m avdelivery run   manifest.json -o final.mp4
python3 -m avdelivery verify manifest.json --file final.mp4
python3 -m avdelivery selftest --work-dir ./selftest-out
```

`run` writes the media plus two reports next to it:

- `<output>.report.json` — tracks, timeline, missing tracks, warnings, and the
  read-back verification result.
- `<output>.sources.csv` — one row per clip and output track: which source
  stream was used, its language, the start-offset compensation, and the exact
  frame/sample range.

## Manifest

```json
{
  "version": 1,
  "missing_policy": "silence",
  "tracks": [
    {"id": "zh", "tag": "zh-CN", "title": "中文讲解",
     "purpose": "lecture", "default": true},
    {"id": "en", "tag": "en-US", "title": "English narration",
     "purpose": "narration", "default": false}
  ],
  "output": {
    "container": "mp4",
    "video": {"width": 1920, "height": 1080, "fps": "30000/1001"}
  },
  "audio": {"codec": "aac", "sample_rate": 48000, "channels": 2},
  "clips": [
    {"id": "intro", "path": "clips/intro.mkv", "frames": 750},
    {"id": "lesson", "path": "clips/lesson.mp4",
     "duration": 73.5,
     "tracks": {"zh": {"title_contains": "中文"}},
     "missing": {"en": "stop"}}
  ]
}
```

### Output tracks

Each entry in `tracks` (the legacy key `languages` is accepted) describes one
output audio track, identified by **language and purpose**.  `tag` accepts
ISO 639-1, 639-2/B, 639-2/T and BCP-47 forms (`zh`, `chi`, `zho`, `zh-CN`);
the file is always labelled with the 639-2/T code (`zho`) for MP4/MKV
compatibility.  `title` is written to the track's title/name metadata.
`purpose` is informational and recorded in the reports.  Exactly one track
must set `"default": true`.

When a language appears more than once (e.g. `narration` and `description`),
give each track an explicit `id`; elsewhere the id defaults to the language
tag.

### Per-clip selections

Without a `tracks` entry a clip is matched automatically by language.  An
entry overrides that:

```json
"tracks": {
  "zh": 2,                                   // absolute stream index
  "en": {"stream": 3},
  "zh": {"title_contains": "中文"},
  "en": {"silence": true}                    // deliberately no audio
}
```

For an unlabelled track you must add `"allow_unlabelled": true`; for a
different language or region you must add `"allow_mismatch": true`.  These
flags document intent instead of silently accepting it.

### Missing tracks

`missing_policy` (default `silence`) applies globally; `tracks[].missing` and
`clips[].missing` override it per track or per clip.

- `silence` — insert digital silence of exactly the segment's length and list
  the segment in the report.
- `stop` — abort the whole run before writing media.

Audio from another language is never substituted for a missing one.

## What the tool guarantees

- **One resolution per output track per clip**, either an explicit selection or
  a single unambiguous language match.
- **Exact cut points.** Segment lengths are summed as rational seconds and
  converted to cumulative frame boundaries once; sample boundaries are derived
  from the same frame boundaries.  Segment *k* starts at
  `round(frames_before_k * rate / fps)`, so cut points cannot drift over a long
  programme, even with mixed 29.97/25/23.976 sources and 44.1/48 kHz audio.
- **Start-offset compensation.** Each selected source stream's `start_time`
  relative to its clip's video `start_time` becomes either leading silence
  (`delay`) or a leading trim.  This is applied per segment in a normalised
  intermediate WAV, so a segment can never bleed past its cut.
- **Uniform audio format.** Every segment is resampled and converted to the
  requested sample rate, channel count and sample format before concatenation.
- **Exact tail length.** Each normalised segment is padded or trimmed to the
  planned sample count, so the concatenated track is exactly as long as the
  video and the last segment has no accumulated tail error.
- **Read-back verification.** After muxing, `ffprobe` is used to check track
  count, order, language code, title, default flag, sample rate, channel count,
  start alignment, and duration against the manifest.
- **Refuses to overwrite** an existing output unless `--force` is given.

## Self-test

`python3 -m avdelivery selftest` generates its own marker-tone clips and checks
the whole pipeline without external fixtures:

| scenario | proves |
| --- | --- |
| `order` | same languages in different stream orders route correctly |
| `cut` | odd frame counts and mixed sample rates produce exact cuts |
| `missing` | a missing optional track becomes silence, is reported, and never borrows the other language |
| `offset` | audio that starts after its video is delayed into sync |
| `conflict` | two tracks in one language are rejected with the candidates listed |
| `unlabelled` | an unlabelled-only track is rejected instead of guessed |
| `stop` | `missing: stop` aborts before rendering |

Each rendered scenario is decoded and checked tone by tone at the head and tail
of every timeline segment, so a swapped track, a shifted cut, or a truncated
segment fails the test.

## Layout

```
avdelivery/
  cli.py        argparse entry point
  manifest.py   manifest schema and validation
  languages.py  language-tag normalisation and matching
  timecode.py   exact rational frame/sample arithmetic
  media.py      ffprobe/ffmpeg subprocess wrappers
  planner.py    stream resolution and exact timeline layout
  render.py     normalised segment audio + final concat/mux
  verify.py     read-back track verification
  report.py     JSON report and source-table output
  selftest.py   marker-tone generation and pipeline checks
tests/
  test_units.py offline unit tests (no ffmpeg required)
  test_integration.py end-to-end checks (skipped without ffmpeg)
```
