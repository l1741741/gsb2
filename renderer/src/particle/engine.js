// Deterministic particle engine.
//
// Two phases:
//   1. compileScene(config): normalize config, schedule every emission attempt,
//      draw seeded random parameters in a fixed order, apply the fixed cap rule
//      and produce an immutable particle ledger (birth/death + sampled params).
//      This is a pure function of the config.
//   2. collectStates(compiled, t): evaluate the ledger at time t. This is also a
//      pure function of t — no clock, no accumulated state, no mutation.
//
// Because every frame is evaluated from the same ledger at the requested time,
// scrubbing backwards/forwards, pausing, changing playback speed or reloading
// the page cannot change the result at a given t.

import { normalizeConfig } from './config.js';
import { emitterAt } from './path.js';
import { sampleColorStops, sampleNumberStops } from './curves.js';
import { mulberry32, fnv1a32, stableStringify, configSignature, fingerprintStates } from './rng.js';
import { clamp } from './util.js';

// Visibility convention shared by canvas rendering, PNG export and CSV table:
// a particle is active at t iff birth <= t < death (half-open interval).
// At t === birth it is present with age 0; at t === death it is absent.
export const ACTIVE_INTERVAL = '[birth, death)';

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function resolveEmitterSeed(emitter, sceneSeed, emitterIndex) {
  if (Number.isInteger(emitter.seed)) return emitter.seed >>> 0;
  return fnv1a32(`${sceneSeed}::${emitter.id}::${emitterIndex}`);
}

// Deterministic emission attempt timetable. Each attempt is one particle slot
// request; burst emits `count` attempts at the same time in fixed order.
export function scheduleAttempts(emission) {
  const attempts = [];
  if (emission.kind === 'burst') {
    for (let ordinal = 0; ordinal < emission.count; ordinal += 1) {
      attempts.push({ ordinal, time: emission.time });
    }
    return attempts;
  }
  const step = 1 / emission.rate;
  const epsilon = 1e-9;
  let ordinal = 0;
  for (let k = 0; ; k += 1, ordinal += 1) {
    const time = emission.start + k * step;
    if (time > emission.stop + epsilon) break;
    attempts.push({ ordinal, time });
  }
  return attempts;
}

function compileEmitter(config, emitter, emitterIndex) {
  const path = config.paths.find((candidate) => candidate.id === emitter.pathId) ?? config.paths[0];
  const rng = mulberry32(resolveEmitterSeed(emitter, config.scene.seed, emitterIndex));
  const attempts = scheduleAttempts(emitter.emission);

  const particles = [];
  const dropped = [];
  const alive = []; // accepted particles alive at the current attempt time
  let acceptedSeq = 0;
  let victimRandomDraws = 0;

  for (const attempt of attempts) {
    const birth = attempt.time;

    // Fixed-order random draws for EVERY attempt, before the cap decision, so
    // the sampling sequence only depends on config + seed.
    const life = lerp(emitter.life.min, emitter.life.max, rng());
    const speed = lerp(emitter.speed.min, emitter.speed.max, rng());
    const angleJitter = (rng() - 0.5) * emitter.spread;
    const sizeMul = lerp(emitter.sizeJitter.min, emitter.sizeJitter.max, rng());
    const localDirection = emitter.direction + angleJitter;

    // Prune particles whose half-open lifetime has ended at this birth time.
    for (let i = alive.length - 1; i >= 0; i -= 1) {
      if (alive[i].death <= birth) alive.splice(i, 1);
    }

    let victim = null;
    if (emitter.cap !== null && emitter.cap >= 0 && alive.length >= emitter.cap) {
      if (emitter.capPolicy === 'drop') {
        dropped.push({
          ordinal: attempt.ordinal,
          time: birth,
          reason: 'cap-drop-newest',
          cap: emitter.cap,
          aliveBefore: alive.length,
        });
        continue;
      }

      if (emitter.capPolicy === 'oldest') {
        // Fixed rule: recycle the alive particle with the earliest birth
        // (ties broken by accepted sequence).
        victim = alive.reduce((oldest, candidate) => {
          if (candidate.birth < oldest.birth) return candidate;
          if (candidate.birth === oldest.birth && candidate.ordinal < oldest.ordinal) return candidate;
          return oldest;
        }, alive[0]);
      } else {
        // 'random': fixed seeded rule — pick one alive slot with the stream.
        const victimIndex = Math.floor(rng() * alive.length);
        victimRandomDraws += 1;
        victim = alive[victimIndex];
      }
    }

    if (victim) {
      victim.death = birth;
      victim.recycledAt = birth;
      // The incoming particle takes the next accepted sequence id.
      victim.recycledBy = `${emitter.id}-p${String(acceptedSeq).padStart(5, '0')}`;
      const index = alive.indexOf(victim);
      if (index !== -1) alive.splice(index, 1);
    }

    const birthTransform = emitterAt(path, birth);
    const offsetX = emitter.spawnOffset.x;
    const offsetY = emitter.spawnOffset.y;
    const id = `${emitter.id}-p${String(acceptedSeq).padStart(5, '0')}`;

    let particle;
    if (emitter.space === 'world') {
      // Spawn offset is expressed in the emitter frame at birth; velocity is
      // world-space and stays constant after birth (particles stay in world).
      const birthX = birthTransform.x
        + Math.cos(birthTransform.angle) * offsetX
        - Math.sin(birthTransform.angle) * offsetY;
      const birthY = birthTransform.y
        + Math.sin(birthTransform.angle) * offsetX
        + Math.cos(birthTransform.angle) * offsetY;
      const worldDirection = birthTransform.angle + localDirection;
      let vx = Math.cos(worldDirection) * speed;
      let vy = Math.sin(worldDirection) * speed;
      if (emitter.inheritEmitterVelocity) {
        vx += birthTransform.vx;
        vy += birthTransform.vy;
      }
      particle = {
        id,
        ordinal: acceptedSeq,
        attemptOrdinal: attempt.ordinal,
        space: 'world',
        birth,
        life,
        death: birth + life,
        birthX,
        birthY,
        vx,
        vy,
        localX0: null,
        localY0: null,
        localVelocityX: null,
        localVelocityY: null,
        directionLocal: localDirection,
        speed,
        sizeMul,
        birthAngle: birthTransform.angle,
        pathVelocityX: birthTransform.vx,
        pathVelocityY: birthTransform.vy,
        recycledAt: null,
        recycledBy: null,
      };
    } else {
      // Local space: motion is integrated in emitter-local coordinates with a
      // constant local velocity; rendering applies the CURRENT emitter
      // transform at evaluation time, so the cloud rides and rotates with the
      // path. The emitter's translation/rotation carries every particle.
      const localVelocityX = Math.cos(localDirection) * speed;
      const localVelocityY = Math.sin(localDirection) * speed;
      particle = {
        id,
        ordinal: acceptedSeq,
        attemptOrdinal: attempt.ordinal,
        space: 'local',
        birth,
        life,
        death: birth + life,
        birthX: birthTransform.x,
        birthY: birthTransform.y,
        vx: localVelocityX, // simulation-space velocity = local velocity
        vy: localVelocityY,
        localX0: offsetX,
        localY0: offsetY,
        localVelocityX,
        localVelocityY,
        directionLocal: localDirection,
        speed,
        sizeMul,
        birthAngle: birthTransform.angle,
        pathVelocityX: birthTransform.vx,
        pathVelocityY: birthTransform.vy,
        recycledAt: null,
        recycledBy: null,
      };
    }

    acceptedSeq += 1;
    particles.push(particle);
    alive.push(particle);
  }

  return {
    id: emitter.id,
    name: emitter.name,
    space: emitter.space,
    pathId: path.id,
    seed: resolveEmitterSeed(emitter, config.scene.seed, emitterIndex),
    config: emitter,
    particles,
    dropped,
    attemptCount: attempts.length,
    acceptedCount: particles.length,
    victimRandomDraws,
  };
}

// Compile any partial/raw config. The returned ledger is detached from the
// input object (normalization builds fresh data), so later edits cannot leak
// into an existing compilation.
export function compileScene(rawConfig) {
  const config = normalizeConfig(rawConfig);
  const emitters = config.emitters.map((emitter, index) => compileEmitter(config, emitter, index));
  return {
    signature: configSignature(config),
    config,
    emitters,
  };
}

// Latest/LRU cache keyed by the stable signature of the normalized config.
// A changed seed/path/lifetime produces a different key and a brand-new ledger;
// callers that keep using the returned compilation never mix configs.
export function createCompileCache(maxEntries = 8) {
  const entries = new Map();
  return {
    get(rawConfig) {
      const config = normalizeConfig(rawConfig);
      const key = stableStringify(config);
      const hit = entries.get(key);
      if (hit) {
        entries.delete(key);
        entries.set(key, hit); // LRU refresh
        return hit;
      }
      const compiled = compileScene(config);
      entries.set(key, compiled);
      while (entries.size > maxEntries) {
        const oldestKey = entries.keys().next().value;
        entries.delete(oldestKey);
      }
      return compiled;
    },
    clear() {
      entries.clear();
    },
    get size() {
      return entries.size;
    },
  };
}

// Exact world position of a compiled particle at time t (t within its active
// interval; also works for tail sampling slightly before t).
export function particleWorldPosition(particle, t, path) {
  const age = t - particle.birth;
  if (particle.space === 'world') {
    return {
      x: particle.birthX + particle.vx * age,
      y: particle.birthY + particle.vy * age,
      localX: null,
      localY: null,
    };
  }
  const localX = particle.localX0 + particle.localVelocityX * age;
  const localY = particle.localY0 + particle.localVelocityY * age;
  const transform = emitterAt(path, t);
  const cos = Math.cos(transform.angle);
  const sin = Math.sin(transform.angle);
  return {
    x: transform.x + cos * localX - sin * localY,
    y: transform.y + sin * localX + cos * localY,
    localX,
    localY,
  };
}

// Evaluate the whole compiled scene at time t. Used by the canvas renderer,
// the on-screen state table, the PNG export and the CSV export — one source of
// truth for "what is on screen at t".
export function collectStates(compiled, t) {
  const time = Number.isFinite(t) ? t : 0;
  const groups = [];
  const states = [];

  for (const compiledEmitter of compiled.emitters) {
    const emitter = compiledEmitter.config;
    const path = compiled.config.paths.find((candidate) => candidate.id === compiledEmitter.pathId)
      ?? compiled.config.paths[0];
    const group = {
      emitterId: compiledEmitter.id,
      name: compiledEmitter.name,
      space: compiledEmitter.space,
      shape: emitter.shape,
      blend: emitter.blend,
      trail: emitter.trail,
      enabled: emitter.enabled,
      states: [],
    };

    if (emitter.enabled !== false) {
      for (const particle of compiledEmitter.particles) {
        // Half-open active interval.
        if (time < particle.birth || time >= particle.death) continue;

        const age = time - particle.birth;
        const u = clamp(age / particle.life, 0, 1);
        const position = particleWorldPosition(particle, time, path);

        const trailSeconds = emitter.trail ?? 0;
        let tailX = position.x;
        let tailY = position.y;
        if (trailSeconds > 0) {
          const tailTime = Math.max(particle.birth, time - trailSeconds);
          const tail = particleWorldPosition(particle, tailTime, path);
          tailX = tail.x;
          tailY = tail.y;
        }

        const color = sampleColorStops(emitter.colorCurve, u);
        const radius = sampleNumberStops(emitter.sizeCurve, u, 'radius') * particle.sizeMul;

        // World-space velocity at evaluation time (for the state table and
        // streak direction checks). Local particles get the emitter transform
        // derivative plus their local velocity rotated into world space.
        let worldVx;
        let worldVy;
        if (particle.space === 'world') {
          worldVx = particle.vx;
          worldVy = particle.vy;
        } else {
          const transform = emitterAt(path, time);
          const cos = Math.cos(transform.angle);
          const sin = Math.sin(transform.angle);
          worldVx = transform.vx + cos * particle.localVelocityX - sin * particle.localVelocityY;
          worldVy = transform.vy + sin * particle.localVelocityX + cos * particle.localVelocityY;
        }

        const state = {
          id: particle.id,
          emitterId: compiledEmitter.id,
          emitterName: compiledEmitter.name,
          space: particle.space,
          shape: emitter.shape,
          birth: particle.birth,
          death: particle.death,
          recycledAt: particle.recycledAt,
          age,
          life: particle.life,
          u,
          x: position.x,
          y: position.y,
          localX: position.localX,
          localY: position.localY,
          vxSpace: particle.vx,
          vySpace: particle.vy,
          worldVx,
          worldVy,
          radius,
          r: Math.round(color.r),
          g: Math.round(color.g),
          b: Math.round(color.b),
          color: color.color,
          alpha: color.alpha,
          tailX,
          tailY,
          sizeMul: particle.sizeMul,
        };
        group.states.push(state);
        states.push(state);
      }
    }

    groups.push(group);
  }

  return {
    time,
    groups,
    states,
    count: states.length,
    fingerprint: fingerprintStates(states),
  };
}

// Convenience: compile a config and evaluate at t in one call (used by tests
// and any external tooling).
export function evaluateConfigAt(rawConfig, t) {
  const compiled = compileScene(rawConfig);
  return { compiled, collection: collectStates(compiled, t) };
}
