// Headless smoke test of the exact pipeline demo/main.js drives:
// raw loader -> camera -> render -> ImageData blits -> ruler draw -> export.
// Canvas 2D and ImageData are stubbed because Node has no DOM.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadHeightFieldFromRaw } from '../src/loader.js';
import { createCamera, fitViewport } from '../src/camera.js';
import { classificationToRgb, renderHeightField, CLASS_NAMES } from '../src/render.js';
import { buildRuler, drawRuler } from '../src/ruler.js';
import { buildExportBuffers } from '../src/exporter.js';
import { decodePng } from '../src/png.js';

class StubContext {
  constructor() { this.calls = []; this._font = ''; }
  save() { this.calls.push('save'); }
  restore() { this.calls.push('restore'); }
  beginPath() { this.calls.push('beginPath'); }
  moveTo() { this.calls.push('moveTo'); }
  lineTo() { this.calls.push('lineTo'); }
  stroke() { this.calls.push('stroke'); }
  fillText() { this.calls.push('fillText'); }
  measureText(text) { return { width: text.length * 6 }; }
  createImageData(width, height) {
    return { width, height, data: new Uint8ClampedArray(width * height * 4) };
  }
  putImageData() { this.calls.push('putImageData'); }
  set strokeStyle(v) {} get strokeStyle() { return ''; }
  set fillStyle(v) {} get fillStyle() { return ''; }
  set lineWidth(v) {} get lineWidth() { return 1; }
  set font(v) { this._font = v; } get font() { return this._font; }
  set textBaseline(v) {} get textBaseline() { return ''; }
  set shadowColor(v) {} get shadowColor() { return ''; }
  set shadowBlur(v) {} get shadowBlur() { return 0; }
}

const dataRoot = join(import.meta.dirname, '..', 'demo', 'data');
const context = new StubContext();
let totalRuns = 0;

for (const [name, cameraAngles] of [
  ['steps', [33, 52]],
  ['ridges', [33, 52]],
  // The grazing hole sits on the far plaque corner; view it from the side
  // where it is not occluded so the smoke test exercises nodata rendering.
  ['grazing', [180, 55]],
]) {
  const [raw, headerText] = await Promise.all([
    readFile(join(dataRoot, name, `${name}.raw`)),
    readFile(join(dataRoot, name, `${name}.json`), 'utf8'),
  ]);
  const field = await loadHeightFieldFromRaw(new Uint8Array(raw), JSON.parse(headerText));
  const camera = createCamera({
    azimuthDegrees: cameraAngles[0],
    elevationDegrees: cameraAngles[1],
    pixelsPerMm: 2.8,
  });
  const viewport = fitViewport(field, camera);
  const result = renderHeightField(field, camera, viewport, {
    lightAzimuthDegrees: 285,
    lightElevationDegrees: 14,
    zExaggeration: 1.5,
    shadowBiasMm: 0.03,
  });

  // Mirror the blit loops from main.js.
  const grayImage = context.createImageData(result.width, result.height);
  for (let i = 0; i < result.shading.length; i += 1) {
    grayImage.data[i * 4] = result.shading[i];
    grayImage.data[i * 4 + 1] = result.shading[i];
    grayImage.data[i * 4 + 2] = result.shading[i];
    grayImage.data[i * 4 + 3] = 255;
  }
  context.putImageData(grayImage, 0, 0);
  const rgb = classificationToRgb(result);
  const colorImage = context.createImageData(result.width, result.height);
  for (let i = 0; i < result.width * result.height; i += 1) {
    colorImage.data[i * 4] = rgb[i * 3];
    colorImage.data[i * 4 + 1] = rgb[i * 3 + 1];
    colorImage.data[i * 4 + 2] = rgb[i * 3 + 2];
    colorImage.data[i * 4 + 3] = 255;
  }
  context.putImageData(colorImage, 0, 0);

  const ruler = buildRuler(field, camera, viewport);
  drawRuler(context, ruler);

  const buffers = await buildExportBuffers(field, result, { baseName: name });
  for (const file of buffers) {
    if (file.name.endsWith('.png')) await decodePng(file.bytes); // must decode standalone
  }

  const counts = CLASS_NAMES.map((_, cls) =>
    result.classification.reduce((sum, value) => sum + (value === cls ? 1 : 0), 0));
  console.log(
    `[${name}] viewport=${result.width}x${result.height} `
    + `surface=${counts[0]} shadow=${counts[1]} nodata=${counts[2]} edge=${counts[3]} empty=${counts[4]} `
    + `rulerTicks=${ruler.ticks.length} interval=${ruler.intervalMm}mm`,
  );
  totalRuns += 1;
}

if (totalRuns !== 3) throw new Error('expected three dataset runs');
if (!context.calls.includes('putImageData')) throw new Error('blit never ran');
if (!context.calls.includes('fillText')) throw new Error('ruler labels never drew');
console.log('\nbrowser-pipeline smoke test passed');
