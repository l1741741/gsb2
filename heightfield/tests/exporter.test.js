import test from 'node:test';
import assert from 'node:assert/strict';
import { generateRidges, generateSteps } from '../src/datasets.js';
import { createCamera, fitViewport } from '../src/camera.js';
import { renderHeightField } from '../src/render.js';
import { buildExportBuffers, buildExportRecord } from '../src/exporter.js';
import { decodePng } from '../src/png.js';

test('export bundle contains shading, shadow, classification and params', async () => {
  const field = generateSteps();
  const camera = createCamera({ azimuthDegrees: 25, elevationDegrees: 55, pixelsPerMm: 2 });
  const result = renderHeightField(field, camera, fitViewport(field, camera), {
    lightAzimuthDegrees: 270,
    lightElevationDegrees: 18,
  });
  const files = await buildExportBuffers(field, result, { baseName: 'steps' });
  const names = files.map((file) => file.name);
  assert.deepEqual(names, [
    'steps-shading.png',
    'steps-shadow.png',
    'steps-classes.png',
    'steps-params.json',
  ]);
  assert.deepEqual([...names].sort(), [
    'steps-classes.png',
    'steps-params.json',
    'steps-shading.png',
    'steps-shadow.png',
  ]);
  const shading = files.find((file) => file.name.endsWith('shading.png'));
  const decoded = await decodePng(shading.bytes);
  assert.equal(decoded.width, result.width);
  assert.equal(decoded.height, result.height);
  assert.equal(decoded.colorType, 0);

  const paramsFile = files.find((file) => file.name.endsWith('params.json'));
  const record = JSON.parse(new TextDecoder().decode(paramsFile.bytes));
  assert.equal(record.view.lightAzimuthDegrees, 270);
  assert.equal(record.source.physicalWidthMm, field.physicalWidthMm);
  assert.equal(record.classificationLegend.length, 5);
  assert.deepEqual([...record.files].sort(), [...names].sort());
});

test('export record captures every parameter needed to reproduce a render', () => {
  const field = generateRidges();
  const camera = createCamera({ azimuthDegrees: 77, elevationDegrees: 48, pixelsPerMm: 3.1 });
  const result = renderHeightField(field, camera, fitViewport(field, camera), {
    zExaggeration: 2.5,
    lightAzimuthDegrees: 190,
    lightElevationDegrees: 9,
    ambient: 0.18,
    shadowBiasMm: 0.04,
  });
  const record = buildExportRecord(field, result, { baseName: 'x' });
  assert.equal(record.view.zExaggeration, 2.5);
  assert.equal(record.view.cameraAzimuthDegrees, 77);
  assert.equal(record.view.cameraElevationDegrees, 48);
  assert.equal(record.view.lightElevationDegrees, 9);
  assert.equal(record.view.ambient, 0.18);
  assert.equal(record.view.shadowBiasMm, 0.04);
  assert.equal(record.view.pixelsPerMm, 3.1);
  assert.ok(Array.isArray(record.view.lightDirection));
  assert.equal(record.view.lightDirection.length, 3);
});
