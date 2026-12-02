// Height-field ray tracer and shading pipeline.
//
// The renderer is deliberately software-only (typed arrays, no WebGL) so the
// exact same code runs in Node tests and the browser demo, and every output
// pixel is reproducible from a parameter record.
//
// Two independent ray walks exist:
//
//   castViewRay() - walks a camera ray through the grid with 2D DDA and
//                   bilinear surface tests until it crosses the relief
//   isInShadow()  - walks a ray from a surface point toward the lamp in
//                   WORLD space. It never sees the camera, so rotating the
//                   camera cannot move or reshape a shadow.
//
// Each output pixel receives a classification that keeps the ambiguous
// conditions apart:
//   surface - actual relief, shaded from the surface normal
//   shadow  - surface whose lamp ray is blocked by higher relief
//   nodata  - hole / missing measurement inside the image rectangle
//   edge    - valid cell on the outermost grid ring (the image border)
//   empty   - ray never met the plaque rectangle (background)

import { clamp, dot, normalize } from './math.js';
import { isNoData } from './heightfield.js';
import { directionFromAngles, rayForPixel } from './camera.js';

export const CLASS = Object.freeze({
  SURFACE: 0,
  SHADOW: 1,
  NODATA: 2,
  EDGE: 3,
  EMPTY: 4,
});

export const CLASS_NAMES = ['surface', 'shadow', 'nodata', 'edge', 'empty'];

// Distinct colors for the classification overlay. Magenta marks no-data,
// amber marks image edges, so neither can be confused with a cast shadow.
export const CLASS_COLORS = Object.freeze({
  [CLASS.SURFACE]: [255, 255, 255],
  [CLASS.SHADOW]: [0, 0, 0],
  [CLASS.NODATA]: [214, 47, 174],
  [CLASS.EDGE]: [240, 168, 38],
  [CLASS.EMPTY]: [16, 22, 30],
});

const HIT_EPSILON_MM = 1e-6;
const BOUNDARY_EPSILON = 1e-9;

function pointAt(ray, t) {
  return [
    ray.origin[0] + ray.direction[0] * t,
    ray.origin[1] + ray.direction[1] * t,
    ray.origin[2] + ray.direction[2] * t,
  ];
}

// Signed clearance of the ray above the surface: positive when the ray point
// is strictly above the relief, zero/negative when at/under it. No-data
// samples report NaN so callers can skip them.
function clearance(field, ray, zExaggeration, t) {
  const point = pointAt(ray, t);
  const surface = field.surfaceHeightMm(point[0], point[1], zExaggeration);
  if (isNoData(surface)) return Number.NaN;
  return point[2] - surface;
}

// 2D DDA over the sample grid. Yields, for each in-grid cell the ray's
// horizontal projection crosses, the walk-parameter interval [tEnter,
// tLeave] spent inside that cell. An origin outside the grid (orthographic
// lift along an oblique forward) is advanced to the rectangle entry first.
function* walkGrid(field, ray) {
  const [gx0, gy0] = field.worldToGrid(ray.origin[0], ray.origin[1]);
  const [gx1, gy1] = field.worldToGrid(
    ray.origin[0] + ray.direction[0],
    ray.origin[1] + ray.direction[1],
  );
  const dGridX = gx1 - gx0;
  const dGridY = gy1 - gy0;

  let cellX = Math.floor(gx0);
  let cellY = Math.floor(gy0);
  const stepX = dGridX > 0 ? 1 : dGridX < 0 ? -1 : 0;
  const stepY = dGridY > 0 ? 1 : dGridY < 0 ? -1 : 0;
  const tDeltaX = dGridX === 0 ? Infinity : Math.abs(1 / dGridX);
  const tDeltaY = dGridY === 0 ? Infinity : Math.abs(1 / dGridY);
  let tMaxX = Infinity;
  let tMaxY = Infinity;
  if (dGridX > 0) tMaxX = (cellX + 1 - gx0) / dGridX;
  else if (dGridX < 0) tMaxX = (cellX - gx0) / dGridX;
  if (dGridY > 0) tMaxY = (cellY + 1 - gy0) / dGridY;
  else if (dGridY < 0) tMaxY = (cellY - gy0) / dGridY;

  const inside = (x, y) => x >= 0 && y >= 0 && x < field.width && y < field.height;
  const maxSteps = (field.width + field.height) * 4 + 32;

  // March through any outside cells until the ray enters the rectangle.
  let boundaryT = 0;
  let guard = 0;
  while (!inside(cellX, cellY) && guard < maxSteps) {
    if (tMaxX === Infinity && tMaxY === Infinity) return;
    if (tMaxX < tMaxY) {
      boundaryT = tMaxX;
      cellX += stepX;
      tMaxX += tDeltaX;
    } else {
      boundaryT = tMaxY;
      cellY += stepY;
      tMaxY += tDeltaY;
    }
    guard += 1;
  }
  if (!inside(cellX, cellY)) return;

  let tEnter = boundaryT;
  for (let steps = 0; steps < maxSteps && inside(cellX, cellY); steps += 1) {
    const tLeaveRaw = Math.min(tMaxX, tMaxY);
    // Keep both endpoints strictly inside the cell so bilinear samples never
    // land on a shared boundary where the neighbor's values leak in.
    const tLeave = Number.isFinite(tLeaveRaw) ? tLeaveRaw - BOUNDARY_EPSILON : tLeaveRaw;
    yield { cellX, cellY, tEnter: tEnter + BOUNDARY_EPSILON, tLeave };
    tEnter = tLeaveRaw;
    if (tMaxX < tMaxY) {
      cellX += stepX;
      tMaxX += tDeltaX;
    } else {
      cellY += stepY;
      tMaxY += tDeltaY;
    }
  }
}

// Bisection for the first t in [tLow, tHigh] where clearance reaches zero,
// given the ray is above the surface at tLow. Returns null if no crossing
// exists in range; tHigh may be Infinity for a vertical ray.
function refineCrossing(field, ray, zExaggeration, tLow, tHigh) {
  let low = Math.max(0, tLow);
  let high = tHigh;
  if (!Number.isFinite(high)) {
    high = Math.max(low + 1, 1);
    let guard = 0;
    while (true) {
      const value = clearance(field, ray, zExaggeration, high);
      if (Number.isNaN(value)) return null;
      if (value <= HIT_EPSILON_MM) break;
      high *= 2;
      guard += 1;
      if (guard > 40 || high > 1e6) return null;
    }
  } else {
    const atHigh = clearance(field, ray, zExaggeration, high);
    if (Number.isNaN(atHigh) || atHigh > HIT_EPSILON_MM) return null;
  }
  high = Math.max(high, low + 1e-9);
  for (let i = 0; i < 24; i += 1) {
    const mid = (low + high) / 2;
    const value = clearance(field, ray, zExaggeration, mid);
    if (Number.isNaN(value) || value <= 0) high = mid;
    else low = mid;
  }
  return high;
}

// Vertical-ray specialization: the horizontal position is fixed for the whole
// descent, so locate the containing cell once and solve the z crossing
// directly instead of letting float drift crawl the DDA.
function castVerticalRay(field, ray, zExaggeration, mode, floorHeightMm) {
  const [gx, gy] = field.worldToGrid(ray.origin[0], ray.origin[1]);
  const cellX = Math.floor(gx);
  const cellY = Math.floor(gy);
  if (cellX < 0 || cellY < 0 || cellX >= field.width || cellY >= field.height) {
    return { hit: false };
  }
  if (!field.isValid(cellX, cellY)) {
    const floor = floorHeightMm ?? field.stats().min * field.amplitudeMm * zExaggeration;
    if (mode === 'mask' && ray.origin[2] >= floor - HIT_EPSILON_MM) {
      return {
        hit: true,
        point: [ray.origin[0], ray.origin[1], ray.origin[2]],
        cell: [cellX, cellY],
        edge: false,
        nodata: true,
      };
    }
    return { hit: false };
  }
  const surface = field.surfaceHeightMm(ray.origin[0], ray.origin[1], zExaggeration);
  if (isNoData(surface) || ray.origin[2] < surface) {
    return { hit: false };
  }
  return {
    hit: true,
    point: [ray.origin[0], ray.origin[1], surface],
    cell: [cellX, cellY],
    edge: field.isEdgeCell(cellX, cellY),
  };
}

// Estimates the surface height a missing cell would have had, from the mean
// of its nearest valid neighbors. Used to place a no-data "hole" marker on
// the local surface plane rather than down an infinitely deep well, so an
// oblique view still reads the hole as a surface patch, not a vertical wall.
function localReferenceHeight(field, cellX, cellY, zExaggeration) {
  let sum = 0;
  let count = 0;
  for (let dy = -2; dy <= 2; dy += 1) {
    for (let dx = -2; dx <= 2; dx += 1) {
      if (dx === 0 && dy === 0) continue;
      const x = cellX + dx;
      const y = cellY + dy;
      if (!field.isValid(x, y)) continue;
      const [wx, wy] = field.gridToWorld(x, y);
      const height = field.surfaceHeightMm(wx, wy, zExaggeration);
      if (!isNoData(height)) {
        sum += height;
        count += 1;
      }
    }
  }
  if (count > 0) return sum / count;
  return field.stats().min * field.amplitudeMm * zExaggeration;
}

// Walks a camera ray and returns its first surface crossing.
//   'surface' - no-data cells are transparent; the ray continues through them
//   'mask'    - a no-data cell ends the ray and is reported as a hole, so the
//               output can color it distinctly (the ray cannot reach, and
//               therefore cannot reveal, relief behind a missing patch)
// `floorHeightMm` is used only by the vertical-ray path to decide whether a
// ray over a hole starts above the surface band.
export function castViewRay(field, ray, zExaggeration, mode = 'surface', floorHeightMm) {
  if (Math.hypot(ray.direction[0], ray.direction[1]) < 1e-9) {
    return castVerticalRay(field, ray, zExaggeration, mode, floorHeightMm);
  }
  let firstSegment = true;
  for (const segment of walkGrid(field, ray)) {
    const { cellX, cellY, tEnter, tLeave } = segment;
    if (!field.isValid(cellX, cellY)) {
      if (mode === 'mask') {
        const referenceZ = localReferenceHeight(field, cellX, cellY, zExaggeration);
        // Solve the t at which the ray reaches the local surface plane.
        let surfaceT = null;
        if (Math.abs(ray.direction[2]) > 1e-12) {
          surfaceT = tEnter + (referenceZ - pointAt(ray, tEnter)[2]) / ray.direction[2];
        }
        // Only a ray that reaches this plane while still inside this hole
        // cell sees the hole. If it reaches the plane outside the hole, a
        // neighboring real surface occludes it and the ray must continue.
        if (surfaceT !== null && surfaceT >= tEnter - 1e-9
            && (!Number.isFinite(tLeave) || surfaceT <= tLeave + 1e-9)) {
          const holePoint = pointAt(ray, surfaceT);
          const [hgx, hgy] = field.worldToGrid(holePoint[0], holePoint[1]);
          const holeCellX = Math.floor(hgx);
          const holeCellY = Math.floor(hgy);
          if (!field.isValid(holeCellX, holeCellY)) {
            return {
              hit: true,
              point: [holePoint[0], holePoint[1], referenceZ],
              cell: [holeCellX, holeCellY],
              edge: false,
              nodata: true,
            };
          }
        }
        // No hole-facing opening on this ray: keep marching (real relief
        // ahead will intersect it, or the ray exits as a background miss).
      }
      firstSegment = false;
      continue;
    }
    const entryClearance = clearance(field, ray, zExaggeration, tEnter);
    if (Number.isNaN(entryClearance)) {
      firstSegment = false;
      continue;
    }
    // First in-grid cell may already contain the origin at/under the surface.
    if (firstSegment && entryClearance <= HIT_EPSILON_MM) {
      return {
        hit: true,
        point: pointAt(ray, tEnter),
        cell: [cellX, cellY],
        edge: field.isEdgeCell(cellX, cellY),
      };
    }
    const leaveClearance = Number.isFinite(tLeave)
      ? clearance(field, ray, zExaggeration, tLeave)
      : Number.NaN;
    // Above the surface entering, at/under it leaving: crossing inside.
    if (entryClearance > HIT_EPSILON_MM
        && !Number.isNaN(leaveClearance) && leaveClearance <= HIT_EPSILON_MM) {
      const hitT = refineCrossing(field, ray, zExaggeration, tEnter, tLeave);
      if (hitT !== null) {
        return {
          hit: true,
          point: pointAt(ray, hitT),
          cell: [cellX, cellY],
          edge: field.isEdgeCell(cellX, cellY),
        };
      }
    }
    if (!Number.isFinite(tLeave)) {
      const hitT = refineCrossing(field, ray, zExaggeration, tEnter, tLeave);
      if (hitT !== null) {
        return {
          hit: true,
          point: pointAt(ray, hitT),
          cell: [cellX, cellY],
          edge: field.isEdgeCell(cellX, cellY),
        };
      }
    }
    firstSegment = false;
  }
  return { hit: false };
}

// World-space shadow query. Marches from `point` toward the lamp; any surface
// reaching above the march ray means the light is occluded. The camera is not
// an argument, so shadows cannot rotate with the view.
export function isInShadow(
  field,
  point,
  lightDirection,
  zExaggeration,
  { biasMm = 0.05, stepFraction = 0.25, maxDistanceMm } = {},
) {
  const halfW = field.physicalWidthMm / 2;
  const halfH = field.physicalHeightMm / 2;
  const horizontal = Math.hypot(lightDirection[0], lightDirection[1]);
  if (horizontal < 1e-9) return false; // overhead light casts no lateral shadow
  const stepLength = Math.min(field.cellWidthMm, field.cellHeightMm) * stepFraction;
  const tToBorderX = Math.abs(lightDirection[0]) < 1e-12
    ? Infinity
    : (halfW - Math.abs(point[0])) / Math.abs(lightDirection[0]);
  const tToBorderY = Math.abs(lightDirection[1]) < 1e-12
    ? Infinity
    : (halfH - Math.abs(point[1])) / Math.abs(lightDirection[1]);
  const cap = Math.min(maxDistanceMm ?? Infinity, tToBorderX, tToBorderY);
  let t = biasMm / horizontal;
  const tStep = stepLength;
  while (t <= cap) {
    const x = point[0] + lightDirection[0] * t;
    const y = point[1] + lightDirection[1] * t;
    const z = point[2] + lightDirection[2] * t;
    if (Math.abs(x) <= halfW && Math.abs(y) <= halfH) {
      const surface = field.surfaceHeightMm(x, y, zExaggeration);
      if (!isNoData(surface) && surface > z + HIT_EPSILON_MM) {
        return true;
      }
    }
    t += tStep;
  }
  return false;
}

// Surface normal via central differences on the physical surface. Neighbors
// in holes or off the grid fall back to one-sided differences.
export function surfaceNormal(field, wx, wy, zExaggeration) {
  const dx = field.cellWidthMm;
  const dy = field.cellHeightMm;
  const center = field.surfaceHeightMm(wx, wy, zExaggeration);
  const left = field.surfaceHeightMm(wx - dx, wy, zExaggeration);
  const right = field.surfaceHeightMm(wx + dx, wy, zExaggeration);
  const down = field.surfaceHeightMm(wx, wy - dy, zExaggeration);
  const up = field.surfaceHeightMm(wx, wy + dy, zExaggeration);
  const slopeX = (isNoData(right) || isNoData(left))
    ? (!isNoData(right) ? (right - center) / dx : (center - left) / dx)
    : (right - left) / (2 * dx);
  const slopeY = (isNoData(up) || isNoData(down))
    ? (!isNoData(up) ? (up - center) / dy : (center - down) / dy)
    : (up - down) / (2 * dy);
  return normalize([-slopeX, -slopeY, 1]);
}

// Full render over a viewport. Parameters are a plain serializable record so
// the exact render can be re-run from an exported JSON sidecar.
export function renderHeightField(field, camera, viewport, params) {
  const {
    zExaggeration = 1,
    lightAzimuthDegrees = 315,
    lightElevationDegrees = 30,
    ambient = 0.25,
    shadowEnabled = true,
    shadowBiasMm = 0.05,
    maskMode = true,
  } = params;
  const lightDirection = directionFromAngles(lightAzimuthDegrees, lightElevationDegrees);
  const floorHeightMm = field.stats().min * field.amplitudeMm * zExaggeration;
  const pixelCount = viewport.width * viewport.height;
  const rgb = new Uint8ClampedArray(pixelCount * 3);
  const shading = new Uint8Array(pixelCount);
  const shadowMask = new Uint8Array(pixelCount);
  const classification = new Uint8Array(pixelCount);
  const hitPoints = new Float32Array(pixelCount * 3);
  hitPoints.fill(NaN);

  for (let py = 0; py < viewport.height; py += 1) {
    for (let px = 0; px < viewport.width; px += 1) {
      const index = py * viewport.width + px;
      const ray = rayForPixel(camera, viewport, px, py);
      const result = castViewRay(field, ray, zExaggeration, maskMode ? 'mask' : 'surface', floorHeightMm);
      if (!result.hit) {
        classification[index] = CLASS.EMPTY;
        rgb.set(CLASS_COLORS[CLASS.EMPTY], index * 3);
        continue;
      }
      hitPoints[index * 3] = result.point[0];
      hitPoints[index * 3 + 1] = result.point[1];
      hitPoints[index * 3 + 2] = result.point[2];

      if (result.nodata) {
        classification[index] = CLASS.NODATA;
        rgb.set(CLASS_COLORS[CLASS.NODATA], index * 3);
        continue;
      }
      if (result.edge) {
        classification[index] = CLASS.EDGE;
        shading[index] = 255;
        rgb.set(CLASS_COLORS[CLASS.EDGE], index * 3);
        continue;
      }

      const [wx, wy] = result.point;
      const normal = surfaceNormal(field, wx, wy, zExaggeration);
      const diffuse = Math.max(0, dot(normal, lightDirection));
      const shade = clamp(ambient + (1 - ambient) * diffuse, 0, 1);
      const shadowed = shadowEnabled
        && isInShadow(field, result.point, lightDirection, zExaggeration, {
          biasMm: shadowBiasMm,
        });
      const finalShade = shadowed ? ambient * 0.4 : shade;
      shading[index] = Math.round(finalShade * 255);
      shadowMask[index] = shadowed ? 255 : 0;
      classification[index] = shadowed ? CLASS.SHADOW : CLASS.SURFACE;
      const tone = Math.round(finalShade * 255);
      rgb.set([tone, tone, tone], index * 3);
    }
  }

  return {
    width: viewport.width,
    height: viewport.height,
    rgb,
    shading,
    shadowMask,
    classification,
    hitPoints,
    lightDirection,
    params: {
      zExaggeration,
      lightAzimuthDegrees,
      lightElevationDegrees,
      ambient,
      shadowEnabled,
      shadowBiasMm,
      cameraAzimuthDegrees: camera.azimuthDegrees,
      cameraElevationDegrees: camera.elevationDegrees,
      pixelsPerMm: camera.pixelsPerMm,
      physicalWidthMm: field.physicalWidthMm,
      physicalHeightMm: field.physicalHeightMm,
      amplitudeMm: field.amplitudeMm,
      signed: field.signed,
    },
  };
}

// Renders an indexed color map from a classification buffer.
export function classificationToRgb(result) {
  const out = new Uint8ClampedArray(result.width * result.height * 3);
  for (let i = 0; i < result.classification.length; i += 1) {
    out.set(CLASS_COLORS[result.classification[i]], i * 3);
  }
  return out;
}

// World-space shadow at a grid sample, for tests that assert shadow behavior
// without involving the camera.
export function shadowAtGridPoint(field, gx, gy, lightAzimuthDegrees, lightElevationDegrees, zExaggeration = 1, options) {
  const [wx, wy] = field.gridToWorld(gx, gy);
  const z = field.surfaceHeightMm(wx, wy, zExaggeration);
  if (isNoData(z)) return null;
  const lightDirection = directionFromAngles(lightAzimuthDegrees, lightElevationDegrees);
  return isInShadow(field, [wx, wy, z], lightDirection, zExaggeration, options);
}
