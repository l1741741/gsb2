import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodePng, decodePng } from '../../tools/lineart/png.js';
import { runShrink, transparentBounds, cropImage } from '../../tools/lineart/pipeline.js';
import { SAMPLES, buildSample } from '../../tools/lineart/samples.js';

const scratch = mkdtempSync(join(tmpdir(), 'lineart-test-'));
test.after(() => rmSync(scratch, { recursive: true, force: true }));

function writeSource(name, image) {
  const path = join(scratch, name);
  const bytes = encodePng(image);
  writeFileSync(path, bytes);
  return path;
}

test('transparentBounds and cropImage locate the artwork without changing pixels', () => {
  const width = 20;
  const height = 10;
  const data = new Uint8Array(width * height * 4);
  // Opaque block at x 5..9, y 3..6.
  for (let y = 3; y <= 6; y += 1) {
    for (let x = 5; x <= 9; x += 1) data[(y * width + x) * 4 + 3] = 255;
  }
  const image = { width, height, data };
  assert.deepEqual(transparentBounds(image), { x: 5, y: 3, width: 5, height: 4 });
  const crop = cropImage(image, { x: 5, y: 3, width: 5, height: 4 });
  assert.equal(crop.width, 5);
  assert.equal(crop.height, 4);
  assert.equal(crop.data[3], 255);
  assert.equal(crop.data.length, 5 * 4 * 4);
  // Cropping a fully transparent image reports null rather than an empty box.
  assert.equal(transparentBounds({ width: 4, height: 4, data: new Uint8Array(64) }), null);
});

test('runShrink writes the full artifact set with exact target sizes', () => {
  const sample = buildSample('diagonal-odd');
  const outputDir = join(scratch, 'diagonal');
  const result = runShrink({ sourceImage: sample.image, target: sample.target, outputDir });

  for (const key of ['linePreserving', 'plain', 'preview', 'diff', 'report']) {
    assert.ok(existsSync(result.outputs[key]), `${key} artifact missing`);
  }
  const line = decodePng(readFileSync(result.outputs.linePreserving));
  const plain = decodePng(readFileSync(result.outputs.plain));
  assert.equal(line.width, sample.target.width);
  assert.equal(line.height, sample.target.height);
  assert.equal(plain.width, sample.target.width);
  assert.equal(plain.height, sample.target.height);

  const report = JSON.parse(readFileSync(result.outputs.report, 'utf8'));
  assert.equal(report.verdict, 'pass');
  assert.equal(report.checks.transparentPixelsClean, true);
  assert.equal(report.checks.sourceUntouched, true);
  assert.equal(report.alignment.coordinateSpace, 'source-pixels');
  assert.deepEqual(report.alignment.targetSize, sample.target);
  assert.deepEqual(
    { x: report.alignment.crop.x, y: report.alignment.crop.y,
      width: report.alignment.crop.width, height: report.alignment.crop.height, trimmed: report.alignment.crop.trimmed },
    { x: 0, y: 0, width: sample.width, height: sample.height, trimmed: false },
  );
  // Even without trimming, the report states where the artwork actually is.
  assert.ok(report.alignment.crop.trimmedBounds.width <= sample.width);
});

test('output RGBA files contain no hidden colour under transparent pixels', () => {
  for (const spec of SAMPLES) {
    const sample = buildSample(spec.id);
    const outputDir = join(scratch, `clean-${spec.id}`);
    const result = runShrink({ sourceImage: sample.image, target: spec.target, outputDir });
    for (const key of ['linePreserving', 'plain']) {
      const image = decodePng(readFileSync(result.outputs[key]));
      for (let i = 0; i < image.data.length; i += 4) {
        if (image.data[i + 3] !== 0) continue;
        assert.equal(image.data[i], 0, `${spec.id} ${key} leaked red under alpha 0`);
        assert.equal(image.data[i + 1], 0);
        assert.equal(image.data[i + 2], 0);
      }
    }
  }
});

test('the source file is byte-identical after a shrink run', () => {
  const sample = buildSample('crossing-lines');
  const path = writeSource('crossing.png', sample.image);
  const before = readFileSync(path);
  const outputDir = join(scratch, 'crossing');
  const result = runShrink({ inputPath: path, target: sample.target, outputDir });
  const after = readFileSync(path);
  assert.deepEqual([...before], [...after], 'the input PNG must not be rewritten');
  assert.equal(result.report.checks.sourceUntouched, true);
});

test('trim crops transparent borders and records the original offset', () => {
  const width = 40;
  const height = 30;
  const data = new Uint8Array(width * height * 4);
  for (let y = 8; y < 22; y += 1) {
    for (let x = 10; x < 30; x += 1) data[(y * width + x) * 4 + 3] = 255;
  }
  const outputDir = join(scratch, 'trim');
  const result = runShrink({
    sourceImage: { width, height, data },
    target: { width: 10, height: 7 },
    outputDir,
    trim: true,
  });
  const report = JSON.parse(readFileSync(result.outputs.report, 'utf8'));
  assert.equal(report.alignment.crop.x, 10);
  assert.equal(report.alignment.crop.y, 8);
  assert.equal(report.alignment.crop.width, 20);
  assert.equal(report.alignment.crop.height, 14);
  assert.equal(report.alignment.placement.offsetX, 10);
  assert.equal(report.alignment.placement.offsetY, 8);
});

test('protect and ignore regions are reported in source pixels', () => {
  const sample = buildSample('soft-shadow');
  const outputDir = join(scratch, 'regions');
  const regionsConfig = {
    coordinateSpace: 'source',
    regions: [
      { id: 'keep-face', type: 'protect', shape: 'ellipse', cx: 62, cy: 44, rx: 16, ry: 12, note: 'facial detail' },
      { id: 'soft-floor', type: 'ignore', shape: 'rect', x: 10, y: 46, width: 76, height: 20, note: 'cast shadow' },
    ],
  };
  const result = runShrink({ sourceImage: sample.image, target: sample.target, outputDir, regionsConfig });
  const report = JSON.parse(readFileSync(result.outputs.report, 'utf8'));
  assert.equal(report.regions.coordinateSpace, 'source-pixels');
  assert.equal(report.regions.entries.length, 2);
  assert.equal(report.regions.entries[0].id, 'keep-face');
  assert.equal(report.regions.entries[0].type, 'protect');
  assert.equal(report.regions.entries[1].type, 'ignore');
  assert.ok(report.regions.outputPixelsProtected > 0, 'protect region should touch output pixels');
  assert.ok(report.regions.outputPixelsIgnored > 0, 'ignore region should touch output pixels');
});

test('a genuinely broken source stroke reports no false-positive breaks', () => {
  const sample = buildSample('already-broken');
  const outputDir = join(scratch, 'broken');
  const result = runShrink({ sourceImage: sample.image, target: sample.target, outputDir });
  const report = JSON.parse(readFileSync(result.outputs.report, 'utf8'));
  assert.equal(report.results.linePreserving.breaks.length, 0);
  assert.equal(report.results.plain.breaks.length, 0);
  // The source really does contain multiple components.
  assert.ok(report.checks.sourceOnlyBreaks);
});

test('the thin-break sample splits under plain shrink and is repaired by the line pass', () => {
  const sample = buildSample('thin-break');
  const outputDir = join(scratch, 'thin-break');
  const result = runShrink({ sourceImage: sample.image, target: sample.target, outputDir });
  const report = JSON.parse(readFileSync(result.outputs.report, 'utf8'));
  assert.equal(report.results.plain.breaks.length, 1, 'plain shrink should split the diagonal');
  assert.equal(report.results.linePreserving.breaks.length, 0, 'line pass should keep it joined');
  assert.equal(report.results.breaksIntroducedByLinePass.length, 0);
  assert.equal(report.verdict, 'pass', 'a repaired break is a finding, not a tool warning');
  assert.ok(report.findings.some((finding) => /plain shrink broke/.test(finding)));
  // The line pass must only widen, never narrow, relative to plain.
  assert.equal(report.checks.widenOnly, true);
});

test('break reports carry absolute source and output coordinates', () => {
  // Build a deliberately fragile hairline and shrink it hard so the plain
  // result breaks; the line result may or may not, but any reported break must
  // carry both coordinate frames.
  const width = 120;
  const height = 40;
  const data = new Uint8Array(width * height * 4);
  for (let x = 0; x < width; x += 1) {
    const y = Math.round(20 + Math.sin(x / 17) * 6);
    data[(y * width + x) * 4 + 3] = 255;
  }
  const outputDir = join(scratch, 'coords');
  const result = runShrink({
    sourceImage: { width, height, data },
    target: { width: 24, height: 8 },
    outputDir,
  });
  const report = JSON.parse(readFileSync(result.outputs.report, 'utf8'));
  for (const entry of report.results.linePreserving.breaks) {
    assert.ok(entry.sourceComponent.bounds.x >= 0 && entry.sourceComponent.bounds.y >= 0);
    for (const fragment of entry.outputFragments) {
      assert.ok(fragment.bounds.x >= 0 && fragment.bounds.y >= 0);
      assert.ok(fragment.bounds.x + fragment.bounds.width <= 24);
      assert.ok(fragment.bounds.y + fragment.bounds.height <= 8);
    }
  }
});

test('invalid target sizes are rejected before any file is written', () => {
  const sample = buildSample('edge-touching');
  assert.throws(() => runShrink({
    sourceImage: sample.image, target: { width: 0, height: 10 }, outputDir: join(scratch, 'bad'),
  }), /positive integers/);
  assert.equal(existsSync(join(scratch, 'bad')), false);
});
