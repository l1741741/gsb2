import test from 'node:test';
import assert from 'node:assert/strict';
import { createProfile, profileToJSON, profileFromJSON, radiusAt, slopeAt, sampleHeights } from '../src/profile.js';
import { createLabel, placeLabel } from '../src/label.js';
import { EXAMPLES, WAIST_BODY, BASE_BODY } from '../src/examples.js';
import { manifest, loadManifest, flatProof, proofToSVG, compareAnalysis } from '../src/print.js';
import { formatReport } from '../src/report.js';

test('profile interpolates linearly between knots and clamps outside them', () => {
  const profile = createProfile({ height: 100, samples: [[0, 40], [50, 30], [100, 30]] });
  assert.equal(radiusAt(profile, 0), 40);
  assert.equal(radiusAt(profile, 25), 35);
  assert.equal(radiusAt(profile, 50), 30);
  assert.equal(radiusAt(profile, 75), 30);
  assert.equal(radiusAt(profile, 150), 30);
  assert.equal(slopeAt(profile, 10), (30 - 40) / 50);
  assert.equal(slopeAt(profile, 60), 0);
  assert.ok(sampleHeights(profile, 10, 90, 4).includes(50));
});

test('profile rejects unsorted heights and non-positive body height', () => {
  assert.throws(() => createProfile({ height: 100, samples: [[0, 40], [60, 30], [50, 20]] }), /monotonically/);
  assert.throws(() => createProfile({ height: 0, samples: [[0, 40], [10, 40]] }), /positive/);
  assert.throws(() => createProfile({ samples: [[0, 40]] }), /at least two/);
});

test('profile JSON round trip preserves geometry', () => {
  const profile = createProfile({ height: 238, samples: WAIST_BODY });
  const restored = profileFromJSON(JSON.parse(JSON.stringify(profileToJSON(profile))));
  for (let h = 0; h <= 238; h += 7) {
    assert.ok(Math.abs(radiusAt(profile, h) - radiusAt(restored, h)) < 1e-12);
  }
});

test('manifest round trip reproduces the analysis exactly', () => {
  for (const example of EXAMPLES) {
    const profile = createProfile({ height: example.bodyHeight, samples: example.samples });
    const label = createLabel({ ...example.label, artwork: { dataUrl: 'data:image/png;base64,AA==', hasTransparency: true } });
    const analysis = placeLabel({ profile, label, bottom: example.bottom, startAngle: example.startAngle });
    const json = JSON.stringify(manifest({
      profile,
      label,
      placement: { bottom: example.bottom, startAngle: example.startAngle },
      analysis,
    }));
    const loaded = loadManifest(json);
    assert.equal(loaded.analysis.status, analysis.status);
    const comparison = compareAnalysis(loaded.analysis, loaded.stored.analysis);
    assert.ok(comparison.equal, `${example.id}: ${JSON.stringify(comparison.differences.slice(0, 3))}`);
    assert.deepEqual(loaded.label.artwork, label.artwork);
  }
});

test('manifest rejects foreign schemas and missing placement', () => {
  assert.throws(() => loadManifest({ schema: 'other/v1' }), /schema/);
  assert.throws(() => loadManifest({ schema: 'gsb2.bottle-label-print/v1', profile: { height: 10, samples: [[0, 1], [10, 1]] }, label: { width: 6, height: 3 }, placement: {} }), /bottom/);
});

test('flat proof carries true millimetre geometry plus the joint', () => {
  const profile = createProfile({ height: 238, samples: WAIST_BODY });
  const label = createLabel({ width: 260, height: 96, seamAllowanceMm: 3 });
  const analysis = placeLabel({ profile, label, bottom: 70, startAngle: 0 });
  const proof = flatProof({ profile, label, analysis });
  assert.deepEqual(proof.artwork, { x: 0, y: 0, width: 260, height: 96 });
  assert.deepEqual(proof.joint, { x: 260, y: 0, width: 3, height: 96 });
  assert.equal(proof.stock.width, 263);
  assert.equal(proof.scaleBar.ticks.length, 27);
  assert.equal(proof.reference.jointSurfaceWidthMin, analysis.seam.tab.minSurfaceWidth);
  assert.ok(proof.reference.zeroStretchHeight > 0);
});

test('SVG proof is well-formed millimetre SVG with trim marks and joint', () => {
  const profile = createProfile({ height: 238, samples: BASE_BODY });
  const label = createLabel({ width: 260, height: 96, seamAllowanceMm: 3 });
  const analysis = placeLabel({ profile, label, bottom: 18 });
  const proof = flatProof({ profile, label, analysis });
  const svg = proofToSVG({ proof, title: '测试小样' });
  assert.ok(svg.includes('viewBox="0 0 279 130"'));
  assert.ok(svg.includes('width="279mm"'));
  assert.ok(svg.includes('height="130mm"'));
  assert.ok(svg.includes('xmlns="http://www.w3.org/2000/svg"'));
  assert.match(svg, /接头 3 mm/);
  assert.ok(svg.includes('测试小样'));
  // No unescaped ampersands outside entities.
  assert.ok(!/&(?!amp;|lt;|gt;|quot;|#39;)/.test(svg));
});

test('report names the three requested stress locations', () => {
  const example = EXAMPLES[1];
  const profile = createProfile({ height: example.bodyHeight, samples: example.samples });
  const analysis = placeLabel({ profile, label: createLabel(example.label), bottom: example.bottom, startAngle: example.startAngle });
  const report = formatReport(analysis);
  assert.match(report, /结论：需确认/);
  assert.match(report, /周向拉伸/);
  assert.match(report, /斜面\/高度变化/);
  assert.match(report, /周向接头/);
});
