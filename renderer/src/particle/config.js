// Configuration schema, defensive normalization and built-in presets.
//
// The studio reads one JSON-compatible scene config:
//   { version, scene:{width,height,background,grid,seed,duration},
//     paths:[{ id, name, points:[{ t, x, y, angle? }] }],
//     emitters:[ emitter, ... ] }
//
// An emitter declares emission (fixed-time burst or continuous rate), initial
// speed range + cone direction, lifetime range, per-particle size/color curves,
// space mode ('world' | 'local'), an optional concurrency cap with a fixed
// overflow policy, and rendering style.

import { clamp } from './util.js';
import { parseColor } from './curves.js';

export const CONFIG_VERSION = 1;

export const CAP_POLICIES = ['drop', 'oldest', 'random'];
export const SPACE_MODES = ['world', 'local'];
export const SHAPES = ['circle', 'square', 'ring'];
export const BLENDS = ['source-over', 'lighter'];

export function defaultSizeCurve() {
  return [
    { at: 0, radius: 6 },
    { at: 0.5, radius: 4 },
    { at: 1, radius: 0.5 },
  ];
}

export function defaultColorCurve() {
  return [
    { at: 0, color: '#a5f3fc', alpha: 0.95 },
    { at: 0.5, color: '#38bdf8', alpha: 0.8 },
    { at: 1, color: '#1d4ed8', alpha: 0 },
  ];
}

export function defaultPath() {
  return {
    id: 'path-1',
    name: '直线路径',
    points: [
      { t: 0, x: 180, y: 400, angle: null },
      { t: 4, x: 1100, y: 400, angle: null },
    ],
  };
}

export function defaultEmitter(overrides = {}) {
  return {
    id: 'emitter-1',
    name: '新发射器',
    enabled: true,
    pathId: 'path-1',
    space: 'world',
    seed: null,
    emission: { kind: 'continuous', rate: 40, start: 0, stop: 4 },
    spawnOffset: { x: 0, y: 0 },
    direction: 0,
    spread: 0.6,
    speed: { min: 80, max: 180 },
    inheritEmitterVelocity: true,
    life: { min: 0.9, max: 1.6 },
    sizeJitter: { min: 0.85, max: 1.15 },
    sizeCurve: defaultSizeCurve(),
    colorCurve: defaultColorCurve(),
    shape: 'circle',
    blend: 'lighter',
    cap: null,
    capPolicy: 'drop',
    trail: 0.05,
    ...overrides,
  };
}

function finiteNumber(value, fallback) {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function intClamp(value, fallback, min, max) {
  const n = Math.trunc(finiteNumber(value, fallback));
  return clamp(n, min, max);
}

function slugId(value, fallback) {
  if (typeof value === 'string' && value.trim()) {
    const slug = value.trim().toLowerCase().replace(/[^a-z0-9-_]+/g, '-').replace(/^-+|-+$/g, '');
    if (slug) return slug.slice(0, 64);
  }
  return fallback;
}

function uniqueId(base, used) {
  let id = base;
  let suffix = 2;
  while (used.has(id)) {
    id = `${base}-${suffix}`;
    suffix += 1;
  }
  used.add(id);
  return id;
}

function normalizeSeed(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback >>> 0;
  const n = Math.trunc(finiteNumber(value, fallback));
  return Number.isFinite(n) ? n >>> 0 : fallback >>> 0;
}

function normalizeRange(range, fallbackMin, fallbackMax, minValue = 0) {
  const source = range && typeof range === 'object' ? range : {};
  let min = finiteNumber(source.min, fallbackMin);
  let max = finiteNumber(source.max, fallbackMax);
  if (min > max) [min, max] = [max, min];
  return {
    min: Math.max(minValue, min),
    max: Math.max(minValue, max),
  };
}

function normalizeStops(stops, fallback, normalizeValue) {
  const list = Array.isArray(stops) && stops.length ? stops : fallback();
  const normalized = list
    .map((stop, index) => {
      const source = stop && typeof stop === 'object' ? stop : {};
      const at = clamp(finiteNumber(source.at, index / Math.max(1, list.length - 1)), 0, 1);
      return normalizeValue(source, at);
    })
    .sort((a, b) => a.at - b.at);
  return normalized.length ? normalized : fallback();
}

function normalizeSizeStops(stops) {
  return normalizeStops(stops, defaultSizeCurve, (source, at) => ({
    at,
    radius: clamp(finiteNumber(source.radius, 5), 0, 400),
  }));
}

function normalizeColorStops(stops) {
  return normalizeStops(stops, defaultColorCurve, (source, at) => {
    const color = parseColor(source.color) ? source.color : '#7dd3fc';
    return {
      at,
      color: typeof color === 'string' ? color.toLowerCase() : '#7dd3fc',
      alpha: clamp(finiteNumber(source.alpha, 1), 0, 1),
    };
  });
}

function normalizePath(rawPath, index, usedIds) {
  const source = rawPath && typeof rawPath === 'object' ? rawPath : {};
  const id = uniqueId(slugId(source.id, `path-${index + 1}`), usedIds);
  const rawPoints = Array.isArray(source.points) ? source.points : [];
  let points = rawPoints.map((point, i) => {
    const p = point && typeof point === 'object' ? point : {};
    const angleRaw = p.angle;
    const angle = angleRaw === null || angleRaw === undefined || angleRaw === ''
      ? null
      : (Number.isFinite(Number(angleRaw)) ? Number(angleRaw) : null);
    return {
      t: Math.max(0, finiteNumber(p.t, i * 0.6)),
      x: finiteNumber(p.x, 120 + i * 140),
      y: finiteNumber(p.y, 360),
      angle,
    };
  });
  points.sort((a, b) => a.t - b.t);
  if (points.length === 0) points = [{ t: 0, x: 160, y: 360, angle: null }];
  return {
    id,
    name: typeof source.name === 'string' && source.name.trim() ? source.name.trim() : `路径 ${index + 1}`,
    points,
  };
}

function normalizeEmission(source, sceneDuration) {
  const e = source && typeof source === 'object' ? source : {};
  if (e.kind === 'burst') {
    return {
      kind: 'burst',
      time: clamp(finiteNumber(e.time, 1), 0, sceneDuration),
      count: intClamp(e.count, 120, 0, 20000),
    };
  }
  const start = clamp(finiteNumber(e.start, 0), 0, sceneDuration);
  let stop = clamp(finiteNumber(e.stop, sceneDuration), 0, sceneDuration);
  if (stop < start) stop = start;
  return {
    kind: 'continuous',
    rate: clamp(finiteNumber(e.rate, 40), 0.01, 2000),
    start,
    stop,
  };
}

function normalizeEmitter(rawEmitter, index, paths, scene, usedIds) {
  const e = rawEmitter && typeof rawEmitter === 'object' ? rawEmitter : {};
  const id = uniqueId(slugId(e.id, `emitter-${index + 1}`), usedIds);
  const pathId = paths.some((p) => p.id === e.pathId) ? e.pathId : paths[0].id;
  const capRaw = e.cap;
  const cap = capRaw === null || capRaw === undefined || capRaw === ''
    ? null
    : intClamp(capRaw, 500, 0, 100000);
  const policy = CAP_POLICIES.includes(e.capPolicy) ? e.capPolicy : 'drop';

  return {
    id,
    name: typeof e.name === 'string' && e.name.trim() ? e.name.trim() : `发射器 ${index + 1}`,
    enabled: e.enabled !== false,
    pathId,
    space: SPACE_MODES.includes(e.space) ? e.space : 'world',
    seed: e.seed === null || e.seed === undefined || e.seed === ''
      ? null
      : normalizeSeed(e.seed, scene.seed + index),
    emission: normalizeEmission(e.emission, scene.duration),
    spawnOffset: {
      x: finiteNumber(e.spawnOffset?.x, 0),
      y: finiteNumber(e.spawnOffset?.y, 0),
    },
    direction: finiteNumber(e.direction, 0),
    spread: clamp(finiteNumber(e.spread, 0.6), 0, Math.PI * 2),
    speed: normalizeRange(e.speed, 80, 180, 0),
    inheritEmitterVelocity: e.inheritEmitterVelocity !== false,
    life: normalizeRange(e.life, 0.9, 1.6, 0.01),
    sizeJitter: normalizeRange(e.sizeJitter, 0.85, 1.15, 0.01),
    sizeCurve: normalizeSizeStops(e.sizeCurve),
    colorCurve: normalizeColorStops(e.colorCurve),
    shape: SHAPES.includes(e.shape) ? e.shape : 'circle',
    blend: BLENDS.includes(e.blend) ? e.blend : 'source-over',
    cap,
    capPolicy: policy,
    trail: clamp(finiteNumber(e.trail, 0.05), 0, 2),
  };
}

// Returns a fully normalized, JSON-safe config. Idempotent on normalized input.
export function normalizeConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('场景配置必须是一个 JSON 对象');
  }
  const rawScene = raw.scene && typeof raw.scene === 'object' ? raw.scene : {};
  const scene = {
    width: intClamp(rawScene.width, 1280, 320, 4096),
    height: intClamp(rawScene.height, 720, 240, 2160),
    background: typeof rawScene.background === 'string' && parseColor(rawScene.background)
      ? rawScene.background
      : '#0a1320',
    grid: rawScene.grid !== false,
    seed: normalizeSeed(rawScene.seed, 20261204),
    duration: clamp(finiteNumber(rawScene.duration, 6), 0.1, 120),
  };

  const pathUsed = new Set();
  const paths = (Array.isArray(raw.paths) && raw.paths.length
    ? raw.paths
    : [defaultPath()]).map((p, i) => normalizePath(p, i, pathUsed));

  const emitterUsed = new Set();
  let emitters = (Array.isArray(raw.emitters) ? raw.emitters : [])
    .map((e, i) => normalizeEmitter(e, i, paths, scene, emitterUsed));
  if (emitters.length === 0) {
    emitters = [normalizeEmitter({ pathId: paths[0].id }, 0, paths, scene, emitterUsed)];
  }

  return { version: CONFIG_VERSION, scene, paths, emitters };
}

// ---------------------------------------------------------------------------
// Built-in presets
// ---------------------------------------------------------------------------

// Requirement 6: one short path with a sharp 90-degree turn; two groups emitted
// from the same origin on the same schedule — world-space spray (cyan, fast,
// short life, inherits path velocity) and local-space smoke (warm, slow, long
// life, grows with age and follows the emitter transform).
export function createSharpTurnConfig() {
  return {
    version: CONFIG_VERSION,
    scene: {
      width: 1280,
      height: 720,
      background: '#0a1320',
      grid: true,
      seed: 20261204,
      duration: 6,
    },
    paths: [
      {
        id: 'sharp-turn',
        name: '急转 L 路径',
        points: [
          { t: 0, x: 200, y: 500, angle: null },
          { t: 1.6, x: 620, y: 500, angle: null },
          { t: 3.4, x: 620, y: 190, angle: null },
        ],
      },
    ],
    emitters: [
      {
        id: 'world-spray',
        name: '世界坐标 · 喷洒',
        enabled: true,
        pathId: 'sharp-turn',
        space: 'world',
        seed: null,
        emission: { kind: 'continuous', rate: 80, start: 0, stop: 4 },
        spawnOffset: { x: 0, y: 0 },
        direction: 0,
        spread: 0.7,
        speed: { min: 120, max: 240 },
        inheritEmitterVelocity: true,
        life: { min: 0.8, max: 1.3 },
        sizeJitter: { min: 0.8, max: 1.2 },
        sizeCurve: [
          { at: 0, radius: 5.5 },
          { at: 0.6, radius: 3 },
          { at: 1, radius: 0.4 },
        ],
        colorCurve: [
          { at: 0, color: '#a5f3fc', alpha: 0.95 },
          { at: 0.45, color: '#22d3ee', alpha: 0.85 },
          { at: 1, color: '#1d4ed8', alpha: 0 },
        ],
        shape: 'circle',
        blend: 'lighter',
        cap: 600,
        capPolicy: 'drop',
        trail: 0.05,
      },
      {
        id: 'local-smoke',
        name: '局部跟随 · 烟尾',
        enabled: true,
        pathId: 'sharp-turn',
        space: 'local',
        seed: null,
        emission: { kind: 'continuous', rate: 22, start: 0, stop: 4.5 },
        spawnOffset: { x: 0, y: 0 },
        direction: 0,
        spread: 0.9,
        speed: { min: 14, max: 42 },
        inheritEmitterVelocity: false,
        life: { min: 2.6, max: 3.8 },
        sizeJitter: { min: 0.9, max: 1.15 },
        sizeCurve: [
          { at: 0, radius: 7 },
          { at: 0.5, radius: 16 },
          { at: 1, radius: 30 },
        ],
        colorCurve: [
          { at: 0, color: '#ffd9a0', alpha: 0.5 },
          { at: 0.5, color: '#f08a3c', alpha: 0.28 },
          { at: 1, color: '#7c2d12', alpha: 0 },
        ],
        shape: 'circle',
        blend: 'source-over',
        cap: 240,
        capPolicy: 'drop',
        trail: 0,
      },
    ],
  };
}

export function createStraightSprayConfig() {
  return {
    version: CONFIG_VERSION,
    scene: { width: 1280, height: 720, background: '#0b1420', grid: true, seed: 42, duration: 5 },
    paths: [
      {
        id: 'straight',
        name: '直线拖动路径',
        points: [
          { t: 0, x: 160, y: 380, angle: null },
          { t: 5, x: 1120, y: 380, angle: null },
        ],
      },
    ],
    emitters: [
      {
        ...defaultEmitter({ id: 'spray', name: '直线喷洒（世界）', pathId: 'straight' }),
        emission: { kind: 'continuous', rate: 70, start: 0, stop: 4 },
        speed: { min: 140, max: 260 },
        spread: 0.5,
        life: { min: 0.7, max: 1.2 },
        cap: 500,
        trail: 0.04,
      },
    ],
  };
}

export function createLocalSmokeConfig() {
  return {
    version: CONFIG_VERSION,
    scene: { width: 1280, height: 720, background: '#121018', grid: true, seed: 777, duration: 7 },
    paths: [
      {
        id: 'gentle-turn',
        name: '缓转烟路',
        points: [
          { t: 0, x: 220, y: 520, angle: null },
          { t: 2.5, x: 640, y: 520, angle: null },
          { t: 5, x: 760, y: 260, angle: null },
          { t: 7, x: 1080, y: 220, angle: null },
        ],
      },
    ],
    emitters: [
      {
        ...defaultEmitter({
          id: 'smoke',
          name: '烟尾（局部跟随）',
          pathId: 'gentle-turn',
          space: 'local',
          blend: 'source-over',
          rate: undefined,
        }),
        emission: { kind: 'continuous', rate: 20, start: 0, stop: 6 },
        speed: { min: 12, max: 38 },
        spread: 1.0,
        life: { min: 3, max: 4.5 },
        sizeCurve: [
          { at: 0, radius: 8 },
          { at: 0.5, radius: 20 },
          { at: 1, radius: 38 },
        ],
        colorCurve: [
          { at: 0, color: '#e7e5e4', alpha: 0.42 },
          { at: 0.5, color: '#a8a29e', alpha: 0.22 },
          { at: 1, color: '#44403c', alpha: 0 },
        ],
        cap: 260,
        trail: 0,
      },
    ],
  };
}

export function createBlankConfig() {
  const config = defaultConfig();
  config.scene.seed = 1234;
  config.scene.duration = 4;
  config.paths = [{
    id: 'path-1',
    name: '路径 1（拖拽关键点编辑）',
    points: [
      { t: 0, x: 200, y: 360, angle: null },
      { t: 4, x: 1080, y: 360, angle: null },
    ],
  }];
  config.emitters = [defaultEmitter({ pathId: 'path-1' })];
  return config;
}

export function defaultConfig() {
  return normalizeConfig({});
}

export const PRESETS = {
  sharp: createSharpTurnConfig,
  spray: createStraightSprayConfig,
  smoke: createLocalSmokeConfig,
  blank: createBlankConfig,
};

export const PRESET_LABELS = {
  sharp: '急转路径 · 世界喷洒 + 局部烟尾',
  spray: '直线 · 世界喷洒',
  smoke: '缓转 · 局部烟尾',
  blank: '空白自定义',
};
