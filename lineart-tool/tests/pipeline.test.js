import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateSamples } from '../samples/generate.js';
import { decodePng } from '../src/png.js';
import { runShrink } from '../src/pipeline.js';

let sampleDir;
let outRoot;

test.before(() => {
  sampleDir = mkdtempSync(join(tmpdir(), 'lineart-samples-'));
  outRoot = mkdtempSync(join(tmpdir(), 'lineart-out-'));
  generateSamples({ outDir: sampleDir });
});

test.after(() => {
  rmSync(sampleDir, { recursive: true, force: true });
  rmSync(outRoot, { recursive: true, force: true });
});

function shrink(sample, width, height, extra = {}) {
  const outDir = join(outRoot, `${sample}-${width}x${height}-${Math.random().toString(36).slice(2, 7)}`);
  return runShrink({
    input: join(sampleDir, `${sample}.png`),
    width,
    height,
    outDir,
    name: sample,
    ...extra,
  });
}

test('pipeline writes preview, difference, results and a report, and leaves the source untouched', () => {
  const sourceBefore = readFileSync(join(sampleDir, 'diagonal.png'));
  const { report } = shrink('diagonal', 113, 75);
  const sourceAfter = readFileSync(join(sampleDir, 'diagonal.png'));
  assert.deepEqual(sourceBefore, sourceAfter, 'source PNG must not be modified');

  const files = readdirSync(report.files.preview.replace(/[^/]+$/, ''));
  for (const suffix of ['average', 'protected', 'difference', 'annotated', 'report', 'preview', 'markdown']) {
    assert.ok(report.files[suffix], `missing ${suffix}`);
    assert.ok(existsSync(report.files[suffix]), `${suffix} file should exist`);
  }
  assert.ok(files.some((name) => name.endsWith('.preview.html')));
  const html = readFileSync(report.files.preview, 'utf8');
  assert.match(html, /src="diagonal\.source\.png"/);
  assert.match(html, /actual pixels/i);
});

test('outputs carry no hidden undercolour even when the source does', () => {
  const { report } = shrink('edge', 61, 45);
  assert.ok(report.source.hiddenUndercolour.transparentPixelsWithRgb > 0, 'sample should contain dirty transparent RGB');
  assert.equal(report.comparison.hiddenUndercolourOutput.transparentPixelsWithRgb, 0);
  for (const image of [decodePng(readFileSync(report.files.average)), decodePng(readFileSync(report.files.protected))]) {
    for (let p = 0; p < image.data.length; p += 4) {
      if (image.data[p + 3] !== 0) continue;
      assert.equal(image.data[p] | image.data[p + 1] | image.data[p + 2], 0);
    }
  }
});

test('protected result is never worse than ordinary for connectivity', () => {
  for (const [sample, w, h] of [['diagonal', 113, 75], ['diagonal', 97, 64], ['crossing', 90, 60], ['edge', 61, 45]]) {
    const { report } = shrink(sample, w, h);
    assert.ok(
      report.protected.qa.summary.breakCount <= report.average.qa.summary.breakCount,
      `${sample} ${w}x${h}: protected breaks ${report.protected.qa.summary.breakCount} > average ${report.average.qa.summary.breakCount}`,
    );
    assert.ok(
      report.protected.qa.summary.lostCount <= report.average.qa.summary.lostCount,
      `${sample} ${w}x${h}: protected lost ${report.protected.qa.summary.lostCount} > average ${report.average.qa.summary.lostCount}`,
    );
  }
});

test('the thin-line path only changes pixels inside the protected band', () => {
  for (const [sample, w, h] of [['diagonal', 113, 75], ['soft', 100, 65], ['crossing', 108, 72]]) {
    const { report } = shrink(sample, w, h);
    assert.ok(report.comparison.protectionLocality.locality >= 0.99,
      `${sample}: only ${(report.comparison.protectionLocality.locality * 100).toFixed(2)}% of changes are protected`);
    assert.equal(report.comparison.protectionLocality.changedOutsideProtection, 0);
  }
});

test('soft shadows far from lines are preserved bit for bit', () => {
  const { report } = shrink('soft', 100, 65);
  assert.ok(report.comparison.softIntegrity.samples > 500, 'sample should include distant soft pixels');
  assert.equal(report.comparison.softIntegrity.changedPixels, 0);
  assert.equal(report.comparison.softIntegrity.maxAlphaDelta, 0);
  assert.ok(report.comparison.retention.lift.meanAlpha > 0.15, 'lines should be measurably stronger');
});

test('the sample with an intentionally broken stroke does not produce a false break', () => {
  const { report } = shrink('diagonal', 113, 75);
  assert.ok(report.average.qa.summary.breakCount > 0, 'ordinary result should show the real breaks');
  // The pre-broken stroke sits around x=150..162, y=245..250 in source space.
  // The pre-broken stroke draws a 12 px gap at source (150,245)-(162,250).
  // A real break report for that stroke must not have its gap box centred
  // inside the intentional gap.
  const intentionalGap = { x: 150, y: 245, width: 12, height: 5 };
  const overlapsGap = (box, gap) => box.x < gap.x + gap.width && box.x + box.width > gap.x
    && box.y < gap.y + gap.height && box.y + box.height > gap.y;
  const falsePositives = [...report.average.qa.breaks, ...report.protected.qa.breaks]
    .filter((b) => b.source && overlapsGap(b.source, intentionalGap));
  assert.equal(falsePositives.length, 0, 'pre-broken stroke must not be reported');
});

test('a protect region forces protection and an ignore region suppresses it', () => {
  const plain = shrink('diagonal', 113, 75, { config: { supportRadius: 2 } }).report;
  const masked = shrink('diagonal', 113, 75, {
    mask: {
      protect: [{ x: 20, y: 100, width: 60, height: 60, label: 'mid diagonal' }],
      ignore: [{ x: 320, y: 10, width: 60, height: 60, label: 'parallel pair' }],
    },
  }).report;
  assert.equal(masked.mask.protect.length, 1);
  assert.equal(masked.mask.ignore.length, 1);
  assert.ok(masked.mask.protectPixels > 0);
  assert.ok(masked.mask.ignorePixels > 0);
  assert.ok(masked.lineCore.protectedSourcePixels > plain.lineCore.protectedSourcePixels);
});

test('odd source and target sizes are handled without off-by-one crops', () => {
  for (const [w, h] of [[51, 38], [79, 59], [102, 76]]) {
    const { report, images } = shrink('edge', w, h);
    assert.equal(images.average.width, w);
    assert.equal(images.average.height, h);
    assert.equal(images.protected.width, w);
    assert.equal(images.protected.height, h);
    assert.equal(report.alignment.output.width, w);
    assert.equal(report.alignment.output.height, h);
    // No column or row should be silently empty when the source has ink
    // spread across the whole canvas.
    assert.ok(report.protected.alpha.contentBounds.width > w * 0.5);
    assert.ok(report.protected.alpha.contentBounds.height > h * 0.5);
  }
});

test('report JSON is stable, serialisable and includes alignment landmarks', () => {
  const { report } = shrink('crossing', 90, 60);
  const round = JSON.parse(JSON.stringify(report));
  assert.equal(round.alignment.landmarks.length, 4);
  assert.equal(round.target.width, 90);
  assert.equal(round.verdict.ok, true);
  assert.ok(round.files.preview.endsWith('.preview.html'));
  for (const check of round.verdict.checks) assert.equal(typeof check.ok, 'boolean');
});
