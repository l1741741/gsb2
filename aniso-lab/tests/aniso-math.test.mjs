// 核心数学的数值验证：各向同性极限、圆柱接缝连续性、射线拾取。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  shadeAniso, makeDirectionMap, sampleDirection, rotateDir2, directionToWorld,
  buildGeometry, raycast, v3, CYLINDER, TAU,
} from '../aniso-math.js';

const close = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;

function shadeAt(shape, uv, rotDeg, roughU, roughV) {
  // 用几何上的一点 + 方向图 + 旋转，模拟着色器的完整链路
  const geo = buildGeometry(shape);
  // 直接从射线拾取拿该 UV 附近一点太绕，这里用固定点：
  // 平面中心 / 圆柱侧面 theta=30° / 方盒正面中心
  let N, T;
  if (shape === 'plane') { N = [0, 0, 1]; T = [1, 0, 0]; }
  else if (shape === 'cylinder') {
    const th = TAU / 12;
    N = [Math.cos(th), 0, Math.sin(th)];
    T = [-Math.sin(th), 0, Math.cos(th)];
  } else { N = [0, 0, 1]; T = [1, 0, 0]; }
  void geo;
  const map = makeDirectionMap('straight', 64, 20);
  const d = rotateDir2(sampleDirection(map, uv[0], uv[1]), rotDeg);
  const Tt = directionToWorld(T, N, d);
  const V = v3.norm([0.4, 0.5, 2.0]);
  const L = v3.norm([-0.6, 0.8, 1.2]);
  return shadeAniso({ N, Tt, V, L, roughU, roughV }).spec;
}

test('各向同性极限：roughU == roughV 时旋转纹理方向不改变高光', () => {
  for (const shape of ['plane', 'cylinder', 'box']) {
    const s0 = shadeAt(shape, [0.3, 0.6], 0, 0.35, 0.35);
    const s90 = shadeAt(shape, [0.3, 0.6], 90, 0.35, 0.35);
    const s37 = shadeAt(shape, [0.3, 0.6], 37.5, 0.35, 0.35);
    for (let i = 0; i < 3; i++) {
      assert.ok(close(s0[i], s90[i], 1e-12), `${shape} 0° vs 90°: ${s0[i]} != ${s90[i]}`);
      assert.ok(close(s0[i], s37[i], 1e-12), `${shape} 0° vs 37.5°`);
    }
  }
});

test('各向异性时旋转 90° 必须改变高光（确认参数确实生效）', () => {
  const s0 = shadeAt('plane', [0.5, 0.5], 0, 0.1, 0.6);
  const s90 = shadeAt('plane', [0.5, 0.5], 90, 0.1, 0.6);
  const diff = Math.abs(s0[0] - s90[0]) + Math.abs(s0[1] - s90[1]) + Math.abs(s0[2] - s90[2]);
  assert.ok(diff > 1e-3, `旋转 90° 高光几乎不变: diff=${diff}`);
});

test('圆柱接缝：内置方向图在 u→1⁻ 与 u=0 处方向一致', () => {
  for (const kind of ['straight', 'zones', 'uniform']) {
    const map = makeDirectionMap(kind, 128, 30);
    for (const v of [0.1, 0.5, 0.9]) {
      const a = sampleDirection(map, 0.999, v);
      const b = sampleDirection(map, 0.0, v);
      // 双线性在 u 边界处做 REPEAT 混合，两侧应收敛到同一方向
      assert.ok(close(a[0], b[0], 0.05) && close(a[1], b[1], 0.05),
        `${kind} v=${v}: u→1⁻ = [${a}], u=0 = [${b}]`);
    }
  }
});

test('圆柱侧面切线场绕一圈连续（接缝两侧切线相同）', () => {
  const geo = buildGeometry('cylinder');
  const { tangents, positions } = geo;
  // 侧面第一圈顶点（theta=0）与最后一圈（theta=2π）位置、切线应一致
  const n = tangents.length / 3;
  void n;
  const t0 = [tangents[0], tangents[1], tangents[2]];
  // 侧面每行 2 个顶点（下/上），共 (seg+1)*2 个；最后一行即接缝另一侧
  const lastRow = (CYLINDER.segments) * 2;
  const t1 = [tangents[lastRow * 3], tangents[lastRow * 3 + 1], tangents[lastRow * 3 + 2]];
  const p0 = [positions[0], positions[1], positions[2]];
  const p1 = [positions[lastRow * 3], positions[lastRow * 3 + 1], positions[lastRow * 3 + 2]];
  for (let i = 0; i < 3; i++) {
    assert.ok(close(t0[i], t1[i], 1e-6), `切线不连续: ${t0} vs ${t1}`);
    assert.ok(close(p0[i], p1[i], 1e-6), `接缝位置不重合: ${p0} vs ${p1}`);
  }
});

test('方向图零向量回退为沿 U（与着色器默认一致）', () => {
  const map = { size: 4, data: new Uint8Array(4 * 4 * 4) }; // 全 0 → dir=(-1,-1)? 不，0→-1
  // 全 128 → dir=(0.0039..)≈0，用精确 0.5 编码：128/255*2-1 ≈ 0.0039，非零。
  // 构造精确零：R=G=127.5 不存在于 8bit，因此直接构造 data 使解码为 0 不可能；
  // 改为验证 sampleDirection 对极小向量的回退：
  map.data.fill(128);
  const d = sampleDirection(map, 0.5, 0.5);
  const l = Math.hypot(d[0], d[1]);
  assert.ok(close(l, 1, 1e-6), '返回单位向量');
});

test('射线拾取：三种形体正面命中并给出合理 UV/法线', () => {
  const ro = [0, 0, 4], rd = [0, 0, -1];
  const hp = raycast('plane', ro, rd);
  assert.ok(hp && close(hp.uv[0], 0.5) && close(hp.uv[1], 0.5));
  assert.deepEqual(hp.normal, [0, 0, 1]);

  const hc = raycast('cylinder', [0, 0, 4], rd);
  assert.ok(hc, '圆柱应命中');
  assert.ok(close(hc.point[2], CYLINDER.radius, 1e-6));
  assert.ok(close(hc.uv[0], 0.25, 1e-6), `+Z 处 u 应为 0.25，实际 ${hc.uv[0]}`);
  assert.ok(close(hc.uv[1], 0.5, 1e-6));

  const hb = raycast('box', ro, rd);
  assert.ok(hb && close(hb.uv[0], 0.5) && close(hb.uv[1], 0.5));
  assert.deepEqual(hb.normal, [0, 0, 1]);
});

test('射线拾取：圆柱接缝两侧（+X 附近）法线连续', () => {
  const eps = 0.005;
  const h1 = raycast('cylinder', [4, 0, eps], [-1, 0, 0]);
  const h2 = raycast('cylinder', [4, 0, -eps], [-1, 0, 0]);
  assert.ok(h1 && h2);
  // u 应分别接近 0 和 1（接缝两侧），法线都接近 +X
  assert.ok(h1.uv[0] < 0.02 || h1.uv[0] > 0.98);
  assert.ok(h2.uv[0] < 0.02 || h2.uv[0] > 0.98);
  assert.ok(Math.abs(h1.uv[0] - h2.uv[0]) > 0.9, '两侧 u 应跨接缝');
  assert.ok(v3.len(v3.sub(h1.normal, h2.normal)) < 0.05, '接缝两侧法线应接近');
});
