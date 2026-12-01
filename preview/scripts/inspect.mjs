#!/usr/bin/env node
// 开发/诊断脚本：构建 scenes/ 下全部场景并打印计时、速度、退化区段与接缝信息。
// 用法：node scripts/inspect.mjs [scene-file ...]
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseProjectInput } from '../src/core/schema.js';
import { buildProjectModels } from '../src/core/model.js';
import { naiveLookAtFrames } from '../src/core/orientation.js';
import { basisToQuat, quatAngleDeg } from '../src/core/vec3.js';

const here = dirname(fileURLToPath(import.meta.url));
const scenesDir = join(here, '..', 'scenes');
const files = process.argv.slice(2).length
  ? process.argv.slice(2)
  : readdirSync(scenesDir).filter((f) => f.endsWith('.json')).sort();

for (const f of files) {
  const path = f.includes('/') ? f : join(scenesDir, f);
  console.log('\n================', f);
  const proj = parseProjectInput(readFileSync(path, 'utf8'), f);
  console.log('project warnings:', proj.warnings);
  const models = buildProjectModels(proj);
  for (const m of models) {
    const t = m.track;
    const s = m.schedule;
    const o = m.orientation;
    console.log(`\n-- plan ${m.plan.id} [${m.plan.name}] mode=${t.timingMode} closed=${t.closed}`);
    console.log(`   L=${t.length.toFixed(2)} coordX=${t.coordLength.toFixed(2)} spans=${t.spanCount} dur=${s.duration} moving=${s.movingTime.toFixed(2)} hold=${s.totalHold.toFixed(2)} speedX=${s.speedX.toFixed(3)}`);
    console.log(`   spanArcLengths: ${t.spanArcLengths.map((x) => x.toFixed(1)).join(' ')}`);
    console.log(`   pauses: ${s.pauseSpans.map((p) => `${p.label}@x=${p.x.toFixed(2)} t=[${p.tStart.toFixed(2)},${p.tEnd.toFixed(2)}] h=${p.hold}`).join(' | ')}`);
    console.log(`   gaze keys: ${m.gaze.keys.map((k) => `t=${k.time.toFixed(2)}->[${k.target.map((v) => v.toFixed(1)).join(',')}]`).join(' | ')}`);
    console.log(`   seam angle=${o.seam.angleDeg.toFixed(2)} deg posDist=${o.seam.positionDistance.toFixed(4)} maxStep=${o.maxStepDeg.toFixed(3)} deg samples=${o.samples.length}`);
    console.log(`   unreliable intervals (${o.intervals.length}):`);
    for (const iv of o.intervals) {
      console.log(`     t=[${iv.t0.toFixed(2)}, ${iv.t1.toFixed(2)}] reasons=${iv.reasons.join('+')} maxUpAlign=${iv.maxUpAlign.toFixed(4)} minDist=${iv.minTargetDistance.toFixed(3)}`);
    }
    for (const w of m.warnings) console.log('     !', w);
    const speeds = [];
    for (let i = 0; i <= 100; i++) speeds.push(m.spatialSpeedAt(s.duration * (i / 100)));
    const moving = speeds.filter((v) => v > 1e-6);
    console.log(`   spatial speed: min=${Math.min(...moving).toFixed(3)} max=${Math.max(...moving).toFixed(3)} ratio=${(Math.max(...moving) / Math.min(...moving)).toFixed(2)}`);
    const poses = o.samples.map((sm) => ({ pos: sm.pos, target: sm.target, tangent: t.tangentAtX(0) }));
    const naive = naiveLookAtFrames(poses, o.upRef);
    let maxNaiveStep = 0;
    let at = -1;
    for (let i = 1; i < naive.length; i++) {
      const ang = quatAngleDeg(basisToQuat(naive[i - 1]), basisToQuat(naive[i]));
      if (ang > maxNaiveStep) {
        maxNaiveStep = ang;
        at = i;
      }
    }
    console.log(`   naive fixed-up lookAt max adjacent step=${maxNaiveStep.toFixed(1)} deg at sample ${at} (our max ${o.maxStepDeg.toFixed(2)} deg)`);
    for (const tt of [0, s.duration * 0.25, s.duration * 0.5, s.duration * 0.75, s.duration]) {
      const p = m.evaluate(tt);
      console.log(`   eval t=${tt.toFixed(2)} phase=${p.timeline.phase} pos=[${p.position.join(',')}] fwd=[${p.orientation.forward.join(',')}] rel=${p.reliability.reliable} ${p.reliability.reasons.join('+')}`);
    }
    try {
      m.evaluate(s.duration + 5);
      console.log('   RANGE ERROR NOT THROWN');
    } catch (e) {
      console.log(`   out-of-range: ${e.code} - ${e.message.slice(0, 70)}`);
    }
    const wrapped = m.evaluate(s.duration + 3, { wrap: true });
    console.log(`   wrap t=${s.duration + 3} -> time=${wrapped.time} wrapped=${wrapped.wrapped}`);
  }
}
