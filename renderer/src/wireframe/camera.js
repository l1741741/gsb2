// Orthographic camera used by both the preview and the SVG export.
//
// The same camera object drives both paths on purpose: an orthographic view has
// one constant view direction, which is what the per-segment occlusion test
// assumes. Keeping a single camera means "what you see" and "what you export"
// cannot drift apart.

import { MeshError } from './mesh.js';
import { cross, dot, normalize, sub } from './vec.js';

export const DEG = Math.PI / 180;

// Eye direction (target -> eye) for an orbit position. Azimuth is measured in
// the XY plane from +X towards +Y; elevation is signed height along +Z.
export function orbitEyeDirection(azimuthDeg, elevationDeg) {
  const azimuth = azimuthDeg * DEG;
  const elevation = elevationDeg * DEG;
  const horizontal = Math.cos(elevation);
  return [
    horizontal * Math.cos(azimuth),
    horizontal * Math.sin(azimuth),
    Math.sin(elevation),
  ];
}

export function createCamera({
  eye = [8, -10, 7],
  target = [0, 0, 0],
  up = [0, 0, 1],
} = {}) {
  for (const [name, value] of [['eye', eye], ['target', target], ['up', up]]) {
    if (!Array.isArray(value) || value.length !== 3 || !value.every(Number.isFinite)) {
      throw new MeshError(`${name} must be [x, y, z] with finite numbers`);
    }
  }
  const forward = normalize(sub(target, eye));
  if (!forward) throw new MeshError('camera eye and target must not coincide');
  if (!normalize(up)) throw new MeshError('camera up vector must not be zero');

  let right = normalize(cross(forward, up));
  let trueUp;
  if (!right) {
    // Looking straight along the up axis: pick a deterministic roll fallback.
    const fallback = Math.abs(forward[2]) > 0.9 ? [0, 1, 0] : [0, 0, 1];
    right = normalize(cross(forward, fallback));
    if (!right) throw new MeshError('cannot build a camera basis');
    trueUp = cross(right, forward);
  } else {
    trueUp = cross(right, forward);
  }

  return {
    eye: [...eye],
    target: [...target],
    basis: { forward, right, up: trueUp },
  };
}

export function createOrbitCamera({
  azimuthDeg = 35,
  elevationDeg = 25,
  target = [0, 0, 0],
  distance = 40,
  up = [0, 0, 1],
} = {}) {
  if (!(distance > 0) || !Number.isFinite(distance)) {
    throw new MeshError('camera distance must be a positive finite number');
  }
  const direction = orbitEyeDirection(azimuthDeg, elevationDeg);
  const eye = [
    target[0] + direction[0] * distance,
    target[1] + direction[1] * distance,
    target[2] + direction[2] * distance,
  ];
  return createCamera({ eye, target, up });
}

// Unit vector from the model towards the eye. For an orthographic camera this
// is constant everywhere, so it also serves as the occlusion ray direction.
export function eyeDirection(camera) {
  const direction = normalize(sub(camera.eye, camera.target));
  if (!direction) throw new MeshError('camera direction is degenerate');
  return direction;
}

// Orthographic projection into view coordinates: +x right, +y up, depth grows
// away from the eye. Returns null if anything is not finite; callers must not
// emit such a point into the SVG.
export function projectPoint(camera, point) {
  if (!Array.isArray(point) || point.length !== 3 || !point.every(Number.isFinite)) return null;
  const rel = sub(point, camera.eye);
  const x = dot(rel, camera.basis.right);
  const y = dot(rel, camera.basis.up);
  const depth = dot(rel, camera.basis.forward);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(depth)) return null;
  return { x, y, depth };
}

// Camera state in a form that is easy to show in the UI and embed in the SVG.
export function describeCamera(camera) {
  const direction = eyeDirection(camera);
  const azimuthDeg = Math.atan2(direction[1], direction[0]) / DEG;
  const elevationDeg = Math.asin(Math.max(-1, Math.min(1, direction[2]))) / DEG;
  return {
    eye: camera.eye.map(round6),
    target: camera.target.map(round6),
    azimuthDeg: round6(azimuthDeg),
    elevationDeg: round6(elevationDeg),
    direction: direction.map(round6),
  };
}

function round6(value) {
  return Math.round(value * 1e6) / 1e6;
}
