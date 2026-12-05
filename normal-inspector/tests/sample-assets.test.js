import test from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { parseOBJ } from '../src/obj.js';
import { validateMesh } from '../src/validate.js';
import { computeTangentFrames } from '../src/tangents.js';
import { defectsOBJ, mirroredStripOBJ } from '../src/sample-mesh.js';
import { encodePNG } from '../tools/png.js';

test('mirrored strip sample parses and contains exactly the UV-collapsed defect', () => {
  const mesh = parseOBJ(mirroredStripOBJ());
  const report = validateMesh(mesh);
  assert.equal(report.badFaces.length, 1);
  const bad = report.badFaces[0];
  assert.ok(bad.errors.some((e) => e.type === 'uv-degenerate'));
  // The defect is the last f-line of the file.
  assert.equal(bad.sourceFace, mesh.faces[mesh.faces.length - 1].sourceFace);
  // Its 3D area is real even though the UV area is zero.
  const [a, b, c] = mesh.faces[bad.face].corners.map((cn) => mesh.positions[cn.p]);
  const area = Math.hypot(
    (b[1] - a[1]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[1] - a[1]),
    (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2]),
    (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]),
  ) / 2;
  assert.ok(area > 0.05);
});

test('defects sample reports all three defect classes with original face numbers', () => {
  const mesh = parseOBJ(defectsOBJ());
  const report = validateMesh(mesh);
  const types = new Set(report.badFaces.flatMap((b) => b.errors.map((e) => e.type)));
  assert.ok(types.has('uv-degenerate'));
  assert.ok(types.has('normal-invalid'));
  assert.ok(types.has('index-out-of-range'));
  const sourceFaces = report.badFaces.map((b) => b.sourceFace);
  assert.equal(new Set(sourceFaces).size, sourceFaces.length); // distinct faces
  assert.ok(sourceFaces.every((s) => s > 0));
});

test('strip seam vertex keeps two tangent islands (shared position, mirrored UV)', () => {
  const mesh = parseOBJ(mirroredStripOBJ());
  const { cornerFrames } = computeTangentFrames(mesh);
  const seamVertex = 8; // 0-based index of (x=0, y=0): column 8 of row 0
  const frames = [];
  const seen = new Set();
  mesh.faces.forEach((face, fi) => {
    const cf = cornerFrames[fi];
    if (!cf) return;
    face.corners.forEach((corner, ci) => {
      if (corner.p !== seamVertex) return;
      const frame = cf[ci];
      const key = `${frame.w}|${frame.T.map((x) => x.toFixed(4)).join(',')}`;
      if (!seen.has(key)) {
        seen.add(key);
        frames.push(frame);
      }
    });
  });
  assert.equal(frames.length, 2);
  const ws = frames.map((f) => f.w).sort();
  assert.deepEqual(ws, [-1, 1]);
  assert.ok(Math.abs(frames[0].B[1] - frames[1].B[1]) < 1e-6); // bitangents agree in world
});

test('PNG encoder emits a valid, decodable PNG', () => {
  const width = 4;
  const height = 3;
  const rgba = new Uint8Array(width * height * 4).fill(255);
  rgba[0] = 128;
  const png = encodePNG(width, height, rgba);
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  // Walk chunks, inflate IDAT, verify the pixel round-trip.
  let offset = 8;
  let idat = new Uint8Array(0);
  let ihdr = null;
  while (offset < png.length) {
    const view = new DataView(png.buffer, png.byteOffset + offset);
    const len = view.getUint32(0);
    const type = String.fromCharCode(...png.subarray(offset + 4, offset + 8));
    const data = png.subarray(offset + 8, offset + 8 + len);
    if (type === 'IHDR') ihdr = data;
    if (type === 'IDAT') idat = new Uint8Array([...idat, ...data]);
    offset += 12 + len;
  }
  const dv = new DataView(ihdr.buffer, ihdr.byteOffset);
  assert.equal(dv.getUint32(0), width);
  assert.equal(dv.getUint32(4), height);
  const raw = inflateSync(idat);
  assert.equal(raw.length, (width * 4 + 1) * height);
  assert.equal(raw[1], 128); // first pixel red channel after filter byte
});
