/**
 * 自带样张生成器（构建期脚本，零依赖）。
 *
 * 生成 motion/samples/ 下三个文本动作片段：
 *   run_straight.clip.txt  直跑：跨循环的左脚着地 + 双脚腾空
 *   turn_seam.clip.txt     转弯：朝向 179° -> -179° 跨 ±180 短方向过渡，
 *                          目标 R 脚落点与源切换锚点构成双脚约束冲突
 *   turn_right.clip.txt    缓右转：无接缝对照目标
 *
 * 生成思路：先确定根轨迹与连续无界朝向，再为每只脚构造“接触期世界点固定”
 * 的根局部偏移（文本格式存的是相对根的脚位置），摆动期用平滑弧线连接。
 * 运行：node motion/scripts/generate-samples.mjs
 */

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, '..', 'samples');
mkdirSync(outDir, { recursive: true });

const D2R = Math.PI / 180;
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const lerp = (a, b, t) => a + (b - a) * t;
const smooth = (t) => {
  const x = clamp(t, 0, 1);
  return x * x * (3 - 2 * x);
};
/** 角度折回 [-180,180)，用于写入原始朝向列。 */
const wrapDeg = (d) => ((d + 180) % 360 + 360) % 360 - 180;
/** Canvas 约定旋转（y 向下）。 */
function rot(x, y, angleRad) {
  const c = Math.cos(angleRad);
  const s = Math.sin(angleRad);
  return { x: x * c - y * s, y: x * s + y * c };
}
function fmt(n, digits = 3) {
  const s = n.toFixed(digits);
  return s === `-${(0).toFixed(digits)}` ? (0).toFixed(digits) : s;
}

/** 按无界朝向序列与恒定速度积分根轨迹（段内朝向线性，中点细积分）。 */
function integrateRoot(times, headUDeg, speed) {
  const roots = [{ x: 0, y: 0 }];
  for (let i = 0; i < times.length - 1; i += 1) {
    const dt = times[i + 1] - times[i];
    const h0 = headUDeg[i] * D2R;
    const h1 = headUDeg[i + 1] * D2R;
    const steps = 240;
    let x = roots[i].x;
    let y = roots[i].y;
    for (let s = 0; s < steps; s += 1) {
      const q = (s + 0.5) / steps;
      const h = h0 + (h1 - h0) * q;
      x += (speed * Math.cos(h) * dt) / steps;
      y += (speed * Math.sin(h) * dt) / steps;
    }
    roots.push({ x, y });
  }
  return roots;
}

/** 由固定世界接触点 P 反推某采样行的根局部脚偏移。 */
function stanceLocal(P, root, headUDegAtRow) {
  return rot(P.x - root.x, P.y - root.y, -headUDegAtRow * D2R);
}

/**
 * 构造跨周期接缝的摆动段局部轨迹。
 * 接触 [a,b]（网格对齐、位于 [0,T] 内），to 为 b 行的蹬地局部，
 * hs 为 a 行的落地局部；摆动沿 b -> T/0 -> a+T 的补段平滑连接。
 * 返回 t -> 局部偏移 的 Map（覆盖所有非接触内部行 + 边界行）。
 */
function swingWrap(times, T, a, b, hs, to, bulge) {
  const map = new Map();
  const span = a + T - b;
  for (const t of times) {
    let q;
    if (t <= a + 1e-9) q = (t + T - b) / span;
    else if (t >= b - 1e-9) q = (t - b) / span;
    else continue;
    q = clamp(q, 0, 1);
    const e = smooth(q);
    const arc = bulge * Math.sin(Math.PI * q);
    map.set(Number(t.toFixed(6)), {
      x: lerp(to.x, hs.x, e),
      y: lerp(to.y, hs.y, e) + arc,
    });
  }
  return map;
}

/** 简单的周期等间隔时间网格。 */
function grid(T, dt) {
  const n = Math.round(T / dt);
  return Array.from({ length: n + 1 }, (_, i) => Number((i * dt).toFixed(6)));
}

function writeClip(filename, header, name, cycle, times, roots, headUDeg, feet, contacts) {
  const out = [
    ...header.split('\n').map((l) => `# ${l}`),
    `name = ${name}`,
    `cycle = ${fmt(cycle, 3)}`,
    '',
    '# 列顺序: t(秒)  root_x  root_y  heading_deg(原始,可跨±180)  footL_x footL_y  footR_x footR_y',
    '# 脚偏移为相对根节点的根局部坐标 (前向, 侧向)，单位米；世界坐标由 根+Rot(朝向)*偏移 得到。',
    'samples',
  ];
  for (let i = 0; i < times.length; i += 1) {
    const hRaw = wrapDeg(headUDeg[i]);
    out.push(
      [
        fmt(times[i], 2),
        fmt(roots[i].x),
        fmt(roots[i].y),
        fmt(hRaw, 2),
        fmt(feet.L[i].x),
        fmt(feet.L[i].y),
        fmt(feet.R[i].x),
        fmt(feet.R[i].y),
      ].join('  '),
    );
  }
  out.push('end', '');
  for (const c of contacts) out.push(`contact ${c.foot} ${fmt(c.a, 2)} ${fmt(c.b, 2)}`);
  writeFileSync(join(outDir, filename), `${out.join('\n')}\n`, 'utf8');
  console.log(`wrote ${filename} (${times.length} rows, ${contacts.length} contacts)`);
}

/* ------------------------------------------------------------------ */
/* 1) 直跑源片段：T=1.0s, dt=0.05s；左脚 [0.80,1.25] 跨循环边界        */
/* ------------------------------------------------------------------ */
{
  const T = 1.0;
  const times = grid(T, 0.05);
  const headU = times.map(() => 0);
  const roots = times.map((t) => ({ x: 1.2 * t, y: 0 }));
  const L = [];
  const R = [];

  // 左脚跨环接触的固定世界点（接触实例 [0.80,1.25]）。
  const PL = { x: 1.23, y: -0.1 };
  const lfLTo = { x: -0.27, y: -0.1 }; // t=0.25 蹬地（由 PL - 根(1.25) 得）
  const lfLHs = { x: 0.27, y: -0.1 }; // t=0.80 落地（由 PL - 根(0.8) 得）
  for (const t of times) {
    if (t <= 0.25 + 1e-9) {
      // 接触后半段：引擎在 k=1 周期以 u=1+t 求值，根累积 D=(1.2,0)
      L.push({ x: 0.03 - 1.2 * t, y: -0.1 });
    } else if (t >= 0.8 - 1e-9) {
      L.push({ x: 1.23 - 1.2 * t, y: -0.1 });
    } else {
      // 摆动段 [0.25, 0.80]
      const q = clamp((t - 0.25) / 0.55, 0, 1);
      const e = smooth(q);
      L.push({ x: lerp(lfLTo.x, lfLHs.x, e), y: lerp(lfLTo.y, lfLHs.y, e) + 0.07 * Math.sin(Math.PI * q) });
    }
  }

  // 右脚接触 [0.30, 0.70]，固定世界点 PR。
  const PR = { x: 0.62, y: 0.1 };
  const rMap = new Map(times.map((t, i) => [Number(t.toFixed(6)), roots[i]]));
  const rStanceR = new Map();
  for (const t of times) {
    if (t >= 0.3 - 1e-9 && t <= 0.7 + 1e-9) {
      rStanceR.set(Number(t.toFixed(6)), stanceLocal(PR, rMap.get(Number(t.toFixed(6))), 0));
    }
  }
  const hsR = rStanceR.get(0.3);
  const toR = rStanceR.get(0.7);
  const swingR = swingWrap(times, T, 0.3, 0.7, hsR, toR, -0.07);
  for (const t of times) {
    const key = Number(t.toFixed(6));
    if (rStanceR.has(key)) R.push(rStanceR.get(key));
    else R.push(swingR.get(key));
  }

  writeClip(
    'run_straight.clip.txt',
    [
      '直跑动作样张（源片段）',
      '周期 1.00s，采样间隔 0.05s；根沿 +x 以 1.20 m/s 匀速前进，每周期位移 (1.20, 0)。',
      '左脚着地区间 0.80 -> 1.25 跨越 cycle=1.00 的循环边界（跨环单脚着地）；',
      '右脚着地 0.30 -> 0.70；相位 [0.25,0.30] 与 [0.70,0.80] 为双脚同时离地的腾空段。',
    ].join('\n'),
    'run_straight',
    T,
    times,
    roots,
    headU,
    { L, R },
    [
      { foot: 'L', a: 0.8, b: 1.25 },
      { foot: 'R', a: 0.3, b: 0.7 },
    ],
  );
}

/* ------------------------------------------------------------------ */
/* 2) 转弯跨接缝样张（默认目标）：T=0.8s, dt=0.08s                      */
/*    朝向无界序列 179 -> 181(=原始-179) -> ... -> 305(=原始-55)       */
/* ------------------------------------------------------------------ */
{
  const T = 0.8;
  const times = grid(T, 0.08);
  const headU = [179, 181, 190, 202, 215, 230, 245, 260, 275, 290, 305];
  const roots = integrateRoot(times, headU, 1.0);
  const rootAt = (t) => roots[times.findIndex((x) => Math.abs(x - t) < 1e-9)];

  // 目标 R 脚落点（冲突设计点）：故意放在与源切换锚点相距较远的位置，
  // 使“源锚点固定 + 目标落点固定”两个约束无法同时被混合姿态满足。
  const PB_R = { x: -0.42, y: 0.06 };
  const stanceR = new Map();
  for (const t of times) {
    if (t >= 0.24 - 1e-9 && t <= 0.56 + 1e-9) {
      stanceR.set(Number(t.toFixed(6)), stanceLocal(PB_R, rootAt(t), headU[times.indexOf(t)]));
    }
  }
  const hsR = stanceR.get(0.24);
  const toR = stanceR.get(0.56);
  const swingR = swingWrap(times, T, 0.24, 0.56, hsR, toR, 0.05);
  const R = times.map((t) => {
    const key = Number(t.toFixed(6));
    return stanceR.get(key) ?? swingR.get(key);
  });

  // 目标 L 脚接触 [0.48,0.72]：由“接触中段合理局部偏移”反推固定世界点。
  const rootMidL = rootAt(0.56);
  const hMidL = headU[times.indexOf(0.56)];
  const desiredLocalL = { x: -0.04, y: -0.12 };
  const PB_L = {
    x: rootMidL.x + rot(desiredLocalL.x, desiredLocalL.y, hMidL * D2R).x,
    y: rootMidL.y + rot(desiredLocalL.x, desiredLocalL.y, hMidL * D2R).y,
  };
  const stanceL = new Map();
  for (const t of times) {
    if (t >= 0.48 - 1e-9 && t <= 0.72 + 1e-9) {
      stanceL.set(Number(t.toFixed(6)), stanceLocal(PB_L, rootAt(t), headU[times.indexOf(t)]));
    }
  }
  const hsL = stanceL.get(0.48);
  const toL = stanceL.get(0.72);
  const swingL = swingWrap(times, T, 0.48, 0.72, hsL, toL, -0.05);
  const L = times.map((t) => {
    const key = Number(t.toFixed(6));
    return stanceL.get(key) ?? swingL.get(key);
  });

  writeClip(
    'turn_seam.clip.txt',
    [
      '转弯动作样张（默认目标）',
      '周期 0.80s，采样间隔 0.08s（与源片段不同）；根以 1.00 m/s 沿连续转向的弧线前进。',
      '朝向原始列包含 179.0 与 -179.0：解析器按短方向展开为 179 -> 181，连续跨过 ±180 接缝（整周期漂移 +126°）。',
      'R 脚着地区间 0.24 -> 0.56，其落点与直跑源在相位 0.9 的左脚锚点构成无法同时满足的双着地约束。',
      'L 脚着地区间 0.48 -> 0.72；[0,0.24] 与 [0.72,0.80] 为腾空段。',
    ].join('\n'),
    'turn_seam',
    T,
    times,
    roots,
    headU,
    { L, R },
    [
      { foot: 'R', a: 0.24, b: 0.56 },
      { foot: 'L', a: 0.48, b: 0.72 },
    ],
  );
}

/* ------------------------------------------------------------------ */
/* 3) 缓右转对照目标：T=0.9s, dt=0.10s；朝向 0 -> -95，无接缝            */
/* ------------------------------------------------------------------ */
{
  const T = 0.9;
  const times = grid(T, 0.1);
  const headU = [0, -12, -25, -38, -50, -61, -71, -80, -88, -95];
  const roots = integrateRoot(times, headU, 1.05);
  const rootAt = (t) => roots[times.findIndex((x) => Math.abs(x - t) < 1e-9)];

  // R 接触 [0.10,0.50]
  const rootMidR = rootAt(0.3);
  const hMidR = headU[times.indexOf(0.3)];
  const PB_R = {
    x: rootMidR.x + rot(0.02, 0.12, hMidR * D2R).x,
    y: rootMidR.y + rot(0.02, 0.12, hMidR * D2R).y,
  };
  const stanceR = new Map();
  for (const t of times) {
    if (t >= 0.1 - 1e-9 && t <= 0.5 + 1e-9) {
      stanceR.set(Number(t.toFixed(6)), stanceLocal(PB_R, rootAt(t), headU[times.indexOf(t)]));
    }
  }
  const swingR = swingWrap(times, T, 0.1, 0.5, stanceR.get(0.1), stanceR.get(0.5), -0.06);
  const R = times.map((t) => stanceR.get(Number(t.toFixed(6))) ?? swingR.get(Number(t.toFixed(6))));

  // L 接触 [0.50,0.80]
  const rootMidL = rootAt(0.6);
  const hMidL = headU[times.indexOf(0.6)];
  const PB_L = {
    x: rootMidL.x + rot(-0.02, -0.12, hMidL * D2R).x,
    y: rootMidL.y + rot(-0.02, -0.12, hMidL * D2R).y,
  };
  const stanceL = new Map();
  for (const t of times) {
    if (t >= 0.5 - 1e-9 && t <= 0.8 + 1e-9) {
      stanceL.set(Number(t.toFixed(6)), stanceLocal(PB_L, rootAt(t), headU[times.indexOf(t)]));
    }
  }
  const swingL = swingWrap(times, T, 0.5, 0.8, stanceL.get(0.5), stanceL.get(0.8), 0.06);
  const L = times.map((t) => stanceL.get(Number(t.toFixed(6))) ?? swingL.get(Number(t.toFixed(6))));

  writeClip(
    'turn_right.clip.txt',
    [
      '缓右转动作样张（对照目标）',
      '周期 0.90s，采样间隔 0.10s；朝向从 0° 连续转到 -95°，不跨 ±180 接缝。',
      'R 脚着地 0.10 -> 0.50，L 脚着地 0.50 -> 0.80；用于切换目标动作与观察无冲突过渡。',
    ].join('\n'),
    'turn_right',
    T,
    times,
    roots,
    headU,
    { L, R },
    [
      { foot: 'R', a: 0.1, b: 0.5 },
      { foot: 'L', a: 0.5, b: 0.8 },
    ],
  );
}

console.log('samples generated in', outDir);
