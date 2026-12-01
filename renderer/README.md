# Canvas Scene Renderer + Line Art Shrink

Two independent pieces share this folder:

- `src/` is a small Canvas 2D scene-graph renderer with a browser demo.
- `tools/lineart/` is an offline downscaler and quality checker for
  transparent line art. It is Node-only, dependency-free, and does not touch
  the Canvas renderer.

## Requirements

- Node.js 20 or newer (uses the built-in `node:zlib` and `node:test`).
- A modern browser only for the two demos.
- No third-party packages, no remote assets, no native modules.

## Verify

From this directory:

```sh
npm test                  # 48 tests: scene renderer + line-art tool
npm run lineart:samples   # regenerate samples/lineart from code
npm run demo              # serve this folder at http://localhost:4173
```

- `http://localhost:4173/demo/` — the static Canvas scene.
- `http://localhost:4173/demo/lineart.html` — the line-art shrink viewer.

## Line art shrinker

```sh
node tools/lineart/cli.js shrink input.png --width 41 --height 27 --out out/
node tools/lineart/cli.js sample diagonal-odd --width 41 --height 27 --out out/
node tools/lineart/cli.js samples
```

Options: `--out DIR`, `--regions FILE.json`, `--trim`, `--zoom N` (preview
only), `--line-gain N`, `--alpha-threshold N`, `--help`.

The input file is never written. The tool records a SHA-256 of the decoded
source pixels before and after the run and reports `sourceUntouched`.

### Artifacts per run

| file | contents |
| --- | --- |
| `input.png` | re-encoded copy of the decoded source, for the viewer |
| `plain.png` | ordinary Kaiser-windowed shrink, target pixels |
| `line-preserving.png` | shrink with the line pass, target pixels |
| `preview.png` | source / plain / line panels on one display scale |
| `diff.png` | per-pixel alpha difference, plain vs line |
| `breaks.png` | line result; red boxes = still split, amber = split by plain, repaired |
| `report.json` | alignment, options, regions, statistics, checks |

Both output PNGs are exactly the requested width and height. Preview and diff
images are zoomed only for display; the output PNGs are never zoomed.

### Transparency

Colour is resampled premultiplied and divided by alpha afterwards, so an
invisible pixel can never contribute stored RGB. Every pixel with output alpha
0 has RGB 0; `report.checks.transparentPixelsClean` verifies it on the bytes.

### Line-preserving mode

Plain mode is a Kaiser-windowed separable resample. Line-preserving mode
computes the exact area-weighted box mean of the source alpha over each output
footprint and adds back only what the plain filter lost:

```
correction = lineGain * max(0, boxMean - plainAlpha)
```

This is self-limiting. On a smooth gradient the Kaiser result and the box mean
agree, so the correction is ≈0 and a soft shadow keeps its ramp. On a thin
stroke the box mean preserves the stroke's energy while Kaiser dips, so the
correction restores exactly the lost coverage. No threshold is applied to the
alpha itself, so no soft edge is snapped into a hard step. Footprints without
source ink above `inkThreshold` (measured at the source, in source pixels) are
never corrected, so faint washes stay untouched even if they contain detail.

Because the correction is never negative, every output pixel's alpha is
greater than or equal to the plain result's. The report asserts this as
`checks.widenOnly`.

### Regions

`--regions file.json` supplies maintainable protect/ignore areas. Coordinates
are always **source pixels** (not crop-local, not output pixels), so the file
stays valid when the target size changes. Three shapes are supported:

```json
{
  "coordinateSpace": "source",
  "regions": [
    { "id": "face", "type": "protect", "shape": "ellipse", "cx": 62, "cy": 44, "rx": 16, "ry": 12 },
    { "id": "shadow", "type": "ignore", "shape": "rect", "x": 10, "y": 46, "width": 76, "height": 20 },
    { "id": "gap", "type": "ignore", "shape": "polygon", "points": [[38, 54], [58, 54], [58, 64], [38, 64]] }
  ]
}
```

- `protect` forces the line pass on even where the source peak is soft.
- `ignore` suppresses the line pass and hides break reports for lines that pass
  through it (a deliberate gap in the artwork).
- Protect wins where the two overlap. Each region may carry a `note`; it is
  echoed in `report.regions`.

See `tools/lineart/regions.example.json`, or run
`node tools/lineart/cli.js sample soft-shadow --width 48 --height 36 --regions tools/lineart/regions.example.json --out samples/lineart/regions-demo`.

### Break detection

A break is reported only when **one source component maps to two or more
output components**. Strokes already separate in the source can therefore never
be reported, which is what keeps a dashed line from producing a false positive.
Components smaller than `minSourcePixels`, fragments below `minOutputPixels` or
`minShare`, and fragment pairs whose bounding boxes touch are filtered out.

Every break carries both coordinate frames: the source component's absolute
bounds and centroid, and each output fragment's pixel bounds and centroid.
`results.breaksIntroducedByLinePass` lists breaks present in the line result
but not in the plain result; it must be empty, and `checks.noBreaksIntroduced`
asserts it.

### Findings, warnings and verdict

`report.warnings` lists defects in the tool's own output (colour under
transparent pixels, a softened gradient, a break the line pass introduced). A
non-empty list sets `verdict: "warn"` and the CLI exits with code 2.

`report.findings` describes the artwork instead: for example, "plain shrink
broke 1 line that the line-preserving result kept joined". Findings do not
change the verdict; they tell the reader that this source is fragile at this
target size. The `thin-break` sample exists to demonstrate one.

### Alignment

`report.alignment` states, in one place:

- source size and crop origin (`x`, `y`, `width`, `height`, whether trimmed),
- target size and exact per-axis scale,
- the forward map `source = crop.origin + (output_index + 0.5) / scale - 0.5`,
- atlas placement (`offsetX`, `offsetY`, `widthInSource`, `heightInSource`).

With `--trim`, the crop is the opaque bounds and `placement` is where the
trimmed result sits back in the original canvas.

## Samples

All fixtures are generated from code (`tools/lineart/samples.js`); there are no
binary fixtures in the repository. `npm run lineart:samples` regenerates
`samples/lineart/<id>/`.

| id | source → target | exercises |
| --- | --- | --- |
| `diagonal-odd` | 101×67 → 41×27 | odd size, diagonals, near-edge lines |
| `crossing-lines` | 89×89 → 35×35 | X and + crossings, semi-transparent strokes |
| `soft-shadow` | 96×72 → 48×36 | soft shadow + airbrushed wash, must stay soft |
| `edge-touching` | 63×63 → 27×27 | lines that leave through the crop border, odd size |
| `already-broken` | 80×80 → 32×32 | dashes and an L with real gaps; must not be reported |
| `thin-break` | 101×67 → 40×26 | plain shrink splits a diagonal; line pass repairs it |
| `mixed-odd-even` | 99×65 → 36×24 | even border on odd canvas, hairline, faint wash |

The test suite drives the same fixtures through the public pipeline, so the
committed sample folders can be deleted and regenerated at any time.

## Tests

```sh
npm test
```

- `tests/renderer.test.js` — scene renderer command contract.
- `tests/lineart/png.test.js` — PNG encode/decode, CRC rejection, alpha.
- `tests/lineart/shrink.test.js` — premultiplied colour, soft-shadow
  preservation, odd sizes, monotonicity, region control.
- `tests/lineart/connectivity.test.js` — labelling, genuine vs false breaks,
  ignore suppression.
- `tests/lineart/regions.test.js` — shape hit tests and crop mapping.
- `tests/lineart/pipeline.test.js` — artifacts, source immutability, trim and
  alignment, region reporting.
