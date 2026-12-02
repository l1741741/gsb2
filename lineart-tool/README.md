# lineart-tool

Offline downscaler and QA pass for transparent line-art PNGs (hairlines on a
transparent canvas). It does not repaint outlines and never writes to the
source file. Given a source PNG and a target size it produces:

- an **ordinary** area-average shrink (the baseline a normal editor or atlas
  packer gives you),
- a **thin-line protected** shrink with the same footprint,
- an **amplified difference** image,
- **QA markers** on both results,
- a machine-readable **report** plus Markdown and an offline **HTML preview**.

Zero dependencies, Node.js 20+.

## Quick start

```sh
cd lineart-tool
npm run samples            # generate the procedural sample PNGs
node bin/lineart-shrink.js samples/diagonal.png 113 75 --out out/diagonal
npm run sweep              # all samples, all sizes + out/index.html gallery
npm run verify             # assert every result against manifest ground truth
npm test
```

`lineart-shrink` prints a Markdown report to stdout and exits non-zero when
the verdict is `REVIEW` (useful in CI). `--json` prints the report object
instead; `--quiet` prints only file paths.

```
usage: lineart-shrink <input.png> <width> <height> [options]
  --out <dir>          output directory (default: ./out/<name>-<w>x<h>)
  --mask <file.json>   protect/ignore regions (see below)
  --visibility <0-1>   alpha floor that counts as a visible gap (default 0.25)
  --support <px>       protection band width around line cores (default 2)
  --strength <0-1>     how far protected pixels move toward peak (default 1)
  --json / --quiet
```

## Input contract

- PNG, colour type 0/2/4/6, 8-bit, non-interlaced. Palette and interlaced
  files are rejected with a clear message rather than guessed at, because a
  transparent master must carry a real alpha channel.
- Pixels are read as **straight** RGBA. The decoder reports but does not
  silently accept stale RGB under `alpha = 0`; the pipeline records how many
  dirty pixels the source had, then normalises them.

## Output contract

- Every written PNG is RGBA with **RGB = 0 wherever alpha = 0**. This is
  enforced twice: in the resampler (alpha is quantised before RGB, so a float
  alpha that rounds to 0 cannot leave colour behind) and in the encoder (a
  final normalisation pass). `hiddenUndercolour` is asserted to be 0 for every
  result and reported for the source.
- Geometry: both images use a top-left origin; pixel `(0,0)` covers
  `[0,1)×[0,1)`. The forward map is
  `outX = floor((srcX + 0.5) * scaleX)` and the inverse is
  `srcX = (outX + 0.5) / scaleX - 0.5`. These formulas, the exact scale, and
  four landmark pairs are written into every report and shown in the preview.
- The run directory contains
  `*.source.png`, `*.average.png`, `*.protected.png`, `*.diff.png`,
  `*.average.qa.png`, `*.protected.qa.png`, `*.report.json`,
  `*.report.md` and `*.preview.html`.

## How thin-line protection works

The protected path is a modification of the ordinary area average, not a
second resampler:

1. `coverage` = alpha / 255.
2. **Line cores** are a local decision. A pixel is a core when its contrast
   against any 8-neighbour (or its central-difference gradient) exceeds
   `max(0.18, 0.28 × local peak)`. A 1 px hairline jumps the full range and is
   a core even when faint; a wide soft ramp has small contrast everywhere and
   stays **soft**. Cores are grown by one pixel inside ink so thick strokes
   are protected through their interior.
3. Protection weight is 1 on cores, feathered to 0 over `supportRadius`
   pixels, and 0 on pixels without ink. **Distance is measured to the nearest
   core, not to any ink**, so an isolated soft shadow keeps weight 0.
4. In the protected resample, an output pixel whose source footprint contains
   weight moves its alpha toward the strongest **protected** source pixel in
   that footprint. Soft pixels in the same footprint are never chosen as the
   peak, and pixels with no weight take the ordinary result unchanged.

Consequences that are tested:

- changes are confined to the protected band (reported as
  `protectionLocality.locality`, asserted to be 1.0);
- soft pixels farther than the support radius from any line are bit-identical
  between ordinary and protected (`softIntegrity`);
- lines get measurably stronger (`retention.lift`).

## Protect / ignore regions

Regions are plain JSON in **source-image pixels**, so they diff, review and
survive in version control. Coordinates are optional-normalised.

```json
{
  "protect": [
    { "x": 20, "y": 90, "width": 80, "height": 70, "label": "mid crossing" }
  ],
  "ignore": [
    { "x": 320, "y": 10, "width": 70, "height": 70, "label": "parallel pair" },
    { "x": 0.1, "y": 0.1, "width": 0.1, "height": 0.1, "unit": "normalized" }
  ]
}
```

- `protect` forces weight 1 inside the rectangle.
- `ignore` forces weight 0 and wins over `protect` (explicit exclusion is the
  safer precedence).
- Regions fully outside the canvas are dropped and listed in
  `report.mask.dropped`; partial overlaps are clipped.
- `masks/diagonal-demo.json` is a copyable example.

## Connectivity QA

The report answers "did a stroke that was connected become disconnected?" and
refuses to answer "yes" for strokes that were never connected:

1. Source ink uses hysteresis (`strong 0.5 / weak 0.06`) so anti-aliased
   fringes stay attached and isolated specks do not count.
2. Output ink uses a single **visibility floor** (default 0.25 alpha). A dip
   below that alpha reads as a gap; using hysteresis on the output would
   silently re-bridge faint gaps and hide the defect.
3. A source component is a break candidate **only if its pixels map into two
   or more output components**. Two strokes that were separate in the source
   are different components, so they can never produce this condition — this
   is the structural guard against false positives on intentionally broken
   strokes.
4. The break is localised to the nearest pixel pair between two output
   components, reported as a small source-space box, a source point, an
   output point, the gap in output pixels, and the pieces it split into.

A stroke that disappears completely is reported as `lost`, not `break`.
Output components that merge separate source strokes are reported as
`merge`, informational only. Report fields: `report.{average,protected}.qa`.

## Reproducible samples

`samples/generate.js` draws everything from geometry (no copied assets) and
writes `samples/manifest.json` with the ground truth: stroke endpoints, soft
band geometry, the intentional gap, the hidden-undercolour region.

| sample | content |
| --- | --- |
| `diagonal` | 451×299, thin diagonals, crossings, a deliberately pre-broken stroke, strokes touching all edges |
| `crossing` | 360×240, fan of hairlines crossed by two long strokes |
| `soft` | 400×260, hard hairline next to wide soft shadow bands and a halo |
| `edge` | 203×151, frame touching every border, corner diagonals, stale RGB under alpha=0 |

Every sample is exercised at odd and even target sizes, including targets
whose scale is not an integer (e.g. 113×75 from 451×299, 97×64 from 451×299,
51×38 from 203×151).

## Verdict checks

`report.verdict.checks` (and `npm test`) assert:

- `no-hidden-undercolour` — 0 transparent pixels with non-zero RGB.
- `protected-not-worse-for-connectivity` — protected breaks/lost ≤ ordinary.
- `soft-areas-untouched` — ≤ 2% of distant soft pixels changed (in practice
  0 for the sample set).
- `changes-confined-to-protection` — ≥ 98% of changed output pixels carry
  protection weight (in practice 100%).

## Evidence for this task

Running `npm run all` regenerates 13 runs. On the sample set:

| sample / size | ordinary breaks | protected breaks | core alpha (ordinary → protected) | soft changed |
| --- | --- | --- | --- | --- |
| diagonal 113×75 | 4 | 0 | 0.37 → 0.66 | 0/0 |
| diagonal 97×64 | 4 | 0 | 0.32 → 0.60 | 0/0 |
| crossing 90×60 | 1 | 0 | 0.38 → 0.68 | 0/0 |
| soft 100×65 | 0 | 0 | 0.43 → 0.73 | 0/823 |
| edge 61×45 | 0 | 0 | 0.34 → 0.59 | 0/0 |

Open `out/index.html` for the gallery, then any `*.preview.html` for a
side-by-side at actual pixel size (1× is the real size; 2/4/8× are integer
magnification).

## Layout

```
bin/lineart-shrink.js   CLI entry point
bin/make-gallery.js     builds out/index.html from run directories
src/png.js              dependency-free PNG decode/encode (RGBA8, straight alpha)
src/alignment.js        explicit source↔output coordinate map
src/mask.js             coverage, line-core classification, protect/ignore regions
src/resample.js         area-average and protected resample, difference image
src/connectivity.js     hysteresis mask + 8-connected component labelling
src/qa.js               source-anchored break/lost/merge analysis + QA markers
src/metrics.js          retention, soft integrity, locality, undercolour checks
src/pipeline.js         end-to-end orchestration + JSON/Markdown reports
src/preview.js          offline HTML preview at actual pixel size
samples/generate.js     procedural samples and ground-truth manifest
scripts/sweep.js        all samples × sizes + gallery (development evidence)
scripts/verify-manifest.js  asserts results against the sample ground truth
masks/                  example region mask files
```

## Limitations

- PNG decoding supports 8-bit, non-interlaced, non-palette images. Convert
  palette or 16-bit exports to 8-bit RGBA first (the error names the reason).
- The resampler targets downscaling. Upscaling is supported with bilinear
  filtering and a report warning, but thin-line reconstruction is a no-op
  there.
- Connectivity QA is 8-connected in 2D. A stroke that is connected only by a
  sub-threshold bridge is a judgement call controlled by `--visibility`;
  0.25 is the default chosen from the sample set and is written into every
  report.
