// Orthographic orbit camera for the height-field workbench.
//
// World coordinates are the plaque frame: X right, Y toward image top,
// Z relief up (all in mm). Camera angles are independent of the light:
//   camAzDeg = orbit azimuth around Z (0 => camera on the -Y / image-bottom
//              side at low elevation; 90 rotates the plan)
//   camElDeg = elevation above the XY plane (90 => straight front/top view)
//
// The projection is affine (orthographic), so one pixel scale `ppm` applies
// to every lateral millimetre and the screen scale bar is always exact,
// independent of the height exaggeration multiplier.

const DEG = Math.PI / 180;

export function createCamera({ width, height, field, params, zMin, zMax }) {
  const az = (params.camAzDeg ?? -24) * DEG;
  const el = (params.camElDeg ?? 52) * DEG;
  const zoom = params.zoom ?? 1;
  const cA = Math.cos(az);
  const sA = Math.sin(az);
  const sE = Math.sin(el);
  const cE = Math.cos(el);

  const W = field.physicalWidthMm;
  const H = field.physicalHeightMm;
  const zLo = zMin ?? 0;
  const zHi = zMax ?? 0;

  // Project the eight bounding corners at ppm = 1 to measure the footprint.
  let minXr = Infinity; let maxXr = -Infinity;
  let minYup = Infinity; let maxYup = -Infinity;
  const corners = [];
  for (const x of [-W / 2, W / 2]) {
    for (const y of [-H / 2, H / 2]) {
      for (const z of [zLo, zHi]) {
        const xr = x * cA + y * sA;
        const yr = -x * sA + y * cA;
        const yUp = yr * sE + z * cE;
        corners.push({ xr, yUp });
        if (xr < minXr) minXr = xr;
        if (xr > maxXr) maxXr = xr;
        if (yUp < minYup) minYup = yUp;
        if (yUp > maxYup) maxYup = yUp;
      }
    }
  }

  const padding = Math.max(16, Math.min(width, height) * 0.035);
  const spanX = Math.max(1e-6, maxXr - minXr);
  const spanY = Math.max(1e-6, maxYup - minYup);
  const ppm = Math.min((width - 2 * padding) / spanX, (height - 2 * padding) / spanY) * zoom;

  const cx = width / 2 - (ppm * (minXr + maxXr)) / 2;
  const cy = height / 2 + (ppm * (minYup + maxYup)) / 2;

  return {
    width, height, az, el, cA, sA, sE, cE, ppm, cx, cy, zoom,
    project(x, y, z) {
      const xr = x * cA + y * sA;
      const yr = -x * sA + y * cA;
      const yUp = yr * sE + z * cE;
      const depth = yr * cE - z * sE; // smaller = closer to camera
      return { sx: cx + ppm * xr, sy: cy - ppm * yUp, depth, xr, yUp, yr };
    },
  };
}

/**
 * Invert the projection for a pixel with a known z-buffer depth.
 * Returns world {x,y,z} or null when the pixel has no surface.
 */
export function unprojectPixel(camera, px, py, depth) {
  if (!Number.isFinite(depth)) return null;
  const xr = (px - camera.cx) / camera.ppm;
  const yUp = (camera.cy - py) / camera.ppm;
  const { sE, cE, cA, sA } = camera;
  // Rotation between (yr, z) and (yUp, depth) is self-inverse.
  const yr = sE * yUp + cE * depth;
  const z = cE * yUp - sE * depth;
  const x = cA * xr - sA * yr;
  const y = sA * xr + cA * yr;
  return { x, y, z };
}

/** Map a world point back to fractional grid sample coordinates. */
export function worldToGrid(field, x, y) {
  const { dx, dy } = { dx: field.physicalWidthMm / field.nx, dy: field.physicalHeightMm / field.ny };
  return {
    gi: (x + field.physicalWidthMm / 2) / dx - 0.5,
    gj: (field.physicalHeightMm / 2 - y) / dy - 0.5,
  };
}

const BAR_MANTISSA = [1, 2, 5];

/** Choose a round lateral length whose on-screen bar is near targetPx. */
export function niceScaleBar(ppm, targetPx = 150) {
  let best = null;
  for (let exp = -3; exp <= 5; exp += 1) {
    const decade = 10 ** exp;
    for (const m of BAR_MANTISSA) {
      const mm = m * decade;
      const px = mm * ppm;
      const score = Math.abs(Math.log(px / targetPx));
      if (!best || score < best.score) best = { mm, px, score };
    }
  }
  return { mm: best.mm, px: best.mm * ppm, label: formatMm(best.mm) };
}

export function formatMm(mm) {
  if (mm >= 1000 && Math.abs(mm / 1000 - Math.round(mm / 1000)) < 1e-9) {
    return `${mm / 1000} m`;
  }
  if (mm >= 10 && Math.abs(mm / 10 - Math.round(mm / 10)) < 1e-9) {
    return `${mm / 10} cm`;
  }
  const rounded = mm >= 10 ? Math.round(mm) : Math.round(mm * 10) / 10;
  return `${rounded} mm`;
}

/** Project the perimeter sample ring (ordered) for the edge frame overlay. */
export function projectEdgeRing(camera, field, zAt) {
  const ring = [];
  const { nx, ny } = field;
  const push = (i, j) => {
    const k = j * nx + i;
    const x = (i + 0.5) * field.physicalWidthMm / nx - field.physicalWidthMm / 2;
    const y = field.physicalHeightMm / 2 - (j + 0.5) * field.physicalHeightMm / ny;
    ring.push(camera.project(x, y, zAt(k)));
  };
  for (let i = 0; i < nx; i += 1) push(i, 0);
  for (let j = 1; j < ny; j += 1) push(nx - 1, j);
  for (let i = nx - 2; i >= 0; i -= 1) push(i, ny - 1);
  for (let j = ny - 2; j >= 1; j -= 1) push(0, j);
  return ring;
}
