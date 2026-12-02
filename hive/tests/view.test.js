import test from 'node:test';
import assert from 'node:assert/strict';
import { boardBounds, hexToPixel, pixelToHex, traceHex, DIR_ANGLE } from '../src/view.js';
import { LEVELS } from '../src/levels.js';

class StubCtx {
  constructor() {
    this.calls = [];
  }
  beginPath() { this.calls.push('beginPath'); }
  moveTo() { this.calls.push('moveTo'); }
  lineTo() { this.calls.push('lineTo'); }
  closePath() { this.calls.push('closePath'); }
  save() { this.calls.push('save'); }
  restore() { this.calls.push('restore'); }
  translate() {}
  rotate() {}
  stroke() {}
}

test('hexToPixel/pixelToHex 对全部地板格往返一致', () => {
  for (const level of LEVELS) {
    for (const cell of level.floor) {
      const p = hexToPixel(cell.q, cell.r, 30);
      const back = pixelToHex(p.x, p.y, 30);
      assert.deepEqual(back, { q: cell.q, r: cell.r }, `${level.id} 格 (${cell.q},${cell.r}) 往返失败`);
    }
  }
});

test('DIR_ANGLE 与方向编号线性对应，模 2π 归一', () => {
  assert.equal(DIR_ANGLE(0), 0);
  assert.equal(DIR_ANGLE(6), DIR_ANGLE(0));
  assert.ok(Math.abs(DIR_ANGLE(1) - Math.PI / 3) < 1e-12);
});

test('boardBounds 覆盖关卡且尺寸为正', () => {
  for (const level of LEVELS) {
    const b = boardBounds(level, 30);
    assert.ok(b.width > 0 && b.height > 0);
    assert.ok(b.maxX > b.minX && b.maxY > b.minY);
  }
});

test('traceHex 产出六个顶点的闭合路径', () => {
  const ctx = new StubCtx();
  traceHex(ctx, 10, 20, 30);
  assert.equal(ctx.calls[0], 'beginPath');
  assert.equal(ctx.calls.at(-1), 'closePath');
  assert.equal(ctx.calls.filter((c) => c === 'lineTo').length, 5);
});
