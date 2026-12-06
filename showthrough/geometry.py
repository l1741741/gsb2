"""Flip interpretation and affine fitting for duplex front/back pairs."""

from __future__ import annotations

import math


class GeometryError(ValueError):
    """Raised for unusable control points or transforms."""


FLIPS = ("none", "horizontal", "vertical", "rotate180")


def flip_point(x, y, width, height, flip):
    """Map a coordinate in the flipped-back frame to the raw back frame.

    The named flip describes how the back page was turned relative to the front
    page as the scanner captured it.  A point expressed in front-aligned
    coordinates is converted back to the back image's own pixel coordinates:

    - ``none``: back image is already aligned with the front page.
    - ``horizontal``: the back page was mirrored left-right (turn about the
      vertical (long) edge).
    - ``vertical``: the back page was mirrored top-bottom (turn about the
      horizontal edge).
    - ``rotate180``: the back page was turned both left-right and top-bottom.
    """
    if flip == "none":
        return x, y
    if flip == "horizontal":
        return width - 1.0 - x, y
    if flip == "vertical":
        return x, height - 1.0 - y
    if flip == "rotate180":
        return width - 1.0 - x, height - 1.0 - y
    raise GeometryError("未知翻页方向: %r" % (flip,))


def _solve3(a, b):
    """Solve a 3x3 linear system with partial pivoting; None when singular."""
    m = [list(row) + [b[i]] for i, row in enumerate(a)]
    for col in range(3):
        pivot = max(range(col, 3), key=lambda r: abs(m[r][col]))
        if abs(m[pivot][col]) < 1e-12:
            return None
        if pivot != col:
            m[col], m[pivot] = m[pivot], m[col]
        pv = m[col][col]
        for r in range(col + 1, 3):
            factor = m[r][col] / pv
            if factor:
                for c in range(col, 4):
                    m[r][c] -= factor * m[col][c]
    out = [0.0, 0.0, 0.0]
    for r in range(2, -1, -1):
        out[r] = (m[r][3] - sum(m[r][c] * out[c] for c in range(r + 1, 3))) / m[r][r]
    return out


def fit_affine(control_points, flip, back_width, back_height, damping=0.0):
    """Fit ``front ≈ A * [flip(back), 1]``.

    ``control_points`` is a sequence of ``(front_x, front_y, back_x, back_y)``.
    The nominal flip is applied first; the affine matrix absorbs residual
    rotation, scale, shear and translation.  A small damping term pulls the
    solution towards the identity so sparse or nearly collinear points cannot
    produce an extreme transform.

    Returns ``(matrix, residuals, method)`` where matrix is
    ``((a, b, tx), (c, d, ty))`` and residuals are per point distances in pixels.
    """
    if not control_points:
        raise GeometryError("至少需要一个控制点对")

    q = []
    p = []
    for fx, fy, bx, by in control_points:
        qx, qy = flip_point(bx, by, back_width, back_height, flip)
        q.append((qx, qy))
        p.append((fx, fy))

    # Build normal equations for each output coordinate.  The third unknown is
    # the translation, so rows are [qx, qy, 1].
    if len(q) >= 3:
        method = "affine"
        gram = [[0.0] * 3 for _ in range(3)]
        rhs_x = [0.0] * 3
        rhs_y = [0.0] * 3
        for (qx, qy), (fx, fy) in zip(q, p):
            row = (qx, qy, 1.0)
            for a in range(3):
                for b in range(3):
                    gram[a][b] += row[a] * row[b]
                rhs_x[a] += row[a] * fx
                rhs_y[a] += row[a] * fy
        # Damping: pull scale terms toward 1 and 0, translation toward mean.
        if damping > 0:
            mean_qx = sum(v[0] for v in q) / len(q)
            mean_qy = sum(v[1] for v in q) / len(q)
            mean_fx = sum(v[0] for v in p) / len(p)
            mean_fy = sum(v[1] for v in p) / len(p)
            for a in range(3):
                gram[a][a] += damping
            rhs_x[0] += damping * 1.0
            rhs_x[1] += damping * 0.0
            rhs_x[2] += damping * (mean_fx - mean_qx)
            rhs_y[0] += damping * 0.0
            rhs_y[1] += damping * 1.0
            rhs_y[2] += damping * (mean_fy - mean_qy)
        sx = _solve3(gram, rhs_x)
        sy = _solve3(gram, rhs_y)
        if sx is None or sy is None:
            raise GeometryError("控制点无法确定仿射变换（点共线或重复）")
        matrix = ((sx[0], sx[1], sx[2]), (sy[0], sy[1], sy[2]))
    elif len(q) == 2:
        # Two points fix a similarity (rotation + uniform scale).  Solved in
        # complex form: m = dp / dq, with M = [[Re m, -Im m], [Im m, Re m]].
        # Mirroring is already carried by the flip; a non-mirrored residual
        # rotation is what a two-point fit can honestly describe.
        method = "similarity"
        (qx0, qy0), (qx1, qy1) = q
        (fx0, fy0), (fx1, fy1) = p
        dqx, dqy = qx1 - qx0, qy1 - qy0
        dpx, dpy = fx1 - fx0, fy1 - fy0
        denom = dqx * dqx + dqy * dqy
        if denom < 1e-12:
            raise GeometryError("两个控制点重合，无法确定尺度与旋转")
        a = (dpx * dqx + dpy * dqy) / denom  # Re(dp/dq)
        c = (dpy * dqx - dpx * dqy) / denom  # Im(dp/dq)
        b = -c
        d = a
        tx = fx0 - (a * qx0 + b * qy0)
        ty = fy0 - (c * qx0 + d * qy0)
        matrix = ((a, b, tx), (c, d, ty))
    else:
        method = "translation"
        fx, fy = p[0]
        qx, qy = q[0]
        matrix = ((1.0, 0.0, fx - qx), (0.0, 1.0, fy - qy))

    residuals = []
    for (qx, qy), (fx, fy) in zip(q, p):
        mx = matrix[0][0] * qx + matrix[0][1] * qy + matrix[0][2]
        my = matrix[1][0] * qx + matrix[1][1] * qy + matrix[1][2]
        residuals.append(math.hypot(mx - fx, my - fy))
    return matrix, residuals, method


def invert_matrix(matrix):
    (a, b, tx), (c, d, ty) = matrix
    det = a * d - b * c
    if abs(det) < 1e-12:
        raise GeometryError("仿射变换不可逆（行列式为 0）")
    ia = d / det
    ib = -b / det
    ic = -c / det
    id_ = a / det
    itx = -(ia * tx + ib * ty)
    ity = -(ic * tx + id_ * ty)
    return ((ia, ib, itx), (ic, id_, ity))


def describe_matrix(matrix):
    """Split an affine matrix into rotation, scale, shear and translation.

    Useful for the report: after the flip is applied, the residual fit should
    be close to identity.  A large rotation or scale in the fit means the
    control points contradict the stated flip direction.
    """
    (a, b, tx), (c, d, ty) = matrix
    ux, uy = a, c          # image of the x unit vector
    vx, vy = b, d          # image of the y unit vector
    scale_x = math.hypot(ux, uy)
    scale_y = math.hypot(vx, vy)
    rotation = math.degrees(math.atan2(uy, ux))
    if scale_x > 0 and scale_y > 0:
        cos_angle = (ux * vx + uy * vy) / (scale_x * scale_y)
        cos_angle = max(-1.0, min(1.0, cos_angle))
        shear = 90.0 - math.degrees(math.acos(cos_angle))
    else:
        shear = float("nan")
    return {
        "rotation_deg": rotation,
        "scale_x": scale_x,
        "scale_y": scale_y,
        "shear_deg": shear,
        "translation": [tx, ty],
    }


def apply_matrix(matrix, x, y):
    (a, b, tx), (c, d, ty) = matrix
    return a * x + b * y + tx, c * x + d * y + ty


def sample_bilinear(pixels, width, height, x, y):
    """Bilinear sample; returns None outside the image."""
    if x < 0 or y < 0 or x > width - 1 or y > height - 1:
        return None
    x0 = int(math.floor(x))
    y0 = int(math.floor(y))
    x1 = min(x0 + 1, width - 1)
    y1 = min(y0 + 1, height - 1)
    fx = x - x0
    fy = y - y0
    v00 = pixels[y0 * width + x0]
    v10 = pixels[y0 * width + x1]
    v01 = pixels[y1 * width + x0]
    v11 = pixels[y1 * width + x1]
    top = v00 * (1 - fx) + v10 * fx
    bottom = v01 * (1 - fx) + v11 * fx
    return top * (1 - fy) + bottom * fy


def map_front_to_back(image_width, image_height, back_width, back_height, flip,
                      matrix):
    """Build a per-front-pixel table of back image coordinates.

    Returns a list of length width*height containing ``(bx, by)`` floats or
    ``None`` when the mapped position falls outside the back image.
    """
    inverse = invert_matrix(matrix)
    width, height = image_width, image_height
    table = [None] * (width * height)
    for y in range(height):
        for x in range(width):
            qx, qy = apply_matrix(inverse, x + 0.0, y + 0.0)
            bx, by = flip_point(qx, qy, back_width, back_height, flip)
            if 0.0 <= bx <= back_width - 1 and 0.0 <= by <= back_height - 1:
                table[y * width + x] = (bx, by)
    return table
