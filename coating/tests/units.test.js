import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeUnit, unitToMeter, convertLength, convertArea, formatNumber, formatArea,
} from '../src/core/units.js';

test('单位归一化与 SI 因子', () => {
  assert.equal(normalizeUnit('MM'), 'mm');
  assert.equal(normalizeUnit('毫米'), 'mm');
  assert.equal(normalizeUnit('inches'), 'in');
  assert.equal(normalizeUnit('不存在'), null);
  assert.equal(unitToMeter('mm'), 0.001);
  assert.equal(unitToMeter('in'), 0.0254);
});

test('长度换算', () => {
  assert.ok(Math.abs(convertLength(1000, 'mm', 'm') - 1) < 1e-12);
  assert.ok(Math.abs(convertLength(1, 'in', 'mm') - 25.4) < 1e-12);
  assert.ok(Math.abs(convertLength(1, 'm', 'cm') - 100) < 1e-12);
});

test('面积换算只应用平方单位因子（回归：同单位不得平方数值）', () => {
  assert.equal(convertArea(50, 'mm', 'mm'), 50);
  assert.ok(Math.abs(convertArea(1_000_000, 'mm', 'm') - 1) < 1e-12); // 1 m² = 1e6 mm²
  assert.ok(Math.abs(convertArea(1, 'm', 'mm') - 1_000_000) < 1e-6);
  assert.ok(Math.abs(convertArea(1, 'in', 'mm') - 25.4 ** 2) < 1e-9);
});

test('格式化输出', () => {
  assert.match(formatNumber(5400), /5,400/);
  assert.match(formatArea(5400, 'mm'), /5,400.*mm²/);
  assert.equal(formatNumber(0), '0');
});
