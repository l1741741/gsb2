import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const cli = join(root, 'tools', 'slice-cli.mjs');
const fixture = join(root, 'fixtures', 'oblique-layers.json');
const shuffled = join(root, 'fixtures', 'oblique-layers-shuffled.json');

function outDir() {
  return mkdtempSync(join(tmpdir(), 'slice-cli-'));
}

function run(args, expectedFailure = false) {
  try {
    return execFileSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8' });
  } catch (error) {
    if (expectedFailure) return { stdout: error.stdout, stderr: error.stderr, code: error.status };
    throw error;
  }
}

test('render writes PNG, report, provenance CSV and manifest', () => {
  const out = outDir();
  const stdout = run(['render', '--input', fixture, '--out', out, '--thickness', '12', '--cell', '6']);
  const summary = JSON.parse(stdout);
  for (const name of ['slice.png', 'report.json', 'provenance.csv', 'manifest.json']) {
    assert.ok(existsSync(join(out, name)), `${name} missing`);
  }
  const report = JSON.parse(readFileSync(join(out, 'report.json'), 'utf8'));
  assert.equal(summary.inside, report.statistics.insidePoints);
  assert.equal(report.schema, 'slice-sample-report/v1');
  const png = readFileSync(join(out, 'slice.png'));
  assert.deepEqual(Array.from(png.subarray(0, 8)), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
});

test('render is deterministic: same args, same bytes', () => {
  const a = outDir();
  const b = outDir();
  run(['render', '--input', fixture, '--out', a, '--thickness', '14', '--cell', '5', '--az', '40', '--el', '55', '--origin', '5,10,40']);
  run(['render', '--input', fixture, '--out', b, '--thickness', '14', '--cell', '5', '--az', '40', '--el', '55', '--origin', '5,10,40']);
  for (const name of ['slice.png', 'report.json', 'provenance.csv']) {
    assert.deepEqual(readFileSync(join(a, name)), readFileSync(join(b, name)), `${name} differs`);
  }
});

test('verify passes for the shipped fixture pair and fails for a changed data set', () => {
  const pass = JSON.parse(run(['verify', '--input', fixture, '--permuted', shuffled, '--thickness', '12', '--cell', '6']));
  assert.equal(pass.pass, true);
  assert.deepEqual(pass.checks, {
    datasetDigest: true, rasterDimensions: true, pngBytes: true, reportBytes: true, csvBytes: true,
  });

  // Corrupt one colour value in the permuted file: the digest and all outputs
  // must now differ.
  const data = JSON.parse(readFileSync(shuffled, 'utf8'));
  data.points[0].color.r = (data.points[0].color.r + 3) % 256;
  const dir = outDir();
  const changed = join(dir, 'changed.json');
  writeFileSync(changed, JSON.stringify(data));
  const fail = run(['verify', '--input', fixture, '--permuted', changed, '--thickness', '12', '--cell', '6'], true);
  const result = JSON.parse(fail.stdout);
  assert.equal(result.pass, false);
});

test('probe inverts a pixel to its source point(s)', () => {
  const out = JSON.parse(run(['probe', '--input', fixture, '--pixel', '40,30', '--thickness', '12', '--cell', '6']));
  assert.ok(['data', 'empty', 'outside'].includes(out.result.kind));
  if (out.result.kind === 'data') {
    assert.ok(out.result.points.length >= 1);
    for (const point of out.result.points) {
      assert.ok(point.id);
      assert.ok(point.worldMm);
    }
  }
});

test('probe inverts a source point to its pixel', () => {
  const out = JSON.parse(run(['probe', '--input', fixture, '--point', 'p00000', '--thickness', '12', '--cell', '6']));
  assert.equal(out.result.kind, 'point');
  const { pixel, cell } = out.result;
  const back = JSON.parse(run(['probe', '--input', fixture, '--pixel', `${pixel.x},${pixel.y}`, '--thickness', '12', '--cell', '6']));
  assert.equal(back.result.kind, 'data');
  assert.ok(back.result.points.some((point) => point.id === 'p00000'));
  assert.equal(back.result.cell.u, cell.u);
});

test('probe reports empty cells as data gaps, never as dark points', () => {
  // Find a genuinely empty pixel first, in both empty-cell modes.
  for (const empty of ['gap', 'marker']) {
    const scan = JSON.parse(run([
      'probe', '--input', fixture, '--pixel', '0,0', '--thickness', '12', '--cell', '6', '--empty', empty,
    ]));
    const width = scan.raster.width;
    // Walk the first row until an empty cell is found.
    let hit = null;
    for (let px = 0; px < width && hit === null; px += 1) {
      const candidate = JSON.parse(run([
        'probe', '--input', fixture, '--pixel', `${px},0`, '--thickness', '12', '--cell', '6', '--empty', empty,
      ]));
      if (candidate.result.kind === 'empty') hit = candidate;
    }
    assert.ok(hit, `no empty pixel found in row 0 (${empty})`);
    assert.match(hit.result.note, /data gap/);
    if (empty === 'gap') {
      assert.equal(hit.result.pixel.a, 0, 'gap-mode empty pixel must be transparent');
    } else {
      const luminance = hit.result.pixel.r + hit.result.pixel.g + hit.result.pixel.b;
      assert.ok(luminance > 100, 'marker-mode empty pixel must be visibly light');
    }
  }
});

test('probe without a target fails with a clear message', () => {
  const failed = run(['probe', '--input', fixture], true);
  assert.match(String(failed.stderr), /needs --pixel/);
});

test('sweep moves the plane and checks repeated rendering', () => {
  const out = outDir();
  const stdout = run(['sweep', '--input', fixture, '--out', out, '--frames', '5', '--sweep-axis', 'z', '--sweep-from', '-20', '--sweep-to', '140', '--thickness', '12', '--cell', '6']);
  const summary = JSON.parse(stdout);
  assert.equal(summary.frames.length, 5);
  assert.equal(summary.repeatedRenderCheck.identicalRaster, true);
  assert.equal(summary.repeatedRenderCheck.identicalReport, true);
  assert.equal(summary.thicknessCheck.values.length, 3);
  const [half, one, two] = summary.thicknessCheck.values;
  assert.ok(two.inside >= one.inside, 'doubling thickness must not lose points');
  assert.ok(one.inside >= half.inside, 'doubling thickness must not lose points');
  assert.ok(summary.frames.some((frame) => frame.inside > 0));
  for (const frame of summary.frames) {
    assert.ok(existsSync(join(out, `frame-${String(frame.frame).padStart(3, '0')}.png`)));
    assert.ok(existsSync(join(out, `frame-${String(frame.frame).padStart(3, '0')}.json`)));
  }
});

test('sweep across azimuth changes the selection and stays deterministic', () => {
  const a = outDir();
  const b = outDir();
  run(['sweep', '--input', fixture, '--out', a, '--frames', '4', '--sweep-axis', 'az', '--sweep-from', '0', '--sweep-to', '180', '--thickness', '10', '--cell', '6']);
  run(['sweep', '--input', fixture, '--out', b, '--frames', '4', '--sweep-axis', 'az', '--sweep-from', '0', '--sweep-to', '180', '--thickness', '10', '--cell', '6']);
  for (let frame = 0; frame < 4; frame += 1) {
    const name = `frame-${String(frame).padStart(3, '0')}.png`;
    assert.deepEqual(readFileSync(join(a, name)), readFileSync(join(b, name)));
  }
});

test('sweep across thickness is monotone in the selected count', () => {
  const out = outDir();
  const stdout = run(['sweep', '--input', fixture, '--out', out, '--frames', '6', '--sweep-axis', 'thickness', '--sweep-from', '2', '--sweep-to', '30', '--thickness', '12', '--cell', '6']);
  const summary = JSON.parse(stdout);
  for (let i = 1; i < summary.frames.length; i += 1) {
    assert.ok(summary.frames[i].inside >= summary.frames[i - 1].inside,
      `thickness ${summary.frames[i].thickness} selected fewer points than the frame before`);
  }
});

test('render rejects invalid parameters', () => {
  const failed = run(['render', '--input', fixture, '--out', outDir(), '--thickness', '0'], true);
  assert.match(String(failed.stderr), /thickness/);
  const badDisplay = run(['render', '--input', fixture, '--out', outDir(), '--display', 'heat'], true);
  assert.match(String(badDisplay.stderr), /display/);
});
