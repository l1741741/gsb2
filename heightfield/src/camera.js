// Orthographic camera built from an azimuth/elevation pair.
//
// The camera and the light are independent objects with their own azimuth and
// elevation. Rotating the camera changes only the viewing direction; the
// light direction is untouched, so cast shadows stay fixed in world space and
// never rotate with the camera (verified by the shadow tests).
//
// Angle conventions, shared by camera and light:
//   azimuth   = degrees clockwise around +z when seen from above; 0 means the
//               source sits on the +y side, 90 on the +x side
//   elevation = degrees above the plaque plane; 90 is straight overhead,
//               low values are the grazing angles under which shallow
//               bas-relief lettering casts long, readable shadows
//
// directionFromAngles() returns the unit vector pointing TOWARD the source
// (lamp position direction). The shadow march walks from a surface point
// along this vector to test whether relief blocks the light - physically,
// occlusion is tested on the segment toward the lamp. The camera needs the
// opposite: its forward points from the camera position down at its target.

import { add, cross, normalize, scale, sub } from './math.js';

const DEG = Math.PI / 180;

// Unit vector pointing from the origin toward a source at the given bearing.
export function directionFromAngles(azimuthDegrees, elevationDegrees) {
  const azimuth = azimuthDegrees * DEG;
  const elevation = elevationDegrees * DEG;
  const horizontal = Math.cos(elevation);
  return normalize([
    Math.sin(azimuth) * horizontal,
    -Math.cos(azimuth) * horizontal,
    Math.sin(elevation),
  ]);
}

export function createCamera({
  azimuthDegrees = 0,
  elevationDegrees = 55,
  target = [0, 0, 0],
  pixelsPerMm = 4,
} = {}) {
  if (!(elevationDegrees > 0 && elevationDegrees <= 90)) {
    throw new RangeError('camera elevation must be within (0, 90] degrees');
  }
  if (!(pixelsPerMm > 0)) {
    throw new RangeError('pixelsPerMm must be positive');
  }
  // The camera sits toward the source bearing and looks the opposite way,
  // down at its target.
  const bearing = directionFromAngles(azimuthDegrees, elevationDegrees);
  const forward = [-bearing[0], -bearing[1], -bearing[2]];
  // Screen right: with azimuth 0 the camera sits on the +y side looking
  // toward -y, so screen right is +x. Derived from the horizontal bearing.
  const right = normalize([bearing[1], -bearing[0], 0]);
  // Screen up completes the right-handed frame (right x up = forward).
  const up = normalize(cross(right, forward));
  return {
    azimuthDegrees,
    elevationDegrees,
    target: [...target],
    pixelsPerMm,
    forward,
    right,
    up,
  };
}

// Sizes the output so the whole plaque fits with a small margin, given the
// camera's viewing angle. The footprint is computed from the projected
// plaque half-extents, independent of vertical exaggeration. The returned
// depthMm is the orthographic ray lift guaranteed to clear all relief.
export function fitViewport(field, camera, marginPx = 12) {
  const halfW = field.physicalWidthMm / 2;
  const halfH = field.physicalHeightMm / 2;
  const extentX = Math.abs(camera.right[0]) * halfW + Math.abs(camera.right[1]) * halfH;
  const extentY = Math.abs(camera.up[0]) * halfW
    + Math.abs(camera.up[1]) * halfH
    + Math.abs(camera.up[2]) * field.amplitudeMm;
  const diagonal = Math.hypot(field.physicalWidthMm, field.physicalHeightMm);
  return {
    width: Math.ceil(2 * extentX * camera.pixelsPerMm) + marginPx * 2,
    height: Math.ceil(2 * extentY * camera.pixelsPerMm) + marginPx * 2,
    marginPx,
    depthMm: diagonal + field.amplitudeMm * 2 + 10,
  };
}

// Parallel ray through a pixel center. Orthographic rays share one direction
// and differ only by a screen offset. Every origin is lifted along -forward
// by a depth that comfortably exceeds the plaque's physical diagonal plus
// its full relief, so the ray always starts above the surface and descends
// into it. The viewport centering offset is included in the screen shift.
export function rayForPixel(camera, viewport, px, py, depthMm) {
  const sx = (px + 0.5 - viewport.width / 2) / camera.pixelsPerMm;
  const sy = (viewport.height / 2 - (py + 0.5)) / camera.pixelsPerMm;
  const depth = depthMm ?? viewport.depthMm ?? 1000;
  const origin = add(
    add(camera.target, scale(camera.forward, -depth)),
    add(scale(camera.right, sx), scale(camera.up, sy)),
  );
  return { origin, direction: camera.forward };
}

// Projects a world point to screen pixels; used by the ruler and overlays.
export function worldToScreen(camera, viewport, point) {
  const offset = sub(point, camera.target);
  const sx = offset[0] * camera.right[0] + offset[1] * camera.right[1] + offset[2] * camera.right[2];
  const sy = offset[0] * camera.up[0] + offset[1] * camera.up[1] + offset[2] * camera.up[2];
  return {
    x: viewport.width / 2 + sx * camera.pixelsPerMm,
    y: viewport.height / 2 - sy * camera.pixelsPerMm,
  };
}
