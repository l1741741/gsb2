import test from 'node:test';
import assert from 'node:assert/strict';
import { drawGlyphs, measureText, hasGlyph, GLYPH_WIDTH, GLYPH_HEIGHT } from '../src/font.js';

function render(text, scale = 1) {
  const w = measureText(text, scale) + 2;
  const h = GLYPH_HEIGHT * scale + 2;
  const data = new Uint8ClampedArray(w * h * 4).fill(255);
  drawGlyphs(data, w, text, 1, 1, [200, 16, 46], scale);
  const inkAt = (x, y) => data[(y * w + x) * 4] === 200;
  return { w, h, inkAt };
}

test('未知字符回退为空格而不是崩溃', () => {
  assert.equal(hasGlyph('@'), false);
  assert.equal(hasGlyph('A'), true);
  const { inkAt } = render('@');
  let ink = 0;
  for (let y = 0; y < GLYPH_HEIGHT + 2; y += 1) {
    for (let x = 0; x < 8; x += 1) if (inkAt(x, y)) ink += 1;
  }
  assert.equal(ink, 0);
});

test('数字 1 的竖画在中部偏右列，不镜像', () => {
  // 5×7 格内，'1' 的主体竖线位于从左数第 3 列（index 2）。
  const { inkAt } = render('1');
  const x0 = 1; // 绘制起点
  assert.ok(inkAt(x0 + 2, 1 + 2), '1 的竖画应在中部偏右列');
  assert.equal(inkAt(x0 + 0, 1 + 3), false, '最左列不应有竖画（镜像检测）');
});

test('字母 F 顶行整行有墨、底行无墨，方向正确', () => {
  const { inkAt } = render('F');
  const x0 = 1;
  const y0 = 1;
  for (let col = 0; col < GLYPH_WIDTH; col += 1) {
    assert.ok(inkAt(x0 + col, y0), `F 顶行第 ${col} 列应有墨`);
  }
  assert.equal(inkAt(x0 + GLYPH_WIDTH - 1, y0 + GLYPH_HEIGHT - 1), false);
});

test('文本宽度随字符数与缩放线性增长', () => {
  assert.equal(measureText('AB'), GLYPH_WIDTH * 2 + 1);
  assert.equal(measureText('AB', 2), (GLYPH_WIDTH * 2 + 1) * 2);
  assert.equal(measureText(''), 0);
});

test('整行关键标记文本可渲染且有足够墨点', () => {
  const text = 'P1-1 OF P5-2 V4 H1 SHORT X 30 MM';
  const { w, h, inkAt } = render(text, 2);
  let ink = 0;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) if (inkAt(x, y)) ink += 1;
  }
  assert.ok(ink > 100, `标记文本应有大量墨点，实际 ${ink}`);
});
