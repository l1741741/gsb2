"""Exact Euclidean distance transform (Felzenszwalb & Huttenlocher).

Pure Python, no third-party dependencies.  Only needs the squared distance to
the nearest seed pixel; callers take the square root and clip it.
"""

import math

_INF = 1e18


def _edt_1d(f):
    """Squared distance transform of a 1-D array of per-site costs.

    ``f[i]`` is 0 for seed positions and ``_INF`` elsewhere.  Lower envelope
    of parabolas, following Felzenszwalb & Huttenlocher.
    """
    n = len(f)
    first = -1
    for i, v in enumerate(f):
        if v < _INF:
            first = i
            break
    if first < 0:
        return [_INF] * n

    v = [0] * n          # sites on the lower envelope
    z = [0.0] * (n + 1)  # boundaries between them
    v[0] = first
    z[0] = float("-inf")
    z[1] = float("inf")
    k = 0
    for q in range(first + 1, n):
        fq = f[q]
        if fq >= _INF:
            continue
        # intersection of the new parabola with the current envelope top
        s = (fq + q * q - (f[v[k]] + v[k] * v[k])) / (2.0 * (q - v[k]))
        while s <= z[k]:
            k -= 1
            s = (fq + q * q - (f[v[k]] + v[k] * v[k])) / (2.0 * (q - v[k]))
        k += 1
        v[k] = q
        z[k] = s
        z[k + 1] = float("inf")

    out = [0.0] * n
    k = 0
    for q in range(n):
        # jump to the parabola whose interval contains q
        while k < len(v) - 1 and z[k + 1] < q:
            k += 1
        d = q - v[k]
        out[q] = float(d * d + f[v[k]])
    return out


def distance_to_seeds(seed, width, height):
    """Euclidean distance (in pixels) from every pixel to the nearest seed.

    ``seed`` is a flat boolean sequence in row-major order.  Returns a flat
    list of floats; the value is ``inf`` where there are no seeds at all.
    """
    sq = squared_distance_to_seeds(seed, width, height)
    return [math.sqrt(v) if v != float("inf") else float("inf") for v in sq]


def squared_distance_to_seeds(seed, width, height):
    """Squared Euclidean distance to the nearest seed pixel (exact)."""
    if len(seed) != width * height:
        raise ValueError("seed mask does not match dimensions")
    if not any(seed):
        return [float("inf")] * (width * height)

    rows = []
    for y in range(height):
        base = y * width
        rows.append([0.0 if seed[base + x] else _INF for x in range(width)])
    for y in range(height):
        rows[y] = _edt_1d(rows[y])

    cols = [[rows[y][x] for y in range(height)] for x in range(width)]
    for x in range(width):
        cols[x] = _edt_1d(cols[x])

    out = [0.0] * (width * height)
    for y in range(height):
        base = y * width
        for x in range(width):
            out[base + x] = cols[x][y]
    return out
