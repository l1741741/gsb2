"""Show-through estimation and the conservative cleaning pass.

The physical model is simple and deliberately conservative:

    front = paper_level - g * (back_paper - back_ink)

where ``g`` is how strongly the back page's darkness reaches the front.  ``g``
is estimated on paper that carries show-through only (the calibration regions),
so front ink inside those regions would bias the estimate -- mark clean paper as
``paper`` and show-through-only paper as ``calibrate``.

The cleaning pass never invents detail:

* pixels outside the back page's coverage are left untouched;
* dark front ink (and every ``protect`` region) is held back;
* pixels that stay noticeably darker than paper after removing the modelled
  show-through are left in place but flagged as *uncertain*, because light front
  text and under-estimated show-through look identical there.
"""

from __future__ import annotations

import math

from .geometry import sample_bilinear


class CleanError(ValueError):
    """Raised when calibration cannot produce a usable estimate."""


def _percentile(values, q):
    if not values:
        raise CleanError("样本为空")
    ordered = sorted(values)
    if len(ordered) == 1:
        return float(ordered[0])
    pos = q * (len(ordered) - 1)
    lo = int(math.floor(pos))
    hi = int(math.ceil(pos))
    if lo == hi:
        return float(ordered[lo])
    frac = pos - lo
    return float(ordered[lo]) * (1 - frac) + float(ordered[hi]) * frac


def mask_stats(ink, mask):
    """Return ``(mean, median, min, max, count)`` of pixels under a mask."""
    values = [ink[i] for i, flag in enumerate(mask) if flag]
    if not values:
        raise CleanError("标注区域为空或不落在图像内")
    return {
        "mean": sum(values) / len(values),
        "median": _percentile(values, 0.5),
        "min": min(values),
        "max": max(values),
        "count": len(values),
    }


def estimate_levels(front_ink, paper_mask, calibrate_mask):
    """Paper level and show-through level, both read from the front image.

    The paper level uses a high percentile rather than the median: paper is the
    lightest thing on the page, and a few specks or a stray annotation should
    not pull "clean paper" down towards the show-through.
    """
    paper = mask_stats(front_ink, paper_mask)
    show = mask_stats(front_ink, calibrate_mask)
    paper_level = _percentile(
        [front_ink[i] for i, f in enumerate(paper_mask) if f], 0.75
    )
    show_level = show["median"]
    if paper_level <= show_level:
        raise CleanError(
            "校准区比纸底更深 (paper=%.1f, calibrate=%.1f)；校准区应只含透字"
            % (paper_level, show_level)
        )
    return {
        "paper_level": paper_level,
        "show_level": show_level,
        "paper_stats": paper,
        "calibrate_stats": show,
        "contrast": paper_level - show_level,
    }


def back_paper_level(back_image, back_paper_mask):
    """Median of the back paper region, in back sample units."""
    return mask_stats(back_image.pixels, back_paper_mask)["median"]


def fit_gain(front_ink, back_image, paper_level, calibrate_mask, table,
             back_paper, max_samples=20000):
    """Least-squares gain on calibration pixels.

    Model ``front_obs = paper_level - g * (back_paper - back_obs)`` with
    ``g >= 0``.  Only calibration pixels whose mapped back position exists take
    part.  A gain near 1 means the back ink arrives at full contrast.
    """
    xs = []
    ys = []
    eligible = 0
    for i, flag in enumerate(calibrate_mask):
        if flag and table[i] is not None:
            eligible += 1
    if eligible == 0:
        raise CleanError(
            "校准区没有落在背页范围内的像素；请检查翻页方向、控制点或校准标注"
        )
    stride = max(1, eligible // max_samples)
    seen = 0
    for i, flag in enumerate(calibrate_mask):
        if not flag or table[i] is None:
            continue
        seen += 1
        if seen % stride:
            continue
        bx, by = table[i]
        depth = back_paper - sample_bilinear(
            back_image.pixels, back_image.width, back_image.height, bx, by
        )
        if depth <= 0:
            continue
        xs.append(depth)
        ys.append(paper_level - front_ink[i])

    if len(xs) < 8:
        raise CleanError(
            "校准区有效样本太少 (%d 个)，无法估计透字强度；请扩大校准区"
            % len(xs)
        )
    mean_x = sum(xs) / len(xs)
    mean_y = sum(ys) / len(ys)
    sxx = sum((x - mean_x) ** 2 for x in xs)
    if sxx <= 0:
        raise CleanError("校准区背页深度没有变化，无法估计透字强度")
    gain = sum((x - mean_x) * (y - mean_y) for x, y in zip(xs, ys)) / sxx
    if gain <= 0:
        raise CleanError(
            "校准区看不到可测的透字 (拟合增益 %.4f)；请检查翻页方向或校准区"
            % gain
        )
    ss_tot = sum((y - mean_y) ** 2 for y in ys)
    ss_res = sum(
        (y - (mean_y + gain * (x - mean_x))) ** 2 for x, y in zip(xs, ys)
    )
    r2 = 1.0 - ss_res / ss_tot if ss_tot > 0 else 1.0
    return {
        "gain": gain,
        "r2": r2,
        "samples": len(xs),
        "max_depth": max(xs),
        "residual_std": math.sqrt(ss_res / len(xs)),
    }


# Pixel status codes used in the change-range map.
STATUS_UNCHANGED = 0
STATUS_CLEANED = 1
STATUS_HELD = 2
STATUS_UNCOVERED = 3


def clean_page(front_image, back_image, table, gain, paper_level, back_paper,
               protect_mask, region_caps, strength=1.0, dark_ink_margin=0.55,
               uncertain_margin=0.035):
    """Run the per-pixel cleaning pass.

    Decision order for each pixel:

    1. Inside an operator ``protect`` polygon -> kept exactly as scanned.
    2. No back coverage (mapped position outside the back page) -> kept, and
       marked *uncovered* in the report and overlay.
    3. No back ink behind it -> nothing to remove.
    4. The modelled show-through explains (within ``uncertain_margin``) the
       whole observed darkness -> subtract the modelled amount, up to paper.
       A regional cap can hold part of it back, and capped residues stay
       flagged.
    5. Otherwise the pixel is darker than the model predicts, i.e. it carries
       front ink or show-through the fit under-estimated.  It is kept.
       A pixel at least ``dark_ink_margin`` of the full range below paper is
       confidently dark line-work and kept silently; a lighter pixel is kept
       but marked *uncertain* so a person compares it with the original.

    ``region_caps`` is ``[(mask, cap), ...]``; each cap is the maximum lightening
    in native levels inside that mask (the smallest cap wins where they overlap).
    ``strength`` scales the fitted gain so an operator can trial gentler or
    stronger cleaning on the same pair.

    Returns ``(cleaned_pixels, status, uncertain, applied_delta)``.
    """
    width = front_image.width
    height = front_image.height
    max_value = front_image.max_value
    dark_ink = dark_ink_margin * max_value
    uncertainty = uncertain_margin * max_value
    uncertain_floor = paper_level - uncertainty
    cleaned = list(front_image.pixels)
    status = bytearray(width * height)
    uncertain = bytearray(width * height)
    applied = [0] * (width * height)

    for i in range(width * height):
        value = front_image.pixels[i]
        if protect_mask[i]:
            status[i] = STATUS_HELD
            continue
        coords = table[i]
        if coords is None:
            status[i] = STATUS_UNCOVERED
            continue
        bx, by = coords
        depth = back_paper - sample_bilinear(
            back_image.pixels, back_image.width, back_image.height, bx, by
        )
        if depth <= 0:
            continue  # clean back paper: no show-through here

        observed = paper_level - value
        modelled = strength * gain * depth

        if observed <= modelled + uncertainty:
            delta = modelled
            cap = None
            for mask, limit in region_caps:
                if (mask is None or mask[i]) and (cap is None or limit < cap):
                    cap = limit
            if cap is not None and delta > cap:
                delta = cap
            if delta > observed:
                delta = observed
            if delta <= 0:
                status[i] = STATUS_HELD if cap is not None else STATUS_UNCHANGED
                continue
            cleaned[i] = int(round(value + delta))
            applied[i] = int(round(delta))
            status[i] = STATUS_CLEANED
            if cleaned[i] < uncertain_floor:
                uncertain[i] = 1
            continue

        # Observed darkness exceeds the model: front ink, or show-through the
        # fit could not capture.  Never subtract it.
        status[i] = STATUS_HELD
        if observed < dark_ink and value < uncertain_floor:
            uncertain[i] = 1

    return cleaned, status, uncertain, applied


def calibrate_compare(front_image, cleaned_pixels, calibrate_mask,
                      paper_mask):
    """Before/after statistics over calibration regions."""
    before = [front_image.pixels[i] for i, f in enumerate(calibrate_mask) if f]
    after = [cleaned_pixels[i] for i, f in enumerate(calibrate_mask) if f]
    if not before:
        raise CleanError("校准区为空，无法做前后对比")
    paper_before = [
        front_image.pixels[i] for i, f in enumerate(paper_mask) if f
    ]
    paper_after = [cleaned_pixels[i] for i, f in enumerate(paper_mask) if f]
    return {
        "calibrate_before": {
            "mean": sum(before) / len(before),
            "median": _percentile(before, 0.5),
        },
        "calibrate_after": {
            "mean": sum(after) / len(after),
            "median": _percentile(after, 0.5),
        },
        "paper_before": (
            sum(paper_before) / len(paper_before) if paper_before else None
        ),
        "paper_after": (
            sum(paper_after) / len(paper_after) if paper_after else None
        ),
    }
