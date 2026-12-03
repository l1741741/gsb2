// Export pipeline: two projector PNGs per native resolution, each already
// carrying its share of the light, plus the calibration JSON. Also exposes a
// re-composition check that rebuilds the wall from the two exported buffers and
// compares it against the preview.

import { buildOutputs, mappingsFor, composeWallPoint, createGainSampler } from './outputs.js';
import { encodePng } from './png.js';
import { buildCalibration } from './calibration.js';

export function fileStem(calibration) {
  return `edgeblend-${calibration.projectors.map((p) => p.name).join('')}`;
}

// 8-bit grey mask of the projector's light share, sampled on the output's own
// pixel grid through the same homography the wallpaper uses.
function buildBlendMask(width, height, projector, rig) {
  const data = new Uint8ClampedArray(width * height * 4);
  const other = rig.projectors.find((p) => p.name !== projector.name);
  if (!other || !other.quad) return { width, height, data };
  const gainAt = createGainSampler(projector, other.quad);
  for (let row = 0; row < height; row += 1) {
    const v = (row + 0.5) / height;
    for (let col = 0; col < width; col += 1) {
      const u = (col + 0.5) / width;
      const gain = gainAt(u, v);
      const value = Math.round(Math.max(0, Math.min(1, gain)) * 255);
      const offset = (row * width + col) * 4;
      data[offset] = value;
      data[offset + 1] = value;
      data[offset + 2] = value;
      data[offset + 3] = 255;
    }
  }
  return { width, height, data };
}

export async function buildExportBundle({ rig, artwork, source, edgeFalloffMm = 0, note = '', generatedAt }) {
  const outputs = buildOutputs({ rig, artwork, source, scale: 1 });
  const files = [];
  const encoded = {};
  for (const projector of rig.projectors) {
    const output = outputs[projector.name];
    const png = await encodePng(output.width, output.height, output.data);
    const fileName = `projector-${projector.name}-${output.width}x${output.height}.png`;
    const mask = buildBlendMask(output.width, output.height, projector, rig);
    files.push({
      name: fileName,
      bytes: png,
      width: output.width,
      height: output.height,
      projector: projector.name,
      maskName: `mask-${projector.name}-${output.width}x${output.height}.png`,
      mask,
    });
    encoded[projector.name] = output;
  }
  const calibration = buildCalibration({ rig, artwork, source, edgeFalloffMm, note, generatedAt });
  return {
    outputs: encoded,
    files,
    calibration,
    calibrationFile: `${fileStem(calibration)}.json`,
  };
}

// Recomposition check: the exported pair, fed back through the calibration,
// must reproduce the preview. Both sides are sampled on the same wall grid and
// compared in 5x5 pixel blocks, so sub-pixel sampling differences do not count
// as wallpaper shifts, while a real geometry or weight error still shows up.
export function recomposeFromExports({ outputs, rig, bounds, preview, block = 5 }) {
  const mappings = mappingsFor(rig);
  const width = preview.width;
  const height = preview.height;
  const deltaAt = new Float32Array(width * height);
  const coveredPreview = new Uint8Array(width * height);
  const coveredExport = new Uint8Array(width * height);
  let compared = 0;
  let absent = 0;

  for (let row = 0; row < height; row += 1) {
    const wallY = bounds.y + (row + 0.5) / preview.scaleY;
    for (let col = 0; col < width; col += 1) {
      const wallX = bounds.x + (col + 0.5) / preview.scaleX;
      const index = row * width + col;
      const pIndex = index * 4;
      const previewCovered = preview.coverage ? preview.coverage[index] !== 0 : true;
      if (previewCovered) coveredPreview[index] = 1;
      const result = composeWallPoint({ point: { x: wallX, y: wallY }, mappings, outputs });
      if (!result) {
        absent += 1;
        deltaAt[index] = NaN;
        continue;
      }
      coveredExport[index] = 1;
      let delta = 0;
      for (let c = 0; c < 3; c += 1) {
        delta = Math.max(delta, Math.abs(preview.pixels[pIndex + c] - result.rgb[c]));
      }
      deltaAt[index] = delta;
    }
  }

  let blockCount = 0;
  let coverageMismatch = 0;
  let sum = 0;
  let worst = null;
  const blockDeltas = [];
  for (let by = 0; by < height; by += block) {
    for (let bx = 0; bx < width; bx += block) {
      let pSum = 0;
      let eSum = 0;
      let n = 0;
      let pCov = 0;
      let eCov = 0;
      for (let y = by; y < Math.min(by + block, height); y += 1) {
        for (let x = bx; x < Math.min(bx + block, width); x += 1) {
          const index = y * width + x;
          if (coveredPreview[index]) pCov += 1;
          if (coveredExport[index]) eCov += 1;
          if (Number.isNaN(deltaAt[index])) continue;
          n += 1;
          pSum += deltaAt[index];
        }
      }
      const total = (Math.min(by + block, height) - by) * (Math.min(bx + block, width) - bx);
      // A block on a coverage boundary is ambiguous; require the covered
      // fractions to be within one pixel-row of each other.
      if (Math.abs(pCov - eCov) > Math.max(1, Math.round(total * 0.15))) {
        coverageMismatch += 1;
        continue;
      }
      if (n === 0) continue;
      blockCount += 1;
      const delta = pSum / n;
      blockDeltas.push(delta);
      sum += delta;
      if (delta > (worst?.delta ?? -1)) worst = { delta, block: { x: bx, y: by } };
      if (pCov > 0) compared += 1;
    }
  }
  blockDeltas.sort((a, b) => a - b);
  const mean = blockCount > 0 ? sum / blockCount : 0;
  const p95 = blockCount > 0 ? blockDeltas[Math.min(blockDeltas.length - 1, Math.floor(blockDeltas.length * 0.95))] : 0;
  const maxDelta = blockDeltas.length > 0 ? blockDeltas[blockDeltas.length - 1] : 0;
  const consistent = blockCount > 0 && coverageMismatch === 0 && mean <= 6 && p95 <= 12;
  return {
    comparedBlocks: blockCount,
    coverageMismatch,
    mean,
    p95,
    maxDelta,
    worst,
    consistent,
  };
}

// Rebuilds the wall image from the exported pair at the preview's raster, so
// the UI can offer a side-by-side "exported recomposition" view.
export function renderExportRecomposition({ outputs, rig, bounds, width, height }) {
  const mappings = mappingsFor(rig);
  const outWidth = Math.max(1, Math.round(width));
  const outHeight = Math.max(1, Math.round(height));
  const scaleX = outWidth / bounds.width;
  const scaleY = outHeight / bounds.height;
  const pixels = new Uint8ClampedArray(outWidth * outHeight * 4);
  let empty = 0;
  for (let row = 0; row < outHeight; row += 1) {
    const wallY = bounds.y + (row + 0.5) / scaleY;
    for (let col = 0; col < outWidth; col += 1) {
      const wallX = bounds.x + (col + 0.5) / scaleX;
      const result = composeWallPoint({ point: { x: wallX, y: wallY }, mappings, outputs });
      const offset = (row * outWidth + col) * 4;
      if (!result) {
        pixels[offset] = 8;
        pixels[offset + 1] = 12;
        pixels[offset + 2] = 16;
        pixels[offset + 3] = 255;
        empty += 1;
        continue;
      }
      pixels[offset] = result.rgb[0];
      pixels[offset + 1] = result.rgb[1];
      pixels[offset + 2] = result.rgb[2];
      pixels[offset + 3] = 255;
    }
  }
  return { width: outWidth, height: outHeight, pixels, empty };
}
