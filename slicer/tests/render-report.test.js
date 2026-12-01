import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSliceGrid, canonicalize, slicePoints } from '../src/slicer.js';
import { accumulationAlpha, cellAtPixel, cellAtPlanePoint, gridCanvasSize, renderGrid } from '../src/render2d.js';
import { buildSliceReport, canonicalJson, hitRows, stableHash, toHitCsv, toPpm } from '../src/report.js';
import { makeObliqueLayers } from '../src/synthetic.js';

class RecordingContext {
  constructor() {
    this.operations = [];
    this.fillStyle = '#000000';
    this.globalAlpha = 1;
  }

  fillRect(x, y, width, height) {
    this.operations.push({ fillStyle: this.fillStyle, globalAlpha: this.globalAlpha, x, y, width, height });
  }
}

function run(points, mode) {
  const selection = slicePoints(points, { thickness: 2, boundaryRule: 'closed' });
  const grid = buildSliceGrid(selection.records, { cellSize: 1, mode });
  return { selection, grid };
}

test('renderGrid paints the background first and only fills occupied cells', () => {
  const points = [
    { x: 0, y: 0, z: 0, r: 255, g: 0, b: 0 },
    { x: 2, y: 2, z: 0, r: 0, g: 255, b: 0 },
  ];
  const { grid } = run(points, 'nearest');
  const context = new RecordingContext();
  const operations = renderGrid(context, grid, { pixelsPerCell: 4, background: '#f5f5f5' });

  assert.equal(context.operations[0].fillStyle, '#f5f5f5');
  assert.equal(context.operations[0].x, 0);
  assert.equal(context.operations[0].width, grid.columns * 4);
  // Background + exactly one fill per occupied cell; empty cells are never drawn.
  assert.equal(context.operations.length, 1 + grid.cells.length);
  assert.equal(operations.length, grid.cells.length);
  assert.ok(operations.every((op) => op.alpha === 1));
});

test('accumulate mode encodes counts through alpha and nearest mode stays opaque', () => {
  const points = [
    { x: 0, y: 0, z: 0, r: 1, g: 2, b: 3 },
    { x: 0, y: 0, z: 0, r: 1, g: 2, b: 3 },
    { x: 0, y: 0, z: 0, r: 1, g: 2, b: 3 },
    { x: 8, y: 8, z: 0, r: 4, g: 5, b: 6 },
  ];
  const accumulated = buildSliceGrid(slicePoints(points, { thickness: 1 }).records, {
    cellSize: 1,
    mode: 'accumulate',
  });
  const context = new RecordingContext();
  const operations = renderGrid(context, accumulated, { pixelsPerCell: 2 });
  const triple = operations.find((op) => op.alpha < 1);
  const single = operations.find((op) => op.alpha === 1);
  assert.ok(triple);
  assert.ok(single);
  assert.equal(accumulationAlpha(1, 3), Math.round((0.35 + 0.65 / 3) * 1000) / 1000);
  assert.equal(accumulationAlpha(3, 3), 1);
  assert.equal(gridCanvasSize(accumulated, 2).width, accumulated.columns * 2);
});

test('pixel and plane-coordinate reverse lookup resolves cells and misses empty ones', () => {
  const points = [{ x: 0.5, y: 0.5, z: 0, r: 1, g: 2, b: 3 }];
  const { grid } = run(points, 'nearest');
  assert.ok(cellAtPixel(grid, 4, 2, 2));
  assert.equal(cellAtPixel(grid, 4, 999, 999), null);

  const hit = cellAtPlanePoint(grid, 0.5, 0.5);
  assert.ok(hit);
  assert.equal(cellAtPlanePoint(grid, 1.5, 1.5), null); // empty cell, not a false hit
});

test('hit rows map a cell back to the exact source points with original row ids', () => {
  const points = [
    { x: 0, y: 0, z: 0, r: 1, g: 2, b: 3 },
    { x: 0, y: 0, z: 0, r: 4, g: 5, b: 6 },
    { x: 9, y: 9, z: 0, r: 7, g: 8, b: 9 },
  ];
  const { selection, grid } = run(points, 'accumulate');
  const cell = grid.cells[0];
  const rows = hitRows(selection.records, cell.cids);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.row), [0, 1]);
  const csv = toHitCsv(rows);
  assert.ok(csv.startsWith('cid,source_row,x,y,z,r,g,b,u,v,depth'));
  assert.match(csv, /\n0,0,0,0,0,1,2,3/);
});

test('report hash is identical across input permutations and modes are reported', () => {
  const dataset = makeObliqueLayers();
  const options = {
    planeOrigin: [0, 0, 1],
    planeNormal: [0.2, 0.1, 1],
    thickness: 1.2,
    cellSize: 1,
    boundaryRule: 'half-open',
  };
  const build = (data, mode) => {
    const selection = slicePoints(data, { ...options });
    const grid = buildSliceGrid(selection.records, { cellSize: 1, mode });
    return buildSliceReport({ selection, grid, mode, sourceName: 'synth' });
  };

  const reportA = build(dataset.allPoints, 'nearest');
  const reportB = build([...dataset.allPoints].reverse(), 'nearest');
  assert.equal(reportA.contentHash, reportB.contentHash);
  assert.equal(reportA.pointCount, reportB.pointCount);
  assert.deepEqual(reportA.cells, reportB.cells);
  assert.equal(canonicalJson({ b: 1, a: 2 }), canonicalJson({ a: 2, b: 1 }));
  assert.match(stableHash('x'), /^[0-9a-f]{8}$/);

  const accumulated = build(dataset.allPoints, 'accumulate');
  assert.notEqual(accumulated.contentHash, reportA.contentHash);
});

test('report hash ignores the source file name but keeps it as metadata', () => {
  const dataset = makeObliqueLayers({ layerCount: 2, gridSide: 4, noisePoints: 2 });
  const make = (sourceName) => {
    const selection = slicePoints(dataset.allPoints, { thickness: 2 });
    const grid = buildSliceGrid(selection.records, { cellSize: 1 });
    return buildSliceReport({ selection, grid, mode: 'nearest', sourceName });
  };
  const named = make('scan-a.csv');
  const renamed = make('scan-b.csv');
  assert.equal(named.contentHash, renamed.contentHash);
  assert.equal(named.source, 'scan-a.csv');
  assert.equal(renamed.source, 'scan-b.csv');
});

test('PPM export fills the whole raster with the background and stamps occupied cells', () => {
  const points = [{ x: 0, y: 0, z: 0, r: 0, g: 0, b: 0 }];
  const selection = slicePoints(points, { thickness: 2, boundaryRule: 'closed' });
  const grid = buildSliceGrid(selection.records, {
    cellSize: 1,
    mode: 'nearest',
    bounds: { origin: [0, 0], size: [4, 4] },
  });
  assert.equal(grid.columns, 4);
  const ppm = toPpm(grid, { pixelsPerCell: 2, background: [255, 255, 255] });
  const headerEnd = ppm.indexOf(10, ppm.indexOf(10, ppm.indexOf(10) + 1) + 1) + 1;
  const header = new TextDecoder().decode(ppm.slice(0, headerEnd));
  assert.match(header, /^P6\n\d+ \d+\n255\n/);
  const pixels = ppm.slice(headerEnd);
  // The occupied cell stamps a black pixel...
  assert.ok(pixels.some((byte) => byte === 0));
  // ...while a data-free cell stays white and can never look like a black point.
  const farOffset = ((grid.rows - 1) * grid.columns * 2 + (grid.columns - 1) * 2) * 2 * 3;
  assert.deepEqual([pixels[farOffset], pixels[farOffset + 1], pixels[farOffset + 2]], [255, 255, 255]);
});

test('canonical ids survive shuffling: cid sets per cell stay equal', () => {
  const dataset = makeObliqueLayers({ duplicateEvery: 5 });
  const shuffled = canonicalize([...dataset.allPoints].sort(() => -1)).map((point) => point);
  const direct = slicePoints(dataset.allPoints, { thickness: 2 });
  const mixed = slicePoints(shuffled.map(({ row, ...rest }) => rest), { thickness: 2 });
  const directGrid = buildSliceGrid(direct.records, { cellSize: 1, mode: 'accumulate' });
  const mixedGrid = buildSliceGrid(mixed.records, { cellSize: 1, mode: 'accumulate' });
  assert.equal(directGrid.cells.length, mixedGrid.cells.length);
  for (const cell of directGrid.cells) {
    const other = mixedGrid.cells.find((candidate) => candidate.column === cell.column && candidate.row === cell.row);
    assert.deepEqual([...other.cids].sort(), [...cell.cids].sort());
  }
});
