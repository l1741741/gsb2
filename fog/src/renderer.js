import { traceRay } from './integrator.js';

/**
 * CPU raymarcher that writes a scene into an ImageData buffer. One primary
 * ray per pixel keeps the proofing tool deterministic and easy to inspect;
 * performance is fine for the small grids in the built-in samples.
 */
export function renderScene(canvasContext, imageData, camera, scene, options) {
  const { width, height, data } = imageData;
  for (let py = 0; py < height; py += 1) {
    // Screen v up: row 0 is the top row.
    const v = 1 - ((py + 0.5) / height) * 2;
    for (let px = 0; px < width; px += 1) {
      const u = ((px + 0.5) / width) * 2 - 1;
      const { origin, dir } = camera.rayAt(u, v);
      const report = traceRay(origin, dir, scene, options);
      const offset = (py * width + px) * 4;
      // report.color is premultiplied when the background is transparent.
      data[offset] = byteChannel(report.color[0]);
      data[offset + 1] = byteChannel(report.color[1]);
      data[offset + 2] = byteChannel(report.color[2]);
      data[offset + 3] = Math.round(report.alpha * 255);
    }
  }
  canvasContext.putImageData(imageData, 0, 0);
}

function byteChannel(value) {
  if (value <= 0) return 0;
  if (value >= 1) return 255;
  return Math.round(value * 255);
}

/**
 * Re-run one pixel's ray and return its full diagnostic report, including the
 * effective fog lengths per grid, the solid truncation point and transmittance.
 */
export function probePixel(x, y, width, height, camera, scene, options) {
  const u = ((x + 0.5) / width) * 2 - 1;
  const v = 1 - ((y + 0.5) / height) * 2;
  const { origin, dir } = camera.rayAt(u, v);
  return { pixel: [x, y], origin, dir, ...traceRay(origin, dir, scene, options) };
}
