// Dependency-free software rasterizer for the height-field mesh.
//
// The grid samples become vertices of a triangulated surface. Per-vertex
// normals and lighting are evaluated in object/world coordinates against the
// light vector (never the camera), while an orthographic orbit camera only
// projects positions. One scan-conversion pass writes three synchronized
// buffers at the same viewport:
//   shade    RGBA  lit surface with cast shadows and negative-height tint
//   mask     Uint8  per-pixel shadow factor (255 = shadowed) for the mask export
//   category RGBA  diagnostic classification (normal / negative / nodata / edge)
// A z-buffer resolves camera-side self-occlusion of steep terraces.

import { zMm, isNoDataAt, edgeMask, CATEGORY_COLORS } from './field.js';
import { computeShadowMap, lightVector } from './shadow.js';
import { createCamera } from './camera.js';

const BG_SHADE = [12, 19, 29, 255];
const BG_CATEGORY = [15, 21, 31, 255];
const NEG_ALBEDO = [70, 140, 196];
const NODATA_MARKER_SHADE = [178, 54, 120];

function clamp255(v) {
  return v < 0 ? 0 : v > 255 ? 255 : v | 0;
}

function edge2(ax, ay, bx, by, qx, qy) {
  return (bx - ax) * (qy - ay) - (by - ay) * (qx - ax);
}

/**
 * Build per-sample geometry and shading attributes.
 * Returns typed arrays indexed by grid cell k.
 */
function buildVertexData(field, params, shadow) {
  const n = field.nx * field.ny;
  const { dx, dy } = { dx: field.physicalWidthMm / field.nx, dy: field.physicalHeightMm / field.ny };
  const z = new Float32Array(n);
  const valid = new Uint8Array(n);
  const nrm = new Float32Array(n * 3);
  const shade = new Float32Array(n * 3); // 0..255 final lit color
  const cat = new Float32Array(n * 3);
  const sf = new Float32Array(n);
  const edge = edgeMask(field);
  const L = lightVector(params);
  const albedo = params.albedo;

  let zMin = Infinity;
  let zMax = -Infinity;

  for (let j = 0; j < field.ny; j += 1) {
    for (let i = 0; i < field.nx; i += 1) {
      const k = j * field.nx + i;
      if (isNoDataAt(field, k)) continue;
      valid[k] = 1;
      const z0 = zMm(field, k, params);
      z[k] = z0;
      if (z0 < zMin) zMin = z0;
      if (z0 > zMax) zMax = z0;
      if (shadow) sf[k] = shadow.factor[k];
    }
  }

  const zAt = (i, j) => {
    if (i < 0 || i >= field.nx || j < 0 || j >= field.ny) return null;
    const k = j * field.nx + i;
    return valid[k] ? z[k] : null;
  };

  for (let j = 0; j < field.ny; j += 1) {
    for (let i = 0; i < field.nx; i += 1) {
      const k = j * field.nx + i;
      if (!valid[k]) continue;
      const z0 = z[k];

      // Height gradient wrt world X (mm).
      const zL = zAt(i - 1, j);
      const zR = zAt(i + 1, j);
      let gx;
      if (zL !== null && zR !== null) gx = (zR - zL) / (2 * dx);
      else if (zR !== null) gx = (zR - z0) / dx;
      else if (zL !== null) gx = (z0 - zL) / dx;
      else gx = 0;

      // Gradient wrt world Y (row j increases toward -Y).
      const zUp = zAt(i, j - 1); // row above => +Y
      const zDown = zAt(i, j + 1); // row below => -Y
      let gy;
      if (zUp !== null && zDown !== null) gy = (zUp - zDown) / (2 * dy);
      else if (zUp !== null) gy = (zUp - z0) / dy;
      else if (zDown !== null) gy = (z0 - zDown) / dy;
      else gy = 0;

      let nx = -gx;
      let ny = -gy;
      let nz = 1;
      const inv = 1 / Math.hypot(nx, ny, nz);
      nx *= inv; ny *= inv; nz *= inv;
      nrm[k * 3] = nx;
      nrm[k * 3 + 1] = ny;
      nrm[k * 3 + 2] = nz;

      const ndl = Math.max(0, nx * L.Lx + ny * L.Ly + nz * L.Lz);
      // Cast shadows attenuate the direct-light term only; ambient/skylight
      // remains so shadowed relief stays readable.
      const direct = (1 - params.ambient) * ndl;
      const shadowAttenuation = params.shadowsEnabled ? 1 - params.shadowStrength * sf[k] : 1;
      let lit = params.ambient + direct * shadowAttenuation;

      // Negative heights get a cool material tint, ramped by depth so tiny
      // sub-calibration dips stay subtle while real recesses read clearly.
      let ar = albedo[0];
      let ag = albedo[1];
      let ab = albedo[2];
      if (z0 < -1e-6) {
        const depth = -z0;
        const t = 0.5 * Math.max(0, Math.min(1, (depth - 0.02) / 0.25));
        ar = ar * (1 - t) + NEG_ALBEDO[0] * t;
        ag = ag * (1 - t) + NEG_ALBEDO[1] * t;
        ab = ab * (1 - t) + NEG_ALBEDO[2] * t;
      }
      shade[k * 3] = ar * lit;
      shade[k * 3 + 1] = ag * lit;
      shade[k * 3 + 2] = ab * lit;

      // Diagnostic classification color.
      let cr; let cg; let cb;
      if (edge[k]) {
        [cr, cg, cb] = CATEGORY_COLORS.edge;
      } else if (z0 < -1e-6) {
        [cr, cg, cb] = CATEGORY_COLORS.negative;
      } else {
        [cr, cg, cb] = CATEGORY_COLORS.normal;
      }
      cat[k * 3] = cr;
      cat[k * 3 + 1] = cg;
      cat[k * 3 + 2] = cb;
    }
  }

  if (!Number.isFinite(zMin)) { zMin = 0; zMax = 0; }
  // Slab bottom reaches the lower end of the mapped 16-bit range.
  const zBase = Math.min(zMin, -params.zeroNorm * params.spanMm * params.heightScale)
    - 0.12 * params.spanMm * params.heightScale;

  return { z, valid, nrm, shade, cat, sf, zMin, zMax, zBase };
}

/**
 * Render one synchronized frame.
 * @param {object} field height field (already at working resolution)
 * @param {object} params resolved display/light/camera params
 * @param {{width:number,height:number,shadow?:object}} options
 */
export function renderFrame(field, params, options = {}) {
  const width = Math.max(16, Math.round(options.width ?? 960));
  const height = Math.max(16, Math.round(options.height ?? 600));
  const started = (typeof performance !== 'undefined' && performance.now) ? performance.now() : 0;

  const shadow = options.shadow ?? computeShadowMap(field, params);
  const vd = buildVertexData(field, params, shadow);
  const camera = createCamera({
    width, height, field, params,
    zMin: Math.min(vd.zMin, vd.zBase),
    zMax: vd.zMax,
  });

  const count = field.nx * field.ny;
  const sx = new Float32Array(count);
  const sy = new Float32Array(count);
  const sd = new Float32Array(count);
  const sampleXY = (i, j) => ({
    x: (i + 0.5) * field.physicalWidthMm / field.nx - field.physicalWidthMm / 2,
    y: field.physicalHeightMm / 2 - (j + 0.5) * field.physicalHeightMm / field.ny,
  });
  for (let j = 0; j < field.ny; j += 1) {
    for (let i = 0; i < field.nx; i += 1) {
      const k = j * field.nx + i;
      if (!vd.valid[k]) continue;
      const { x, y } = sampleXY(i, j);
      const p = camera.project(x, y, vd.z[k]);
      sx[k] = p.sx; sy[k] = p.sy; sd[k] = p.depth;
    }
  }

  const pixelCount = width * height;
  const shadeData = new Uint8ClampedArray(pixelCount * 4);
  const catData = new Uint8ClampedArray(pixelCount * 4);
  const maskGray = new Uint8Array(pixelCount);
  const depthBuf = new Float32Array(pixelCount).fill(Infinity);

  for (let p = 0; p < pixelCount; p += 1) {
    shadeData[p * 4] = BG_SHADE[0];
    shadeData[p * 4 + 1] = BG_SHADE[1];
    shadeData[p * 4 + 2] = BG_SHADE[2];
    shadeData[p * 4 + 3] = 255;
    catData[p * 4] = BG_CATEGORY[0];
    catData[p * 4 + 1] = BG_CATEGORY[1];
    catData[p * 4 + 2] = BG_CATEGORY[2];
    catData[p * 4 + 3] = 255;
  }

  let triangleCount = 0;
  let fragmentCount = 0;

  // A triangle point: [sx, sy, depth, r, g, b, shadowF, cr, cg, cb]
  const rasterTriangle = (p0, p1, p2) => {
    triangleCount += 1;
    const minX = Math.max(0, Math.floor(Math.min(p0[0], p1[0], p2[0])));
    const maxX = Math.min(width - 1, Math.ceil(Math.max(p0[0], p1[0], p2[0])));
    const minY = Math.max(0, Math.floor(Math.min(p0[1], p1[1], p2[1])));
    const maxY = Math.min(height - 1, Math.ceil(Math.max(p0[1], p1[1], p2[1])));
    if (minX > maxX || minY > maxY) return;

    const area = edge2(p0[0], p0[1], p1[0], p1[1], p2[0], p2[1]);
    if (Math.abs(area) < 1e-9) return;
    const positive = area > 0;
    const invArea = 1 / area;

    for (let y = minY; y <= maxY; y += 1) {
      for (let x = minX; x <= maxX; x += 1) {
        const qx = x + 0.5;
        const qy = y + 0.5;
        const e0 = edge2(p1[0], p1[1], p2[0], p2[1], qx, qy); // B,C,Q -> wA
        const e1 = edge2(p2[0], p2[1], p0[0], p0[1], qx, qy); // C,A,Q -> wB
        const e2 = edge2(p0[0], p0[1], p1[0], p1[1], qx, qy); // A,B,Q -> wC
        if (positive ? !(e0 >= 0 && e1 >= 0 && e2 >= 0) : !(e0 <= 0 && e1 <= 0 && e2 <= 0)) continue;

        const wA = e0 * invArea;
        const wB = e1 * invArea;
        const wC = e2 * invArea;
        const d = wA * p0[2] + wB * p1[2] + wC * p2[2];
        const pixel = y * width + x;
        if (d >= depthBuf[pixel]) continue;
        depthBuf[pixel] = d;
        fragmentCount += 1;

        const r = wA * p0[3] + wB * p1[3] + wC * p2[3];
        const g = wA * p0[4] + wB * p1[4] + wC * p2[4];
        const b = wA * p0[5] + wB * p1[5] + wC * p2[5];
        const f = wA * p0[6] + wB * p1[6] + wC * p2[6];
        const cr = wA * p0[7] + wB * p1[7] + wC * p2[7];
        const cg = wA * p0[8] + wB * p1[8] + wC * p2[8];
        const cb = wA * p0[9] + wB * p1[9] + wC * p2[9];

        const o = pixel * 4;
        shadeData[o] = clamp255(r);
        shadeData[o + 1] = clamp255(g);
        shadeData[o + 2] = clamp255(b);
        shadeData[o + 3] = 255;

        catData[o] = clamp255(cr);
        catData[o + 1] = clamp255(cg);
        catData[o + 2] = clamp255(cb);
        catData[o + 3] = 255;

        maskGray[pixel] = clamp255(f * 255);
      }
    }
  };

  const vertexPoint = (k) => [
    sx[k], sy[k], sd[k],
    vd.shade[k * 3], vd.shade[k * 3 + 1], vd.shade[k * 3 + 2],
    vd.sf[k],
    vd.cat[k * 3], vd.cat[k * 3 + 1], vd.cat[k * 3 + 2],
  ];

  // --- Surface triangles (two per grid quad, only fully valid quads) ---
  for (let j = 0; j < field.ny - 1; j += 1) {
    for (let i = 0; i < field.nx - 1; i += 1) {
      const a = j * field.nx + i;
      const b = a + 1;
      const c = a + field.nx;
      const d = c + 1;
      if (!vd.valid[a] || !vd.valid[b] || !vd.valid[c] || !vd.valid[d]) continue;
      const pa = vertexPoint(a);
      const pb = vertexPoint(b);
      const pc = vertexPoint(c);
      const pd = vertexPoint(d);
      rasterTriangle(pa, pb, pd);
      rasterTriangle(pa, pd, pc);
    }
  }

  // --- Plaque skirt around the perimeter ring (gives the label body/edge) ---
  if (params.skirt) {
    const ring = [];
    for (let i = 0; i < field.nx; i += 1) ring.push([i, 0]);
    for (let j = 1; j < field.ny; j += 1) ring.push([field.nx - 1, j]);
    for (let i = field.nx - 2; i >= 0; i -= 1) ring.push([i, field.ny - 1]);
    for (let j = field.ny - 2; j >= 1; j -= 1) ring.push([0, j]);

    const L = lightVector(params);
    const skirtColorAt = (i, j, nOut) => {
      const ndl = Math.max(0, nOut[0] * L.Lx + nOut[1] * L.Ly);
      const lit = 0.32 + 0.68 * (params.ambient + (1 - params.ambient) * ndl);
      return [params.albedo[0] * 0.42 * lit, params.albedo[1] * 0.42 * lit, params.albedo[2] * 0.42 * lit];
    };
    const ringLen = ring.length;
    for (let r = 0; r < ringLen; r += 1) {
      const [i0, j0] = ring[r];
      const [i1, j1] = ring[(r + 1) % ringLen];
      const k0 = j0 * field.nx + i0;
      const k1 = j1 * field.nx + i1;
      if (!vd.valid[k0] || !vd.valid[k1]) continue;

      let nOut;
      if (j0 === 0 && j1 === 0) nOut = [0, 1];
      else if (i0 === field.nx - 1 && i1 === field.nx - 1) nOut = [1, 0];
      else if (j0 === field.ny - 1 && j1 === field.ny - 1) nOut = [0, -1];
      else nOut = [-1, 0];

      const xy0 = sampleXY(i0, j0);
      const xy1 = sampleXY(i1, j1);
      const top0 = camera.project(xy0.x, xy0.y, vd.z[k0]);
      const top1 = camera.project(xy1.x, xy1.y, vd.z[k1]);
      const bot0p = camera.project(xy0.x, xy0.y, vd.zBase);
      const bot1p = camera.project(xy1.x, xy1.y, vd.zBase);
      const bc0 = skirtColorAt(i0, j0, nOut);
      const bc1 = skirtColorAt(i1, j1, nOut);
      const catSkirt = CATEGORY_COLORS.edge;

      const topAttr0 = vertexPoint(k0);
      const topAttr1 = vertexPoint(k1);
      const bot0 = [bot0p.sx, bot0p.sy, bot0p.depth, bc0[0], bc0[1], bc0[2], 0, catSkirt[0], catSkirt[1], catSkirt[2]];
      const bot1 = [bot1p.sx, bot1p.sy, bot1p.depth, bc1[0], bc1[1], bc1[2], 0, catSkirt[0], catSkirt[1], catSkirt[2]];
      // Quad top0 -> top1 -> bot1 -> bot0.
      rasterTriangle(topAttr0, topAttr1, bot1);
      rasterTriangle(topAttr0, bot1, bot0);
    }
  }

  // --- No-data marker cells (flat unmistakable magenta squares) ---
  // Markers extend one pitch around the sample center: quads touching a
  // missing vertex are skipped by the surface pass, so the enlarged marker
  // fills the resulting boundary gap. The z-buffer still lets valid
  // neighbouring surface win overlapping pixels.
  {
    const { dx, dy } = { dx: field.physicalWidthMm / field.nx, dy: field.physicalHeightMm / field.ny };
    const markerCat = CATEGORY_COLORS.nodata;
    for (let j = 0; j < field.ny; j += 1) {
      for (let i = 0; i < field.nx; i += 1) {
        const k = j * field.nx + i;
        if (vd.valid[k]) continue;
        const { x, y } = sampleXY(i, j);
        const zM = 0; // reference plane
        const hx = dx * 1.0;
        const hy = dy * 1.0;
        const corners = [
          camera.project(x - hx, y - hy, zM),
          camera.project(x + hx, y - hy, zM),
          camera.project(x + hx, y + hy, zM),
          camera.project(x - hx, y + hy, zM),
        ];
        const mk = (p) => [
          p.sx, p.sy, p.depth,
          NODATA_MARKER_SHADE[0], NODATA_MARKER_SHADE[1], NODATA_MARKER_SHADE[2],
          0, markerCat[0], markerCat[1], markerCat[2],
        ];
        const [c0, c1, c2, c3] = corners.map(mk);
        rasterTriangle(c0, c1, c2);
        rasterTriangle(c0, c2, c3);
      }
    }
  }

  const maskRGBA = new Uint8ClampedArray(pixelCount * 4);
  for (let p = 0; p < pixelCount; p += 1) {
    const g = maskGray[p];
    maskRGBA[p * 4] = g;
    maskRGBA[p * 4 + 1] = g;
    maskRGBA[p * 4 + 2] = g;
    maskRGBA[p * 4 + 3] = 255;
  }

  const ended = (typeof performance !== 'undefined' && performance.now) ? performance.now() : 0;

  return {
    width,
    height,
    shade: { width, height, data: shadeData },
    category: { width, height, data: catData },
    maskGray,
    maskImage: { width, height, data: maskRGBA },
    depth: depthBuf,
    camera,
    shadow,
    vertexZ: vd.z,
    zMin: vd.zMin,
    zMax: vd.zMax,
    zBase: vd.zBase,
    stats: {
      triangles: triangleCount,
      fragments: fragmentCount,
      renderMs: Math.round((ended - started) * 100) / 100,
      shadowStats: shadow.stats,
    },
  };
}
