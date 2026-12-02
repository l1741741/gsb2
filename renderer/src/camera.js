// Orthographic orbit camera for a body of revolution whose axis is +Y.
//
// World: x = r(h) * sin(theta), y = h, z = r(h) * cos(theta); theta = 0 faces
// the default camera. Screen: x right, y down.
//
// The camera orbits at azimuth `azimuth` (around +Y) and elevation
// `elevation` (above the equator). Projection is orthographic, which keeps the
// conformal-stretch preview readable and makes the bottle's silhouette an
// envelope of ellipses rather than a perspective-dependent shape.

import { radiusAt, profileHeight } from './profile.js';

export const DEFAULT_ELEVATION = 0.16;

function finiteNumber(value, name) {
  if (!Number.isFinite(value)) throw new TypeError(`${name} must be a finite number`);
  return value;
}

export function createCamera({ azimuth = 0, elevation = DEFAULT_ELEVATION } = {}) {
  return {
    azimuth: finiteNumber(azimuth, 'azimuth'),
    elevation: finiteNumber(elevation, 'elevation'),
  };
}

/** Orthonormal view basis. `towardCamera` points from the scene to the eye. */
export function cameraBasis({ azimuth, elevation }) {
  const sinA = Math.sin(azimuth);
  const cosA = Math.cos(azimuth);
  const sinE = Math.sin(elevation);
  const cosE = Math.cos(elevation);
  return {
    towardCamera: { x: sinA * cosE, y: sinE, z: cosA * cosE },
    right: { x: cosA, y: 0, z: -sinA },
    up: { x: -sinE * sinA, y: cosE, z: -sinE * cosA },
  };
}

export function projectPoint(camera, point) {
  const basis = cameraBasis(camera);
  return {
    x: point.x * basis.right.x + point.z * basis.right.z,
    y: -(point.x * basis.up.x + point.y * basis.up.y + point.z * basis.up.z),
    depth: point.x * basis.towardCamera.x
      + point.y * basis.towardCamera.y
      + point.z * basis.towardCamera.z,
  };
}

/** World point on the bottle surface, radial offset optional. */
export function surfacePoint(profile, height, theta, radialOffset = 0) {
  const radius = radiusAt(profile, height) + radialOffset;
  return {
    x: radius * Math.sin(theta),
    y: height,
    z: radius * Math.cos(theta),
  };
}

/**
 * Fit the combined bottle + label band into the viewport. Returns a view
 * object consumed by `toScreen`.
 */
export function fitView({ width, height, profile, bandBottom = 0, bandHeight = 0, camera, padding = 0.07, zoom = 1 }) {
  finiteNumber(width, 'width');
  finiteNumber(height, 'height');
  if (!profile) throw new TypeError('a profile is required');
  const sinE = Math.abs(Math.sin(camera.elevation));
  const cosE = Math.cos(camera.elevation);
  const bodyHeight = profileHeight(profile);

  let maxRadius = 0;
  let minProjectedY = Infinity;
  let maxProjectedY = -Infinity;
  const heights = [];
  const top = Math.max(bodyHeight, bandHeight > 0 ? bandBottom + bandHeight : 0);
  const bottom = Math.min(0, bandBottom);
  for (let index = 0; index <= 160; index += 1) {
    heights.push(bottom + ((top - bottom) * index) / 160);
  }
  for (const h of heights) {
    const r = radiusAt(profile, h);
    maxRadius = Math.max(maxRadius, r);
    const center = -cosE * h;
    minProjectedY = Math.min(minProjectedY, center - r * sinE);
    maxProjectedY = Math.max(maxProjectedY, center + r * sinE);
  }
  if (!Number.isFinite(minProjectedY)) {
    minProjectedY = 0;
    maxProjectedY = 0;
  }
  const contentWidth = Math.max(2 * maxRadius, 1);
  const contentHeight = Math.max(maxProjectedY - minProjectedY, 1);
  const scale = Math.min(
    (width * (1 - padding * 2)) / contentWidth,
    (height * (1 - padding * 2)) / contentHeight,
  ) * zoom;
  return {
    camera,
    scale,
    centerX: width / 2,
    centerY: height / 2,
    contentMinY: minProjectedY,
    contentMaxY: maxProjectedY,
    contentMaxRadius: maxRadius,
  };
}

export function toScreen(view, projected) {
  const midY = (view.contentMinY + view.contentMaxY) / 2;
  return {
    x: view.centerX + projected.x * view.scale,
    y: view.centerY + (projected.y - midY) * view.scale,
    depth: projected.depth,
  };
}

export function normalizeAzimuth(angle) {
  const turn = Math.PI * 2;
  return ((angle % turn) + turn) % turn;
}

export function clampElevation(elevation, limit = 1.2) {
  return Math.max(-limit, Math.min(limit, elevation));
}
