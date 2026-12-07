// render-check.mjs — 无浏览器校样：用与着色器相同的数学（aniso-math.js）CPU 光栅化，
// 输出对照 PNG，并做两项自动断言：
//   1. 各向同性极限：roughU == roughV 时，旋转 0° 与 90° 的整图像素必须完全一致；
//   2. 各向异性时，旋转 90° 必须显著改变画面。
// 用法：node tools/render-check.mjs [输出目录]
import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  shadeAniso, makeDirectionMap, sampleDirection, rotateDir2, directionToWorld,
  raycast, orbitEye, pixelRay, v3, CYLINDER,
} from '../aniso-math.js';

// ---------- 最小 PNG 编码 ----------
const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => ~buf.reduce((c, b) => crcTable[(c ^ b) & 0xff] ^ (c >>> 8), -1) >>> 0;
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function encodePNG(w, h, rgb) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8bit RGB
  const raw = Buffer.alloc(h * (1 + w * 3));
  for (let y = 0; y < h; y++) {
    raw[y * (1 + w * 3)] = 0;
    rgb.copy(raw, y * (1 + w * 3) + 1, y * w * 3, (y + 1) * w * 3);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------- 光栅化（与 main.js 的着色器参数一致） ----------
const W = 480, H = 480, FOV = 40;
const ALBEDO = [0.72, 0.73, 0.76];

function renderScene({ shape, rot, roughU, roughV, mapKind, mapAngle = 0, camAz = 0, camEl = 12, camDist = 3, lightAz = 40, lightEl = 55, specScale = 1.5 }) {
  const map = makeDirectionMap(mapKind, 256, mapAngle);
  const eye = orbitEye(camAz, camEl, camDist);
  const L = orbitEye(lightAz, lightEl, 1);
  const img = Buffer.alloc(W * H * 3);
  for (let py = 0; py < H; py++) {
    for (let px = 0; px < W; px++) {
      const ndcX = ((px + 0.5) / W) * 2 - 1;
      const ndcY = 1 - ((py + 0.5) / H) * 2;
      const rd = pixelRay(eye, [0, 0, 0], [0, 1, 0], FOV, W / H, ndcX, ndcY);
      const hit = raycast(shape, eye, rd);
      const o = (py * W + px) * 3;
      if (!hit) {
        img[o] = 18; img[o + 1] = 23; img[o + 2] = 28;
        continue;
      }
      const d = rotateDir2(sampleDirection(map, hit.uv[0], hit.uv[1]), rot);
      const Tt = directionToWorld(hit.tangent, hit.normal, d);
      const V = v3.norm(v3.sub(eye, hit.point));
      const { total } = shadeAniso({ N: hit.normal, Tt, V, L, roughU, roughV, albedo: ALBEDO, specScale });
      // 与着色器相同的色调映射 + gamma
      let [r, g, b] = total.map((c) => Math.pow(c / (c + 0.9), 1 / 2.2));
      // 圆柱：标出接缝（u≈0/1）
      if (shape === 'cylinder' && (hit.uv[0] < 0.004 || hit.uv[0] > 0.996)) { r = 1; g = 1; b = 1; }
      img[o] = Math.round(Math.min(r, 1) * 255);
      img[o + 1] = Math.round(Math.min(g, 1) * 255);
      img[o + 2] = Math.round(Math.min(b, 1) * 255);
    }
  }
  return img;
}

function maxDiff(a, b) {
  let m = 0;
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i]));
  return m;
}

const outDir = join(process.cwd(), process.argv[2] || 'checks');
mkdirSync(outDir, { recursive: true });
const save = (name, img) => {
  writeFileSync(join(outDir, name), encodePNG(W, H, img));
  console.log(`写出 ${join(outDir, name)}`);
};

const jobs = [];
// 直纹 0°（沿 U），旋转 0° vs 90°，三种形体
for (const shape of ['plane', 'cylinder', 'box']) {
  for (const rot of [0, 90]) {
    jobs.push([`${shape}-straight-rot${rot}.png`, renderScene({ shape, rot, roughU: 0.15, roughV: 0.55, mapKind: 'straight', mapAngle: 0 })]);
  }
}
// 方向分区（圆柱，核对接缝两侧）
jobs.push(['cylinder-zones-rot0.png', renderScene({ shape: 'cylinder', rot: 0, roughU: 0.15, roughV: 0.55, mapKind: 'zones' })]);
// 均匀极限
const isoA = renderScene({ shape: 'plane', rot: 0, roughU: 0.3, roughV: 0.3, mapKind: 'uniform' });
const isoB = renderScene({ shape: 'plane', rot: 90, roughU: 0.3, roughV: 0.3, mapKind: 'uniform' });
jobs.push(['plane-uniform-iso-rot0.png', isoA]);
jobs.push(['plane-uniform-iso-rot90.png', isoB]);

for (const [name, img] of jobs) save(name, img);

const isoDiff = maxDiff(isoA, isoB);
console.log(`各向同性极限：rot0 vs rot90 最大像素差 = ${isoDiff}`);
if (isoDiff !== 0) { console.error('失败：各向同性时旋转改变了画面'); process.exit(1); }

const anisoDiff = maxDiff(jobs[0][1], jobs[1][1]); // plane rot0 vs rot90
console.log(`各向异性（0.15/0.55）：rot0 vs rot90 最大像素差 = ${anisoDiff}`);
if (anisoDiff < 30) { console.error('失败：各向异性时旋转 90° 几乎没改变画面'); process.exit(1); }

console.log('全部检查通过。');
void CYLINDER;
