// Plane-wall geometry for two-projector edge blending.
// All wall coordinates are millimetres. Quad corners are ordered
// top-left, top-right, bottom-right, bottom-left of the projector image.

const REL_EPS = 1e-9;

export const QUAD_LIMITS = Object.freeze({
  minEdgeMm: 25,
  minCornerGapMm: 25,
  minAreaMm2: 2500,
  minEdgeFraction: 0.01,
});

function cross(ax, ay, bx, by) {
  return ax * by - ay * bx;
}

function sub(a, b) {
  return { x: a.x - b.x, y: a.y - b.y };
}

function sqrLength(v) {
  return v.x * v.x + v.y * v.y;
}

export function quadSignedArea(quad) {
  let sum = 0;
  for (let i = 0; i < quad.length; i += 1) {
    const a = quad[i];
    const b = quad[(i + 1) % quad.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return sum / 2;
}

export function quadArea(quad) {
  return Math.abs(quadSignedArea(quad));
}

export function pointDistance(a, b) {
  const d = sub(a, b);
  return Math.sqrt(sqrLength(d));
}

export function pointInConvexQuad(point, quad, toleranceMm = 0) {
  const orientation = Math.sign(quadSignedArea(quad));
  if (orientation !== 1 && orientation !== -1) return false;
  for (let i = 0; i < quad.length; i += 1) {
    const a = quad[i];
    const b = quad[(i + 1) % quad.length];
    const edge = sub(b, a);
    const toPoint = sub(point, a);
    const c = orientation * cross(edge.x, edge.y, toPoint.x, toPoint.y);
    const len = Math.sqrt(sqrLength(edge));
    if (c < -Math.max(REL_EPS * sqrLength(edge), toleranceMm * len)) return false;
  }
  return true;
}

function lineSide(a, b, p) {
  return cross(b.x - a.x, b.y - a.y, p.x - a.x, p.y - a.y);
}

function properSegmentCrossing(a, b, c, d) {
  const o1 = lineSide(a, b, c);
  const o2 = lineSide(a, b, d);
  const o3 = lineSide(c, d, a);
  const o4 = lineSide(c, d, b);
  const scale = Math.max(
    Math.sqrt(sqrLength(sub(b, a))),
    1,
  );
  const tol = REL_EPS * scale * scale;
  return o1 * o2 < -tol && o3 * o4 < -tol;
}

export function quadSelfIntersects(quad) {
  if (quad.length !== 4) return false;
  return properSegmentCrossing(quad[0], quad[1], quad[2], quad[3])
    || properSegmentCrossing(quad[1], quad[2], quad[3], quad[0]);
}

export function quadIsConvex(quad) {
  if (quad.length !== 4) return false;
  const orientation = Math.sign(quadSignedArea(quad));
  if (orientation === 0) return false;
  for (let i = 0; i < 4; i += 1) {
    const a = quad[i];
    const b = quad[(i + 1) % 4];
    const c = quad[(i + 2) % 4];
    const e1 = sub(b, a);
    const e2 = sub(c, b);
    const c3 = cross(e1.x, e1.y, e2.x, e2.y);
    if (orientation * c3 <= REL_EPS * sqrLength(e1) * sqrLength(e2)) return false;
  }
  return true;
}

// Returns {ok:true} or {ok:false, code, message}. Messages name the offending
// property, the caller prefixes them with the projector label.
export function validateQuadShape(quad, limits = QUAD_LIMITS) {
  if (!Array.isArray(quad) || quad.length !== 4) {
    return { ok: false, code: 'corner-count', message: '需要正好 4 个角点' };
  }
  for (let i = 0; i < 4; i += 1) {
    const p = quad[i];
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) {
      return { ok: false, code: 'corner-not-finite', message: `第 ${i + 1} 个角点坐标不是有限数值` };
    }
  }
  for (let i = 0; i < 4; i += 1) {
    for (let j = i + 1; j < 4; j += 1) {
      if (pointDistance(quad[i], quad[j]) < limits.minCornerGapMm) {
        return {
          ok: false,
          code: 'corners-too-close',
          message: `角点 ${i + 1} 与 ${j + 1} 过近（小于 ${limits.minCornerGapMm} mm）`,
        };
      }
    }
  }
  if (quadSelfIntersects(quad)) {
    return { ok: false, code: 'self-intersecting', message: '四边形边线交叉（角点顺序不是凸四边形）' };
  }
  if (!quadIsConvex(quad)) {
    return { ok: false, code: 'not-convex', message: '四边形不是凸四边形（存在凹角或三点共线）' };
  }
  for (let i = 0; i < 4; i += 1) {
    const a = quad[i];
    const b = quad[(i + 1) % 4];
    if (pointDistance(a, b) < limits.minEdgeMm) {
      return {
        ok: false,
        code: 'edge-too-short',
        message: `第 ${i + 1} 条边过短（小于 ${limits.minEdgeMm} mm）`,
      };
    }
  }
  const area = quadArea(quad);
  if (area < limits.minAreaMm2) {
    return {
      ok: false,
      code: 'area-too-small',
      message: `面积过小（${area.toFixed(1)} mm²，至少需要 ${limits.minAreaMm2} mm²）`,
    };
  }
  return { ok: true, code: 'ok', message: '' };
}

// Clip the segment a..b against a convex polygon. Returns [start, end]
// (parameter-space endpoints) or null when there is no intersection.
export function clipSegmentToConvexQuad(a, b, quad) {
  if (!quadIsConvex(quad)) return null;
  const orientation = Math.sign(quadSignedArea(quad));
  const direction = sub(b, a);
  let t0 = 0;
  let t1 = 1;
  for (let i = 0; i < 4; i += 1) {
    const p = quad[i];
    const q = quad[(i + 1) % 4];
    const edge = sub(q, p);
    const c0 = orientation * cross(edge.x, edge.y, a.x - p.x, a.y - p.y);
    const c1 = orientation * cross(edge.x, edge.y, direction.x, direction.y);
    if (Math.abs(c1) < REL_EPS * Math.sqrt(sqrLength(edge) * sqrLength(direction))) {
      if (c0 < 0) return null;
      continue;
    }
    const t = -c0 / c1;
    if (c1 > 0) {
      if (t > t0) t0 = t;
    } else if (t < t1) {
      t1 = t;
    }
    if (t0 > t1) return null;
  }
  return [
    { x: a.x + direction.x * t0, y: a.y + direction.y * t0 },
    { x: a.x + direction.x * t1, y: a.y + direction.y * t1 },
  ];
}

// Parts of the boundary of `quad` that lie inside `other`. These pieces form
// the boundary of the overlap region that belongs to `quad`.
export function boundaryPortionsInside(quad, other) {
  const segments = [];
  for (let i = 0; i < 4; i += 1) {
    const clipped = clipSegmentToConvexQuad(quad[i], quad[(i + 1) % 4], other);
    if (!clipped) continue;
    if (pointDistance(clipped[0], clipped[1]) > 1e-6) segments.push(clipped);
  }
  return segments;
}

function smoothstep01(t) {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  return t * t * (3 - 2 * t);
}

// Sutherland-Hodgman clip of a convex subject polygon by a convex clip polygon.
export function clipPolygonToQuad(subject, clip) {
  if (!quadIsConvex(clip)) return [];
  if (subject.length < 3) return [];
  const orientation = Math.sign(quadSignedArea(clip));
  let output = subject.map((p) => ({ x: p.x, y: p.y }));
  for (let i = 0; i < 4 && output.length; i += 1) {
    const a = clip[i];
    const b = clip[(i + 1) % 4];
    const input = output;
    output = [];
    const inside = (p) => orientation * lineSide(a, b, p) >= -1e-9;
    for (let j = 0; j < input.length; j += 1) {
      const current = input[j];
      const previous = input[(j + input.length - 1) % input.length];
      const currentInside = inside(current);
      const previousInside = inside(previous);
      if (currentInside) {
        if (!previousInside) output.push(intersectionParam(previous, current, a, b));
        output.push(current);
      } else if (previousInside) {
        output.push(intersectionParam(previous, current, a, b));
      }
    }
  }
  return output;
}

function intersectionParam(p, q, a, b) {
  const r = sub(q, p);
  const s = sub(b, a);
  const den = cross(r.x, r.y, s.x, s.y);
  if (Math.abs(den) < 1e-12) return { x: p.x, y: p.y };
  const t = cross(a.x - p.x, a.y - p.y, s.x, s.y) / den;
  return { x: p.x + r.x * t, y: p.y + r.y * t };
}

export function intersectionPolygon(quadA, quadB) {
  return clipPolygonToQuad(quadA, quadB);
}

export function intersectionArea(quadA, quadB) {
  const poly = intersectionPolygon(quadA, quadB);
  if (poly.length < 3) return 0;
  return quadArea(poly);
}

export function unionArea(quadA, quadB) {
  return quadArea(quadA) + quadArea(quadB) - intersectionArea(quadA, quadB);
}

export function boundsOfQuads(quads) {
  const xs = [];
  const ys = [];
  for (const quad of quads) {
    for (const p of quad) {
      xs.push(p.x);
      ys.push(p.y);
    }
  }
  if (xs.length === 0) return null;
  return {
    x: Math.min(...xs),
    y: Math.min(...ys),
    width: Math.max(...xs) - Math.min(...xs),
    height: Math.max(...ys) - Math.min(...ys),
  };
}

// ---- Hot-path helpers -----------------------------------------------------
// The preview runs these for every wall pixel, so they avoid allocations.

export function createQuadTester(quad) {
  const orientation = Math.sign(quadSignedArea(quad));
  const edges = [];
  for (let i = 0; i < quad.length; i += 1) {
    const a = quad[i];
    const b = quad[(i + 1) % quad.length];
    const ex = b.x - a.x;
    const ey = b.y - a.y;
    edges.push({ ax: a.x, ay: a.y, ex, ey, len2: ex * ex + ey * ey });
  }
  return function inside(x, y) {
    for (let i = 0; i < edges.length; i += 1) {
      const e = edges[i];
      const px = x - e.ax;
      const py = y - e.ay;
      if (orientation * (e.ex * py - e.ey * px) < -1e-9 * e.len2) return false;
    }
    return true;
  };
}

function segmentDistanceSq(x, y, ax, ay, bx, by) {
  const ex = bx - ax;
  const ey = by - ay;
  const len2 = ex * ex + ey * ey;
  if (len2 === 0) {
    const dx = x - ax;
    const dy = y - ay;
    return dx * dx + dy * dy;
  }
  let t = ((x - ax) * ex + (y - ay) * ey) / len2;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const dx = x - (ax + ex * t);
  const dy = y - (ay + ey * t);
  return dx * dx + dy * dy;
}

function segmentsDistance(x, y, segments) {
  if (segments.length === 0) return Infinity;
  let best = Infinity;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    const d2 = segmentDistanceSq(x, y, seg[0].x, seg[0].y, seg[1].x, seg[1].y);
    if (d2 < best) best = d2;
  }
  return Math.sqrt(best);
}

// Precomputes everything the per-pixel blend needs: coverage testers, the
// overlap polygon and the parts of each quad's boundary that border the other
// projector. Gains are continuous and always sum to 1.
export function createBlendField(quadA, quadB) {
  const inA = createQuadTester(quadA);
  const inB = createQuadTester(quadB);
  const boundaryA = boundaryPortionsInside(quadA, quadB);
  const boundaryB = boundaryPortionsInside(quadB, quadA);
  return {
    quadA,
    quadB,
    boundaryA,
    boundaryB,
    overlapPolygon: intersectionPolygon(quadA, quadB),
    inA,
    inB,
    // Returns [gainA, gainB]. Call only for points inside both quads; the
    // function itself does not re-test containment.
    gains(x, y, out = [0, 0]) {
      const dA = segmentsDistance(x, y, boundaryA);
      const dB = segmentsDistance(x, y, boundaryB);
      let share;
      if (dA === Infinity && dB === Infinity) share = 0.5;
      else if (dA === Infinity) share = 1;
      else if (dB === Infinity) share = 0;
      else if (dA + dB < 1e-6) share = 0.5;
      else share = dA / (dA + dB);
      const eased = smoothstep01(share);
      out[0] = eased;
      out[1] = 1 - eased;
      return out;
    },
  };
}
