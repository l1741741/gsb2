# nightstack

Reference-aligned stacking of short-exposure **linear grayscale PNG** night
frames. It writes a reference stack, a valid-frame-count image and a per-frame
rejection mask, plus a JSON record of every frame's shift, exposure, bad
pixels and contribution.

No third-party packages are needed: the tool ships its own small PNG
reader/writer and uses only the Python standard library. Python 3.9 or newer.

```
nightstack/
  __main__.py        python3 -m nightstack
  cli.py             command line
  engine.py          alignment, combination, rejection, queries
  nightpng.py        8/16-bit grayscale PNG read/write
  samples/           committed synthetic sample set + verifier
  tests/             unit tests
```

## Quick start

Stack the committed sample set:

```sh
python3 -m nightstack \
  --manifest nightstack/samples/manifest.json \
  --out /tmp/nightstack-sample \
  --query 11,9 --query 30,35 --query 2,2
```

Check the sample's contract (trail gone, faint stars kept, bad pixel absent,
thin-data corner marked):

```sh
python3 nightstack/samples/verify_samples.py
```

Run the tests:

```sh
python3 -m unittest discover -s nightstack/tests -t .
```

## Coordinate convention

The frame given by `--reference` defines the output grid. Each frame has an
**integer shift** `(dx, dy)` with one meaning everywhere:

```
output(x, y)  reads frame(x + dx, y + dy)
frame(fx, fy) belongs to reference(fx - dx, fy - dy)
```

So if a star sits at reference `(20, 18)` and the frame is shifted by
`(3, 1)`, the star is at frame `(23, 19)` and the shift is written `3 1`.
The same mapping is used for pixel values **and** mask decisions, which is
why a bad pixel cannot drift to another output pixel.

## Exposure convention

Every usable sample is divided by `exposure / reference_exposure` before it is
compared or combined. Exposures are relative (`1.0` means "same as the
reference"); the output is in reference-frame sample units. No pedestal
subtraction and no nonlinear stretch is applied — inputs must be linear.

Frames must share dimensions and bit depth. 8-bit and 16-bit inputs can
produce an 8-bit or 16-bit output (`--out-bit-depth`); the default matches the
input depth.

## Command line

```sh
python3 -m nightstack \
  --frame    a.png  0  0 1.0 \
  --frame    b.png  3  1 0.8 \
  --frame    c.png -2  2 1.2 \
  --bad-mask d.png  5 -1 0.9 masks/d.png \
  --reference 0 \
  --min-valid 3 \
  --out run1 \
  --query 11,9 --query-file queries.txt
```

* `--frame PATH DX DY EXPOSURE` — repeatable.
* `--bad-mask PATH DX DY EXPOSURE MASK` — same, plus a grayscale mask PNG;
  any nonzero mask pixel is a known bad pixel and is excluded.
* `--manifest FILE` — JSON list of `{"path", "dx", "dy", "exposure",
  "bad_mask"?, "id"?}`. Relative paths are resolved against the manifest's
  directory. CLI frames are appended after manifest frames.
* `--reference N|PATH|ID` — output grid, default `0`.
* `--min-valid N` — minimum valid samples, default 3.
* `--clip-k K` — rejection threshold in units of the robust scale and the
  estimated frame noise, default 4.
* `--sigma-floor S` — absolute minimum rejection threshold in reference
  sample units, default 6.
* `--outlier-min-samples N` — below this many usable samples no rejection is
  attempted, default 3.
* `--modes mean,robust` — either or both. The mean/robust comparison summary
  is written only when both are requested.
* `--query X,Y` / `--query-file FILE` — reference coordinates to explain
  (one `x y` or `x,y` per line, `#` comments allowed).

Exit status is 2 for bad input (missing frame, size/depth mismatch, unknown
mode, query outside the output).

## Outputs

In `--out`:

| file | meaning |
| --- | --- |
| `stack_mean.png` | plain average of all usable samples |
| `stack_robust.png` | average after transient rejection |
| `count_mean.png`, `count_robust.png` | number of samples actually combined per output pixel (the valid-frame-count image) |
| `status_mean.png`, `status_robust.png` | per-pixel status code (see below) |
| `transient_<mode>.png` | rejected transient samples per output pixel |
| `coverage.png` | usable samples in bounds, bad pixels excluded |
| `bad_samples.png` | known-bad samples excluded per output pixel |
| `masks/<mode>/frame_<id>.png` | per-frame mask in **frame** coordinates |
| `masks/<mode>/aligned_<id>.png` | the same mask in **reference** coordinates |
| `stack_info.json` | shifts, exposures, stats, bad-pixel positions, query results, mask legend |

Mask values (`masks/*.png`):

```
0  used
1  transient rejected by the outlier test
2  known bad pixel (from the supplied mask)
3  outside the output area for this shift
```

Status values (`status_*.png`):

```
0  ok
1  insufficient valid samples (fewer than --min-valid)
2  no valid samples at all
```

When a pixel is insufficient, its count and status are still written but its
brightness is 0, so it cannot be mistaken for real sky. A pixel with no valid
samples is likewise written as 0 with status 2.

### Why a bad pixel never becomes a new bright spot

A bad pixel is excluded **before** the shift is applied: the mask is consulted
at the frame coordinate `(x + dx, y + dy)` that would be read. It is therefore
never blended into `output(x, y)`. `stack_info.json`'s `bad_pixels` array lists
each defect in both grids:

```json
{"frame": "f1", "frame_x": 10, "frame_y": 40,
 "reference_x": 10, "reference_y": 40,
 "reference_in_output": true, "mask_value": 255}
```

`masks/<mode>/frame_<id>.png` keeps the defect at its original frame position
and `aligned_<id>.png` shows where that frame pixel lands in the output, both
marked `2`.

### Robust rejection

For each output pixel the usable normalized samples are compared with their
**median**. A source present in every frame lifts the median exactly as it
lifts the frames, so it is kept — including a faint difference of only a few
counts above the background. A bright event present in a minority of frames
does not move the median and is rejected when it exceeds

```
threshold = max(clip_k * corrected_MAD, clip_k * frame_noise, sigma_floor)
```

The MAD is corrected for small sample counts (3–16 samples), and the frame
noise is estimated from the median of horizontal neighbour differences over
all frames. This keeps ordinary noise from being rejected at most pixels
while still removing a bright trail. If fewer than `--outlier-min-samples`
usable samples exist, no rejection is attempted.

`--min-valid` applies per mode: for `mean` it compares the usable sample
count; for `robust` it compares the post-rejection count.

`stack_info.json` reports `mean_vs_robust` with the number of differing
pixels, the largest difference and the coordinates where the mean is
brightest above the robust stack — i.e. exactly where transients were
suppressed.

### Querying individual coordinates

`--query 20,18` prints, per frame, the frame coordinate read, the raw value,
the normalized value, and whether it was used, rejected, known-bad or outside
the frame. The same records are in `stack_info.json` under `queries`, so a
layout artist can audit a specific point without re-reading pixels.

## Synthetic sample set

`nightstack/samples/` is committed and small (64×48, 16-bit, 6 frames + 6
masks). It is generated by `make_samples.py` from fixed parameters recorded in
`params.json`:

* a constant sky background of 1000 counts plus Gaussian noise (σ 6);
* five faint stars (12–30 counts above background) present in every frame at
  the same sky coordinates;
* a single-frame bright diagonal trail (peak 700 counts);
* a hot pixel (60000 counts) in one frame, declared in its bad mask;
* masked edge strips in four frames that overlap over the reference top-left
  corner, leaving only two valid samples there.

Expected outcome, checked by `verify_samples.py`:

* `stack_mean.png` shows the trail; `stack_robust.png` does not;
* the faint stars survive the robust stack (each within its generated peak);
* the hot pixel appears in neither stack and stays marked bad in both grids;
* the thin data corner has 2 samples and is marked insufficient.

Regenerate the sample (only needed if the generator changes; commit the
resulting PNGs):

```sh
python3 nightstack/samples/make_samples.py
```

The generator is deterministic, so regenerating reproduces the committed
frames, masks, manifest and params byte-for-byte.

## What this is not

* It does not estimate shifts: integer shifts must be supplied.
* It does not subtract a dark frame, flat-field, or apply gamma; inputs are
  assumed linear.
* It does not interpolate sub-pixel alignment or resample; output pixels
  always come from whole input pixels.
* Robust rejection is only meaningful when a transient covers a minority of
  frames; a persistent bright line is treated like any other persistent
  source.
