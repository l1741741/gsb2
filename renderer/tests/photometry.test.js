import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createPhotometricTable,
  interpolateIntensity,
  parseScene,
  computeField,
  evaluateLampAtPoint,
  exportFieldCsv,
  cellExplanation,
  cellGeometry,
  EXPORT_COLUMNS,
} from '../src/photometry/index.js';

const samplePath = new URL('../photometry/data/sample-cabinet.json', import.meta.url);
const sample = JSON.parse(readFileSync(samplePath, 'utf8'));

function uniformTable(angles = { vertical: [0, 30, 60, 90], horizontal: [0, 120, 240] }, intensity = 100) {
  return createPhotometricTable({
    verticalAngles: angles.vertical,
    horizontalAngles: angles.horizontal,
    candela: angles.vertical.map(() => angles.horizontal.map(() => intensity)),
  });
}

test('accepts unequal-spacing angle rows and columns and interpolates between them', () => {
  const table = createPhotometricTable({
    verticalAngles: [0, 5, 17.5, 45, 90],
    horizontalAngles: [0, 20, 55, 200],
    candela: [
      [80, 80, 80, 80],
      [76, 70, 66, 73],
      [60, 55, 48, 58],
      [40, 36, 30, 40],
      [20, 18, 15, 20],
    ],
  });
  assert.equal(table.verticalCount, 5);
  assert.equal(table.horizontalNodeCount, 4);
  // 正下方向行在水平面上有差异，应给出提示但保留可用的平均值。
  assert.equal(table.downConsistency.consistent, true);
  assert.equal(interpolateIntensity(table, 0, 0), 80);
  assert.equal(interpolateIntensity(table, 0, 33), 80);
  // 竖向 11.25° 位于 5° 与 17.5° 的正中。
  const at1125 = interpolateIntensity(table, 11.25, 0);
  assert.ok(Math.abs(at1125 - 68) < 1e-9, `期望 68，得到 ${at1125}`);
  // 水平 30° 位于 20° 与 55° 之间 10/35。
  const at30 = interpolateIntensity(table, 45, 30);
  const expected = 36 + (30 - 20) / (55 - 20) * (30 - 36);
  assert.ok(Math.abs(at30 - expected) < 1e-9);
});

test('does not invent light beyond the finite vertical support range', () => {
  const table = createPhotometricTable({
    verticalAngles: [12, 40, 90],
    horizontalAngles: [0, 180],
    candela: [[50, 50], [40, 40], [20, 20]],
  });
  assert.equal(interpolateIntensity(table, 11, 0), null);
  assert.equal(interpolateIntensity(table, 91, 0), null);
  assert.ok(interpolateIntensity(table, 12, 0) > 0);
  assert.ok(interpolateIntensity(table, 90, 0) > 0);
  // 恰好落在边界上（含浮点误差）应按节点值返回，不应因二分越界变成 null。
  assert.ok(interpolateIntensity(table, 12 + 1e-9, 0) > 0);
  assert.ok(interpolateIntensity(table, 90 + 1e-9, 0) > 0);
});

test('wraps horizontal angles periodically across zero', () => {
  const table = createPhotometricTable({
    verticalAngles: [0, 60],
    horizontalAngles: [0, 100, 250],
    candela: [[10, 20, 30], [10, 20, 30]],
  });
  // 350° 位于 250° 与 0°(+360°) 之间，比例 100/110。
  const expected = 30 + (360 - 250 - 10) / (360 - 250) * (10 - 30);
  const value = interpolateIntensity(table, 60, 350);
  assert.ok(Math.abs(value - expected) < 1e-9, `期望 ${expected}，得到 ${value}`);
  // 正下方向始终取平均，不随 350° 变化。
  assert.equal(interpolateIntensity(table, 0, 350), 20);
});

test('accepts a closed 0..360 horizontal table when the seam values agree', () => {
  const table = createPhotometricTable({
    verticalAngles: [0, 45, 90],
    horizontalAngles: [0, 90, 270, 360],
    candela: [[70, 70, 70, 70], [60, 50, 60, 60], [30, 40, 30, 30]],
  });
  assert.equal(table.horizontalWrapMode, 'closed');
  assert.equal(table.horizontalNodeCount, 3);
  assert.equal(table.wrapColumnDropped, 1);
  assert.equal(interpolateIntensity(table, 45, 355), 60);
});

test('rejects a closed horizontal table whose seam values differ', () => {
  assert.throws(
    () => createPhotometricTable({
      verticalAngles: [0, 90],
      horizontalAngles: [0, 180, 360],
      candela: [[50, 50, 50], [20, 30, 31]],
    }),
    (error) => error.name === 'PhotometryTableError' && /水平角度表首尾未按一周接上/.test(error.message),
  );
});

test('warns when the local down direction row varies with horizontal angle', () => {
  const table = createPhotometricTable({
    verticalAngles: [0, 30, 60],
    horizontalAngles: [0, 90, 180, 270],
    candela: [[100, 120, 100, 80], [80, 80, 80, 80], [40, 40, 40, 40]],
  });
  assert.equal(table.downConsistency.consistent, false);
  assert.equal(table.warnings.length, 1);
  assert.equal(table.warnings[0].code, 'down-axis-inconsistent');
  assert.match(table.warnings[0].message, /应对所有水平角一致/);
  // 正下方向按平均值使用，不随水平角跳变。
  assert.equal(table.axisValue, 100);
  assert.equal(interpolateIntensity(table, 0, 90), 100);
});

test('names the table that is malformed for each failure mode', () => {
  const cases = [
    {
      reason: /坎德拉矩阵第 1 行有 2 列，与水平角度个数 3 不一致/,
      input: {
        verticalAngles: [0, 20, 40],
        horizontalAngles: [0, 90, 180],
        candela: [[1, 1, 1], [1, 1], [1, 1, 1]],
      },
    },
    {
      reason: /竖向角度必须严格递增/,
      input: {
        verticalAngles: [0, 30, 20],
        horizontalAngles: [0, 90, 180],
        candela: [[1, 1, 1], [1, 1, 1], [1, 1, 1]],
      },
    },
    {
      reason: /超出 \[0°, 180°\] 范围/,
      input: {
        verticalAngles: [0, 30, 400],
        horizontalAngles: [0, 90, 180],
        candela: [[1, 1, 1], [1, 1, 1], [1, 1, 1]],
      },
    },
    {
      reason: /坎德拉矩阵行数 2 与竖向角度个数 3 不一致/,
      input: {
        verticalAngles: [0, 30, 60],
        horizontalAngles: [0, 90],
        candela: [[1, 1], [1, 1]],
      },
    },
  ];
  for (const { input, reason } of cases) {
    assert.throws(
      () => parseScene({
        name: '坏表校样',
        tables: { broken: input },
        lamps: [{ id: 'l', label: '灯', table: 'broken', position: [0, 0, 1], down: [0, 0, -1] }],
        surfaces: [{ id: 's', label: '台面', origin: [0, 0, 0], u: [1, 0, 0], v: [0, 1, 0] }],
        grid: { uMin: 0, uMax: 1, vMin: 0, vMax: 1, spacing: 0.5 },
      }),
      (error) => error.name === 'SceneInputError'
        && error.table === 'broken'
        && error.message.startsWith('配光表 “broken”：')
        && reason.test(error.message),
    );
  }
});

test('horizontal table must start at zero and lamps reference an existing table', () => {
  assert.throws(
    () => createPhotometricTable({
      verticalAngles: [0, 60],
      horizontalAngles: [30, 150],
      candela: [[10, 10], [5, 5]],
    }),
    /水平角度表必须以 0° 起算/,
  );
  assert.throws(
    () => parseScene({
      name: 'x',
      tables: { a: { verticalAngles: [0, 60], horizontalAngles: [0, 180], candela: [[10, 10], [5, 5]] } },
      lamps: [{ id: 'l', label: '灯', table: 'missing', position: [0, 0, 1], down: [0, 0, -1] }],
      surfaces: [{ id: 's', label: '台面', origin: [0, 0, 0], u: [1, 0, 0], v: [0, 1, 0] }],
      grid: { uMin: 0, uMax: 1, vMin: 0, vMax: 1, spacing: 0.5 },
    }),
    /配光表 "missing" 不存在/,
  );
});

test('illuminance follows inverse-square law and cosine of incidence', () => {
  const scene = parseScene({
    name: '单灯水平台',
    tables: { flat: { verticalAngles: [0, 10, 20], horizontalAngles: [0, 90], candela: [[100, 100], [100, 100], [100, 100]] } },
    lamps: [{ id: 'l', label: '灯', table: 'flat', position: [0, 0, 2], down: [0, 0, -1], multiplier: 1 }],
    surfaces: [{ id: 's', label: '台面', origin: [0, 0, 0], u: [1, 0, 0], v: [0, 1, 0] }],
    grid: { uMin: -0.5, uMax: 0.5, vMin: -0.5, vMax: 0.5, spacing: 0.1 },
  });
  const field = computeField(scene, scene.surfaces[0]);
  // 中心点：光是 2 m 正下方，θ = 0° 且 ε = 0°，但距离中心 2 m 处没有采样格。
  // 取网格中与灯正对的采样格：网格中心落在 u = v = 0 之间，所以选择 (0.5, 0.5) 附近节点。
  const centerIndex = 5 * field.columns + 5;
  const center = field.cells[centerIndex];
  const centerDistance = Math.hypot(center.point[0], center.point[1], 2);
  const centerExpected = (100 / centerDistance ** 2) * (2 / centerDistance);
  assert.ok(Math.abs(center.total - centerExpected) < 1e-12);

  const explanation = cellExplanation(center, scene)[0];
  assert.ok(Math.abs(explanation.distance - centerDistance) < 1e-12);
  assert.ok(Math.abs(explanation.cosine - 2 / centerDistance) < 1e-12);
  assert.ok(Math.abs(explanation.lux - centerExpected) < 1e-12);

  // 偏移后在水平台面上：cos ε = h/d，且 θ = ε（灯正向朝下）。
  const shifted = field.cells[5 * field.columns + 9]; // u = 0.05 + 4*0.1 = 0.45? 见下方复算
  const point = [shifted.u, shifted.v, 0];
  const distance = Math.hypot(point[0], point[1], 2);
  const expected = (100 / (distance ** 2)) * (2 / distance);
  assert.ok(Math.abs(shifted.total - expected) < 1e-12, `期望 ${expected} 得到 ${shifted.total}`);
});

test('light arriving from behind the surface is excluded', () => {
  const scene = parseScene({
    name: '背面灯',
    tables: { flat: { verticalAngles: [0, 90, 180], horizontalAngles: [0, 180], candela: [[100, 100], [100, 100], [100, 100]] } },
    lamps: [
      { id: 'above', label: '上方灯', table: 'flat', position: [0, 0, 1], down: [0, 0, -1] },
      { id: 'below', label: '下方灯', table: 'flat', position: [0, 0, -1], down: [0, 0, 1] },
    ],
    surfaces: [{ id: 's', label: '台面', origin: [0, 0, 0], u: [1, 0, 0], v: [0, 1, 0] }],
    grid: { uMin: -0.1, uMax: 0.1, vMin: -0.1, vMax: 0.1, spacing: 0.1 },
  });
  const field = computeField(scene, scene.surfaces[0]);
  const cell = field.cells[0];
  const above = cell.components.find((component) => component.lamp.id === 'above');
  const below = cell.components.find((component) => component.lamp.id === 'below');
  // 上方灯按 1/d² 与入射余弦贡献；下方灯的来光在台面背面，余弦截断为 0。
  const distance = Math.hypot(cell.point[0], cell.point[1], 1);
  assert.ok(Math.abs(above.lux - 100 * (1 / distance) / distance ** 2) < 1e-12);
  assert.ok(Math.abs(cell.total - above.lux) < 1e-12);
  assert.equal(below.lux, 0);
  assert.equal(below.cosine, 0);
  assert.ok(below.incidenceDeg > 90);
});

test('tilted surface changes incidence and total against the same lamp pose', () => {
  const scene = parseScene(sample);
  const flatField = computeField(scene, scene.surfaces.find((surface) => surface.id === 'flat'));
  const tiltedField = computeField(scene, scene.surfaces.find((surface) => surface.id === 'tilted'));
  const flatCenter = flatField.cells[Math.floor(flatField.rows / 2) * flatField.columns + Math.floor(flatField.columns / 2)];
  const tiltedCenter = tiltedField.cells[Math.floor(tiltedField.rows / 2) * tiltedField.columns + Math.floor(tiltedField.columns / 2)];
  assert.notDeepEqual(flatCenter.total, tiltedCenter.total);
  for (const component of tiltedCenter.components) {
    assert.ok(component.incidenceDeg > 0);
  }
});

test('sample scene covers cross-zero horizontal angles and a lamp rotated about its axis', () => {
  const scene = parseScene(sample);
  assert.equal(scene.warnings.length, 0);
  const narrowTable = scene.tables['narrow-directional'];
  assert.equal(narrowTable.verticalMin, 0);
  // 水平表不含 360° 列，插值必须跨零度回绕。
  assert.equal(narrowTable.horizontalWrapMode, 'periodic');
  const roundLamp = scene.lamps.find((lamp) => lamp.id === 'round-ceiling');
  const field = computeField(scene, scene.surfaces[0]);
  // 圆对称灯任意水平旋转不改变照度：将 zero 绕 down 旋转后重新计算，结果应完全一致。
  const rotatedZero = [
    roundLamp.zero[0] * Math.cos(1.1) - roundLamp.zero[1] * Math.sin(1.1),
    roundLamp.zero[0] * Math.sin(1.1) + roundLamp.zero[1] * Math.cos(1.1),
    roundLamp.zero[2],
  ];
  const rotatedScene = parseScene({
    ...sample,
    lamps: sample.lamps.map((lamp) => lamp.id !== 'round-ceiling' ? lamp : { ...lamp, zero: rotatedZero }),
  });
  const rotatedField = computeField(rotatedScene, rotatedScene.surfaces[0]);
  for (let i = 0; i < field.cellCount; i += 1) {
    assert.ok(Math.abs(field.cells[i].components[0].lux - rotatedField.cells[i].components[0].lux) < 1e-9);
  }
  // 定向灯绕自身轴转动应该能观察到差异。
  const directional = sample.lamps.find((lamp) => lamp.id === 'narrow-rotated');
  const turned = parseScene({
    ...sample,
    lamps: sample.lamps.map((lamp) => lamp.id !== 'narrow-rotated' ? lamp : { ...lamp, zero: [0.6, -0.8, 0] }),
  });
  const turnedField = computeField(turned, turned.surfaces[0]);
  const directionalIndex = scene.lamps.filter((lamp) => lamp.enabled).findIndex((lamp) => lamp.id === directional.id);
  let difference = 0;
  for (let i = 0; i < field.cellCount; i += 1) {
    difference = Math.max(difference, Math.abs(
      field.cells[i].components[directionalIndex].lux - turnedField.cells[i].components[directionalIndex].lux,
    ));
  }
  assert.ok(difference > 5, `绕轴转动定向灯后最大差异应明显，实际 ${difference}`);
});

test('sample center point can be recomputed from distance and angles', () => {
  const scene = parseScene(sample);
  const field = computeField(scene, scene.surfaces[0]);
  const center = field.cells[Math.floor(field.rows / 2) * field.columns + Math.floor(field.columns / 2)];
  const explanation = cellExplanation(center, scene);
  for (const entry of explanation) {
    assert.ok(entry.supported);
    const recomputed = entry.intensity * entry.multiplier * entry.cosine / (entry.distance ** 2);
    assert.ok(Math.abs(recomputed - entry.lux) < 1e-9, `${entry.lampId}: ${recomputed} vs ${entry.lux}`);
    // 入射角与灯具竖直角共享几何：水平台面上二者相等。
    const flatScene = parseScene({ ...sample, surfaces: [sample.surfaces[0]], defaultSurface: 'flat' });
    const flatField = computeField(flatScene, flatScene.surfaces[0]);
    const flatCenter = flatField.cells[Math.floor(flatField.rows / 2) * flatField.columns + Math.floor(flatField.columns / 2)];
    const flatEntry = cellExplanation(flatCenter, flatScene).find((item) => item.lampId === entry.lampId);
    // 只有正下方垂直安装的灯，其竖直角才与水平台面的入射角相等。
    if (entry.lampId === 'round-strip') {
      assert.ok(Math.abs(flatEntry.verticalDeg - flatEntry.incidenceDeg) < 1e-6);
    }
    const flatRecomputed = flatEntry.intensity * flatEntry.multiplier * flatEntry.cosine / (flatEntry.distance ** 2);
    assert.ok(Math.abs(flatRecomputed - flatEntry.lux) < 1e-9);
  }
});

test('unsupported vertical directions are reported rather than silently zero', () => {
  const scene = parseScene({
    name: '有限支持',
    tables: { limited: { verticalAngles: [0, 30], horizontalAngles: [0, 90], candela: [[100, 100], [80, 80]] } },
    lamps: [{ id: 'l', label: '灯', table: 'limited', position: [0, 0, 1], down: [0, 0, -1] }],
    surfaces: [{ id: 's', label: '台面', origin: [0, 0, 0], u: [1, 0, 0], v: [0, 1, 0] }],
    grid: { uMin: -1, uMax: 1, vMin: -1, vMax: 1, spacing: 0.25 },
  });
  const field = computeField(scene, scene.surfaces[0]);
  // 边缘点相对灯竖直角超过 30°，必须标记为不支持。
  assert.ok(field.hasUnsupported);
  const corner = field.cells[0];
  assert.equal(corner.total, 0);
  assert.equal(corner.unsupported.length, 1);
  assert.match(corner.unsupported[0].message, /竖向支持范围/);
});

test('CSV export uses the same numbers as the cells and carries physical coordinates', () => {
  const scene = parseScene(sample);
  const field = computeField(scene, scene.surfaces[0]);
  const csv = exportFieldCsv(field, scene);
  const lines = csv.trim().split('\r\n');
  assert.equal(lines.length, field.cellCount + 1);
  assert.deepEqual(lines[0].split(','), [...EXPORT_COLUMNS]);
  const row = lines[field.cellCount];
  const cells = row.split(',');
  const cell = field.cells[field.cellCount - 1];
  const header = lines[0].split(',');
  const get = (name) => Number(cells[header.indexOf(name)]);
  assert.ok(Math.abs(get('u_m') - cell.u) < 1e-5);
  assert.ok(Math.abs(get('v_m') - cell.v) < 1e-5);
  assert.ok(Math.abs(get('world_x_m') - cell.point[0]) < 1e-5);
  assert.ok(Math.abs(get('total_lux') - cell.total) < 1e-5);
  const lampIds = cells[header.indexOf('lamp_ids_cd')].split(';');
  const lampValues = cells[header.indexOf('lamp_values_lux')].split(';').map(Number);
  for (let i = 0; i < lampIds.length; i += 1) {
    const component = cell.components.find((item) => item.lamp.id === lampIds[i]);
    assert.ok(Math.abs(lampValues[i] - component.lux) < 1e-5);
  }
});
