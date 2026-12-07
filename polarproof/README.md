# Polarproof — 四角度偏振离线校样

Dependency-free Python tooling for proofing glaze reflections on ceramic
surfaces from four linear grayscale PNGs shot with the polarizer at
**0°, 45°, 90°, 135°** (180° periodicity). No third-party packages are
required; the PNG codec (8/16-bit grayscale) is implemented on the standard
library so it runs on a locked-down machine without NumPy or Pillow.

## Requirements

- Python 3.10 or newer.
- Four same-size, already aligned linear grayscale PNGs (bit depth 8 or 16,
  all four sharing the same bit depth).

## What it computes

At every pixel the four angle samples are fit to

```
I(θ) = mean + a·cos(2θ) + b·sin(2θ)
mean      = (I0 + I45 + I90 + I135) / 4
amplitude = hypot(a, b),  a = (I0 − I90)/2,  b = (I45 − I135)/2
peak      = atan2(b, a) / 2, wrapped into [0, 180)
minimum   = mean − amplitude
```

Each pixel gets one of three classes, used consistently in the masks,
statistics and sample table:

| Class | Meaning |
| --- | --- |
| `bright_spot` | reliable fit, modulation resolved, peak angle reported |
| `angle_uncertain` | reliable fit but modulation/mean below `--angle-threshold` (default 5 %); peak angle left blank |
| `not_estimable` | at least one angle is clipped at the codec ceiling or lies outside a supplied validity mask; no peak angle, but the float data and a viewable reference are retained |

The reflection-suppressed reference is `mean − reduction·amplitude`
(`--reduction`, default `1.0` = estimated minimum brightness, `0.0` = keep
the mean). Negative results are clamped to zero and counted in
`negative_clip_count`. Uniform bright markers (angle-uncertain pixels above
`--uniform-threshold` of full scale, e.g. white labels) keep their mean
brightness unless `--no-preserve-uniform` is passed.

## Usage

From this directory (or `pip install -e .` once, then drop the `PYTHONPATH`):

```sh
# 1. Rebuild the synthetic sample set (four 16-bit frames).
PYTHONPATH=. python3 -m polarproof make-samples -o build/samples

# 2. Run the proofing pipeline.
PYTHONPATH=. python3 -m polarproof process \
  build/samples/sample_000.png build/samples/sample_045.png \
  build/samples/sample_090.png build/samples/sample_135.png \
  -o build/proof \
  --points "spot_peak30:18:18,white_marker:24:24,clip_peak30:86:18,background:64:100"
```

### Integer-pixel alignment

`--shifts dx:dy,...` takes one shift per input. An output pixel then samples
each input at `(x−dx, y−dy)`. Processing is restricted to the common overlap
and `report.json` records that region's position in image 0:

```sh
PYTHONPATH=. python3 -m polarproof process f0.png f45.png f90.png f135.png \
  -o build/proof --shifts "2:1,0:0,0:0,-1:0"
```

`--masks a.png,b.png,c.png,d.png` supplies optional per-input validity masks
(nonzero = valid, in each input's own coordinates). Masked-out pixels stay
visible in the outputs but are classified `not_estimable`.

## Outputs (in `-o` directory)

| File | Content |
| --- | --- |
| `reflection_intensity.png` | reflection strength = modulation amplitude normalized to full scale |
| `reference_suppressed.png` | weak-reflection reference, clamped to the codec range |
| `mean_brightness.png` | fitted mean level |
| `peak_angle.png` | peak angle 0–180° mapped to 0–full scale; black where unresolved |
| `classification.png` | 0 = bright spot, 128 = angle uncertain, 255 = not estimable |
| `mask_overexposed.png` / `mask_outside_valid.png` / `mask_reliable.png` / `mask_preserved_uniform.png` | per-cause binary masks |
| `summary.csv` | per-class counts/fractions, mean/amplitude ranges, circular-mean peak angle, and clamp counts |
| `sample_table.csv` | per-point four-angle values, fit products, class and reference values |
| `report.json` | parameters, common region in image-0 coordinates, output paths and counts |

## Rebuildable sample set

`make-samples` renders a 128×128 16-bit plate with three checkable features:

1. `spot_peak30` — polarized patch, mean 28000, amplitude 14000, **known peak
   angle 30°**.
2. `white_marker` — constant 58000 white marker inside that patch, identical
   in all four frames, so uniform-marker preservation can be verified.
3. `clip_peak30` — same modulation as the spot, but only its 0° frame is
   forced to 65535; it must come out `not_estimable` while keeping viewable
   reference data.

The sample table can be checked directly against the three features:

```sh
cat build/proof/sample_table.csv
```

## Verify

```sh
python3 -I -m unittest discover -s tests -v
```

The 23 tests cover the PNG codec (round-trips, 16-bit endianness, the linear
gamma chunk, rejection of color PNGs), shift/common-region math, the
four-angle fit, all three pixel classes, negative-value clamping, uniform
marker preservation, validity masks, and the end-to-end CLI including the
synthetic sample set.

## Layout

```
polarproof/
  pngio.py      # zero-dependency 8/16-bit grayscale PNG reader/writer
  arrays.py     # float planes, masks, display-range mapping
  alignment.py  # shift parsing, common-region intersection
  fit.py        # four-angle cosine fit, classification, suppression
  stats.py      # per-class summary and local sample table
  samples.py    # rebuildable synthetic four-frame scene
  cli.py        # `process` and `make-samples` subcommands
tests/
  test_polarproof.py
```
