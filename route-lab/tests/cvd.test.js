import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hexToRgb, rgbToHex, simulateHex, cvdFilterValues,
  contrastRatio, deltaE76, simulatedDeltaE, CVD_MATRICES, SIM_MODES,
} from '../src/cvd.js';

test('hex 解析与回写支持 3 位与 6 位', () => {
  assert.deepEqual(hexToRgb('#fff'), [255, 255, 255]);
  assert.deepEqual(hexToRgb('#d83a34'), [216, 58, 52]);
  assert.equal(rgbToHex([216, 58, 52]), '#d83a34');
  assert.equal(rgbToHex([300, -5, 128]), '#ff0080'); // 钳制
  assert.throws(() => hexToRgb('nope'), /非法颜色/);
});

test('normal 模拟保持原色', () => {
  assert.equal(simulateHex('#27a35b', 'normal'), '#27a35b');
  assert.equal(simulateHex('#27a35b', 'unknown-mode'), '#27a35b');
});

test('CVD 矩阵为 3x3 且 feColorMatrix 值含 20 个数并保留 alpha 行', () => {
  for (const mode of Object.keys(CVD_MATRICES)) {
    const values = cvdFilterValues(mode).split(' ').map(Number);
    assert.equal(values.length, 20, `${mode} 应有 20 个矩阵值`);
    assert.deepEqual(values.slice(15), [0, 0, 0, 1, 0]);
    for (const v of values) assert.ok(Number.isFinite(v));
  }
  assert.equal(cvdFilterValues('normal'), null);
});

test('红色盲模拟把纯红压成暗褐且通道合法（protan 对红色亮度贡献低）', () => {
  const out = simulateHex('#ff0000', 'protanopia');
  const [r, g, b] = hexToRgb(out);
  assert.ok(r >= 0 && r <= 255 && g >= 0 && g <= 255 && b >= 0 && b <= 255);
  assert.ok(b < 20, '蓝通道应接近 0');
  assert.ok(g > b, '红/绿通道应高于蓝');
  assert.ok(r + g + b < 255 * 0.6, '纯红在红色盲模拟下应显著变暗');
  // 绿色盲下纯红转为暗橄榄，绿通道明显抬升
  const deutan = hexToRgb(simulateHex('#ff0000', 'deuteranopia'));
  assert.ok(deutan[1] > 40);
  assert.ok(deutan[2] < 20);
});

test('灰度模拟下纯红与纯蓝亮度接近（说明需靠线形编码）', () => {
  const redGray = hexToRgb(simulateHex('#d83a34', 'grayscale'))[0];
  const blueGray = hexToRgb(simulateHex('#2f6fd0', 'grayscale'))[0];
  assert.ok(Math.abs(redGray - blueGray) < 12, `red=${redGray} blue=${blueGray}`);
});

test('WCAG 对比度边界与已知值', () => {
  assert.ok(Math.abs(contrastRatio('#000000', '#ffffff') - 21) < 0.01);
  assert.equal(contrastRatio('#777777', '#777777'), 1);
  assert.ok(contrastRatio('#ffffff', '#0d1a25') > 15);
});

test('ΔE76 同色为 0，黑白差异很大', () => {
  assert.equal(deltaE76('#d83a34', '#d83a34'), 0);
  assert.ok(deltaE76('#000000', '#ffffff') > 90);
});

test('simulatedDeltaE 随模拟模式变化且返回有限数', () => {
  for (const mode of SIM_MODES.filter((m) => m.id !== 'normal')) {
    const d = simulatedDeltaE('#d83a34', '#e8910c', mode);
    assert.ok(Number.isFinite(d) && d >= 0);
  }
});
