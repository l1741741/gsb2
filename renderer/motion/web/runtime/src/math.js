/**
 * 平面运动校样工具 —— 基础数学。
 *
 * 坐标约定（与 Canvas 2D 一致）：
 *  - 地面平面 x 向右、y 向下（单位：米）。
 *  - 朝向角 theta 为弧度，theta=0 指向 +x；theta 增大在屏幕上顺时针旋转。
 *  - 根节点局部脚偏移 (a, b)：a 沿朝向前方，b 沿局部 +y（屏幕侧向）。
 *    世界坐标 = root + Rot(theta) * (a, b)，其中
 *    Rot(theta) = [[cos, -sin], [sin, cos]]，与 Canvas ctx.rotate 相同。
 */

                       
            
            
 

                               

export const FOOT_IDS                    = ['L', 'R'];

export function vec(x = 0, y = 0)       {
  return { x, y };
}

export function add(a      , b      )       {
  return { x: a.x + b.x, y: a.y + b.y };
}

export function sub(a      , b      )       {
  return { x: a.x - b.x, y: a.y - b.y };
}

export function scale(a      , k        )       {
  return { x: a.x * k, y: a.y * k };
}

export function lerpVec(a      , b      , t        )       {
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

export function distance(a      , b      )         {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export function clamp(value        , lo        , hi        )         {
  return value < lo ? lo : value > hi ? hi : value;
}

export function lerp(a        , b        , t        )         {
  return a + (b - a) * t;
}

/** 正模：结果始终落在 [0, m)。 */
export function mod(n        , m        )         {
  return ((n % m) + m) % m;
}

/**
 * 把角度折回 [-PI, PI)。跨越 ±180 接缝时，179° 与 -179° 的差会被
 * 解释为 +2° 的短方向，而不是 -358° 的长方向。
 */
export function wrapRadians(angle        )         {
  const twoPi = Math.PI * 2;
  return mod(angle + Math.PI, twoPi) - Math.PI;
}

/** 角度（度）折回 [-180, 180)。 */
export function wrapDegrees(deg        )         {
  return mod(deg + 180, 360) - 180;
}

export function degreesToRadians(deg        )         {
  return (deg * Math.PI) / 180;
}

export function radiansToDegrees(rad        )         {
  return (rad * 180) / Math.PI;
}

/**
 * 把一串（可能跨 ±180 跳变的）角度展开为连续的无界角度序列。
 * 相邻采样之间一律取短方向增量。输入、输出单位一致（本工具内部用弧度）。
 */
export function unwrapSequence(values          )           {
  if (values.length === 0) return [];
  const out           = [values[0]];
  for (let i = 1; i < values.length; i += 1) {
    const delta = wrapRadians(values[i] - values[i - 1]);
    out.push(out[i - 1] + delta);
  }
  return out;
}

/** 与 Canvas rotate 一致的二维旋转。 */
export function rotateVec(v      , angle        )       {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return { x: v.x * c - v.y * s, y: v.x * s + v.y * c };
}

/** 世界坐标中的脚位置：根 + 朝向旋转 * 根局部偏移。 */
export function footWorld(root      , heading        , localOffset      )       {
  const rotated = rotateVec(localOffset, heading);
  return { x: root.x + rotated.x, y: root.y + rotated.y };
}

/** smoothstep 缓动：两端速度为 0，过渡更像动作交叉淡化。 */
export function smoothstep(t        )         {
  const x = clamp(t, 0, 1);
  return x * x * (3 - 2 * x);
}

                                                 

export function blendWeight(x        , curve            )         {
  const c = clamp(x, 0, 1);
  return curve === 'linear' ? c : smoothstep(c);
}

/** 把数值格式化为固定小数位，避免 -0.00 之类的显示噪音。 */
export function fmt(value        , digits = 3)         {
  const rounded = value.toFixed(digits);
  return rounded === `-0.${'0'.repeat(digits)}` ? (0).toFixed(digits) : rounded;
}
