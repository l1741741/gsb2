import test from 'node:test';
import assert from 'node:assert/strict';
import { createPage } from './page-harness.mjs';

test('page loads the table, samples the seam, and keeps anchors on the foot', async () => {
  const page = await createPage({ angle: 350, mode: 'blend' });
  try {
    const snapshot = page.proof.snapshot();
    assert.equal(snapshot.angle, 350);
    assert.equal(snapshot.mode, 'blend');
    assert.equal(snapshot.views.length, 6);
    assert.equal(snapshot.issues.length, 0);

    assert.equal(snapshot.sample.fromAngle, 305);
    assert.equal(snapshot.sample.toAngle, 10);
    assert.equal(snapshot.sample.layers.length, 2);
    assert.ok(Math.abs(snapshot.sample.layers[0].weight - 20 / 65) < 1e-6);
    assert.ok(Math.abs(snapshot.sample.layers[1].weight - 45 / 65) < 1e-6);

    assert.equal(snapshot.calibration.anchorsOnFoot, true);
    assert.equal(snapshot.calibration.maxAnchorFootDelta, 0);
    assert.equal(snapshot.placements.length, 2);
    assert.ok(snapshot.hud.sample.includes('v305'));
    assert.ok(snapshot.hud.sample.includes('v010'));
    assert.ok(page.ui.layers.innerHTML.includes('幕上锚点'));
    assert.ok(page.ui.layers.innerHTML.includes('data-thumb'));
    assert.equal(page.ui.layers.querySelectorAll('[data-thumb]').length, 2);
    assert.ok(page.ui.manifestStatus.innerHTML.includes('可采样 6 张'));
    assert.ok(page.stage.getContext('2d').calls.some((call) => call[0] === 'drawImage'));
  } finally {
    page.restoreGlobals();
  }
});

test('nearest mode locks one photo and exact angles collapse', async () => {
  const page = await createPage({ angle: 350, mode: 'nearest' });
  try {
    let snapshot = page.proof.snapshot();
    assert.equal(snapshot.sample.layers.length, 1);
    assert.equal(snapshot.sample.layers[0].id, 'v010');

    await page.proof.setAngle(196);
    await page.settle();
    snapshot = page.proof.snapshot();
    assert.equal(snapshot.sample.layers.length, 1);
    assert.equal(snapshot.sample.layers[0].id, 'v196');
  } finally {
    page.restoreGlobals();
  }
});

test('the foot does not move across a 350 → 10 sweep, including cropped photos', async () => {
  const page = await createPage({ angle: 350, mode: 'blend' });
  try {
    const foot = page.proof.snapshot().calibration.footScreen;
    for (const angle of [350, 356, 0, 5, 10, 340, 20, 118]) {
      page.proof.setAngle(angle);
      await page.settle();
      const snapshot = page.proof.snapshot();
      assert.equal(snapshot.calibration.anchorsOnFoot, true, `angle ${angle}`);
      assert.equal(snapshot.calibration.maxAnchorFootDelta, 0, `angle ${angle}`);
      assert.deepEqual(snapshot.calibration.footScreen, foot, `angle ${angle}`);
    }

    // At 118° the tightly cropped photo is the only layer, and it still sits
    // on the same foot.
    const cropped = page.proof.snapshot();
    assert.equal(cropped.sample.layers[0].id, 'v118');
    assert.ok(cropped.placements[0].crop, 'v118 has a recorded crop');
    assert.deepEqual(cropped.placements[0].anchorScreen, foot);
  } finally {
    page.restoreGlobals();
  }
});

test('premultiplied comparison differs from the naive straight blend', async () => {
  const page = await createPage({ angle: 350, mode: 'blend' });
  try {
    const result = page.proof.comparePixels();
    assert.ok(result.differingChannels > 0, 'naive and premultiplied images differ');
    assert.ok(result.maxDelta > 24);
  } finally {
    page.restoreGlobals();
  }
});

test('export returns a PNG and a parameter record with foot and heading', async () => {
  const page = await createPage({ angle: 350, mode: 'blend' });
  try {
    const exported = await page.proof.exportPng();
    assert.match(exported.dataUrl, /^data:image\/png;base64,/);
    // The harness encodes a digest rather than raw pixels; the browser smoke test
    // checks a real PNG stream. Here we only require a non-empty data URL.
    assert.ok(exported.dataUrl.length > 20);
    const record = exported.record;
    assert.equal(record.foot.screen.x, 450);
    assert.equal(record.foot.screen.y, 430);
    assert.equal(record.camera.angle, 350);
    assert.equal(record.camera.mode, 'blend');
    assert.equal(record.heading.kind, 'transition');
    assert.equal(record.heading.fromPhotoAngle, 305);
    assert.equal(record.heading.toPhotoAngle, 10);
    assert.ok(Math.abs(record.heading.progress - 45 / 65) < 1e-6);
    assert.equal(record.layers.length, 2);
    assert.deepEqual(record.layers[0].anchorScreen, { x: 450, y: 430 });
    assert.deepEqual(record.layers[1].anchorScreen, { x: 450, y: 430 });
    assert.equal(record.calibration.anchorsOnFoot, true);
  } finally {
    page.restoreGlobals();
  }
});

test('keyboard arrows step the angle and wrap past 0°, and mode changes repaint', async () => {
  const page = await createPage({ angle: 2, mode: 'nearest' });
  try {
    page.ui.stage.dispatch('keydown', { key: 'ArrowRight', shiftKey: false, preventDefault() {} });
    await page.settle();
    assert.equal(page.proof.snapshot().angle, 3);

    page.proof.setAngle(1);
    page.ui.stage.dispatch('keydown', { key: 'ArrowLeft', shiftKey: false, preventDefault() {} });
    await page.settle();
    assert.equal(page.proof.snapshot().angle, 0);

    page.ui.stage.dispatch('keydown', { key: 'ArrowLeft', shiftKey: true, preventDefault() {} });
    await page.settle();
    assert.ok(Math.abs(page.proof.snapshot().angle - 359.9) < 1e-9);

    page.proof.setMode('blend');
    await page.settle();
    assert.equal(page.proof.snapshot().mode, 'blend');
    assert.equal(page.ui.modeBlend.getAttribute('aria-pressed'), 'true');
    assert.equal(page.ui.modeNearest.getAttribute('aria-pressed'), 'false');
  } finally {
    page.restoreGlobals();
  }
});

test('a table that cannot be fetched reports a load error instead of crashing', async () => {
  const page = await createPage({ angle: 350, mode: 'blend' });
  try {
    await page.proof.loadTable('missing-table.json');
    await page.settle();
    const snapshot = page.proof.snapshot();
    assert.equal(snapshot.views.length, 0);
    assert.equal(snapshot.issues[0].code, 'manifest-load');
    assert.match(snapshot.issues[0].message, /素材表读取失败/);
    assert.ok(page.ui.manifestStatus.innerHTML.includes('可采样 0 张'));
  } finally {
    page.restoreGlobals();
  }
});

test('the broken table reports missing angles, duplicates, load failures, and bad anchors', async () => {
  const page = await createPage({ angle: 80, mode: 'blend', table: 'manifest-broken.json' });
  try {
    const snapshot = page.proof.snapshot();
    const codes = snapshot.issues.map((entry) => entry.code);
    assert.ok(codes.includes('angle-missing'), 'missing angle');
    assert.ok(codes.includes('angle-duplicate'), 'duplicate angle');
    assert.ok(codes.includes('image-load'), 'load failure');
    assert.ok(codes.includes('anchor-outside-visible'), 'anchor outside visible box');
    assert.ok(snapshot.views.length >= 5);
    assert.ok(page.ui.issueList.innerHTML.includes('重号'));
    assert.ok(page.ui.issueList.innerHTML.includes('加载失败'));
  } finally {
    page.restoreGlobals();
  }
});
