import test from 'node:test';
import assert from 'node:assert/strict';

import { PRESETS, normalizeConfig } from '../src/particle/config.js';
import { compileScene, collectStates, createCompileCache } from '../src/particle/engine.js';
import { statesToCSV } from '../src/particle/table.js';
import { emitterAt } from '../src/particle/path.js';
import { stableStringify } from '../src/particle/rng.js';

function snapshot(collection) {
  // Full deterministic snapshot of everything that matters at one time.
  return stableStringify(collection.states.map((s) => [
    s.id, s.space, s.birth, s.death, s.age, s.u,
    s.x, s.y, s.localX, s.localY,
    s.vxSpace, s.vySpace, s.worldVx, s.worldVy,
    s.radius, s.color, s.alpha,
  ]));
}

function minimalConfig(overrides = {}) {
  return normalizeConfig({
    scene: { width: 640, height: 360, seed: 1, duration: 2 },
    paths: [{
      id: 'p',
      points: [
        { t: 0, x: 100, y: 180 },
        { t: 2, x: 540, y: 180 },
      ],
    }],
    emitters: [{
      id: 'e', name: 'e', pathId: 'p', space: 'world', seed: 11,
      emission: { kind: 'burst', time: 1, count: 1 },
      speed: { min: 10, max: 10 },
      life: { min: 0.5, max: 0.5 },
      sizeCurve: [{ at: 0, radius: 4 }, { at: 1, radius: 1 }],
      colorCurve: [{ at: 0, color: '#ffffff', alpha: 1 }, { at: 1, color: '#000000', alpha: 0 }],
      cap: null,
    }],
    ...overrides,
  });
}

test('same config compiles to identical ledger and snapshots, including JSON round-trip', () => {
  const config = PRESETS.sharp();
  const a = compileScene(config);
  const b = compileScene(JSON.parse(JSON.stringify(config)));
  assert.equal(a.signature, b.signature);
  assert.deepEqual(a, b);

  const c1 = collectStates(a, 1.9);
  const c2 = collectStates(b, 1.9);
  assert.equal(c1.fingerprint, c2.fingerprint);
  assert.deepEqual(snapshot(c1), snapshot(c2));
});

test('scrubbing in any order yields the same state as ascending playback', () => {
  const compiled = compileScene(PRESETS.sharp());
  // Round to 3 decimals so every grid time is one exact double shared by all
  // evaluation orders (avoids 0.1*k vs literal float drift).
  const times = Array.from({ length: 61 }, (_, i) => Number((i * 0.1).toFixed(3))); // 0..6s
  const ascending = new Map(times.map((t) => [t, snapshot(collectStates(compiled, t))]));

  // Deliberately scrambled grid indices: back, jump forward, back again.
  const order = [19, 0, 34, 0, 59, 26, 16, 42, 5, 60, 19, 34, 0];
  for (const index of order) {
    const t = times[index];
    const got = snapshot(collectStates(compiled, t));
    assert.equal(got, ascending.get(t), `snapshot at t=${t} must match sequential evaluation`);
  }

  // Repeated visits to the exact same moment give the same fingerprint.
  const fpA = collectStates(compiled, 2.25).fingerprint;
  collectStates(compiled, 0.3);
  collectStates(compiled, 5.5);
  const fpB = collectStates(compiled, 2.25).fingerprint;
  assert.equal(fpA, fpB);
});

test('evaluation is a pure function of time with no clock or frame dependence', () => {
  const compiled = compileScene(PRESETS.sharp());
  const first = collectStates(compiled, 1.2345);
  for (let i = 0; i < 5; i += 1) {
    const again = collectStates(compiled, 1.2345);
    assert.equal(again.fingerprint, first.fingerprint);
    assert.equal(again.count, first.count);
  }
});

test('endpoint convention: newborn at birth has age 0; expired at death is absent', () => {
  const compiled = compileScene(minimalConfig());
  const ledger = compiled.emitters[0].particles;
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].birth, 1);
  assert.equal(ledger[0].death, 1.5);

  const atBirth = collectStates(compiled, 1);
  assert.equal(atBirth.count, 1, 'particle present exactly at birth');
  assert.equal(atBirth.states[0].age, 0);
  assert.equal(atBirth.states[0].u, 0);
  assert.ok(Math.abs(atBirth.states[0].x - ledger[0].birthX) < 1e-9);

  const justBeforeDeath = collectStates(compiled, 1.499999);
  assert.equal(justBeforeDeath.count, 1);
  assert.ok(justBeforeDeath.states[0].age > 0.4999);

  const atDeath = collectStates(compiled, 1.5);
  assert.equal(atDeath.count, 0, 'particle absent exactly at its death time (half-open)');

  // Timeline head t=0 includes a continuous emitter scheduled at start=0.
  const continuous = compileScene(minimalConfig({
    emitters: [{
      id: 'e', name: 'e', pathId: 'p', space: 'world', seed: 1,
      emission: { kind: 'continuous', rate: 10, start: 0, stop: 0.2 },
      speed: { min: 1, max: 1 }, life: { min: 5, max: 5 },
      sizeCurve: [{ at: 0, radius: 2 }],
      colorCurve: [{ at: 0, color: '#ffffff', alpha: 1 }],
      cap: null,
    }],
  }));
  const atZero = collectStates(continuous, 0);
  assert.equal(atZero.count, 1);
  assert.equal(atZero.states[0].birth, 0);
  assert.equal(atZero.states[0].age, 0);

  // Timeline tail t=duration evaluates without error and stays consistent.
  assert.doesNotThrow(() => collectStates(compiled, 2));
  assert.doesNotThrow(() => collectStates(continuous, 2));
});

test('cap drop policy keeps alive count at or below cap and records fixed drops', () => {
  const config = normalizeConfig({
    scene: { width: 320, height: 240, seed: 3, duration: 2 },
    paths: [{ id: 'p', points: [{ t: 0, x: 50, y: 120 }, { t: 2, x: 270, y: 120 }] }],
    emitters: [{
      id: 'e', name: 'e', pathId: 'p', space: 'world', seed: 5,
      emission: { kind: 'continuous', rate: 100, start: 0, stop: 2 },
      speed: { min: 1, max: 1 }, life: { min: 1, max: 1 },
      sizeCurve: [{ at: 0, radius: 2 }],
      colorCurve: [{ at: 0, color: '#ffffff', alpha: 1 }],
      cap: 5, capPolicy: 'drop',
    }],
  });
  const compiled = compileScene(config);
  const emitter = compiled.emitters[0];
  assert.equal(emitter.particles.length + emitter.dropped.length, emitter.attemptCount);
  assert.ok(emitter.dropped.length > 0);
  assert.ok(emitter.dropped.every((d) => d.reason === 'cap-drop-newest'));

  for (let t = 0; t <= 2.0001; t += 0.01) {
    const collection = collectStates(compiled, Number(t.toFixed(3)));
    assert.ok(collection.count <= 5, `alive ${collection.count} exceeds cap 5 at t=${t}`);
  }

  // Recompiling the same cap config is stable.
  assert.deepEqual(compileScene(config).emitters[0].particles, emitter.particles);
});

test('cap oldest policy recycles the earliest particle at the cap moment', () => {
  const config = normalizeConfig({
    scene: { width: 320, height: 240, seed: 3, duration: 2 },
    paths: [{ id: 'p', points: [{ t: 0, x: 50, y: 120 }, { t: 2, x: 270, y: 120 }] }],
    emitters: [{
      id: 'e', name: 'e', pathId: 'p', space: 'world', seed: 5,
      emission: { kind: 'continuous', rate: 100, start: 0, stop: 0.2 },
      speed: { min: 1, max: 1 }, life: { min: 1, max: 1 },
      sizeCurve: [{ at: 0, radius: 2 }],
      colorCurve: [{ at: 0, color: '#ffffff', alpha: 1 }],
      cap: 3, capPolicy: 'oldest',
    }],
  });
  const compiled = compileScene(config);
  const emitter = compiled.emitters[0];
  const first = emitter.particles[0];
  assert.equal(first.birth, 0);
  assert.equal(first.recycledAt, 0.03, 'oldest particle recycled when the 4th slot is requested');
  assert.equal(first.death, 0.03);

  const atRecycle = collectStates(compiled, 0.03);
  const ids = new Set(atRecycle.states.map((s) => s.id));
  assert.ok(!ids.has(first.id), 'recycled particle is absent at recycle instant');
  assert.ok(ids.has(`${'e'}-p00003`), 'newcomer (4th accepted particle) is present at its birth instant');
  assert.equal(atRecycle.count, 3);
});

test('cap random policy is seeded and stable for a fixed seed', () => {
  const make = (seed) => compileScene(normalizeConfig({
    scene: { width: 320, height: 240, seed: 1, duration: 1 },
    paths: [{ id: 'p', points: [{ t: 0, x: 50, y: 120 }, { t: 1, x: 270, y: 120 }] }],
    emitters: [{
      id: 'e', name: 'e', pathId: 'p', space: 'world', seed,
      emission: { kind: 'continuous', rate: 200, start: 0, stop: 0.1 },
      speed: { min: 1, max: 1 }, life: { min: 10, max: 10 },
      sizeCurve: [{ at: 0, radius: 2 }],
      colorCurve: [{ at: 0, color: '#ffffff', alpha: 1 }],
      cap: 4, capPolicy: 'random',
    }],
  }));
  const a = make(7);
  const b = make(7);
  const c = make(8);
  assert.deepEqual(a.emitters[0].particles, b.emitters[0].particles);
  const recycledA = a.emitters[0].particles.filter((p) => p.recycledAt !== null).map((p) => p.id);
  const recycledC = c.emitters[0].particles.filter((p) => p.recycledAt !== null).map((p) => p.id);
  assert.ok(recycledA.length > 0, 'random policy should recycle some victims');
  assert.notDeepEqual(recycledA, recycledC, 'different seeds select different victims');
});

test('compile cache isolates configs and invalidates on seed/path/lifetime changes', () => {
  const cache = createCompileCache(4);
  const base = PRESETS.sharp();
  const first = cache.get(base);
  assert.equal(cache.get(base), first, 'unchanged config hits the cached compilation');

  // Mutating the input after compilation must not leak into the ledger.
  base.scene.seed = 999;
  assert.equal(first.config.scene.seed, PRESETS.sharp().scene.seed, 'compiled config is a detached snapshot');

  const reseeded = cache.get(base);
  assert.notEqual(reseeded, first);
  assert.notEqual(reseeded.signature, first.signature);
  const fpOld = collectStates(first, 1.9).fingerprint;
  const fpNew = collectStates(reseeded, 1.9).fingerprint;
  assert.notEqual(fpOld, fpNew, 'seed change changes particle sampling');

  // Path change invalidates and moves the emitter transform.
  const moved = JSON.parse(JSON.stringify(PRESETS.sharp()));
  moved.paths[0].points[1].x = 700; // corner shifted right
  const movedCompiled = cache.get(moved);
  assert.notEqual(movedCompiled.signature, reseeded.signature);
  const oldEmitter = emitterAt(first.config.paths[0], 1.6);
  const newEmitter = emitterAt(movedCompiled.config.paths[0], 1.6);
  assert.equal(oldEmitter.x, 620);
  assert.equal(newEmitter.x, 700);

  // Lifetime change invalidates: same schedule/seed but different deaths.
  const longerLife = JSON.parse(JSON.stringify(PRESETS.sharp()));
  longerLife.emitters[0].life = { min: 4, max: 5 };
  const lifeCompiled = cache.get(longerLife);
  const baseSpray = first.emitters.find((e) => e.id === 'world-spray');
  const longSpray = lifeCompiled.emitters.find((e) => e.id === 'world-spray');
  assert.ok(longSpray.particles.every((p) => p.life >= 4));
  assert.ok(baseSpray.particles.some((p) => p.life < 2));
  const atLate = collectStates(lifeCompiled, 4.5);
  const oldAtLate = collectStates(first, 4.5);
  assert.ok(atLate.count > oldAtLate.count, 'longer lives keep more particles alive late');
});

test('sharp-turn preset: world particles stay in world, local particles follow transform', () => {
  const compiled = compileScene(PRESETS.sharp());
  const path = compiled.config.paths[0];

  // The corner at t=1.6 is a genuine 90-degree heading jump with continuous
  // position.
  const justBefore = emitterAt(path, 1.599);
  const atCorner = emitterAt(path, 1.6);
  assert.ok(Math.abs(justBefore.angle) < 1e-6, 'incoming heading is +x (angle 0)');
  assert.ok(Math.abs(atCorner.angle - (-Math.PI / 2)) < 1e-6, 'outgoing heading is -y (up)');
  assert.ok(Math.abs(atCorner.x - 620) < 1e-9 && Math.abs(atCorner.y - 500) < 1e-9);

  const t = 1.9; // 0.3s after the turn: the comparison moment of the demo
  const collection = collectStates(compiled, t);
  const worldGroup = collection.groups.find((g) => g.emitterId === 'world-spray');
  const localGroup = collection.groups.find((g) => g.emitterId === 'local-smoke');
  assert.ok(worldGroup.states.length > 20);
  assert.ok(localGroup.states.length > 10);

  // Structural formula checks for every state.
  const worldLedger = new Map(compiled.emitters.find((e) => e.id === 'world-spray').particles.map((p) => [p.id, p]));
  for (const s of worldGroup.states) {
    const p = worldLedger.get(s.id);
    const age = t - p.birth;
    assert.ok(Math.abs(s.x - (p.birthX + p.vx * age)) < 1e-6);
    assert.ok(Math.abs(s.y - (p.birthY + p.vy * age)) < 1e-6);
  }
  for (const s of localGroup.states) {
    const transform = emitterAt(path, t);
    const expectedX = transform.x + Math.cos(transform.angle) * s.localX - Math.sin(transform.angle) * s.localY;
    const expectedY = transform.y + Math.sin(transform.angle) * s.localX + Math.cos(transform.angle) * s.localY;
    assert.ok(Math.abs(s.x - expectedX) < 1e-6);
    assert.ok(Math.abs(s.y - expectedY) < 1e-6);
  }

  const emitterNow = emitterAt(path, t);

  // World group: pre-corner particles were born on the horizontal segment and
  // (with inherited path velocity) keep flying along it — some are far behind
  // the current emitter position.
  const preCornerWorld = worldGroup.states.filter((s) => {
    const p = worldLedger.get(s.id);
    return p.birth < 1.6;
  });
  assert.ok(preCornerWorld.length > 0, 'world group has particles born before the turn');
  const maxWorldLeaveDistance = Math.max(...preCornerWorld.map((s) => Math.hypot(s.x - emitterNow.x, s.y - emitterNow.y)));
  assert.ok(maxWorldLeaveDistance > 150, `world particles left behind should be far from emitter (got ${maxWorldLeaveDistance.toFixed(1)})`);

  // Local group: every particle is bound to the current emitter transform plus
  // its small local drift, so the whole cloud stays close to the emitter.
  const maxLocalDistance = Math.max(...localGroup.states.map((s) => Math.hypot(s.x - emitterNow.x, s.y - emitterNow.y)));
  assert.ok(maxLocalDistance < 110, `local cloud should ride with emitter (max dist ${maxLocalDistance.toFixed(1)})`);

  // Velocity change at the turn is visible in the world ledger: pre-corner
  // velocities point along +x, post-corner along -y.
  const worldCompiled = compiled.emitters.find((e) => e.id === 'world-spray');
  const pre = worldCompiled.particles.filter((p) => p.birth >= 0.2 && p.birth <= 1.4);
  const post = worldCompiled.particles.filter((p) => p.birth >= 1.7 && p.birth <= 2.6);
  assert.ok(pre.length > 10 && post.length > 10);
  for (const p of pre) {
    const angle = Math.atan2(p.vy, p.vx);
    assert.ok(Math.abs(angle) < 0.35, `pre-turn velocity should head +x, got ${angle.toFixed(3)}`);
  }
  for (const p of post) {
    const angle = Math.atan2(p.vy, p.vx);
    assert.ok(Math.abs(angle - (-Math.PI / 2)) < 0.4, `post-turn velocity should head -y, got ${angle.toFixed(3)}`);
  }

  // Repeated drags to the comparison moment stay identical after visiting
  // other times (the headline requirement).
  const before = collection.fingerprint;
  collectStates(compiled, 0.1);
  collectStates(compiled, 5.9);
  const after = collectStates(compiled, t);
  assert.equal(after.fingerprint, before);
  assert.deepEqual(snapshot(after), snapshot(collection));
});

test('CSV table has exactly the active snapshot rows and shares endpoint semantics', () => {
  const compiled = compileScene(PRESETS.sharp());
  const t = 1.9;
  const collection = collectStates(compiled, t);
  const csv = statesToCSV(collection);
  const lines = csv.split('\r\n');
  assert.ok(lines[0].startsWith('emitter_id,emitter_name,space,shape,particle_id'));
  assert.equal(lines.length, collection.states.length + 1);
  for (const state of collection.states) {
    assert.ok(csv.includes(state.id), `CSV should contain ${state.id}`);
  }

  // At a particle's death time both table and collection have zero rows for it.
  const burst = compileScene(minimalConfig());
  const atDeath = collectStates(burst, 1.5);
  const deathCsv = statesToCSV(atDeath);
  assert.equal(deathCsv.split('\r\n').length, 1, 'CSV is header-only at the death instant');

  const atBirth = collectStates(burst, 1);
  const birthCsv = statesToCSV(atBirth);
  assert.equal(birthCsv.split('\r\n').length, 2);
  assert.ok(birthCsv.includes('e-p00000'));
  assert.ok(birthCsv.includes('1.000000')); // birth_time column
});

test('disabled emitters are absent from snapshots and tables', () => {
  const config = PRESETS.sharp();
  config.emitters[0].enabled = false;
  const compiled = compileScene(config);
  const collection = collectStates(compiled, 1.9);
  assert.equal(collection.count, collection.groups.find((g) => g.emitterId === 'local-smoke').states.length);
  assert.ok(!collection.groups.some((g) => g.emitterId === 'world-spray' && g.states.length > 0));
  assert.ok(!statesToCSV(collection).includes('world-spray'));
});
