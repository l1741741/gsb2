"""Rendered comparison previews: direct upscale vs SDF reconstruction.

Geometry
--------
Both panels share one coordinate mapping.  The preview panel shows the
*padded* SDF canvas at ``zoom`` preview pixels per canvas pixel; the original
artwork is placed at ``(offset_x, offset_y) * zoom`` inside it.  Preview pixel
``p`` samples canvas coordinate ``(p + 0.5) / zoom``, exactly the centre of the
canvas pixel under it, so the source alpha and the SDF silhouette are aligned
sample-for-sample.

Stroke
------
Stroke width is a preview-pixel quantity, centred on the silhouette.  The SDF
panel compares it against ``|d| * zoom``.  Because fill coverage is computed
from ``d >= 0`` independently of the stroke, changing the stroke width never
moves the icon.  When the requested stroke reaches distances the texture
cannot represent, saturated samples (bytes 0/255 whose true distance is
outside ``±range``) are withheld, so invalid data is never painted as a solid
block; :func:`supported_ranges` reports the usable limit and is surfaced in
the image label and the returned metadata.
"""

from .distance import distance_to_seeds
from .pngcodec import Image
from .tinyfont import draw_text, text_height, text_width


class PreviewError(ValueError):
    pass


def parse_colour(colour, name="colour"):
    """Accept ``#rgb``, ``#rrggbb``, known names, or an (r, g, b) sequence."""
    if isinstance(colour, str):
        named = {
            "white": (255, 255, 255), "black": (24, 24, 24),
            "red": (240, 70, 70), "green": (70, 200, 100),
            "blue": (80, 140, 255), "cyan": (70, 220, 220),
            "yellow": (255, 220, 70), "gray": (150, 150, 150),
        }
        key = colour.strip().lower()
        if key in named:
            return named[key]
        s = key.lstrip("#")
        if len(s) == 3:
            s = "".join(c * 2 for c in s)
        if len(s) != 6:
            raise PreviewError("%s must be #rrggbb or a known name" % name)
        try:
            return tuple(int(s[i:i + 2], 16) for i in (0, 2, 4))
        except ValueError:
            raise PreviewError("%s must be #rrggbb or a known name" % name)
    try:
        if len(colour) < 3:
            raise PreviewError("%s must have three channels" % name)
        return tuple(min(255, max(0, int(c))) for c in colour[:3])
    except TypeError:
        raise PreviewError("%s must be a colour" % name)


class PreviewSettings:
    def __init__(self, zoom=8.0, fill="#ffffff", stroke_width=0.0,
                 stroke_color="#202020", background="#1c2028", mode="both",
                 label=True, source_filter="bilinear"):
        if float(zoom) < 0.25:
            raise PreviewError("zoom must be at least 0.25")
        if source_filter not in ("nearest", "bilinear"):
            raise PreviewError("source_filter must be nearest or bilinear")
        self.zoom = float(zoom)
        self.fill = parse_colour(fill, "fill")
        self.stroke_width = max(0.0, float(stroke_width))
        self.stroke_color = parse_colour(stroke_color, "stroke colour")
        self.background = parse_colour(background, "background")
        if mode not in ("both", "sdf", "source"):
            raise PreviewError("mode must be both, sdf, or source")
        self.mode = mode
        self.label = bool(label)
        self.source_filter = source_filter


# --------------------------------------------------------------- sampling
def preview_to_canvas(f, zoom):
    """Preview coordinate (float px) -> canvas coordinate."""
    return f / zoom


def sample_source_alpha(icon, fx, fy, zoom, source_filter="bilinear"):
    """Original artwork alpha (0..1) at a preview coordinate."""
    sx = preview_to_canvas(fx, zoom) - icon.offset_x
    sy = preview_to_canvas(fy, zoom) - icon.offset_y
    if source_filter == "nearest":
        px = int(sx // 1)
        py = int(sy // 1)
        if 0 <= px < icon.src_width and 0 <= py < icon.src_height:
            return icon.src_alpha[py * icon.src_width + px] / 255.0
        return 0.0
    return icon.source_alpha_at(sx, sy) / 255.0


def sample_sdf_distance(icon, fx, fy, zoom):
    """Signed distance in *preview pixels* at a preview coordinate."""
    return icon.sample_distance(preview_to_canvas(fx, zoom),
                                preview_to_canvas(fy, zoom)) * zoom


def sample_sdf_encoded(icon, fx, fy, zoom):
    return icon.sample_encoded(preview_to_canvas(fx, zoom),
                               preview_to_canvas(fy, zoom))


# ---------------------------------------------------------------- support
def supported_ranges(icon, zoom, stroke_width):
    """Describe the geometry the encoded field can express at this zoom.

    A byte carries ``distance_range`` source pixels, so the representable
    band around the outline is ``±range*zoom`` preview pixels.  A centred
    stroke of width ``w`` needs ``w/2`` preview pixels on each side.  When the
    artwork itself reaches deeper than the encoded range, the interior is
    also reported as truncated.
    """
    limit = icon.distance_range * zoom
    half = stroke_width / 2.0
    outer_ok = half <= limit
    interior_truncated = bool(icon.clamped_inner) and not icon.empty
    ok = outer_ok and not (interior_truncated and stroke_width > 0)
    if interior_truncated:
        message = ("INTERIOR EXCEEDS RANGE %dPX; SUPPORT +/-%.1fPX"
                   % (icon.distance_range, limit))
    else:
        message = ("SUPPORT +/-%.1fPX (RANGE %d * ZOOM %g); STROKE NEEDS %.1fPX"
                   % (limit, icon.distance_range, zoom, half))
    return {
        "limit_px": limit,
        "stroke_half_px": half,
        "ok": ok,
        "outer_ok": outer_ok,
        "interior_truncated": interior_truncated,
        "message": message,
    }


# ---------------------------------------------------------------- rendering
def _blend(image, px, py, rgb, alpha):
    if alpha <= 0 or px < 0 or py < 0 or px >= image.width or py >= image.height:
        return
    o = (py * image.width + px) * 4
    dst = image.pixels
    a = min(1.0, max(0.0, alpha))
    for c in range(3):
        dst[o + c] = int(dst[o + c] * (1.0 - a) + rgb[c] * a + 0.5)
    dst[o + 3] = 255


def _label(image, text, x, y):
    if x >= image.width or y + text_height(2) > image.height:
        return
    while text and text_width(text, 2) > image.width - x:
        text = text[:-1]
    if text:
        draw_text(image, x, y, text, colour=(220, 224, 232), scale=2)


def preview_size(icon, settings):
    panels = 2 if settings.mode == "both" else 1
    cell_w = max(1, int(round(icon.width * settings.zoom)))
    cell_h = max(1, int(round(icon.height * settings.zoom)))
    gap = 12 if panels == 2 else 0
    return cell_w, cell_h, gap, panels


def _source_stroke_mask(icon, settings, cell_w, cell_h):
    """Preview-resolved band around the source contour, as 0..1 coverage.

    The contour is the threshold mask at preview resolution; a Euclidean
    distance in preview pixels puts the band around it, matching the width
    and centre of the SDF panel.  Only the region that can possibly be in
    band (artwork bbox grown by half the stroke) is evaluated.
    """
    half = settings.stroke_width / 2.0
    if half <= 0:
        return None
    z = settings.zoom
    out = [0.0] * (cell_w * cell_h)
    # Bounding window in preview pixels, padded by the band and 1 px.
    x0 = max(0, int((icon.offset_x - 1) * z) - 1)
    y0 = max(0, int((icon.offset_y - 1) * z) - 1)
    x1 = min(cell_w, int((icon.offset_x + icon.src_width + 1) * z) + 1)
    y1 = min(cell_h, int((icon.offset_y + icon.src_height + 1) * z) + 1)
    pad = int(half) + 2
    x0, y0 = max(0, x0 - pad), max(0, y0 - pad)
    x1, y1 = min(cell_w, x1 + pad), min(cell_h, y1 + pad)
    w, h = x1 - x0, y1 - y0
    if w <= 0 or h <= 0:
        return out
    mask = [False] * (w * h)
    for py in range(h):
        for px in range(w):
            a = sample_source_alpha(icon, x0 + px + 0.5, y0 + py + 0.5, z,
                                    settings.source_filter)
            mask[py * w + px] = a >= icon.threshold
    if not any(mask):
        return out
    has_outside = not all(mask)
    inside_dist = distance_to_seeds(mask, w, h) if has_outside else [0.0] * (w * h)
    outside_dist = distance_to_seeds([not v for v in mask], w, h)
    for py in range(h):
        for px in range(w):
            i = py * w + px
            d = outside_dist[i] if mask[i] else -inside_dist[i]
            # Half a preview pixel of anti-aliasing at each band edge.
            out[(y0 + py) * cell_w + x0 + px] = min(
                1.0, max(0.0, half - abs(d) + 0.5))
    return out


def render_preview(icon, settings):
    """Render the comparison board; returns ``(image, meta)``."""
    z = settings.zoom
    cell_w, cell_h, gap, panels = preview_size(icon, settings)
    label_h = (text_height(2) + 6) * 2 if settings.label else 0
    total_w = cell_w * panels + gap
    total_h = cell_h + label_h
    if total_w * total_h > 64_000_000:
        raise PreviewError("preview is too large (%dx%d); lower the zoom"
                           % (total_w, total_h))
    out = Image(total_w, total_h, bytearray(total_w * total_h * 4))
    bg = settings.background
    for i in range(total_w * total_h):
        out.pixels[i * 4:i * 4 + 4] = bytes((bg[0], bg[1], bg[2], 255))
    if gap:
        for y in range(total_h):
            for x in range(cell_w, cell_w + gap):
                o = (y * total_w + x) * 4
                out.pixels[o:o + 4] = bytes((70, 76, 90, 255))

    panels_seq = []
    if settings.mode in ("both", "source"):
        panels_seq.append(("source", 0))
    if settings.mode in ("both", "sdf"):
        base = 0 if not panels_seq else cell_w + gap
        panels_seq.append(("sdf", base))

    fill = settings.fill
    stroke = settings.stroke_color
    half = settings.stroke_width / 2.0
    warning = None
    support = supported_ranges(icon, z, settings.stroke_width)
    # When the stroke cannot be honoured from the texture, show the SDF
    # panel's clipped band but also warn; never fill the unreachable band.
    source_stroke = _source_stroke_mask(icon, settings, cell_w, cell_h)

    for kind, base_x in panels_seq:
        # Distance outside the artwork's padded bbox + range is constant
        # ("far outside"); skip those pixels to keep large zooms fast.
        margin = int(icon.distance_range * z) + 2
        bx0 = max(0, int((icon.offset_x - 1) * z) - margin)
        by0 = max(0, int((icon.offset_y - 1) * z) - margin)
        bx1 = min(cell_w, int((icon.offset_x + icon.src_width + 1) * z) + margin)
        by1 = min(cell_h, int((icon.offset_y + icon.src_height + 1) * z) + margin)
        for py in range(by0, by1):
            for px in range(bx0, bx1):
                if kind == "source":
                    alpha = sample_source_alpha(icon, px + 0.5, py + 0.5, z,
                                                settings.source_filter)
                    if alpha > 0:
                        _blend(out, base_x + px, py, fill, alpha)
                    if source_stroke is not None:
                        sa = source_stroke[py * cell_w + px]
                        if sa > 0:
                            # Source-panel stroke is only a visual guide;
                            # unlike the SDF panel it is not limited by the
                            # texture's encoded range.
                            _blend(out, base_x + px, py, stroke, sa)
                else:
                    d = sample_sdf_distance(icon, px + 0.5, py + 0.5, z)
                    enc = sample_sdf_encoded(icon, px + 0.5, py + 0.5, z)
                    fa = min(1.0, max(0.0, d + 0.5))
                    if fa > 0:
                        _blend(out, base_x + px, py, fill, fa)
                    if half > 0:
                        # Clamp the requested half-width to what the texture
                        # can resolve.  A sample on an encoded endpoint stands
                        # for "range or beyond" and its decoded distance is
                        # not a trustworthy position, so it is left unpainted
                        # rather than turned into a filled block.  Saturated
                        # samples are only a range warning when the stroke
                        # actually reaches the encoded limit.
                        effective = min(half, support["limit_px"])
                        saturated = enc <= 0.5 or enc >= 254.5
                        if effective > 0 and not saturated:
                            sa = (min(effective, d + 0.5)
                                  - max(-effective, d - 0.5))
                            sa = min(1.0, max(0.0, sa))
                            if sa > 0:
                                _blend(out, base_x + px, py, stroke, sa)
                        if saturated and half >= support["limit_px"]:
                            warning = support["message"]

    if settings.label:
        y0 = cell_h + 3
        y1 = y0 + text_height(2) + 4
        _label(out, "SOURCE", 3, y0)
        if len(panels_seq) > 1:
            _label(out, "SDF", panels_seq[1][1] + 3, y0)
        status = "ZOOM %gX  STROKE %gPX  %s" % (
            z, settings.stroke_width,
            "OK" if support["ok"] else support["message"])
        _label(out, status, 3, y1)

    # A solid icon whose interior exceeds the encoded range can still be
    # previewed visually; the truncation is real and must be reported.
    if support.get("interior_truncated") and half > 0:
        warning = warning or support["message"]
    meta = {
        "zoom": z,
        "cell_width": cell_w,
        "cell_height": cell_h,
        "image_width": total_w,
        "image_height": total_h,
        "offset_x": icon.offset_x,
        "offset_y": icon.offset_y,
        "offset_preview_x": icon.offset_x * z,
        "offset_preview_y": icon.offset_y * z,
        "stroke_width_px": settings.stroke_width,
        "distance_range": icon.distance_range,
        "support": support,
        "invalid_values": not support["ok"] or warning is not None,
        "warning": warning or (None if support["ok"] else support["message"]),
    }
    return out, meta
