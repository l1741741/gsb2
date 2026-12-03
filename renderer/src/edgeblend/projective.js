// Projective (homography) mapping between the projector's normalised image
// square and its measured quad on the wall. Straight lines stay straight, so
// the two machines always sample the same wall geometry.

export const UNIT_SQUARE = Object.freeze([
  { x: 0, y: 0 },
  { x: 1, y: 0 },
  { x: 1, y: 1 },
  { x: 0, y: 1 },
]);

function det3(m) {
  return m[0] * (m[4] * m[8] - m[5] * m[7])
    - m[1] * (m[3] * m[8] - m[5] * m[6])
    + m[2] * (m[3] * m[7] - m[4] * m[6]);
}

// Returns a 3x3 row-major matrix mapping the unit square (top-left, top-right,
// bottom-right, bottom-left) onto `quad`.
export function squareToQuadMatrix(quad) {
  if (!Array.isArray(quad) || quad.length !== 4) {
    throw new TypeError('quad must have four corners');
  }
  for (const p of quad) {
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) {
      throw new TypeError('quad corners must be finite points');
    }
  }
  const [q0, q1, q2, q3] = quad;
  const dx1 = q1.x - q2.x;
  const dx2 = q3.x - q2.x;
  const dx3 = q0.x - q1.x + q2.x - q3.x;
  const dy1 = q1.y - q2.y;
  const dy2 = q3.y - q2.y;
  const dy3 = q0.y - q1.y + q2.y - q3.y;

  let a; let b; let c; let d; let e; let f; let g; let h;
  if (Math.abs(dx3) < 1e-12 && Math.abs(dy3) < 1e-12) {
    a = q1.x - q0.x;
    b = q3.x - q0.x;
    c = q0.x;
    d = q1.y - q0.y;
    e = q3.y - q0.y;
    f = q0.y;
    g = 0;
    h = 0;
  } else {
    const den = dx1 * dy2 - dx2 * dy1;
    if (Math.abs(den) < 1e-12) throw new TypeError('degenerate quad: no projective mapping exists');
    g = (dx3 * dy2 - dx2 * dy3) / den;
    h = (dx1 * dy3 - dx3 * dy1) / den;
    a = q1.x - q0.x + g * q1.x;
    b = q3.x - q0.x + h * q3.x;
    c = q0.x;
    d = q1.y - q0.y + g * q1.y;
    e = q3.y - q0.y + h * q3.y;
    f = q0.y;
  }
  return [a, b, c, d, e, f, g, h, 1];
}

export function invertMatrix3(m) {
  const det = det3(m);
  if (Math.abs(det) < 1e-12) throw new TypeError('matrix is not invertible');
  const inv = [
    (m[4] * m[8] - m[5] * m[7]) / det,
    (m[2] * m[7] - m[1] * m[8]) / det,
    (m[1] * m[5] - m[2] * m[4]) / det,
    (m[5] * m[6] - m[3] * m[8]) / det,
    (m[0] * m[8] - m[2] * m[6]) / det,
    (m[2] * m[3] - m[0] * m[5]) / det,
    (m[3] * m[7] - m[4] * m[6]) / det,
    (m[1] * m[6] - m[0] * m[7]) / det,
    (m[0] * m[4] - m[1] * m[3]) / det,
  ];
  return inv;
}

export function applyMatrix3(m, u, v) {
  const den = m[6] * u + m[7] * v + m[8];
  if (Math.abs(den) < 1e-12) throw new TypeError('point maps to infinity');
  return {
    x: (m[0] * u + m[1] * v + m[2]) / den,
    y: (m[3] * u + m[4] * v + m[5]) / den,
  };
}

export function createProjectorMapping(quad) {
  const forward = squareToQuadMatrix(quad);
  let inverse;
  try {
    inverse = invertMatrix3(forward);
  } catch {
    inverse = null;
  }
  return {
    quad,
    matrix: forward,
    inverse,
    unitToWall(u, v) {
      return applyMatrix3(forward, u, v);
    },
    // Returns normalised image coordinates or null for points that cannot be
    // represented by this quad (behind the projective horizon).
    wallToUnit(point) {
      if (!inverse) return null;
      try {
        return applyMatrix3(inverse, point.x, point.y);
      } catch {
        return null;
      }
    },
  };
}

// Continuous projector image pixel coordinates for a wall point. Pixel centres
// sit at integer coordinates, matching sampleBilinear().
export function wallPointToPixel(mapping, point, width, height) {
  if (!mapping.inverse) return null;
  const unit = mapping.wallToUnit(point);
  if (!unit) return null;
  return { x: unit.x * width - 0.5, y: unit.y * height - 0.5 };
}

export function wallPointToUnit(mapping, point) {
  return mapping.wallToUnit(point);
}
