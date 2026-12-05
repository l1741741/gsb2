// Camera and projection for the small software 3D view. No WebGL, no external
// dependencies: a perspective camera, painter's-algorithm depth sort and a flat
// shaded triangle fill are enough to inspect a plate model.

export function createCamera({ yaw = 0.7, pitch = -0.45, distance = 300, fov = 0.9 } = {}) {
  return { yaw, pitch, distance, fov, target: [0, 0, 0] };
}

export function cameraBasis(camera) {
  const cy = Math.cos(camera.yaw);
  const sy = Math.sin(camera.yaw);
  const cp = Math.cos(camera.pitch);
  const sp = Math.sin(camera.pitch);
  // World-up is +y. Camera sits on a sphere around the target.
  const offset = [cy * cp, sp, sy * cp];
  const eye = [
    camera.target[0] + offset[0] * camera.distance,
    camera.target[1] + offset[1] * camera.distance,
    camera.target[2] + offset[2] * camera.distance,
  ];
  const forward = normalize3([-offset[0], -offset[1], -offset[2]]);
  const right = normalize3(cross3(forward, [0, 1, 0]));
  const up = cross3(right, forward);
  return { eye, forward, right, up };
}

export function projectPoint(point, basis, camera, viewport) {
  const d = [point[0] - basis.eye[0], point[1] - basis.eye[1], point[2] - basis.eye[2]];
  const x = dot3(d, basis.right);
  const y = dot3(d, basis.up);
  const z = dot3(d, basis.forward);
  if (z <= 1e-6) return null;
  const focal = viewport.height / 2 / Math.tan(camera.fov / 2);
  return {
    x: viewport.width / 2 + (x / z) * focal,
    y: viewport.height / 2 - (y / z) * focal,
    z,
  };
}

export function buildCamera(camera, points, viewport) {
  const basis = cameraBasis(camera);
  return { basis, camera, viewport, project: (point) => projectPoint(point, basis, camera, viewport) };
}

export function computeBounds3D(points) {
  let min = [Infinity, Infinity, Infinity];
  let max = [-Infinity, -Infinity, -Infinity];
  for (const point of points) {
    for (let axis = 0; axis < 3; axis += 1) {
      if (point[axis] < min[axis]) min[axis] = point[axis];
      if (point[axis] > max[axis]) max[axis] = point[axis];
    }
  }
  if (!Number.isFinite(min[0])) return { min: [0, 0, 0], max: [0, 0, 0], center: [0, 0, 0], radius: 1 };
  const center = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  const radius = Math.max(1, Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) / 2);
  return { min, max, center, radius };
}

export function normalize3(vec) {
  const len = Math.hypot(vec[0], vec[1], vec[2]);
  if (!(len > 1e-12)) return [0, 0, 0];
  return [vec[0] / len, vec[1] / len, vec[2] / len];
}

export function cross3(a, b) {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

export function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function sub3(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}
