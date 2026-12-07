"""Shutter accumulation in linear light with premultiplied alpha.

For every output frame the exposure window is split into intersections with
the input frames (see :mod:`shutter_export.timebase`).  Each intersection
contributes its normalized time weight ``w``.

The accumulation is done on *premultiplied linear-light* RGBA samples::

    P    = sum_i w_i * (linear_rgb_i * alpha_i)
    A    = sum_i w_i * alpha_i

The exported straight RGBA is then::

    alpha_out      = A
    rgb_out_linear = P / A          (where A > 0, else 0)

This is the key correctness property for transparent sequences: a source
pixel with ``alpha == 0`` contributes nothing to ``P`` no matter what RGB
its PNG stores (some exporters leave "hidden" garbage color in fully
transparent texels).  Those hidden colors can therefore never bleed into a
motion edge, and semi-transparent moving edges get physically meaningful
coverage alpha instead of dark/colored fringes from averaging straight RGB.

sRGB transfer functions are applied for decoding source PNGs and encoding
the export / preview.  Alpha is treated as linear coverage (PNG alpha is not
gamma encoded).
"""

from __future__ import annotations

import re

import numpy as np

from .timebase import SamplePlan

# sRGB transfer constants (IEC 61966-2-1).
_SRGB_LOW = 0.04045
_SRGB_GAMMA = 2.4
_SRGB_LINEAR_SLOPE = 12.92
_SRGB_LINEAR_THRESHOLD = 0.0031308
_SRGB_GAMMA_OFFSET = 0.055


def srgb_to_linear(values: np.ndarray) -> np.ndarray:
    """Convert an sRGB-encoded float array in [0, 1] to linear light."""
    values = np.asarray(values, dtype=np.float64)
    return np.where(
        values <= _SRGB_LOW,
        values / _SRGB_LINEAR_SLOPE,
        ((values + _SRGB_GAMMA_OFFSET) / (1.0 + _SRGB_GAMMA_OFFSET)) ** _SRGB_GAMMA,
    )


def linear_to_srgb(values: np.ndarray) -> np.ndarray:
    """Convert linear-light float values to sRGB encoding (clamped to [0,1])."""
    values = np.clip(np.asarray(values, dtype=np.float64), 0.0, 1.0)
    return np.where(
        values <= _SRGB_LINEAR_THRESHOLD,
        _SRGB_LINEAR_SLOPE * values,
        (1.0 + _SRGB_GAMMA_OFFSET) * np.power(values, 1.0 / _SRGB_GAMMA)
        - _SRGB_GAMMA_OFFSET,
    )


def _to_unit_float(rgba_u8: np.ndarray) -> np.ndarray:
    return np.asarray(rgba_u8, dtype=np.float64) / 255.0


def accumulate_shutter(
    source_frames: list[np.ndarray], plan: SamplePlan
) -> tuple[np.ndarray, np.ndarray]:
    """Return ``(premultiplied_color_sum P[H,W,3], alpha_sum A[H,W])``."""
    height, width = source_frames[0].shape[:2]
    color_sum = np.zeros((height, width, 3), dtype=np.float64)
    alpha_sum = np.zeros((height, width), dtype=np.float64)

    for contribution in plan.contributions:
        frame = source_frames[contribution.frame_index]
        sample = _to_unit_float(frame)
        linear_rgb = srgb_to_linear(sample[..., :3])
        alpha = sample[..., 3]
        weight = contribution.weight_float
        # Premultiply in linear light BEFORE temporal weighting.
        color_sum += weight * linear_rgb * alpha[..., None]
        alpha_sum += weight * alpha

    return color_sum, alpha_sum


def resolve_straight_rgba(
    color_sum: np.ndarray, alpha_sum: np.ndarray
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Un-premultiply and encode.

    Returns ``(rgba_u8[H,W,4], rgb_linear[H,W,3], alpha_out[H,W])`` where
    ``rgb_linear`` is the straight (un-premultiplied) linear color used for
    background compositing.  Fully covered-by-nothing pixels get RGB exactly
    zero, so hidden source colors cannot survive in the export.
    """
    alpha_out = np.clip(alpha_sum, 0.0, 1.0)
    rgb_linear = np.zeros_like(color_sum, dtype=np.float64)
    covered = alpha_sum > 1e-12
    rgb_linear[covered] = color_sum[covered] / alpha_sum[covered, None]
    rgb_linear = np.clip(rgb_linear, 0.0, 1.0)

    rgb_srgb = linear_to_srgb(rgb_linear)
    rgb_u8 = np.rint(rgb_srgb * 255.0).astype(np.uint8)
    alpha_u8 = np.rint(alpha_out * 255.0).astype(np.uint8)
    rgba_u8 = np.dstack([rgb_u8, alpha_u8])
    return rgba_u8, rgb_linear, alpha_out


def render_plan(
    source_frames: list[np.ndarray], plan: SamplePlan
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Render one plan to ``(rgba_u8, rgb_linear, alpha_out)``.

    A zero-shutter point sample returns the owning source frame byte-for-byte
    (no color round-trip), exactly as the spec requires.
    """
    if plan.point_sample:
        frame = source_frames[plan.contributions[0].frame_index]
        rgba_u8 = frame.copy()
        sample = _to_unit_float(rgba_u8)
        rgb_linear = srgb_to_linear(sample[..., :3])
        alpha_out = sample[..., 3]
        return rgba_u8, rgb_linear, alpha_out

    color_sum, alpha_sum = accumulate_shutter(source_frames, plan)
    return resolve_straight_rgba(color_sum, alpha_sum)


def composite_over_background(
    rgb_linear: np.ndarray,
    alpha_out: np.ndarray,
    background_srgb_u8: np.ndarray,
) -> np.ndarray:
    """Composite straight linear RGB over an sRGB-encoded background; return RGB u8."""
    background_linear = srgb_to_linear(_to_unit_float(background_srgb_u8))
    composed_linear = (
        rgb_linear * alpha_out[..., None]
        + background_linear * (1.0 - alpha_out[..., None])
    )
    composed_srgb = linear_to_srgb(composed_linear)
    return np.rint(np.clip(composed_srgb, 0.0, 1.0) * 255.0).astype(np.uint8)


_HEX_COLOR = re.compile(r"^#?([0-9a-fA-F]{6})$")
_RGB_TRIPLET = re.compile(r"^(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})$")


def parse_background(spec: str | None, size: tuple[int, int]) -> np.ndarray | None:
    """Build an sRGB uint8 background.

    Supported specs:

    * ``"checker"`` or ``"checker:<cell_px>"`` (default cell 16)
    * ``"#rrggbb"`` / ``"rrggbb"``
    * ``"r,g,b"`` (0-255)
    * ``"none"`` -> ``None`` (caller skips the preview)
    """
    if spec is None or spec == "none" or spec == "":
        return None

    width, height = size
    text = spec.strip()

    if text.lower().startswith("checker"):
        cell = 16
        if ":" in text:
            cell = int(text.split(":", 1)[1].strip())
        if cell < 1:
            raise ValueError("checker cell size must be >= 1")
        light = np.array((204, 204, 204), dtype=np.uint8)
        dark = np.array((128, 128, 128), dtype=np.uint8)
        y, x = np.mgrid[0:height, 0:width]
        mask = ((x // cell + y // cell) % 2).astype(bool)
        background = np.empty((height, width, 3), dtype=np.uint8)
        background[mask] = dark
        background[~mask] = light
        return background

    match = _HEX_COLOR.match(text)
    if match:
        value = int(match.group(1), 16)
        color = np.array(
            ((value >> 16) & 0xFF, (value >> 8) & 0xFF, value & 0xFF),
            dtype=np.uint8,
        )
        return np.broadcast_to(color, (height, width, 3)).copy()

    match = _RGB_TRIPLET.match(text)
    if match:
        channels = tuple(int(match.group(i)) for i in (1, 2, 3))
        if any(c > 255 for c in channels):
            raise ValueError(f"background channels must be in 0..255: {spec!r}")
        color = np.array(channels, dtype=np.uint8)
        return np.broadcast_to(color, (height, width, 3)).copy()

    raise ValueError(
        f"unsupported --background {spec!r}; use 'checker[:cell]', '#rrggbb' "
        "or 'r,g,b'"
    )
