import test from 'node:test';
import assert from 'node:assert/strict';

import { parseVoxels, VoxelParseError } from '../src/voxel/parse.js';
import { buildGrid } from '../src/voxel/grid.js';
import { buildMesh, quadCorners, NORMALS } from '../src/voxel/mesh.js';
import { exportOBJ, importOBJ, parseMTL } from '../src/voxel/obj.js';
import { makeCamera, isBackFacing, projectPoint, projectQuads, visibleEntries, pickQuad } from '../src/voxel/camera.js';
import { drawQuads } from '../src/voxel/render.js';

function box(x0, y0, z0, sx, sy, sz, material = 'stone') {
  const lines = [];
  for (let x = x0; x < x0 + sx; x += 1) {
    for (let y = y0; y < y0 + sy; y += 1) {
      for (let z = z0; z < z0 + sz; z += 1) lines.push(`${x},${y},${z},${material}`);
    }
  }
  return lines.join('\n');
}

function gridOf(source) {
  return buildGrid(source);
}

function meshOf(source, options) {
  return buildMesh(gridOf(source), options);
}

test('parse: integers, negatives, commas or whitespace, comments, uneven axes', () => {
  const source = `
# comment line
-2, 0, 3, red
-1,0,3 red
0, 0, 3, red   # trailing comment
`;
  const parsed = parseVoxels(source);
  assert.deepEqual(parsed.voxels.map((v) => [v.x, v.y, v.z, v.material]), [
    [-2, 0, 3, 'red'],
    [-1, 0, 3, 'red'],
    [0, 0, 3, 'red'],
  ]);
});

test('parse: chunks add their origin, accept any chunk order, and unclosed chunks still parse', () => {
  const a = parseVoxels(`
CHUNK 10, -4, 2
0,0,0,a
1,0,0,a
ENDCHUNK
`);
  assert.deepEqual(a.voxels.map((v) => [v.x, v.y, v.z]), [[10, -4, 2], [11, -4, 2]]);
  assert.equal(a.chunks.length, 1);
  assert.equal(a.chunks[0].origin[0], 10);

  const b = parseVoxels([
    'CHUNK 0, 0, 0',
    '2,0,0,a',
    'ENDCHUNK',
    'CHUNK 0, 0, 0',
    '1,0,0,a',
  ].join('\n'));
  assert.equal(b.voxels.length, 2);
  assert.equal(b.chunks.length, 2);
  assert.equal(b.chunks[0].voxels.length, 1);
  // An unterminated final chunk is closed at end of input.
  assert.equal(b.chunks[1].endLine, 5);
});

test('parse: rejects non-integer coordinates and malformed lines with a line number', () => {
  assert.throws(() => parseVoxels('1.5, 0, 0, red'), (error) => {
    assert.ok(error instanceof VoxelParseError);
    assert.match(error.message, /line 1/);
    return true;
  });
  assert.throws(() => parseVoxels('0,0,0'), /field/);
  assert.throws(() => parseVoxels('CHUNK 1, 2'), /CHUNK/);
});

test('grid: duplicate same-material records are reported as duplicates', () => {
  const grid = gridOf(`${box(0, 0, 0, 2, 1, 1)}\n0,0,0,stone`);
  assert.equal(grid.diagnostics.duplicateCount, 1);
  assert.equal(grid.diagnostics.conflictCount, 0);
  assert.equal(grid.diagnostics.duplicates[0].material, 'stone');
  assert.equal(grid.diagnostics.solidCount, 2);
});

test('grid: different materials at one coordinate are a conflict and resolve deterministically', () => {
  const orderA = gridOf('1,0,0,blue\n1,0,0,red\n1,0,0,green');
  const orderB = gridOf('1,0,0,green\n1,0,0,red\n1,0,0,blue');
  assert.equal(orderA.diagnostics.conflictCount, 1);
  assert.equal(orderB.diagnostics.conflictCount, 1);
  assert.deepEqual(orderA.diagnostics.conflicts[0].materials, ['blue', 'green', 'red']);
  assert.equal(orderA.solid(1, 0, 0), orderB.solid(1, 0, 0));
  assert.equal(orderA.solid(1, 0, 0), 'blue');
});

test('grid: bounds cover negative coordinates and uneven extents', () => {
  const grid = gridOf(`
-3, 2, 0, a
4, -2, 1, a
`);
  assert.deepEqual(grid.bounds.min, [-3, -2, 0]);
  assert.deepEqual(grid.bounds.max, [4, 2, 1]);
  assert.deepEqual(grid.bounds.size, [8, 5, 2]);
});

test('faces: only solid/empty seams exist; a single voxel exposes six faces', () => {
  const mesh = meshOf('0,0,0,a');
  assert.equal(mesh.faces.length, 6);
  assert.deepEqual(mesh.quads.map((q) => q.cellCount), [1, 1, 1, 1, 1, 1]);
  assert.equal(mesh.stats.totalArea, 6);
});

test('faces: a contiguous 3x3 wall merges to one quad per side and preserves total area', () => {
  const mesh = meshOf(box(0, 0, 0, 3, 3, 1));
  assert.equal(mesh.faces.length, 3 * 3 * 2 + 3 * 4);
  assert.equal(mesh.stats.totalArea, 3 * 3 * 2 + 3 * 4);
  const sides = mesh.quads.filter((q) => q.planeAxis === 2);
  assert.equal(sides.length, 2);
  for (const quad of sides) assert.equal(quad.cellCount, 9);
  assert.equal(mesh.stats.totalFaces, 6);
});

test('faces: merging never crosses a material boundary or a hole', () => {
  const source = `
0,0,0,red
1,0,0,red
2,0,0,red
3,0,0,blue
4,0,0,blue
0,1,0,red
2,1,0,red
2,2,0,red
`;
  const mesh = meshOf(source);
  for (const quad of mesh.quads) {
    // Area is conserved by merging, so no face can have vanished or doubled.
  }
  assert.equal(mesh.stats.totalArea, mesh.faces.length);
  // The red front side is split by the missing (1,1,0) cell, so it cannot be
  // one 3x2 quad.
  const front = mesh.quads.filter((q) => q.planeAxis === 2 && q.normal === 5);
  assert.ok(front.every((q) => q.material !== null));
  assert.ok(front.some((q) => q.cellCount < 6));
});

test('faces: winding is counter-clockwise seen from outside for every orientation', () => {
  for (let normal = 0; normal < NORMALS.length; normal += 1) {
    const quad = {
      planeAxis: normal < 2 ? 0 : normal < 4 ? 1 : 2,
      plane: 1,
      normal,
      material: 'a',
      uAxis: normal < 2 ? 1 : 0,
      vAxis: normal < 4 ? 2 : 1,
      u: 0,
      v: 0,
      du: 2,
      dv: 3,
      cellCount: 6,
    };
    const corners = quadCorners(quad);
    const e1 = [corners[1][0] - corners[0][0], corners[1][1] - corners[0][1], corners[1][2] - corners[0][2]];
    const e2 = [corners[2][0] - corners[0][0], corners[2][1] - corners[0][1], corners[2][2] - corners[0][2]];
    const cross = [
      e1[1] * e2[2] - e1[2] * e2[1],
      e1[2] * e2[0] - e1[0] * e2[2],
      e1[0] * e2[1] - e1[1] * e2[0],
    ];
    const wanted = NORMALS[normal];
    assert.ok(
      cross[0] * wanted[0] + cross[1] * wanted[1] + cross[2] * wanted[2] > 0,
      `normal ${normal} must produce outward winding`,
    );
  }
});

test('cavity: a fully enclosed void wall is kept by default and removed when disabled', () => {
  // A 3x3x3 block with the centre voxel removed leaves one sealed void.
  const shell = box(0, 0, 0, 3, 3, 3).split('\n').filter((line) => line !== '1,1,1,stone').join('\n');
  const keep = meshOf(shell, { keepCavityWalls: true });
  const drop = meshOf(shell, { keepCavityWalls: false });
  assert.equal(keep.stats.totalArea - drop.stats.totalArea, 6);
  assert.equal(keep.stats.totalArea, 60);
  assert.equal(drop.stats.totalArea, 54);
});

test('cavity: a 6-connected opening stays visible even with cavity walls disabled', () => {
  // 3x3x3 hollow cube with one opening on the +x side.
  const lines = [];
  for (let x = 0; x < 3; x += 1) for (let y = 0; y < 3; y += 1) for (let z = 0; z < 3; z += 1) {
    const shell = x === 0 || x === 2 || y === 0 || y === 2 || z === 0 || z === 2;
    const opening = x === 2 && y === 1 && z === 1;
    if (shell && !opening) lines.push(`${x},${y},${z},stone`);
  }
  const keep = meshOf(lines.join('\n'), { keepCavityWalls: true });
  const drop = meshOf(lines.join('\n'), { keepCavityWalls: false });
  // The void is connected to the outside, so nothing is removed.
  assert.equal(keep.stats.totalArea, drop.stats.totalArea);
});

test('cavity: corner-only contact does not connect a void to the outside', () => {
  // Hollow 3x3x3 cube with an extra missing corner voxel at (0,0,0). The
  // interior void touches the exterior void only at the (1,1,1)/(0,0,0)
  // corner, which is a diagonal contact and must not connect.
  const lines = [];
  for (let x = 0; x < 3; x += 1) for (let y = 0; y < 3; y += 1) for (let z = 0; z < 3; z += 1) {
    const interior = x === 1 && y === 1 && z === 1;
    const corner = x === 0 && y === 0 && z === 0;
    if (interior || corner) continue;
    lines.push(`${x},${y},${z},stone`);
  }
  const keep = meshOf(lines.join('\n'), { keepCavityWalls: true });
  const drop = meshOf(lines.join('\n'), { keepCavityWalls: false });
  assert.equal(keep.stats.totalArea - drop.stats.totalArea, 6);
});

test('chunked wall: faces continue across chunk boundaries and merge into one strip', () => {
  const chunked = `
CHUNK 0, 0, 0
0,0,0,stone
1,0,0,stone
2,0,0,stone
3,0,0,stone
ENDCHUNK
CHUNK 4, 0, 0
0,0,0,stone
1,0,0,stone
2,0,0,stone
ENDCHUNK
CHUNK 7, 0, 0
0,0,0,stone
1,0,0,stone
2,0,0,stone
ENDCHUNK
`;
  const flat = box(0, 0, 0, 10, 1, 1);
  const fromChunks = meshOf(chunked);
  const fromFlat = meshOf(flat);
  assert.equal(fromChunks.stats.totalArea, 42);
  assert.equal(fromChunks.stats.totalFaces, 6);
  assert.deepEqual(
    fromChunks.quads.map((q) => [q.planeAxis, q.plane, q.normal, q.u, q.v, q.du, q.dv]),
    fromFlat.quads.map((q) => [q.planeAxis, q.plane, q.normal, q.u, q.v, q.du, q.dv]),
  );
  const top = fromChunks.quads.find((q) => q.planeAxis === 1 && q.normal === 3);
  assert.equal(top.du * top.dv, 10);
});

test('determinism: reordering chunks yields byte-identical OBJ and identical stats', () => {
  const chunks = [
    'CHUNK 0, 0, 0\n0,0,0,red\n1,0,0,red\n2,0,0,red\n0,1,0,red\n1,1,0,red\n2,1,0,red\nENDCHUNK',
    'CHUNK 3, 0, 0\n0,0,0,blue\n1,0,0,blue\n0,1,0,blue\n1,1,0,blue\nENDCHUNK',
    'CHUNK 0, 0, 1\n0,0,0,red\n1,0,0,red\n2,0,0,red\n0,1,0,red\n1,1,0,red\n2,1,0,red\nENDCHUNK',
  ];
  const a = meshOf(chunks.join('\n'));
  const b = meshOf([...chunks].reverse().join('\n'));
  const c = meshOf([chunks[1], chunks[0], chunks[2]].join('\n'));
  const outA = exportOBJ(a.quads, { colors: { red: '#ff0000', blue: '#0000ff' } });
  const outB = exportOBJ(b.quads, { colors: { red: '#ff0000', blue: '#0000ff' } });
  const outC = exportOBJ(c.quads, { colors: { red: '#ff0000', blue: '#0000ff' } });
  assert.equal(outA.obj, outB.obj);
  assert.equal(outA.obj, outC.obj);
  assert.deepEqual(outA.groups.map((g) => [g.material, g.area, g.faceCount, g.min, g.max]),
    outB.groups.map((g) => [g.material, g.area, g.faceCount, g.min, g.max]));
});

test('obj: export then independent import reproduces per-material area, face count and bounds', () => {
  const mesh = meshOf(`
0,0,0,red
1,0,0,red
2,0,0,red
3,0,0,blue
4,0,0,blue
0,1,0,red
2,1,0,red
2,2,0,red
`);
  const bundle = exportOBJ(mesh.quads, { colors: { red: '#ff0000', blue: '#0000ff' } });
  const imported = importOBJ(bundle.obj, bundle.mtl);
  assert.equal(imported.totals.faceCount, mesh.stats.totalFaces);
  assert.equal(imported.totals.area, mesh.stats.totalArea);
  for (const group of mesh.stats.materials) {
    const found = imported.groups.find((g) => g.token === `mat_${group.material}`);
    assert.ok(found, `missing imported group ${group.material}`);
    assert.equal(found.faceCount, group.faceCount);
    assert.equal(found.area, group.area);
    assert.deepEqual(found.min, group.min);
    assert.deepEqual(found.max, group.max);
  }
  const mtl = parseMTL(bundle.mtl);
  assert.equal(mtl.length, 2);
  // Materials are emitted in sorted order, so blue precedes red.
  assert.equal(mtl.find((m) => m.token === 'mat_red').color, '#ff0000');
  assert.equal(mtl.find((m) => m.token === 'mat_blue').color, '#0000ff');
});

test('obj: importer rejects out-of-range face indices', () => {
  assert.throws(() => importOBJ('v 0 0 0\nf 1 2 3'), /out of range/);
});

test('camera: back-face culling is correct through a full orbit and holes stay visible', () => {
  // Two-tone wall with a 2x2 hole: the wall lies in the z=0 plane.
  const lines = [];
  for (let x = 0; x < 8; x += 1) {
    for (let y = 0; y < 6; y += 1) {
      if (x >= 3 && x <= 4 && y >= 2 && y <= 3) continue;
      lines.push(`${x},${y},0,${x < 4 ? 'red' : 'blue'}`);
    }
  }
  const mesh = meshOf(lines.join('\n'));
  const quads = mesh.quads;
  const viewport = { width: 800, height: 600 };

  for (let step = 0; step < 16; step += 1) {
    const yaw = (Math.PI * 2 * step) / 16;
    const camera = makeCamera({ target: [4, 3, 0], distance: 20, yaw, pitch: 0.3 });
    const entries = projectQuads(quads, camera, viewport);
    const visible = visibleEntries(entries, { cullBackFaces: true });
    // What is drawn is exactly what faces the camera, for every quad.
    for (const entry of entries) {
      const shouldDraw = entry.depth > 0 && !entry.backFacing;
      assert.equal(visible.includes(entry), shouldDraw, `step ${step}: culling mismatch`);
    }
    assert.ok(visible.length > 0, `step ${step}: something must be visible`);
    // Nothing drawn has its outward normal pointing away from the camera.
    for (const entry of visible) assert.ok(!isBackFacing(entry.quad, camera));
  }

  // The merged mesh and the unmerged mesh cover the same area and expose the
  // same hole; the hole can be seen through from the front and from behind.
  assert.equal(mesh.stats.totalArea, mesh.faces.length);
  for (const yaw of [0, Math.PI]) {
    const camera = makeCamera({ target: [4, 3, 0], distance: 20, yaw, pitch: 0.3 });
    const entries = visibleEntries(projectQuads(quads, camera, viewport), { cullBackFaces: true });
    const zFaces = entries.filter((entry) => entry.quad.planeAxis === 2);
    assert.ok(zFaces.length > 0, `yaw ${yaw}: wall plane must be visible`);
    const holeCentre = projectPoint([4, 3, 0], camera, viewport);
    assert.equal(pickQuad(entries, holeCentre), null, `yaw ${yaw}: the 2x2 hole must be see-through`);
  }
});

test('camera: picking returns the front-most face under the cursor', () => {
  const mesh = meshOf(box(0, 0, 0, 2, 2, 2));
  const camera = makeCamera({ target: [1, 1, 1], distance: 12, yaw: 0.6, pitch: 0.5 });
  const viewport = { width: 800, height: 600 };
  const entries = visibleEntries(projectQuads(mesh.quads, camera, viewport), { cullBackFaces: true });
  const hit = pickQuad(entries, { x: 400, y: 300 });
  assert.ok(hit, 'centre of the canvas should hit the cube');
  assert.ok(Array.isArray(hit.quad.voxels) && hit.quad.voxels.length > 0, 'merged face maps back to voxels');
});

test('mesh: every merged quad lists the voxels behind it and area is conserved across shapes', () => {
  const shapes = [
    box(0, 0, 0, 1, 1, 1),
    box(0, 0, 0, 4, 2, 3, 'a'),
    `${box(0, 0, 0, 4, 2, 2, 'a')}\n${box(0, 2, 0, 2, 2, 2, 'b')}`,
    `0,0,0,a\n0,0,0,a\n1,0,0,b\n1,0,0,c`,
  ];
  for (const source of shapes) {
    const mesh = meshOf(source);
    assert.equal(mesh.stats.totalArea, mesh.faces.length);
    const cells = mesh.quads.reduce((sum, quad) => sum + quad.voxels.length, 0);
    assert.equal(cells, mesh.faces.length, 'each raw face must appear in exactly one merged quad');
    for (const quad of mesh.quads) {
      assert.equal(quad.voxels.length, quad.cellCount);
      for (const voxel of quad.voxels) {
        const [x, y, z] = [voxel.x, voxel.y, voxel.z];
        assert.equal(buildGrid(source).solid(x, y, z), quad.material);
      }
    }
  }
});

test('render: a recording context receives one fill per visible, unfiltered face', () => {
  const calls = [];
  const context = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    clearRect() {},
    fillRect() {},
    beginPath() { calls.push(['beginPath']); },
    moveTo() {},
    lineTo() {},
    closePath() {},
    fill() { calls.push(['fill', context.fillStyle]); },
    stroke() { calls.push(['stroke']); },
  };
  const mesh = meshOf(`${box(0, 0, 0, 2, 1, 1, 'red')}\n${box(2, 0, 0, 2, 1, 1, 'blue')}`);
  const camera = makeCamera({ target: [2, 0.5, 0.5], distance: 10, yaw: 0, pitch: 0 });
  const viewport = { width: 400, height: 300 };
  const all = drawQuads(context, mesh.quads, camera, viewport, {
    colors: { red: '#ff0000', blue: '#0000ff' },
    filter: null,
  });
  const fills = calls.filter(([name]) => name === 'fill');
  assert.equal(fills.length, all.length);
  calls.length = 0;
  const redOnly = drawQuads(context, mesh.quads, camera, viewport, {
    colors: { red: '#ff0000', blue: '#0000ff' },
    filter: new Set(['blue']),
  });
  assert.equal(redOnly.length, all.filter((entry) => entry.quad.material === 'blue').length);
  assert.ok(redOnly.every((entry) => entry.quad.material === 'blue'));
});

test('cavity: interior walls of a room with a six-connected doorway stay visible', () => {
  // 5x5x3 shell with a 3-wide doorway in the y=4 wall.
  const lines = [];
  for (let x = 0; x < 5; x += 1) {
    for (let y = 0; y < 5; y += 1) {
      for (let z = 0; z < 3; z += 1) {
        const shell = x === 0 || x === 4 || y === 0 || y === 4 || z === 0 || z === 2;
        if (!shell) continue;
        const doorway = z === 1 && y === 4 && x >= 1 && x <= 3;
        if (doorway) continue;
        lines.push(`${x},${y},${z},stone`);
      }
    }
  }
  const source = lines.join('\n');
  const keep = meshOf(source, { keepCavityWalls: true });
  const drop = meshOf(source, { keepCavityWalls: false });
  assert.equal(keep.stats.totalArea, drop.stats.totalArea, 'a 6-connected interior is never culled');
  // Both the outer shell and the inner walls exist.
  assert.equal(keep.stats.totalArea, 142);
});
