# Mural Patch Compositing

A dependency-free Python command for pasting a repaired patch back onto a
base image. It takes local RGB PNGs plus a per-patch grayscale mask, supports
plain transparent overlay and two seam-aware fusion modes, and writes the
result, a selection preview and a JSON report with seam-error data.

No third-party packages are required: PNG decoding and encoding are
implemented in `mural_composite/pngio.py` (8-bit, non-interlaced; RGB for
images, grayscale for masks and an expanded palette input for convenience).

## Requirements

- Python 3.10 or newer.
- 8-bit non-interlaced PNGs. Base and patches must be RGB (colour type 2).
  Masks must be grayscale (colour type 0); RGB/RGBA masks are refused rather
  than silently reinterpreted.

## Quick start

From this repository root:

```sh
python3 -m mural_composite \
    --base samples/base.png \
    --layer samples/patch.png:samples/mask.png:-24,16:illumination \
    --out-dir out
```

Or in single-patch form:

```sh
python3 -m mural_composite \
    --base base.png --patch patch.png --mask mask.png \
    --offset -24,16 --mode edge --out-dir out
```

`--layer` is repeatable and is composited left to right. Each later layer is
solved against the output of the previous layer, so two patches meeting at the
same seam use the updated base. Layer syntax is
`PATCH:MASK:X,Y:MODE`; `--patch/--mask/--offset/--mode/--name` is the
single-patch shorthand. Modes are `overlay`, `illumination` and `edge`.

Inputs:

- base: RGB PNG; its pixel size is the exported canvas size.
- patch: RGB PNG of any size.
- mask: grayscale PNG of the same size as the patch. Values 0..255.
- offset: integer `x,y`, the patch's top-left position on the canvas. Negative
  offsets are allowed.

## Output

For the default `--report-name report`:

- `report_result.png` - final canvas, base pixel size.
- `report_preview.png` - selection overlay. Each patch is tinted in its own
  colour, its true selection outline is solid, its clipped canvas
  intersection is dashed, and the canvas border is yellow.
- `report.json` - report, one entry per layer in input order.
- `report_<layer>_mask.png` - the mask placed on the canvas (alpha 0 outside).
- `report_<layer>_fused.png` - fused values before mask blending, useful for
  checking a fade band against the result.

The report carries, per layer: mode, offset, the patch's canvas intersection,
coverage counts, region and hole counts, boundary edge count, solver
iterations, seam-error summary, alpha-band summaries and notes about special
cases.

## Fusion modes

All three modes share the same blend contract:

```
result = base + (mask / 255) * (fused - base)
```

so a mask value of 0 leaves the base pixel byte-for-byte unchanged, and a
non-zero mask value reproduces its fade deterministically.

- `overlay` - plain transparent compositing; the patch pixels appear as-is
 (paper tone included).
- `illumination` - gradient-domain (Poisson) fusion. Only the patch's local
  illumination gradients are transplanted, so the paper-tone difference
  disappears while fine texture survives. Each connected mask region is
  solved with the surrounding base pixels as boundary values.
- `edge` - the same solve, but every edge pair takes the stronger gradient of
  the patch and base. This keeps a strong base contour or seam that crosses
  the selection instead of erasing it, while still hiding the tone difference.

Special cases, all reported in `notes`:

- mask regions that are disconnected are solved independently;
- holes enclosed by a selection are left untouched and counted;
- a patch (or mask region) clipped by the canvas keeps the actual intersection;
  the canvas edge uses a no-flux condition, so the solve continues with
  constant colour rather than inventing values;
- a selection covering the whole canvas has no boundary, so the Neumann system
  is weakly anchored to the base mean tone to stay unique and stable;
- a one-pixel selection has no interior gradient: overlay copies the patch
  pixel, the fused modes fall back to the base tone.

## Rebuildable sample

```sh
python3 -m mural_composite.sample --out-dir samples
```

This writes `samples/base.png`, `samples/patch.png` and `samples/mask.png`,
then one output per fusion mode and `samples/comparison.json`. The sample
contains:

- paper-tone mismatch: the patch weave is on paper visibly darker than the
  base;
- a diagonal weave in the patch so texture loss is visible;
- a mask with two disjoint regions, a one-pixel enclosed hole and a linear fade
  band;
- an offset that pushes part of the patch off the canvas;
- a dark horizontal line across the base, crossing the selection.

Reproduce the comparison from the sample outputs:

```sh
python3 -m mural_composite.sample --out-dir samples
```

The sample report compares, for each mode:

- outside-selection pixels: how many are byte-identical to the base;
- inside-selection texture over the base: how much weave contrast survives;
- crossing-line contrast: how much of the base's dark line remains;
- mean distance from the base tone: how much paper-tone mismatch remains;
- seam error at the selection boundary.

Representative result on the checked-in reproduction:

```
overlay      seam 38.82  outside identical 14357/14357  texture +15.99  line contrast  65.75  tone distance 41.81
illumination seam 10.45  outside identical 14357/14357  texture +14.28  line contrast  31.79  tone distance 13.02
edge         seam 10.33  outside identical 14357/14357  texture +14.32  line contrast 171.79  tone distance 11.10
```

Read it as: mask-0 pixels never change; both fused modes shrink the tone
mismatch from 41.8 to about 11-13 levels while retaining almost all weave
contrast; edge mode keeps the crossed base line, illumination washes it out.

## Tests

```sh
python3 -m unittest discover -s tests
```

The suite covers PNG round-trips and rejected encodings, the mask-0
invariant in every mode, fade-band reproduction against the mask value,
holes, disjoint regions, off-canvas clipping, full-canvas and one-pixel
selections, layer ordering against the previous result, and the CLI
artefacts.

## Scope

This is a local sample compositor for modest images (the command refuses
bases over 4 megapixels) and pure Python solving; it is not a production
retouching tool and does not add colour management, alpha PNGs or resampling.
