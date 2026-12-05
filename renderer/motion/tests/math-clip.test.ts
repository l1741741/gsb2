import test from 'node:test';
import assert from 'node:assert/strict';
import {
  wrapRadians,
  wrapDegrees,
  unwrapSequence,
  degreesToRadians as d2r,
  distance,
} from '../src/math.ts';
import {
  sampleClip,
  sampleFootWorld,
  contactActiveAt,
  contactInstanceAt,
  flightPhases,
  headingSeamEvents,
} from '../src/clip.ts';
import { loadSampleModels, DEG } from './helpers.ts';

const models = loadSampleModels();
const straight = models.get('run_straight')!;
const seam = models.get('turn_seam')!;

test('角度跨 ±180 沿短方向展开：179° -> -179° 得到 +2°', () => {
  assert.ok(Math.abs(wrapDegrees(-358) - 2) < 1e-12);
  assert.ok(Math.abs(wrapRadians(d2r(-358)) - d2r(2)) < 1e-12);
  const unwrapped = unwrapSequence([d2r(179), d2r(-179)]);
  assert.ok(Math.abs(unwrapped[1] - d2r(181)) < 1e-9, `unwrapped second=${unwrapped[1] / DEG}°`);
});

test('turn_seam 采样朝向被展开为连续无界序列，整周期漂移 +126°', () => {
  assert.ok(Math.abs(seam.headings[0] - d2r(179)) < 1e-9);
  assert.ok(Math.abs(seam.headings[1] - d2r(181)) < 1e-9);
  assert.ok(Math.abs(seam.headingDrift - d2r(126)) < 1e-9, `drift=${seam.headingDrift / DEG}`);
  const events = headingSeamEvents(seam);
  assert.equal(events.length, 1);
  assert.equal(events[0].fromDeg, 179);
  assert.equal(events[0].toDeg, -179);
  assert.ok(Math.abs(events[0].shortDeltaDeg - 2) < 1e-9);
});

test('根位移跨循环累积：u=1.0 不跳回开头，而是加上一个周期位移 D=(1.2,0)', () => {
  assert.ok(Math.abs(straight.rootDrift.x - 1.2) < 1e-9);
  assert.ok(Math.abs(straight.rootDrift.y) < 1e-9);
  const at0 = sampleClip(straight, 0);
  const atT = sampleClip(straight, 1.0);
  const at15 = sampleClip(straight, 1.5);
  assert.ok(distance(at0.root, { x: 0, y: 0 }) < 1e-9);
  assert.ok(distance(atT.root, { x: 1.2, y: 0 }) < 1e-9);
  assert.ok(distance(at15.root, { x: 1.8, y: 0 }) < 1e-9);
  // 边界两侧连续（斜率一致）
  const before = sampleClip(straight, 0.999).root;
  const after = sampleClip(straight, 1.001).root;
  assert.ok(Math.abs((after.x - before.x) / 0.002 - 1.2) < 0.02);
});

test('跨循环左脚着地实例在 [0.80,1.25] 内世界脚位置恒定为 (1.23,-0.10)', () => {
  const samples = [0.8, 0.85, 0.9, 0.95, 1.0, 1.05, 1.1, 1.15, 1.2, 1.25];
  for (const u of samples) {
    const foot = sampleFootWorld(straight, 'L', u);
    assert.ok(
      Math.abs(foot.x - 1.23) < 1e-6 && Math.abs(foot.y + 0.1) < 1e-6,
      `u=${u} L world=(${foot.x},${foot.y})`,
    );
  }
});

test('接触判定按周期重复并正确识别跨环实例', () => {
  assert.equal(contactActiveAt(straight, 'L', 0.9), true);
  assert.equal(contactActiveAt(straight, 'L', 1.0), true); // 循环边界上
  assert.equal(contactActiveAt(straight, 'L', 0.1), true); // 上一周期实例的收尾
  assert.equal(contactActiveAt(straight, 'L', 0.5), false);
  assert.equal(contactActiveAt(straight, 'R', 0.5), true);
  assert.equal(contactActiveAt(straight, 'R', 0.9), false);

  const instAtPhi = contactInstanceAt(straight, 'L', 0.9)!;
  assert.equal(instAtPhi.lo, 0.8);
  assert.equal(instAtPhi.hi, 1.25);
  const wrappedTail = contactInstanceAt(straight, 'L', 0.1)!;
  assert.ok(Math.abs(wrappedTail.lo + 0.2) < 1e-9, `lo=${wrappedTail.lo}`);
  assert.ok(Math.abs(wrappedTail.hi - 0.25) < 1e-9);
});

test('腾空相位区间：源片段有两段双脚离地', () => {
  const flights = flightPhases(straight).map((f) => [Number(f.start.toFixed(2)), Number(f.end.toFixed(2))]);
  assert.deepEqual(flights, [
    [0.25, 0.3],
    [0.7, 0.8],
  ]);
  const targetFlights = flightPhases(seam).map((f) => [Number(f.start.toFixed(2)), Number(f.end.toFixed(2))]);
  assert.deepEqual(targetFlights, [
    [0, 0.24],
    [0.72, 0.8],
  ]);
});

test('不同采样间隔的片段都能线性插值到任意时刻', () => {
  const p = sampleClip(seam, 0.04); // 179 -> 181 行之间，应约 180°
  assert.ok(Math.abs(p.heading / DEG - 180) < 1e-6, `heading=${p.heading / DEG}`);
  const p2 = sampleClip(models.get('turn_right')!, 0.45);
  assert.ok(p2.heading < 0 && p2.heading > d2r(-70)); // 落在 -50..-61 之间
});
