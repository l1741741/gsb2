import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DIRECTIONS,
  DIR_COUNT,
  add,
  cubeRound,
  dirVector,
  lineCells,
  normalizeDir,
  rotateCCW,
  rotateCW,
  rotateCellAround,
  rotateDir,
  sub,
  sweepRotate,
  sweepTranslate,
} from '../src/hex.js';

test('六个方向向量两两不同，且相邻方向恰为 60° 旋转关系', () => {
  assert.equal(new Set(DIRECTIONS.map((d) => `${d.q},${d.r}`)).size, 6);
  for (let d = 0; d < DIR_COUNT; d += 1) {
    assert.deepEqual(rotateCCW(dirVector(d)), dirVector(rotateDir(d, 1)));
    assert.deepEqual(rotateCW(dirVector(d)), dirVector(rotateDir(d, -1)));
  }
});

test('顺/逆时针互为逆运算，连转六步回到原向量（六方向旋转对称性）', () => {
  for (const v of [{ q: 2, r: 0 }, { q: -3, r: 2 }, { q: 1, r: -4 }, { q: 0, r: 0 }]) {
    let ccw = v;
    let cw = v;
    for (let i = 0; i < 6; i += 1) {
      ccw = rotateCCW(ccw);
      cw = rotateCW(cw);
    }
    assert.deepEqual(ccw, v);
    assert.deepEqual(cw, v);
    assert.deepEqual(rotateCW(rotateCCW(v)), v);
    assert.deepEqual(rotateCCW(rotateCW(v)), v);
  }
});

test('方向编号循环规范化，rotateDir 满足模 6 加法', () => {
  assert.equal(normalizeDir(7), 1);
  assert.equal(normalizeDir(-1), 5);
  for (let d = 0; d < 6; d += 1) {
    for (const s of [-7, -1, 0, 1, 6, 8]) {
      assert.equal(rotateDir(d, s), normalizeDir(d + s));
    }
  }
});

test('lineCells 占用沿朝向的全部必要格子（长件 footprint）', () => {
  assert.deepEqual(lineCells({ q: 1, r: 1 }, 0, 3), [
    { q: 1, r: 1 }, { q: 2, r: 1 }, { q: 3, r: 1 },
  ]);
  assert.deepEqual(lineCells({ q: 0, r: 0 }, 2, 2), [
    { q: 0, r: 0 }, { q: 0, r: -1 },
  ]);
});

test('sweepTranslate 覆盖每一步的完整占用，含起点与终点', () => {
  const swept = sweepTranslate({ q: 0, r: 0 }, 0, 3, 2);
  const keys = new Set(swept.map((c) => `${c.q},${c.r}`));
  for (const expected of ['0,0', '1,0', '2,0', '3,0', '4,0']) {
    assert.ok(keys.has(expected), `缺少扫掠格 ${expected}`);
  }
});

test('绕端整数旋转：转轴不动，另一端落在 60° 对称位', () => {
  const pivot = { q: 0, r: 0 };
  const tail = { q: 2, r: 0 };
  const moved = rotateCellAround(pivot, tail, 1);
  assert.deepEqual(rotateCellAround(pivot, moved, -1), tail);
  assert.deepEqual(rotateCellAround(pivot, pivot, 1), pivot);
  let cell = tail;
  for (let i = 0; i < 6; i += 1) cell = rotateCellAround(pivot, cell, 1);
  assert.deepEqual(cell, tail);
});

test('sweepRotate 的整数采样端点与 lineCells 终态一致', () => {
  const pivot = { q: 2, r: 0 };
  const anchor = { q: 0, r: 0 };
  const swept = sweepRotate(pivot, anchor, 0, 3, 1, { samplesPerStep: 6 });
  const endKeys = new Set(lineCells({ q: 0, r: 2 }, 1, 3).map((c) => `${c.q},${c.r}`));
  for (const k of endKeys) {
    assert.ok(swept.some((c) => `${c.q},${c.r}` === k), `终态格 ${k} 不在扫掠集合中`);
  }
  // 转轴始终在集合内。
  assert.ok(swept.some((c) => c.q === 2 && c.r === 0));
});

test('sweepRotate 顺时针与逆时针扫掠格数对称，且都是有限整数格', () => {
  const ccw = sweepRotate({ q: 0, r: 0 }, { q: 0, r: 0 }, 0, 3, 1);
  const cw = sweepRotate({ q: 0, r: 0 }, { q: 0, r: 0 }, 0, 3, -1);
  assert.equal(ccw.length, cw.length);
  for (const cell of [...ccw, ...cw]) {
    assert.ok(Number.isInteger(cell.q) && Number.isInteger(cell.r));
  }
});

test('cubeRound 对六个相邻方向的像素坐标还原原格', () => {
  for (const d of DIRECTIONS) {
    const x = Math.sqrt(3) * (d.q + d.r / 2);
    const y = 1.5 * d.r;
    const q = (Math.sqrt(3) / 3) * x - y / 3;
    const r = (2 / 3) * y;
    assert.deepEqual(cubeRound({ q, r }), { q: d.q, r: d.r });
  }
});

test('向量加减与取反自洽', () => {
  const a = { q: 3, r: -2 };
  const b = { q: -1, r: 4 };
  assert.deepEqual(sub(add(a, b), b), a);
});
