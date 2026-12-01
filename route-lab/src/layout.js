// 共享路段的“车道分离”显示布局：
// 检测到的共享走廊按参与者分配横向车道偏移，仅在共行区间内把各路线
// 采样点沿走廊法向错开，区间边缘用 smoothstep 缓入缓出，保证分流/汇合连续。
// 只影响显示路径，不修改数据中的原始几何与受保护颜色。

import {
  add, scaleVec, sub, dot, normalize,
  polylineMetrics, pointAtLength, clamp,
} from './geometry.js';

export const LANE_GAP = 12; // 相邻车道中线间距（设计单位）
export const LANE_RAMP = 16; // 边缘缓变长度上限

function smoothstep(t) {
  const x = clamp(t, 0, 1);
  return x * x * (3 - 2 * x);
}

function runAxis(run) {
  return normalize(sub(run.end, run.start));
}

function runsCompatible(r1, r2) {
  const u1 = runAxis(r1);
  const u2 = runAxis(r2);
  if (Math.abs(dot(u1, u2)) < 0.99) return false;
  const ends1 = [r1.start, r1.end];
  const ends2 = [r2.start, r2.end];
  let near = false;
  for (const p of ends1) {
    for (const q of ends2) {
      if (Math.hypot(p[0] - q[0], p[1] - q[1]) <= 14) near = true;
    }
  }
  return near;
}

// 把成对 run 聚合成走廊（同一物理共享段上可能有 3+ 路线的多对 run）。
export function buildCorridors(runs, routes) {
  const routeIds = new Set(routes.map((r) => r.id));
  const clusters = [];
  for (const run of runs) {
    let cluster = clusters.find((c) => c.runs.some((r) => runsCompatible(run, r)));
    if (!cluster) {
      cluster = { runs: [] };
      clusters.push(cluster);
    }
    cluster.runs.push(run);
  }

  return clusters.map((cluster, idx) => {
    const allRuns = cluster.runs;
    // 以最长 run 的方向为走廊轴
    const longest = [...allRuns].sort((a, b) => b.length - a.length)[0];
    const u = runAxis(longest);
    const n = [-u[1], u[0]];
    const origin = [...longest.start];

    let minP = Infinity;
    let maxP = -Infinity;
    const ranges = {};
    const participants = new Set();

    for (const run of allRuns) {
      participants.add(run.aId);
      participants.add(run.bId);
      for (const p of [run.start, run.end]) {
        const proj = dot(sub(p, origin), u);
        minP = Math.min(minP, proj);
        maxP = Math.max(maxP, proj);
      }
      const mergeRange = (rid, range) => {
        if (!ranges[rid]) ranges[rid] = [...range];
        else ranges[rid] = [Math.min(ranges[rid][0], range[0]), Math.max(ranges[rid][1], range[1])];
      };
      mergeRange(run.aId, run.aRange);
      mergeRange(run.bId, run.bRange);
    }

    const ids = [...participants].filter((id) => routeIds.has(id)).sort();
    const laneOffset = {};
    const count = ids.length;
    ids.forEach((id, i) => {
      laneOffset[id] = (i - (count - 1) / 2) * LANE_GAP;
    });

    const start = add(origin, scaleVec(u, minP));
    const end = add(origin, scaleVec(u, maxP));
    return {
      id: `COR-${String(idx + 1).padStart(2, '0')}`,
      start,
      end,
      axis: u,
      normal: n,
      length: maxP - minP,
      routeIds: ids,
      ranges,
      laneOffset,
      laneGap: LANE_GAP,
    };
  });
}

// 计算单条路线在走廊车道化后的显示折线点
export function routeDisplayPoints(route, corridors, { sampleStep = 6 } = {}) {
  const metrics = polylineMetrics(route.points);
  const active = corridors.filter((c) => c.routeIds.includes(route.id));
  const arcs = new Set([0, metrics.total]);

  for (const c of active) {
    const range = c.ranges[route.id];
    if (!range) continue;
    const [s, e] = range;
    const ramp = Math.min(LANE_RAMP, Math.max(4, (e - s) / 6));
    for (const v of [s, e, s - ramp, e + ramp, 0, metrics.total]) {
      arcs.add(clamp(v, 0, metrics.total));
    }
  }
  for (const cum of metrics.cum) arcs.add(cum);
  for (let L = 0; L < metrics.total; L += sampleStep) arcs.add(L);

  const sortedArcs = [...arcs].filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  const points = [];

  for (const L of sortedArcs) {
    const base = pointAtLength(route.points, metrics, L);
    let dx = 0;
    let dy = 0;
    for (const c of active) {
      const range = c.ranges[route.id];
      if (!range) continue;
      const [s, e] = range;
      const ramp = Math.min(LANE_RAMP, Math.max(4, (e - s) / 6));
      let w;
      if (L < s) w = smoothstep((L - (s - ramp)) / ramp);
      else if (L > e) w = 1 - smoothstep((L - e) / ramp);
      else w = 1;
      const off = c.laneOffset[route.id] ?? 0;
      dx += c.normal[0] * off * w;
      dy += c.normal[1] * off * w;
    }
    points.push([base[0] + dx, base[1] + dy]);
  }
  return points;
}
