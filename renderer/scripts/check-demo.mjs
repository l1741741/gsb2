import { readFile } from 'node:fs/promises';

// Smoke test for demo/edgeblend/main.js: the module must parse as a function
// body once its imports are stripped (catching syntax errors), and its pure
// dependencies must still produce the sample preview. Pixel output is covered
// by scripts/preview-to-png.mjs.
const code = await readFile(new URL('../demo/edgeblend/main.js', import.meta.url), 'utf8');
const stripped = code
  .replace(/^import[\s\S]*?from '[^']+';$/gm, '')
  .replace(/^export /gm, '');
try {
  new Function(stripped);
} catch (error) {
  throw new Error(`demo/edgeblend/main.js does not parse as a function body: ${error.message}`);
}

const { createPreviewEngine } = await import('../src/edgeblend/preview.js');
const { SAMPLE_RIG, generateSampleMural } = await import('../src/edgeblend/sample.js');
const { validateRig } = await import('../src/edgeblend/rig.js');
const rig = { wall: { units: 'mm' }, projectors: SAMPLE_RIG.projectors };
const check = validateRig(rig);
if (!check.ok) throw new Error(check.errors.map((e) => e.message).join('; '));
const preview = createPreviewEngine({
  rig, artwork: SAMPLE_RIG.artwork, source: generateSampleMural(), bounds: { x: -100, y: -100, width: 2700, height: 1400 },
}).render(640, 330);
console.log(`demo module parses; sample preview ${preview.width}x${preview.height}, coverage ${preview.coverage.reduce((n, v) => n + (v ? 1 : 0), 0)} px`);
