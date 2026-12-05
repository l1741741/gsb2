import test from 'node:test';
import assert from 'node:assert/strict';
import { MotionSession, createScenarioConfig } from '../src/session.ts';
import { loadSampleModels, defaultSession, DEG } from './helpers.ts';
import { distance } from '../src/math.ts';

test('样张默认场景：切换锚点是跨循环的左脚，锁脚结果零误差而普通混合明显滑脚', () => {
  const session = defaultSession();
  const d = session.diagnose();

  assert.ok(d.anchor, '应检测到切换前着地的支撑脚');
  assert.equal(d.anchor!.foot, 'L');
  assert.equal(d.anchor!.crossesLoopBoundary, true);
  assert.ok(Math.abs(d.anchor!.point.x - 0.15) < 0.01);
  assert.ok(Math.abs(d.anchor!.point.y + 0.1) < 0.01);
  assert.ok(Math.abs(d.anchor!.sessionWindow.start - 0.4) < 1e-6);
  assert.ok(Math.abs(d.anchor!.sessionWindow.end - 0.85) < 1e-6);

  // 普通混合把还踩在地上的左脚滑开了一截（工具要暴露的核心问题）
  assert.ok(d.anchor!.plainSlip.maxSlip > 0.05, `plain slip=${d.anchor!.plainSlip.maxSlip}`);
  // 保留支撑脚求解器把主锚点硬保持在固定世界点
  assert.ok(d.anchor!.lockedError.maxSlip < 1e-9, `locked error=${d.anchor!.lockedError.maxSlip}`);

  // 锚点脚在整个会话生效窗内（含源循环边界 t=0.6）始终不动
  for (let i = 0; i <= 200; i += 1) {
    const t = d.anchor!.sessionWindow.start + ((d.anchor!.sessionWindow.end - d.anchor!.sessionWindow.start) * i) / 200;
    const f = session.frame(t);
    assert.ok(distance(f.locked.feet.L, d.anchor!.point) < 1e-8, `locked L at t=${t}`);
    assert.ok(distance(f.source.feet.L, d.anchor!.point) < 1e-6, `raw source L planted at t=${t}`);
  }
});

test('目标脚落下位置被单独核对：会话时刻、世界点与普通混合偏差都有诊断', () => {
  const session = defaultSession();
  const d = session.diagnose();
  assert.ok(d.targetLanding, '应检测到目标落点');
  assert.equal(d.targetLanding!.foot, 'R');
  assert.ok(Math.abs(d.targetLanding!.sessionTime - 0.74) < 1e-6);
  assert.ok(Math.abs(d.targetLanding!.point.x + 0.42) < 0.01);
  assert.ok(d.targetLanding!.plainSlip > 0.2, `plain landing slip=${d.targetLanding!.plainSlip}`);

  const atLanding = session.frame(d.targetLanding!.sessionTime);
  assert.ok(atLanding.activePins.some((p) => p.kind === 'target-landing'));
});

test('双脚约束冲突被指出时间区间与峰值，且结果在冲突中仍有限、可重放', () => {
  const session = defaultSession();
  const d = session.diagnose();
  assert.equal(d.conflicts.length, 1, `conflicts=${JSON.stringify(d.conflicts)}`);
  const c = d.conflicts[0];
  assert.ok(c.start >= 0.73 && c.start <= 0.75, `start=${c.start}`);
  assert.ok(c.end >= 0.84 && c.end <= 0.86, `end=${c.end}`);
  assert.ok(c.end - c.start > 0.08);
  assert.ok(c.peakGap > 0.2, `peakGap=${c.peakGap}`);
  assert.deepEqual([...c.feet].sort(), ['L', 'R']);

  // 冲突峰值帧携带几何诊断，且主锚点仍然精确保持
  const peak = session.frame(c.peakTime);
  assert.ok(peak.conflict);
  assert.ok(peak.conflict!.gap > 0.2);
  assert.ok(distance(peak.locked.feet.L, d.anchor!.point) < 1e-8);

  // 整条时间线（含冲突窗）所有坐标有限
  for (let i = 0; i <= 400; i += 1) {
    const f = session.frame((session.span * i) / 400);
    for (const pose of [f.source, f.target, f.plain, f.locked]) {
      assert.ok(Number.isFinite(pose.root.x) && Number.isFinite(pose.root.y));
      assert.ok(Number.isFinite(pose.feet.L.x) && Number.isFinite(pose.feet.R.y));
    }
  }
});

test('切换跨越源循环边界时根位移继续累积，不跳回循环开头', () => {
  const session = defaultSession(); // φ=0.9, tSwitch=0.5；源 uS=1.0 对应 t=0.6
  const atSwitch = session.frame(0.5);
  const atBoundary = session.frame(0.6); // uS = 1.0
  const afterBoundary = session.frame(0.7); // uS = 1.1
  assert.ok(distance(atSwitch.source.root, { x: 0, y: 0 }) < 1e-9);
  // 会话坐标系下根从切换点继续向前累积（源每周期 +1.2m）
  assert.ok(atBoundary.source.root.x > 0.1, `boundary root x=${atBoundary.source.root.x}`);
  assert.ok(afterBoundary.source.root.x > atBoundary.source.root.x);
  // 边界两侧连续，没有重置跳变
  const before = session.frame(0.599).source.root;
  const after = session.frame(0.601).source.root;
  assert.ok(Math.abs(after.x - before.x) < 0.006);
  // 跨边界后源左脚仍是同一锚点（已在上一测试覆盖），根轨迹单调推进
  assert.ok(session.frame(1.0).source.root.x > session.frame(0.6).source.root.x);
});

test('朝向跨 ±180 在结果与原始轨道中沿短方向连续', () => {
  const session = defaultSession();
  // t=0.54 -> uT=0.04，位于 179° 与展开后的 181° 行之间，约 180°
  const midSeam = session.frame(0.54).target;
  assert.ok(Math.abs(Math.abs(midSeam.headingDeg) - 180) < 0.5, `mid headingDeg=${midSeam.headingDeg}`);
  // 无界朝向连续穿过 180：t=0.58 -> uT=0.08 行，无界角 ≈181°
  const afterSeam = session.frame(0.58).target;
  assert.ok(Math.abs(afterSeam.heading - 181 * DEG) < 1e-6, `unwrapped=${afterSeam.heading / DEG}`);
  assert.ok(Math.abs(afterSeam.headingDeg + 179) < 1e-6); // 展示值折回 -179
  // 混合朝向本身连续（无 360° 跳变）：相邻帧差小
  let prev = session.frame(0.5).plain.heading;
  for (let t = 0.5; t <= 1.3001; t += 0.01) {
    const h = session.frame(t).plain.heading;
    assert.ok(Math.abs(h - prev) < 0.2, `heading jump at t=${t}: ${h - prev}`);
    prev = h;
  }
});

test('纯函数确定性：同一时刻重复求值、两个会话实例、拖条与顺播路径结果一致', () => {
  const models = loadSampleModels();
  const s1 = new MotionSession(createScenarioConfig(models.get('run_straight')!, models.get('turn_seam')!));
  const s2 = new MotionSession(createScenarioConfig(models.get('run_straight')!, models.get('turn_seam')!));
  const times = [0, 0.137, 0.4, 0.5, 0.543, 0.74, 0.78, 0.85, 1.0, 1.3, 2.3];
  for (const t of times) {
    assert.deepEqual(s1.frame(t), s1.frame(t));
    assert.deepEqual(s1.frame(t), s2.frame(t));
  }
  // 模拟顺播：固定步长推进，每个播放时刻再用“拖条求值”对照
  let time = 0;
  const dt = 1 / 60;
  for (let i = 0; i <= 200; i += 1) {
    const played = s1.frame(time);
    const scrubbed = s1.frame(time); // UI 中拖条与播放共用 frame(t)
    assert.deepEqual(played, scrubbed);
    time = Math.min(s1.span, time + dt * 0.5); // 0.5× 速
  }
  // 诊断可重复
  assert.deepEqual(s1.diagnose().conflicts, s1.diagnose().conflicts);
});

test('无约束生效时段锁定结果等于普通混合（双脚离地自然移动）', () => {
  const session = defaultSession();
  for (const t of [1.3, 1.5, 1.8, 2.3]) {
    const f = session.frame(t);
    assert.equal(f.activePins.length, 0);
    assert.deepEqual(f.locked, f.plain);
  }
});

test('配置校验与曲线/相位参数生效', () => {
  const models = loadSampleModels();
  const src = models.get('run_straight')!;
  const tgt = models.get('turn_seam')!;
  assert.throws(() => createScenarioConfig(src, tgt, { duration: 0 }), /过渡时长/);
  assert.throws(() => createScenarioConfig(src, tgt, { sourcePhase: 1.0 }), /源切换相位/);
  assert.throws(() => createScenarioConfig(src, tgt, { sourcePhase: -0.1 }), /源切换相位/);

  const smooth = new MotionSession(createScenarioConfig(src, tgt, { curve: 'smoothstep' }));
  const linear = new MotionSession(createScenarioConfig(src, tgt, { curve: 'linear' }));
  // 过渡中点 t=0.9（s=0.4）：smoothstep(0.5)=0.5，linear(0.5)=0.5 相同；
  // t=0.7（s=0.25）：smooth≈0.156 vs linear=0.25
  assert.ok(Math.abs(smooth.frame(0.7).w - 0.15625) < 1e-9);
  assert.ok(Math.abs(linear.frame(0.7).w - 0.25) < 1e-9);
});

test('切换到缓右转目标时仍可完整求值并给出诊断（目标选择可用）', () => {
  const session = new MotionSession(
    createScenarioConfig(loadSampleModels().get('run_straight')!, loadSampleModels().get('turn_right')!),
  );
  const d = session.diagnose();
  assert.equal(d.targetLanding?.foot, 'R');
  assert.equal(d.headingSeams.length, 0, '缓右转不跨 ±180，应无接缝事件');
  for (let i = 0; i <= 200; i += 1) {
    const f = session.frame((session.span * i) / 200);
    assert.ok(Number.isFinite(f.plain.root.x));
    assert.ok(Number.isFinite(f.locked.feet.R.y));
  }
});
