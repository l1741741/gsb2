/**
 * Offline preview writer for demo/proof.html.
 *
 * The macOS sandbox in this environment blocks Chromium's Mach bootstrap, so the
 * browser-rendered page cannot be screenshotted here. This script runs the
 * real page script under the Node DOM/Canvas harness and writes the resulting
 * stage pixels as PNGs, which is enough to inspect layout, cropping, anchors
 * and the straight-vs-premultiplied comparison.
 *
 * Run: node tools/preview-page.mjs
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPage } from '../tests/page-harness.mjs';
import { encodePng } from './png.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const outputDir = path.join(here, '..', 'demo', 'previews');

// Kept intentionally small: the per-mode panels and the straight/premultiplied
// pair are written alongside each stage shot.
const SHOTS = [
  { name: 'blend-350', angle: 350, mode: 'blend' },
  { name: 'blend-005', angle: 5, mode: 'blend' },
  { name: 'blend-118-cropped', angle: 118, mode: 'blend' },
];

function canvasToPng(canvas) {
  const pixels = canvas.getContext('2d').pixels;
  return encodePng(canvas.width, canvas.height, pixels);
}

async function main() {
  await fs.mkdir(outputDir, { recursive: true });
  for (const shot of SHOTS) {
    const page = await createPage({ angle: shot.angle, mode: shot.mode });
    try {
      const snapshot = page.proof.snapshot();
      await fs.writeFile(path.join(outputDir, `${shot.name}.png`), canvasToPng(page.stage));
      await fs.writeFile(path.join(outputDir, `${shot.name}-compare.png`), canvasToPng(page.compareNaive));
      await fs.writeFile(path.join(outputDir, `${shot.name}-compare-premultiplied.png`), canvasToPng(page.comparePre));
      await fs.writeFile(path.join(outputDir, `${shot.name}-nearest.png`), canvasToPng(page.modeNearestCanvas));
      await fs.writeFile(path.join(outputDir, `${shot.name}-blend.png`), canvasToPng(page.modeBlendCanvas));
      const layers = snapshot.sample.layers
        .map((layer) => `${layer.id}=${(layer.weight * 100).toFixed(1)}%`)
        .join(' + ') || 'none';
      const foot = `${snapshot.calibration.footScreen.x},${snapshot.calibration.footScreen.y}`;
      process.stdout.write(
        `${shot.name}: ${layers}; foot ${foot}; onFoot ${snapshot.calibration.anchorsOnFoot}\n`,
      );
    } finally {
      page.restoreGlobals();
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
