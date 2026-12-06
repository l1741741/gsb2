// Minimal perspective camera helpers for the offline preview.
//
// Kept free of Canvas/browser APIs so the projection, back-face test and pick
// logic can be exercised from Node tests.

import { NORMALS, quadCorners } from './mesh.js';

function normalize(v) {
  const length = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / length, v[1] / length, v[2] / length];
}

function dot(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

/**
 * Camera orbiting `target`. `yaw` rotates around Y, `pitch` around the view
 * right axis. Returns the position, basis vectors and projection settings.
 */
export function makeCamera({
  target = [0, 0, 0],
  distance = 16,
  yaw = 0.7,
  pitch = 0.5,
  fov = Math.PI / 4,
} = {}) {
  const cosPitch = Math.cos(pitch);
  const position = [
    target[0] + distance * cosPitch * Math.sin(yaw),
    target[1] + distance * Math.sin(pitch),
    target[2] + distance * cosPitch * Math.cos(yaw),
  ];
  const forward = normalize([target[0] - position[0], target[1] - position[1], target[2] - position[2]]);
  const right = normalize(cross(forward, [0, 1, 0]));
  const up = cross(right, forward);
  return { target, distance, yaw, pitch, fov, position, forward, right, up };
}

/** Outward unit normal of a quad (axis-aligned, so exact). */
export function quadNormal(quad) {
  return NORMALS[quad.normal];
}

/** Average of the four corners. */
export function quadCentroid(quad) {
  const corners = quadCorners(quad);
  return [
    (corners[0][0] + corners[1][0] + corners[2][0] + corners[3][0]) / 4,
    (corners[0][1] + corners[1][1] + corners[2][1] + corners[3][1]) / 4,
    (corners[0][2] + corners[1][2] + corners[2][2] + corners[3][2]) / 4,
  ];
}

/**
 * A face is back-facing when its outward normal points away from the camera.
 * Uses the vector from the face centroid to the camera position, so it stays
 * correct for any orbit angle.
 */
export function isBackFacing(quad, camera) {
  const centroid = quadCentroid(quad);
  const toCamera = [
    camera.position[0] - centroid[0],
    camera.position[1] - centroid[1],
    camera.position[2] - centroid[2],
  ];
  return dot(quadNormal(quad), toCamera) <= 0;
}

/**
 * Transform a world point into screen space.
 * Returns { x, y, depth } where depth is the distance along the view direction
 * (positive in front). Points behind the camera get depth <= 0.
 */
export function projectPoint(point, camera, { width, height }) {
  const rel = [
    point[0] - camera.position[0],
    point[1] - camera.position[1],
    point[2] - camera.position[2],
  ];
  const depth = dot(rel, camera.forward);
  const focal = height / 2 / Math.tan(camera.fov / 2);
  const safeDepth = depth === 0 ? 1e-6 : depth;
  return {
    x: width / 2 + (focal * dot(rel, camera.right)) / safeDepth,
    y: height / 2 - (focal * dot(rel, camera.up)) / safeDepth,
    depth,
  };
}

/**
 * Project and sort quads for a painter's-algorithm draw.
 * Returns entries { quad, screen, depth, backFacing }, sorted far-to-near.
 */
export function projectQuads(quads, camera, viewport) {
  const entries = quads.map((quad) => {
    const corners = quadCorners(quad);
    const screen = corners.map((corner) => projectPoint(corner, camera, viewport));
    const depth = (screen[0].depth + screen[1].depth + screen[2].depth + screen[3].depth) / 4;
    const backFacing = isBackFacing(quad, camera);
    return { quad, screen, depth, backFacing };
  });
  entries.sort((a, b) => b.depth - a.depth);
  return entries;
}

/**
 * Cull back faces when requested, and drop anything behind the camera.
 * The sort is far-to-near so later draws paint over earlier ones.
 */
export function visibleEntries(entries, { cullBackFaces = true } = {}) {
  if (!cullBackFaces) return entries.filter((entry) => entry.depth > 0);
  return entries.filter((entry) => entry.depth > 0 && !entry.backFacing);
}

/** Point-in-polygon test (even-odd) for screen-space picking. */
export function pointInPolygon(point, polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i, i += 1) {
    const a = polygon[i];
    const b = polygon[j];
    const crosses = (a.y > point.y) !== (b.y > point.y)
      && point.x < ((b.x - a.x) * (point.y - a.y)) / (b.y - a.y) + a.x;
    if (crosses) inside = !inside;
  }
  return inside;
}

/**
 * Front-most visible face under the cursor. `entries` must already be
 * projected and sorted far-to-near, so the last hit is the nearest one.
 */
export function pickQuad(entries, point) {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (pointInPolygon(point, entries[index].screen)) return entries[index];
  }
  return null;
}

