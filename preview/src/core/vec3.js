// 纯向量 / 四元数数学库。所有三维向量统一为普通数组 [x, y, z]，
// 不依赖任何浏览器或第三方包，可同时被 Node 测试、CLI 与浏览器打包产物使用。

export const EPS = 1e-10;

export const V = {
  add(a, b) {
    return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
  },
  sub(a, b) {
    return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  },
  scale(a, s) {
    return [a[0] * s, a[1] * s, a[2] * s];
  },
  dot(a, b) {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  },
  cross(a, b) {
    return [
      a[1] * b[2] - a[2] * b[1],
      a[2] * b[0] - a[0] * b[2],
      a[0] * b[1] - a[1] * b[0],
    ];
  },
  len(a) {
    return Math.hypot(a[0], a[1], a[2]);
  },
  dist(a, b) {
    return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  },
  norm(a) {
    const l = Math.hypot(a[0], a[1], a[2]);
    if (l < 1e-12) return [0, 0, 0];
    return [a[0] / l, a[1] / l, a[2] / l];
  },
  lerp(a, b, t) {
    return [
      a[0] + (b[0] - a[0]) * t,
      a[1] + (b[1] - a[1]) * t,
      a[2] + (b[2] - a[2]) * t,
    ];
  },
  clone(a) {
    return [a[0], a[1], a[2]];
  },
  approx(a, b, eps = 1e-6) {
    return V.dist(a, b) <= eps;
  },
};

export function clamp(x, lo, hi) {
  return Math.min(hi, Math.max(lo, x));
}

export function smoothstep(t) {
  const x = clamp(t, 0, 1);
  return x * x * (3 - 2 * x);
}

// 单位向量球面插值（最短弧），用于桥接重合区段两侧的视线方向。
export function slerpVec(a, b, t) {
  const ua = V.norm(a);
  const ub = V.norm(b);
  const cos = clamp(V.dot(ua, ub), -1, 1);
  if (cos > 0.9995) return V.norm(V.lerp(ua, ub, t));
  const theta = Math.acos(cos);
  const sinTheta = Math.sin(theta);
  const s0 = Math.sin((1 - t) * theta) / sinTheta;
  const s1 = Math.sin(t * theta) / sinTheta;
  return V.norm([
    ua[0] * s0 + ub[0] * s1,
    ua[1] * s0 + ub[1] * s1,
    ua[2] * s0 + ub[2] * s1,
  ]);
}

// 绕单位轴 k 旋转向量 v（Rodrigues）。
export function rotateRodrigues(v, k, angle) {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const kDotV = V.dot(k, v);
  const cross = V.cross(k, v);
  return [
    v[0] * c + cross[0] * s + k[0] * kDotV * (1 - c),
    v[1] * c + cross[1] * s + k[1] * kDotV * (1 - c),
    v[2] * c + cross[2] * s + k[2] * kDotV * (1 - c),
  ];
}

// 相机基：f = 视线方向（世界系，相机看向的方向），r = 相机右，u = 相机上。
// 相机局部坐标约定：+X 右、+Y 上、-Z 前（与 Three.js / OpenGL 一致）。
// 因此局部→世界旋转矩阵的三个列分别是 r, u, -f。
export function frameFromForward(f, upHint) {
  let r = V.cross(f, upHint);
  if (V.len(r) < 1e-8) {
    // 参考上方向与视线几乎平行：换一个最不平行的备用轴，避免零向量。
    const candidates = [
      [0, 0, 1],
      [1, 0, 0],
      [0, 1, 0],
    ];
    let best = candidates[0];
    let bestDot = Infinity;
    for (const axis of candidates) {
      const d = Math.abs(V.dot(f, axis));
      if (d < bestDot) {
        bestDot = d;
        best = axis;
      }
    }
    r = V.cross(f, best);
  }
  r = V.norm(r);
  const u = V.cross(r, f); // 已正交且单位
  return { f: V.norm(f), r, u: V.norm(u) };
}

// 由相机基构造四元数 [x, y, z, w]（局部→世界）。
export function basisToQuat({ r, u, f }) {
  const m00 = r[0], m01 = u[0], m02 = -f[0];
  const m10 = r[1], m11 = u[1], m12 = -f[1];
  const m20 = r[2], m21 = u[2], m22 = -f[2];
  const trace = m00 + m11 + m22;
  let x, y, z, w;
  if (trace > 0) {
    const s = Math.sqrt(trace + 1) * 2;
    w = 0.25 * s;
    x = (m21 - m12) / s;
    y = (m02 - m20) / s;
    z = (m10 - m01) / s;
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
    w = (m21 - m12) / s;
    x = 0.25 * s;
    y = (m01 + m10) / s;
    z = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
    w = (m02 - m20) / s;
    x = (m01 + m10) / s;
    y = 0.25 * s;
    z = (m12 + m21) / s;
  } else {
    const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
    w = (m10 - m01) / s;
    x = (m02 + m20) / s;
    y = (m12 + m21) / s;
    z = 0.25 * s;
  }
  const q = [x, y, z, w];
  const l = Math.hypot(x, y, z, w) || 1;
  return [x / l, y / l, z / l, w / l];
}

export function quatSlerp(a, b, t) {
  let qb = b;
  let cos = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  if (cos < 0) {
    qb = [-b[0], -b[1], -b[2], -b[3]];
    cos = -cos;
  }
  if (cos > 0.9995) {
    return V.norm4([
      a[0] + (qb[0] - a[0]) * t,
      a[1] + (qb[1] - a[1]) * t,
      a[2] + (qb[2] - a[2]) * t,
      a[3] + (qb[3] - a[3]) * t,
    ]);
  }
  const theta = Math.acos(clamp(cos, -1, 1));
  const sinTheta = Math.sin(theta);
  const s0 = Math.sin((1 - t) * theta) / sinTheta;
  const s1 = Math.sin(t * theta) / sinTheta;
  return [
    a[0] * s0 + qb[0] * s1,
    a[1] * s0 + qb[1] * s1,
    a[2] * s0 + qb[2] * s1,
    a[3] * s0 + qb[3] * s1,
  ];
}

function norm4(q) {
  const l = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  return [q[0] / l, q[1] / l, q[2] / l, q[3] / l];
}

export function quatAngleDeg(a, b) {
  const dot = Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]);
  return (2 * Math.acos(clamp(dot, -1, 1)) * 180) / Math.PI;
}

// 四元数 → Three.js 风格 YXZ 欧拉角（度）。
// 约定与相机一致：rotation.y = yaw（绕世界 Y），rotation.x = pitch（绕右轴，正为抬头），
// rotation.z = roll；相机局部 -Z 为视线方向。
export function quatToEulerYXZDeg(q) {
  const [x, y, z, w] = q;
  const yaw = Math.asin(clamp(2 * (w * y - z * x), -1, 1));
  const pitch = Math.atan2(2 * (w * x + y * z), 1 - 2 * (x * x + y * y));
  const roll = Math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z));
  const rad2deg = 180 / Math.PI;
  return {
    yawDeg: +(yaw * rad2deg).toFixed(3),
    pitchDeg: +(pitch * rad2deg).toFixed(3),
    rollDeg: +(roll * rad2deg).toFixed(3),
  };
}

// 直接由相机基 {f,r,u} 计算直观欧拉角（度）：
// pitch = 视线仰角（正为抬头）；yaw = 航向（0 看向 -Z，正转向 -X，与 Three YXZ 一致）；
// roll = 相对“世界上方向水平参考”绕视线的滚转角。视线平行于 up 时 roll 无定义，
// 调用方应结合 reliability 标记；权威朝向始终以 quaternion / 基向量为准。
export function basisToEulerDeg(frame, worldUp = [0, 1, 0]) {
  const f = V.norm(frame.f);
  const pitch = Math.asin(clamp(f[1], -1, 1));
  const yaw = Math.atan2(-f[0], -f[2]);
  let uRef = V.sub(worldUp, V.scale(f, V.dot(worldUp, f)));
  if (V.len(uRef) < 1e-6) {
    const alt = Math.abs(f[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
    uRef = V.sub(alt, V.scale(f, V.dot(alt, f)));
  }
  uRef = V.norm(uRef);
  const rRef = V.norm(V.cross(f, uRef));
  const roll = Math.atan2(V.dot(V.cross(rRef, frame.r), f), V.dot(rRef, frame.r));
  const rad2deg = 180 / Math.PI;
  const r3 = (v) => +v.toFixed(3);
  return { yawDeg: r3(yaw * rad2deg), pitchDeg: r3(pitch * rad2deg), rollDeg: r3(roll * rad2deg) };
}

export function roundVec(v, digits = 6) {
  const p = 10 ** digits;
  return [
    Math.round(v[0] * p) / p,
    Math.round(v[1] * p) / p,
    Math.round(v[2] * p) / p,
  ];
}
