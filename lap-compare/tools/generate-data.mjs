/**
 * Generates the built-in demo session: an original closed track with a
 * hairpin whose return straight runs 24 m beside the outbound straight, plus
 * four laps (fast and slow valid laps, a pit-lane excursion, and a start-line
 * reversal).
 *
 * Run with `node tools/generate-data.mjs` from the lap-compare directory.
 * The output is deterministic: the same JSON bytes every run.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const outPath = join(here, '..', 'data', 'demo-session.json');

const DEG = Math.PI / 180;

function point(x, y) {
  return { x, y };
}

/**
 * Build the centre line from straight and circular-arc pieces. Each piece ends
 * at the start of the next, and the final line returns to the first point.
 */
function buildCentreLine() {
  const points = [];

  function push(x, y) {
    const previous = points[points.length - 1];
    if (previous && Math.hypot(previous.x - x, previous.y - y) < 1 - 6) return;
    points.push(point(x, y));
  }

  // Straight sampler.
  function line(from, to, step = 1) {
    const span = Math.hypot(to.x - from.x, to.y - from.y);
    const count = Math.max(1, Math.ceil(span / step));
    for (let i = 0; i < count; i += 1) {
      push(from.x + (to.x - from.x) * (i / count), from.y + (to.y - from.y) * (i / count));
    }
  }

  // Arc sampler: angles in degrees, clockwise when `ccw` is false.
  function arc(centre, radius, startDeg, endDeg, ccw, step = 1) {
    const span = Math.abs(endDeg - startDeg) * DEG * radius;
    const count = Math.max(1, Math.ceil(span / step));
    for (let i = 0; i < count; i += 1) {
      const ratio = i / count;
      const angle = (startDeg + (endDeg - startDeg) * ratio) * DEG;
      push(centre.x + radius * Math.cos(angle), centre.y + radius * Math.sin(angle));
    }
  }

  // 1. Start straight heading east.
  line(point(0, 0), point(240, 0));
  // 2. Hairpin: right 180 degrees, radius 12, exit 24 m south heading west.
  arc(point(240, -12), 12, 90, -90, false);
  // 3. Return straight, parallel to the outbound straight 24 m away.
  line(point(240, -24), point(120, -24));
  // 4. Left 90 degrees to head south.
  arc(point(120, -44), 20, 90, 180, true);
  // 5. South straight.
  line(point(100, -44), point(100, -120));
  // 6. Right 90 degrees to head west.
  arc(point(80, -120), 20, 0, -90, false);
  // 7. Bottom straight.
  line(point(80, -140), point(-60, -140));
  // 8. Right 90 degrees to head north.
  arc(point(-60, -120), 20, 270, 180, false);
  // 9. North straight.
  line(point(-80, -120), point(-80, -20));
  // 10. Right 90 degrees to head east.
  arc(point(-60, -20), 20, 180, 90, false);
  // 11. Closing straight back to the start. The closing point must be the
  // exact same object position as the first point to keep the loop closed.
  line(point(-60, 0), point(0, 0));
  points.push(point(0, 0));

  return points;
}

function buildPath(points) {
  // Deduplicate and measure, keeping a dense polyline for lookups.
  const dense = [];
  for (const p of points) {
    const previous = dense[dense.length - 1];
    if (previous && Math.hypot(previous.x - p.x, previous.y - p.y) < 1e-9) continue;
    dense.push(p);
  }
  const cumulative = [0];
  for (let i = 1; i <= dense.length; i += 1) {
    const a = dense[i - 1];
    const b = dense[i % dense.length];
    cumulative.push(cumulative[i - 1] + Math.hypot(b.x - a.x, b.y - a.y));
  }
  const total = cumulative[dense.length];
  return { dense, cumulative, total };
}

function samplePath(path, s) {
  const total = path.total;
  const target = ((s % total) + total) % total;
  let low = 0;
  let high = path.dense.length - 1;
  let index = 0;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (path.cumulative[mid] <= target) {
      index = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  const a = path.dense[index];
  const b = path.dense[(index + 1) % path.dense.length];
  const segment = path.cumulative[index + 1] - path.cumulative[index];
  const ratio = segment > 0 ? (target - path.cumulative[index]) / segment : 0;
  const x = a.x + (b.x - a.x) * ratio;
  const y = a.y + (b.y - a.y) * ratio;
  const tangentLength = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  return { x, y, tx: (b.x - a.x) / tangentLength, ty: (b.y - a.y) / tangentLength };
}

function gateAt(path, s) {
  const centre = samplePath(path, s);
  const nx = -centre.ty;
  const ny = centre.tx;
  // Half-width 5 m: wide enough for the recorded wiggle, narrow enough that the
  // line never reaches the parallel leg 24 m away.
  const half = 5;
  if (ny < 0) {
    return {
      from: point(centre.x + nx * half, centre.y + ny * half),
      to: point(centre.x - nx * half, centre.y - ny * half),
    };
  }
  return {
    from: point(centre.x - nx * half, centre.y - ny * half),
    to: point(centre.x + nx * half, centre.y + ny * half),
  };
}

function mulberry32(seed) {
  let state = seed >>> 0;
  return function random() {
    state += 0x6d2b79f5;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/** Piecewise speed profile in metres per second, keyed by progress. */
function speedAt(profile, p) {
  for (const [from, to, speed] of profile) {
    if (p >= from && p < to) return speed;
  }
  return profile[profile.length - 1][2];
}

const BASE_PROFILE = [
  [0, 180, 30],
  [180, 240, 20],
  [240, 280, 11],
  [280, 380, 25],
  [380, 425, 13],
  [425, 500, 22],
  [500, 532, 11],
  [532, 670, 26],
  [670, 702, 11],
  [702, 800, 22],
  [800, 834, 11],
  [834, 920, 27],
];

// The slow lap starts losing time in the second sector and keeps giving away
// time through the return straight and the south straight.
const SLOW_PROFILE = BASE_PROFILE.map(([from, to, speed]) => {
  if (from >= 150 && to <= 500) return [from, to, speed * 0.84];
  if (from >= 500 && to <= 720) return [from, to, speed * 0.92];
  return [from, to, speed];
});

/**
 * Integrate progress over time. `direction` may flip negative for a stretch
 * to model a reversal; the callback receives progress and time.
 */
function integrate({ profile, from, to, direction = () => 1, dt = 0.005 }) {
  const knots = [];
  let p = from;
  let t = 0;
  knots.push({ t, p });
  while ((direction(p) > 0 ? p < to : p > to) && t < 600) {
    const dir = direction(p);
    const speed = typeof profile === 'function' ? profile(p) : speedAt(profile, p);
    p += dir * speed * dt;
    t += dt;
    if (knots.length > 0) {
      const last = knots[knots.length - 1];
      if (t - last.t >= 0.01) knots.push({ t, p });
    }
  }
  knots.push({ t, p });
  return knots;
}

function progressAt(knots, time) {
  let low = 0;
  let high = knots.length - 1;
  while (low < high - 1) {
    const mid = (low + high) >> 1;
    if (knots[mid].t <= time) low = mid;
    else high = mid;
  }
  const a = knots[low];
  const b = knots[high];
  const ratio = b.t === a.t ? 0 : (time - a.t) / (b.t - a.t);
  return a.p + (b.p - a.p) * ratio;
}

function makeSamples({ knots, path, offsetAt, seed, interval = 0.1 }) {
  const random = mulberry32(seed);
  const samples = [];
  const end = knots[knots.length - 1].t;
  const startTime = 0;
  for (let t = startTime; t <= end + 1e-9; t += interval) {
    const p = progressAt(knots, t);
    const base = samplePath(path, p);
    const offset = offsetAt(p);
    const jitter = (random() - 0.5) * 0.35;
    const x = base.x - base.ty * (offset + jitter);
    const y = base.y + base.tx * (offset + jitter);
    samples.push({ t: Math.round(t * 1000), x: Math.round(x * 1000) / 1000, y: Math.round(y * 1000) / 1000 });
  }
  return samples;
}

/**
 * Lateral wiggle, in metres. Kept under 2 m so recordings stay clearly on the
 * 16 m wide driving line except for the deliberate pit excursion.
 */
function wiggle(seedBase) {
  return (p) => 0.9 * Math.sin(p / 37 + seedBase) + 0.5 * Math.sin(p / 11 + seedBase * 2);
}

function pitOffset(p) {
  const ramp = (value) => Math.max(0, Math.min(1, value));
  const enter = ramp((p - 150) / 30);
  const exit = ramp((300 - p) / 30);
  return 18 * Math.min(enter, exit);
}

function buildLaps(path) {
  const fast = integrate({ profile: BASE_PROFILE, from: -25, to: path.total + 18 });
  const slow = integrate({ profile: SLOW_PROFILE, from: -25, to: path.total + 18 });

  // Pit lap uses the fast pace but slows in the pit lane, which sits outside
  // the start straight for 140 m.
  const pitProfile = BASE_PROFILE.map(([from, to, speed]) => [
    from,
    to,
    from >= 140 && to <= 310 ? Math.min(speed, 12) : speed,
  ]);
  const pit = integrate({ profile: pitProfile, from: -25, to: path.total + 18 });

  // Start-line reversal: forward over the line, back behind it, then a full
  // lap. The direction is explicit per phase, because the same progress is
  // visited twice and a progress-only sign function would be ambiguous.
  const wobbleKnots = [{ t: 0, p: -30 }];
  let wobbleT = 0;
  const wobbleDt = 0.005;
  const drive = (target, speed, sign, profile) => {
    let progress = wobbleKnots[wobbleKnots.length - 1].p;
    while ((sign > 0 ? progress < target : progress > target)) {
      progress += sign * speed * wobbleDt;
      wobbleT += wobbleDt;
      if (wobbleT - wobbleKnots[wobbleKnots.length - 1].t >= 0.01) {
        wobbleKnots.push({ t: wobbleT, p: progress });
      }
    }
    wobbleKnots.push({ t: wobbleT, p: target });
  };
  drive(30, 15, 1);
  drive(-20, 10, -1);
  {
    let progress = -20;
    while (progress < path.total + 18) {
      const speed = speedAt(BASE_PROFILE, progress);
      progress += speed * wobbleDt;
      wobbleT += wobbleDt;
      if (wobbleT - wobbleKnots[wobbleKnots.length - 1].t >= 0.01) {
        wobbleKnots.push({ t: wobbleT, p: progress });
      }
    }
    wobbleKnots.push({ t: wobbleT, p: path.total + 18 });
  }

  return [
    {
      id: 'fast',
      label: '快圈（基准）',
      samples: makeSamples({ knots: fast, path, offsetAt: wiggle(0.4), seed: 11 }),
    },
    {
      id: 'slow',
      label: '慢圈（中段慢）',
      samples: makeSamples({ knots: slow, path, offsetAt: wiggle(1.1), seed: 23 }),
    },
    {
      id: 'pit',
      label: '误入维修区',
      samples: makeSamples({
        knots: pit,
        path,
        offsetAt: (progress) => wiggle(2.0)(progress) + pitOffset(progress),
        seed: 37,
      }),
    },
    {
      id: 'startwobble',
      label: '起终线倒车',
      samples: makeSamples({
        knots: wobbleKnots,
        path,
        offsetAt: wiggle(2.7),
        seed: 41,
      }),
    },
  ];
}

function roundPoint(p) {
  return { x: Math.round(p.x * 1000) / 1000, y: Math.round(p.y * 1000) / 1000 };
}

function buildSession() {
  const centreLine = buildCentreLine();
  const path = buildPath(centreLine);
  const sectorProgress = [90, 200, 330, 450, 600, 780];
  const sectorNames = [
    ['S1', '起跑直道'],
    ['S2', '直道末端'],
    ['S3', '回程直道'],
    ['S4', '南下直道'],
    ['S5', '底部回旋'],
    ['S6', '最后直线'],
  ];
  const sectors = sectorProgress.map((s, index) => {
    const gate = gateAt(path, s);
    return {
      id: sectorNames[index][0],
      label: sectorNames[index][1],
      from: roundPoint(gate.from),
      to: roundPoint(gate.to),
    };
  });
  const startFinish = gateAt(path, 0);
  const session = {
    track: {
      name: '回程夹道测试场',
      unit: 'm',
        note: '原创演示赛道：出站直道与回程直道相距 24 m，1 号弯为半径 12 m 的回头弯。赛道与采样记录均由 tools/generate-data.mjs 确定性生成，坐标单位为米。',
      centreLine: centreLine.map(roundPoint),
      startFinish: { from: roundPoint(startFinish.from), to: roundPoint(startFinish.to) },
      sectors,
    },
    laps: buildLaps(path),
  };
  return { session, path };
}

const { session, path } = buildSession();
await mkdir(dirname(outPath), { recursive: true });
await writeFile(outPath, `${JSON.stringify(session, null, 1)}\n`, 'utf8');

console.log(`wrote ${outPath}`);
console.log(`centre line: ${session.track.centreLine.length} points, ${path.total.toFixed(1)} m`);
for (const lap of session.laps) {
  console.log(`lap ${lap.id}: ${lap.samples.length} samples, ${(lap.samples[lap.samples.length - 1].t / 1000).toFixed(1)} s recorded`);
}
