"""Icon coverage -> signed distance field, plus sampling helpers.

Conventions
-----------
* A source pixel counts as *inside* when its alpha reaches the coverage
  threshold.  The icon boundary therefore sits between covered pixels and
  the first non-covered pixel.
* Continuous coordinates are centre-based: source pixel ``(x, y)`` centres on
  ``(x + 0.5, y + 0.5)``.  The padded canvas uses the same convention, and
  the artwork's placement in it is ``(offset_x, offset_y)`` pixels, so a
  canvas coordinate maps to a source coordinate by subtracting the offset.
* The signed distance is in source pixels: positive on the inside, negative
  on the outside; the zero level is the icon outline.
* The outer distance is measured against the silhouette, never against the
  image border.  Pixels outside the artwork rectangle are fully exterior,
  so an icon that touches its canvas edge does not grow a fake wall.
* Padding: by default enough margin on every side that the retained outer
  distance range is representable.
* To keep iso-contours smooth when zoomed, the field is baked from a
  supersampled coverage mask (bilinear alpha) and then sampled back onto the
  output grid.  The stored values are still true distances in source pixels.
* Encoding: a byte ``0..255`` spans signed distance ``-range`` .. ``+range``.
  The outline (distance 0) lands on 127.5, i.e. 128 after rounding.
"""

from .distance import distance_to_seeds
from .pngcodec import Image

ENC_MID = 127.5


class SDFError(ValueError):
    pass


class IconSDF:
    """Result of :func:`build_sdf`."""

    def __init__(self, width, height, field, offset_x, offset_y, src_width, src_height,
                 threshold, distance_range, inside_mask, src_alpha, meta=None):
        self.width = width
        self.height = height
        self.field = field                # flat list of encoded bytes
        self.offset_x = offset_x          # canvas coordinate of the artwork origin
        self.offset_y = offset_y
        self.src_width = src_width
        self.src_height = src_height
        self.threshold = threshold
        self.distance_range = distance_range
        self.inside_mask = inside_mask    # flat bool, source-sized
        self.src_alpha = src_alpha        # flat 0..255, source-sized
        self.meta = dict(meta or {})
        # Set by the caller after construction when a requested value cannot
        # be represented.  Never inferred from field bytes alone.
        self.clamped_inner = False
        self.clamped_outer = False

    # ---------------------------------------------------------------- queries
    @property
    def empty(self):
        return not any(self.inside_mask)

    @property
    def full(self):
        return all(self.inside_mask)

    def encoded_at(self, x, y):
        """Encoded byte at integer canvas *indices* (clamped)."""
        x = min(max(x, 0), self.width - 1)
        y = min(max(y, 0), self.height - 1)
        return self.field[y * self.width + x]

    def sample_encoded(self, cx, cy):
        """Bilinear sample of the encoded field at a canvas coordinate."""
        cx = min(max(cx, 0.0), self.width)
        cy = min(max(cy, 0.0), self.height)
        # Coordinates are centre-based; shift to index space.
        ix = cx - 0.5
        iy = cy - 0.5
        x0 = int(ix // 1) if ix >= 0 else -1
        y0 = int(iy // 1) if iy >= 0 else -1
        fx = ix - x0
        fy = iy - y0
        f = self.field
        w = self.width
        x1 = min(max(x0 + 1, 0), w - 1)
        y1 = min(max(y0 + 1, 0), self.height - 1)
        x0c = min(max(x0, 0), w - 1)
        y0c = min(max(y0, 0), self.height - 1)
        top = f[y0c * w + x0c] * (1 - fx) + f[y0c * w + x1] * fx
        bottom = f[y1 * w + x0c] * (1 - fx) + f[y1 * w + x1] * fx
        return top * (1 - fy) + bottom * fy

    def sample_distance(self, cx, cy):
        """Bilinear signed distance (source px) at canvas coordinates."""
        return decode_value(self.sample_encoded(cx, cy), self.distance_range)

    def canvas_to_source(self, cx, cy):
        return cx - self.offset_x, cy - self.offset_y

    def source_to_canvas(self, sx, sy):
        return sx + self.offset_x, sy + self.offset_y

    def distance_at_source(self, sx, sy):
        """Signed distance (source px) sampled at a source coordinate."""
        return self.sample_distance(sx + self.offset_x, sy + self.offset_y)

    def source_alpha_at(self, sx, sy):
        """Bilinear alpha sample from the original artwork.

        Coordinates are centre-based (pixel ``(x, y)`` centred on
        ``(x + 0.5, y + 0.5)``).  Everything outside the artwork rectangle is
        transparent, so a pixel on the canvas edge still has an exterior.
        """
        return _bilinear_alpha(self.src_alpha, self.src_width, self.src_height, sx, sy)

    def source_inside_at(self, sx, sy):
        return self.source_alpha_at(sx, sy) >= self.threshold * 255.0


def normalize_threshold(threshold):
    """Accept 0..1 or a percentage/0..255 cut; return a float in 0..1."""
    t = float(threshold)
    if t > 1.0:
        if t > 255.0:
            raise SDFError("threshold must be in 0..1 or 0..255")
        t /= 255.0
    if not (0.0 <= t <= 1.0):
        raise SDFError("threshold must be in 0..1 or 0..255")
    return t


def encode_value(distance, distance_range):
    """Signed distance (source px) -> byte, clamped to ``[-range, +range]``."""
    d = float(distance)
    r = float(distance_range)
    if d > r:
        d = r
    elif d < -r:
        d = -r
    if r <= 0:
        return 128
    return int(round(ENC_MID + d * ENC_MID / r))


def decode_value(encoded, distance_range):
    """Byte -> signed distance; endpoints saturate at ``±range``."""
    return (float(encoded) - ENC_MID) / ENC_MID * float(distance_range)


def _coverage_mask(image, threshold):
    alpha = [image.pixels[i * 4 + 3] for i in range(image.width * image.height)]
    cut = threshold * 255.0
    mask = [a >= cut for a in alpha]
    return alpha, mask


def _padding_needed(inside, width, height, distance_range):
    """Margins so that ``distance_range`` of exterior surrounds the artwork.

    The outer distance is measured from the silhouette, so the margin is
    applied outside the *bounding box* of covered pixels.  One extra pixel
    keeps the outermost distance sample strictly inside the representable
    band.
    """
    if not any(inside):
        return (distance_range, distance_range, distance_range, distance_range)
    xs = [i % width for i, v in enumerate(inside) if v]
    ys = [i // width for i, v in enumerate(inside) if v]
    x0, x1 = min(xs), max(xs)
    y0, y1 = min(ys), max(ys)
    # Distance from the outermost canvas pixel centre to the nearest covered
    # pixel centre is exactly ``offset + x0 == margin``; using the range here
    # makes every canvas pixel's exterior distance representable.
    margin = distance_range
    return (max(0, margin - x0), max(0, margin - y0),
            max(0, margin - (width - 1 - x1)), max(0, margin - (height - 1 - y1)))


def _components(mask, width, height):
    """4-connected component count with border-touch flags."""
    seen = [False] * (width * height)
    count = 0
    border = []
    for start in range(width * height):
        if seen[start] or not mask[start]:
            continue
        count += 1
        touches = False
        seen[start] = True
        stack = [start]
        while stack:
            i = stack.pop()
            x, y = i % width, i // width
            if x == 0 or y == 0 or x == width - 1 or y == height - 1:
                touches = True
            if x > 0 and mask[i - 1] and not seen[i - 1]:
                seen[i - 1] = True
                stack.append(i - 1)
            if x < width - 1 and mask[i + 1] and not seen[i + 1]:
                seen[i + 1] = True
                stack.append(i + 1)
            if y > 0 and mask[i - width] and not seen[i - width]:
                seen[i - width] = True
                stack.append(i - width)
            if y < height - 1 and mask[i + width] and not seen[i + width]:
                seen[i + width] = True
                stack.append(i + width)
        border.append(touches)
    return count, border


def auto_supersample(canvas_pixels, requested=None):
    """Pick a coverage supersampling factor that keeps baking affordable."""
    if requested is not None:
        s = int(requested)
        if s < 1 or s > 8:
            raise SDFError("supersample must be in 1..8")
        return s
    if canvas_pixels <= 4096:
        return 8
    if canvas_pixels <= 16384:
        return 6
    if canvas_pixels <= 65536:
        return 4
    if canvas_pixels <= 2_000_000:
        return 2
    return 1


def _fine_distance(fine_mask, fine_w, fine_h):
    """Euclidean distance to the nearest seed/exterior, in fine pixels.

    The contour is the threshold crossing of the bilinearly upsampled alpha;
    the binary mask at fine resolution puts the contour midway between the
    last inside and first outside sample, which is within half a fine pixel
    of the true crossing.  A higher supersample factor therefore directly
    controls accuracy.
    """
    inside = distance_to_seeds(fine_mask, fine_w, fine_h)
    outside = distance_to_seeds([not v for v in fine_mask], fine_w, fine_h)
    return inside, outside


def _bilinear_fine(values, fine_w, fine_h, u, v):
    """Bilinear sample of a fine image at centre-based fine coordinates."""
    ix = u - 0.5
    iy = v - 0.5
    x0 = int(ix // 1) if ix >= 0 else -1
    y0 = int(iy // 1) if iy >= 0 else -1
    fx = ix - x0
    fy = iy - y0
    x0c = min(max(x0, 0), fine_w - 1)
    y0c = min(max(y0, 0), fine_h - 1)
    x1c = min(max(x0 + 1, 0), fine_w - 1)
    y1c = min(max(y0 + 1, 0), fine_h - 1)
    top = values[y0c * fine_w + x0c] * (1 - fx) + values[y0c * fine_w + x1c] * fx
    bottom = values[y1c * fine_w + x0c] * (1 - fx) + values[y1c * fine_w + x1c] * fx
    return top * (1 - fy) + bottom * fy


def build_sdf(image, threshold=0.5, distance_range=16, padding=None,
              supersample=None):
    """Build an encoded signed distance field for ``image``.

    ``threshold`` defines inside coverage (0..1, or 0..255).
    ``distance_range`` is the maximum represented distance, in source pixels.
    ``padding`` may be an explicit ``(left, top, right, bottom)`` in pixels;
    by default it is derived from ``distance_range`` so that the outer band is
    representable.  ``supersample`` controls coverage oversampling used for
    smooth iso-contours; it defaults to 4 for small icons.
    """
    threshold = normalize_threshold(threshold)
    rng = int(distance_range)
    if rng < 1:
        raise SDFError("distance range must be at least 1 source pixel")
    # Clamp flags describe the *requested* artwork, not field bytes: a byte
    # at either end can also be a legitimate distance equal to the range.
    clamped_inner = False
    clamped_outer = False
    width, height = image.width, image.height
    if width <= 0 or height <= 0:
        raise SDFError("image has no pixels")
    alpha, inside = _coverage_mask(image, threshold)

    auto = _padding_needed(inside, width, height, rng)
    if padding is None:
        left, top, right, bottom = auto
    else:
        try:
            raw = tuple(padding)
        except TypeError:
            raise SDFError("padding must be four non-negative integers")
        if len(raw) != 4:
            raise SDFError("padding must be four non-negative integers")
        left, top, right, bottom = (max(0, int(v)) for v in raw)

    cw, ch = width + left + right, height + top + bottom
    if cw * ch > 16_000_000:
        raise SDFError("padded canvas is too large (%dx%d)" % (cw, ch))
    ox, oy = left, top
    ss = auto_supersample(cw * ch, supersample)

    fine_w, fine_h = cw * ss, ch * ss
    # Fine coverage mask: sample the anti-aliased source (or transparent
    # padding) at each fine pixel centre, in canvas coordinates.
    fine_mask = [False] * (fine_w * fine_h)
    for fy in range(fine_h):
        cy = (fy + 0.5) / ss
        sy = cy - oy
        for fx in range(fine_w):
            cx = (fx + 0.5) / ss
            sx = cx - ox
            a = _bilinear_alpha(alpha, width, height, sx, sy)
            fine_mask[fy * fine_w + fx] = (a >= threshold * 255.0)

    has_inside = any(fine_mask)
    has_outside = any(not v for v in fine_mask)

    if not has_inside:
        field = [0] * (cw * ch)
        saturated_outer = cw * ch
        saturated_inner = 0
        clamped_outer = True
        status = "empty"
    elif not has_outside:
        # Fully opaque artwork filling the entire canvas (no padding): the
        # exterior is just outside the canvas.  Measure to the virtual ring.
        field = []
        saturated_inner = 0
        for y in range(ch):
            for x in range(cw):
                k = min(x + 0.5, cw - x - 0.5, y + 0.5, ch - y - 0.5)
                if k > rng:
                    saturated_inner += 1
                    clamped_inner = True
                field.append(encode_value(k, rng))
        saturated_outer = 0
        status = "solid"
    else:
        dist_in, dist_out = _fine_distance(fine_mask, fine_w, fine_h)
        fine_px = 1.0 / ss
        field = []
        saturated_inner = 0
        saturated_outer = 0
        for y in range(ch):
            v = (y + 0.5) * ss
            for x in range(cw):
                u = (x + 0.5) * ss
                fi = _bilinear_fine(dist_in, fine_w, fine_h, u, v) * fine_px
                fo = _bilinear_fine(dist_out, fine_w, fine_h, u, v) * fine_px
                # Inside pixels measure to the nearest exterior pixel; outside
                # pixels measure to the nearest covered pixel.  The boundary
                # sits half a fine pixel beyond that seed centre.
                if fine_mask_at(fine_mask, fine_w, fine_h, u, v):
                    d = fo - 0.5 * fine_px
                else:
                    d = -(fi - 0.5 * fine_px)
                if d >= rng:
                    saturated_inner += 1
                    clamped_inner = True
                    d = rng
                elif d <= -rng:
                    saturated_outer += 1
                    clamped_outer = True
                    d = -rng
                field.append(encode_value(d, rng))
        status = "solid" if all(inside) else "ok"

    xs = [i % width for i, v in enumerate(inside) if v]
    ys = [i // width for i, v in enumerate(inside) if v]
    if xs:
        margins = (min(xs), min(ys), width - 1 - max(xs), height - 1 - max(ys))
    else:
        margins = (width, width, width, width)
    padding_ok = all(m + p >= rng for m, p in zip(margins, (left, top, right, bottom)))

    piece_count = 0
    hole_count = 0
    if has_inside:
        piece_count, _ = _components(inside, width, height)
    if any(not v for v in inside):
        _, touches_border = _components([not v for v in inside], width, height)
        hole_count = sum(1 for t in touches_border if not t)

    meta = {
        "status": status,
        "piece_count": piece_count,
        "hole_count": hole_count,
        "padding": [left, top, right, bottom],
        "auto_padding": list(auto),
        "padding_ok": padding_ok,
        "supersample": ss,
        "saturated_inner_pixels": saturated_inner,
        "saturated_outer_pixels": saturated_outer,
        "clamped_inner": clamped_inner,
        "clamped_outer": clamped_outer,
    }
    icon = IconSDF(cw, ch, field, ox, oy, width, height, threshold, rng,
                   inside, alpha, meta)
    icon.clamped_inner = clamped_inner
    icon.clamped_outer = clamped_outer
    return icon


def _bilinear_alpha(alpha, width, height, sx, sy):
    """Bilinear alpha with fully transparent exterior.

    Pixel ``(x, y)`` covers ``[x, x+1) x [y, y+1)``; samples outside the
    artwork rectangle are transparent, so an artwork pixel on the canvas
    border still has an exterior edge of its own.  Inside the rectangle the
    sample is ordinary bilinear interpolation (edge pixels clamp to their own
    value at the border, which keeps the transition continuous from inside).
    """
    if width <= 0 or height <= 0:
        return 0.0
    if sx < 0.0 or sy < 0.0 or sx > width or sy > height:
        return 0.0
    u = min(max(sx - 0.5, 0.0), width - 1.0)
    v = min(max(sy - 0.5, 0.0), height - 1.0)
    x0 = int(u)
    y0 = int(v)
    x1 = min(x0 + 1, width - 1)
    y1 = min(y0 + 1, height - 1)
    fx = u - x0
    fy = v - y0
    top = alpha[y0 * width + x0] * (1 - fx) + alpha[y0 * width + x1] * fx
    bottom = alpha[y1 * width + x0] * (1 - fx) + alpha[y1 * width + x1] * fx
    return top * (1 - fy) + bottom * fy


def fine_mask_at(fine_mask, fine_w, fine_h, u, v):
    """Nearest fine-mask sample at centre-based fine coordinates."""
    x = min(max(int(u), 0), fine_w - 1)
    y = min(max(int(v), 0), fine_h - 1)
    return fine_mask[y * fine_w + x]


def mask_png(image, threshold=0.5):
    """White/black coverage preview of the source at the given threshold."""
    threshold = normalize_threshold(threshold)
    alpha, inside = _coverage_mask(image, threshold)
    out = Image(image.width, image.height, bytearray(image.width * image.height * 4))
    for i, v in enumerate(inside):
        c = 255 if v else 0
        out.pixels[i * 4:i * 4 + 4] = bytes((c, c, c, 255))
    return out


def field_png(icon):
    """Render the encoded field as an opaque grayscale PNG image."""
    out = Image(icon.width, icon.height, bytearray(icon.width * icon.height * 4))
    for i, v in enumerate(icon.field):
        out.pixels[i * 4:i * 4 + 4] = bytes((v, v, v, 255))
    return out
