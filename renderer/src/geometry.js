// Plane geometry. All lengths are in millimetres.
//
// A plane is { origin: {x,y,z}, normal: {x,y,z} } with the normal normalised
// on construction. A slice basis is derived deterministically from the normal
// so that the same plane always produces the same (u, v) coordinate frame.

export function vec(x, y, z) {
  return { x, y, z };
}

export function add(a, b) {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z };
}

export function sub(a, b) {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

export function scale(a, factor) {
  return { x: a.x * factor, y: a.y * factor, z: a.z * factor };
}

export function dot(a, b) {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

export function cross(a, b) {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}

export function length(a) {
  return Math.sqrt(dot(a, a));
}

function finite(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number`);
  }
  return value;
}

export function normalize(a, label = 'vector') {
  finite(a?.x, `${label}.x`);
  finite(a?.y, `${label}.y`);
  finite(a?.z, `${label}.z`);
  const len = length(a);
  if (len === 0) throw new RangeError(`${label} must not be the zero vector`);
  return { x: a.x / len, y: a.y / len, z: a.z / len };
}

const WORLD_Z = Object.freeze({ x: 0, y: 0, z: 1 });
const WORLD_Y = Object.freeze({ x: 0, y: 1, z: 0 });

/**
 * Derive an orthonormal right-handed basis (u, v) in the plane, with
 * u x v = n. The reference axis is world Z, or world Y when the plane is
 * within 0.001 of horizontal. This choice is documented in the report.
 */
export function planeBasis(normal) {
  const n = normalize(normal, 'normal');
  const nearPole = Math.abs(n.z) > 0.999;
  const reference = nearPole ? WORLD_Y : WORLD_Z;
  const u = normalize(cross(reference, n), 'plane u axis');
  const v = normalize(cross(n, u), 'plane v axis');
  return { u, v, n, reference: nearPole ? 'world Y' : 'world Z' };
}

/** Build a plane from azimuth/elevation of its normal, in degrees. */
export function planeFromAngles(origin, azimuthDeg, elevationDeg) {
  const azDeg = finite(azimuthDeg, 'azimuth');
  const elDeg = finite(elevationDeg, 'elevation');
  if (elDeg < -90 || elDeg > 90) throw new RangeError('elevation must be between -90 and 90 degrees');
  const az = (azDeg * Math.PI) / 180;
  const el = (elDeg * Math.PI) / 180;
  const normal = {
    x: Math.cos(el) * Math.cos(az),
    y: Math.cos(el) * Math.sin(az),
    z: Math.sin(el),
  };
  return {
    origin: { x: finite(origin.x, 'origin.x'), y: finite(origin.y, 'origin.y'), z: finite(origin.z, 'origin.z') },
    normal,
  };
}

export function signedDistance(point, plane) {
  return dot(sub(point, plane.origin), plane.normal);
}

/** Convert a world point into plane coordinates (u, v) and signed depth d. */
export function planeCoordinates(point, plane, basis = planeBasis(plane.normal)) {
  const relative = sub(point, plane.origin);
  return {
    u: dot(relative, basis.u),
    v: dot(relative, basis.v),
    d: dot(relative, basis.n),
  };
}

export function centroid(points) {
  if (points.length === 0) throw new RangeError('centroid needs at least one point');
  let x = 0;
  let y = 0;
  let z = 0;
  for (const point of points) {
    x += point.x;
    y += point.y;
    z += point.z;
  }
  return { x: x / points.length, y: y / points.length, z: z / points.length };
}

/** Bounds of a point list, optionally projected to a plane and its basis. */
export function worldBounds(points) {
  if (points.length === 0) return null;
  const min = { x: Infinity, y: Infinity, z: Infinity };
  const max = { x: -Infinity, y: -Infinity, z: -Infinity };
  for (const point of points) {
    if (point.x < min.x) min.x = point.x;
    if (point.y < min.y) min.y = point.y;
    if (point.z < min.z) min.z = point.z;
    if (point.x > max.x) max.x = point.x;
    if (point.y > max.y) max.y = point.y;
    if (point.z > max.z) max.z = point.z;
  }
  return { min, max };
}

export function planeBounds(points, plane, basis = planeBasis(plane.normal)) {
  if (points.length === 0) return null;
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  let minD = Infinity;
  let maxD = -Infinity;
  for (const point of points) {
    const { u, v, d } = planeCoordinates(point, plane, basis);
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
    if (d < minD) minD = d;
    if (d > maxD) maxD = d;
  }
  return { minU, maxU, minV, maxV, minD, maxD };
}
