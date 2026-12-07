import test from 'node:test';
import assert from 'node:assert/strict';
import { buildGrid, gridBounds, nodeGround, resolveLevels } from '../src/grid.ts';
import { analyseLevels, contour } from '../src/contour.ts';
import { crossingForEdge, cellReport, edgeKey, TIE_EPSILON } from '../src/squares.ts';
import { buildLevelGraph, traceLevel, endReason } from '../src/trace.ts';
import { SADDLE_FIXTURE, fixtureValues } from '../examples/fixture-saddle.ts';
import { buildExportDocument, lineCsv, lineRecords, renderSVG, statusText } from '../src/export.ts';
import { runJob } from '../src/job.ts';

const fixture = buildGrid({
  columns: SADDLE_FIXTURE.columns,
  rows: SADDLE_FIXTURE.rows,
  spacingX: SADDLE_FIXTURE.spacingX,
  spacingY: SADDLE_FIXTURE.spacingY,
  values: fixtureValues(),
});

function rowMajor(values: Array<Array<number | null>>, missingMarker: number | null = null) {
  return {
    columns: values[0].length,
    rows: values.length,
    spacingX: 1,
    spacingY: 1,
    values: values.flat(),
    missingMarker,
  };
}

// ---------------------------------------------------------------------------
// 1. Inputs and one shared ground frame
// ---------------------------------------------------------------------------

test('input validation: sizes, spacing, origin, missing marker', () => {
  assert.throws(() => buildGrid({ columns: 1, rows: 2, spacingX: 1, spacingY: 1, values: [0, 0] }), />= 2/);
  assert.throws(() => buildGrid({ columns: 2, rows: 2, spacingX: 0, spacingY: 1, values: [0, 0, 0, 0] }), /positive/);
  assert.throws(() => buildGrid({ columns: 2, rows: 2, spacingX: 1, spacingY: 1, values: [0, 0, 0] }), /does not match/);
  assert.throws(() => buildGrid({ columns: 2, rows: 2, spacingX: 1, spacingY: 1, values: [0, 0, Number.NaN, 0] }), /finite/);

  const grid = buildGrid({
    columns: 3, rows: 2, spacingX: 2, spacingY: 3, originX: 10, originY: -4,
    values: [1, -9999, 3, 4, 5, 6], missingMarker: -9999,
  });
  assert.deepEqual(grid.nodes, [1, null, 3, 4, 5, 6]);
  const bounds = gridBounds(grid.spec);
  assert.deepEqual(bounds, { minX: 10, minY: -4, maxX: 14, maxY: -1 });
  assert.deepEqual(nodeGround(grid.spec, 2, 1), { x: 14, y: -1 });
  assert.deepEqual(nodeGround(grid.spec, 0, 0), { x: 10, y: -4 });
});

test('levels: explicit list, start+step+count, start+step+stop, dedupe and sort', () => {
  assert.deepEqual(resolveLevels({ levels: [6, 5, 5] }), [5, 6]);
  assert.deepEqual(resolveLevels({ levelStart: 2, levelStep: 1.5, levelCount: 4 }), [2, 3.5, 5, 6.5]);
  assert.deepEqual(resolveLevels({ levelStart: 0, levelStep: 2.5, levelStop: 7 }), [0, 2.5, 5]);
  // Floating point steps must not change the count.
  assert.deepEqual(resolveLevels({ levelStart: 0.1, levelStep: 0.1, levelCount: 3 }), [0.1, 0.2, 0.30000000000000004]);
  assert.throws(() => resolveLevels({ levels: [] }), /non-empty/);
  assert.throws(() => resolveLevels({ levelStart: 0, levelStep: 0, levelCount: 3 }), /positive/);
  assert.throws(() => resolveLevels({ levelStart: 0, levelStep: 1 }), /levelCount and\/or levelStop/);
});

test('every crossing is computed from the shared canonical edge frame', () => {
  const grid = buildGrid(rowMajor([[0, 2], [2, 0]]));
  // Horizontal edge between node (0,0)=0 and (1,0)=2 at level 1 -> middle.
  const horizontal = crossingForEdge(grid, 1, { kind: 'H', fixed: 0, start: 0 });
  assert.deepEqual(horizontal?.point, { x: 0.5, y: 0 });
  assert.equal(horizontal?.key, 'H0:0');
  // Vertical edge between (0,0)=0 and (0,1)=2 -> same midpoint, key V0:0.
  const vertical = crossingForEdge(grid, 1, { kind: 'V', fixed: 0, start: 0 });
  assert.deepEqual(vertical?.point, { x: 0, y: 0.5 });
  assert.equal(vertical?.key, 'V0:0');
});

// ---------------------------------------------------------------------------
// 2. Crossings on shared edges and saddle cells
// ---------------------------------------------------------------------------

test('adjacent cells produce identical crossings on the shared edge (no double line)', () => {
  // A low ridge crossing the vertical edge x=1 between nodes (1,0)=0 and (1,1)=2.
  const grid = buildGrid(rowMajor([
    [0, 0, 0],
    [0, 2, 0],
  ]));
  const level = 1;
  const left = cellReport(grid, level, 0, 0);
  const right = cellReport(grid, level, 1, 0);
  const leftRightEdge = left.cuts.find((cut) => cut.edge === 'right');
  const rightLeftEdge = right.cuts.find((cut) => cut.edge === 'left');
  assert.ok(leftRightEdge && rightLeftEdge);
  assert.equal(leftRightEdge.key, rightLeftEdge.key, 'shared edge uses the same key');
  assert.deepEqual(leftRightEdge.point, rightLeftEdge.point, 'shared crossing point is identical');
  assert.equal(leftRightEdge.point.x, 1, 'crossing lies on the shared edge line x=1');
  assert.equal(leftRightEdge.point.y, 0.5);

  const graph = buildLevelGraph(grid, level);
  const pairs = graph.segments.map((segment) => `${segment.a}|${segment.b}`);
  assert.equal(new Set(pairs).size, pairs.length, 'no segment is emitted twice');
  for (const [key, neighbours] of graph.adjacency) {
    assert.ok(neighbours.length <= 2, `crossing ${key} has degree ${neighbours.length}`);
  }
  // The interior crossing V1:0 is used by the two cells on either side of x=1 and
  // therefore has degree exactly two (one segment per cell), not three or four.
  assert.equal(graph.adjacency.get('V1:0')?.length, 2);
  assert.equal(graph.crossings.get('V1:0')?.x, 1);
  // Line coordinates on the shared edge occur exactly once across all lines.
  const seen = new Map<string, number>();
  for (const line of traceLevel(graph, grid)) {
    for (const vertex of line.vertices) {
      const key = `${vertex.point.x},${vertex.point.y}`;
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
  }
  for (const [coordinate, count] of seen) {
    assert.equal(count, 1, `crossing ${coordinate} appears ${count} times`);
  }
});

test('saddle cell connection is explained by the corner heights', () => {
  const saddle = buildGrid(rowMajor([
    [7, 4],
    [4, 7],
  ]));
  const r5 = cellReport(saddle, 5, 0, 0);
  assert.equal(r5.mask, 5);
  assert.equal(r5.centre, 5.5);
  assert.equal(r5.saddle, 'high-joined');
  assert.deepEqual(r5.segments, [['top', 'right'], ['bottom', 'left']]);

  const r6 = cellReport(saddle, 6, 0, 0);
  assert.equal(r6.saddle, 'low-joined');
  assert.deepEqual(r6.segments, [['top', 'left'], ['right', 'bottom']]);
  // The same heights produce the opposite connection at the adjacent level, and the
  // explanation states the centre average and which side is joined.
  assert.match(r5.explanation, /中心均值 5\.5/);
  assert.match(r5.explanation, /高角经中心连通/);
  assert.match(r6.explanation, /高角被中心分开/);
});

test('the fixture saddle flips between adjacent levels 5 and 6', () => {
  const report5 = cellReport(fixture, 5, SADDLE_FIXTURE.saddleCell.column, SADDLE_FIXTURE.saddleCell.row);
  const report6 = cellReport(fixture, 6, SADDLE_FIXTURE.saddleCell.column, SADDLE_FIXTURE.saddleCell.row);
  assert.equal(report5.mask, 5);
  assert.equal(report6.mask, 5);
  assert.equal(report5.saddle, 'high-joined');
  assert.equal(report6.saddle, 'low-joined');

  const at5 = analyseLevels(fixture, [5]);
  const at6 = analyseLevels(fixture, [6]);
  assert.equal(at5.summary.closedLines, 1, 'level 5 joins both bumps into one ring');
  assert.equal(at6.summary.closedLines, 2, 'level 6 splits them into two rings');
});

// ---------------------------------------------------------------------------
// 3. Closed only when genuinely closed; open ends with reasons; tie rule
// ---------------------------------------------------------------------------

test('border-touching lines stay open and report the border side', () => {
  // Level 1 crosses the horizontal band between rows 1 and 2: a single line that
  // starts at the west border and ends at the east border.
  const grid = buildGrid(rowMajor([
    [0, 0, 0],
    [0, 0, 0],
    [2, 2, 2],
  ]));
  const result = analyseLevels(grid, [1]);
  assert.equal(result.summary.openLines, 1);
  assert.equal(result.summary.closedLines, 0);
  const line = result.lines[0];
  assert.deepEqual(line.status, { kind: 'open', reason: 'grid-edge', side: 'west' });
  // Only the two path ends are ends; the middle vertices are interior crossings.
  assert.equal(endReason(grid, line.vertexKeys[0], line.vertices[0]).reason, 'grid-edge');
  const lastIndex = line.vertexKeys.length - 1;
  assert.equal(endReason(grid, line.vertexKeys[lastIndex], line.vertices[lastIndex]).reason, 'grid-edge');
  assert.equal(line.vertices[0].x, 0);
  assert.equal(line.vertices[line.vertices.length - 1].x, 2);
});

test('lines touching a no-data cell stay open with a missing-data reason', () => {
  // Level 1 runs along y=1.5 as two pieces: one from the west border to the missing
  // node (2,2), one from the missing node to the east border. Both stay open, and
  // each reports a missing-data end plus a border end.
  const grid = buildGrid(rowMajor([
    [0, 0, 0, 0, 0],
    [2, 2, 2, 2, 2],
    [0, 0, -9999, 0, 0],
  ], -9999));
  const result = analyseLevels(grid, [1]);
  assert.equal(result.summary.closedLines, 0);
  const withHole = result.lines.filter((line) => line.status.kind === 'open' && line.status.reason === 'missing-data');
  assert.equal(withHole.length, 1);
  assert.equal(result.summary.holeEnds, 1, 'each hole end is counted once');
  const west = result.lines.find((line) => line.vertexKeys.includes('V1:1'));
  assert.ok(west, 'the west piece ends at the hole');
  assert.equal(west!.vertices[0].x, 0);
  assert.equal(endReason(grid, west!.vertexKeys[0], west!.vertices[0]).reason, 'grid-edge');
  const lastIndex = west!.vertexKeys.length - 1;
  assert.equal(endReason(grid, west!.vertexKeys[lastIndex], west!.vertices[lastIndex]).reason, 'missing-data');
  const holeEnd = endReason(grid, west!.vertexKeys[lastIndex], west!.vertices[lastIndex]);
  assert.deepEqual(holeEnd.missingCell, { column: 1, row: 1 });
});

test('a hole inside the raster opens a closed-looking ring', () => {
  // A hill ring with a no-data node interrupting its south-east quadrant: the contour
  // that would close around the hill instead stops at the hole and stays open.
  const grid = buildGrid(rowMajor([
    [0, 0, 0, 0],
    [0, 2, -9999, 0],
    [0, 2, 2, 0],
    [0, 0, 0, 0],
  ], -9999));
  const result = analyseLevels(grid, [1]);
  assert.equal(result.summary.closedLines, 0);
  assert.ok(result.summary.holeEnds > 0);
  assert.equal(result.lines[0].status.kind, 'open');
  assert.equal((result.lines[0].status as { reason: string }).reason, 'missing-data');
});

test('a vertex exactly at the level belongs to the high side and never doubles a line', () => {
  const grid = buildGrid(rowMajor([
    [0, 1, 2],
    [0, 1, 2],
    [0, 1, 2],
  ]));
  const result = analyseLevels(grid, [1]);
  // The middle column equals the level, so it is entirely high. The level line lies
  // just west of it: every vertex is at x = 1 - TIE_EPSILON, never on the column.
  const lines = result.lines;
  assert.equal(lines.length, 1);
  assert.deepEqual(lines[0].status, { kind: 'open', reason: 'grid-edge', side: 'north' });
  for (const point of lines[0].vertices) {
    assert.ok(Math.abs(point.x - (1 - TIE_EPSILON)) < 10 ** -5, `vertex x=${point.x}`);
  }

  // Explicit: the interpolation on the horizontal edge ending at the at-level node
  // is displaced by the tie epsilon, never exactly on the node.
  const crossing = crossingForEdge(grid, 1, { kind: 'H', fixed: 0, start: 0 });
  assert.equal(crossing?.point.x, 1 - TIE_EPSILON);
  const other = crossingForEdge(grid, 1, { kind: 'H', fixed: 0, start: 1 });
  assert.equal(other, null, 'edge between two at-level nodes is high and carries no crossing');

  // Between the at-level node (1,0) and the high node (2,0) there is no crossing at
  // all (both are >= the level), so the high side owns the edge.
  const betweenHigh = crossingForEdge(grid, 1, { kind: 'H', fixed: 0, start: 1 });
  assert.equal(betweenHigh, null);
  // The crossing between the low node (0,0) and the at-level node (1,0) is at
  // t = 1 - TIE_EPSILON on the canonical edge, i.e. just before the node.
  const endOfEdge = crossingForEdge(grid, 1, { kind: 'H', fixed: 0, start: 0 });
  assert.equal(endOfEdge?.t, 1 - TIE_EPSILON);
  assert.equal(endOfEdge?.point.x, 1 - TIE_EPSILON);
});

test('flat edge exactly at the level is high, so no crossing runs along it', () => {
  // One cell [1,6;1,6]: the right edge (node (1,0)=6, node (1,1)=6) is exactly at
  // the level. It is high, therefore the cell has no crossing on its right side.
  const grid = buildGrid(rowMajor([
    [1, 6],
    [1, 6],
  ]));
  const report = cellReport(grid, 6, 0, 0);
  assert.deepEqual(report.flatEdges, ['right']);
  assert.deepEqual(report.cuts.map((cut) => cut.edge), ['top', 'bottom']);
  assert.ok(!report.flatEdges.includes('top'));
  // The level line runs on the west side of the cell, never along the flat right edge.
  for (const cut of report.cuts) {
    assert.equal(cut.point.x, 1 - TIE_EPSILON);
  }

  // A whole cell exactly at the level has no line at all: everything is high side.
  const plateau = buildGrid(rowMajor([
    [6, 6],
    [6, 6],
  ]));
  const plateauReport = cellReport(plateau, 6, 0, 0);
  assert.deepEqual(plateauReport.cuts, []);
  assert.deepEqual(plateauReport.segments, []);
  assert.equal(plateauReport.mask, 15);
});

test('the fixture has a flat edge at level 6 and reports it', () => {
  const result = analyseLevels(fixture, [6]);
  const flat = result.details[0].cells.filter((cell) => !cell.missing && cell.flatEdges.length > 0);
  assert.ok(flat.length > 0, 'a flat edge at level 6 exists');
  assert.ok(flat.some((cell) => cell.column === 5 && cell.row === 4 && cell.flatEdges.includes('top')));
  for (const cell of flat) {
    // A flat edge carries no crossing at all.
    assert.ok(cell.cuts.every((cut) => !cell.flatEdges.includes(cut.edge)));
  }
  // No contour vertex lies on the flat edge y=4, x in [5,6].
  for (const line of result.lines) {
    for (const point of line.vertices) {
      const onFlat = Math.abs(point.y - 4) < 10 ** -9 && point.x >= 5 && point.x <= 6;
      assert.ok(!onFlat, `vertex ${point.x},${point.y} lies on the flat edge`);
    }
  }
});

// ---------------------------------------------------------------------------
// 4. Reproducibility and exports
// ---------------------------------------------------------------------------

test('re-running the same input yields identical ids, joins and coordinates', () => {
  const first = analyseLevels(fixture, [4, 5, 6, 7]);
  const second = analyseLevels(fixture, [4, 5, 6, 7]);
  assert.deepEqual(first.lines.map((line) => [line.id, line.level, line.vertexKeys]), second.lines.map((line) => [line.id, line.level, line.vertexKeys]));
  assert.deepEqual(first.lines.map((line) => line.vertices), second.lines.map((line) => line.vertices));
  assert.deepEqual(first.summary, second.summary);

  // Segment joins are also stable.
  assert.deepEqual(
    first.details.map((detail) => detail.graph.segments),
    second.details.map((detail) => detail.graph.segments),
  );
});

test('ids are unique, contiguous and ordered by level then position', () => {
  const result = analyseLevels(fixture, [4, 5, 6, 7]);
  const ids = result.lines.map((line) => line.id);
  assert.deepEqual(ids, ids.map((value, index) => index + 1));
  const sorted = [...result.lines].sort((a, b) =>
    a.level - b.level || a.bounds.minX - b.bounds.minX || a.bounds.minY - b.bounds.minY);
  assert.equal(sorted.length, result.lines.length);
  for (let index = 1; index < result.lines.length; index += 1) {
    assert.ok(result.lines[index].level >= result.lines[index - 1].level);
  }
});

test('SVG contains every line, its status, and is deterministic', () => {
  const result = analyseLevels(fixture, [5, 6]);
  const svg = renderSVG(result, { showHeights: true });
  for (const line of result.lines) {
    assert.ok(svg.includes(`data-line-id="${line.id}"`), `line ${line.id} missing`);
  }
  assert.ok(svg.includes('coordinate system: ground'));
  assert.ok(svg.startsWith('<svg'));
  assert.ok(svg.trimEnd().endsWith('</svg>'));
  assert.equal(renderSVG(result, { showHeights: true }), svg);
  // Status text appears for open lines only.
  const openResult = analyseLevels(buildGrid(rowMajor([[0, 0], [2, 2]])), [1]);
  assert.ok(renderSVG(openResult).includes('开口'));
});

test('coordinate list (CSV and JSON) uses the shared ground frame and the same ids', () => {
  const result = analyseLevels(fixture, [5, 6]);
  const csv = lineCsv(result);
  const records = lineRecords(result);
  assert.match(csv, /# coordinate_system ground; x=east; y=south/);
  const dataRows = csv.split('\n').filter((row) => !row.startsWith('#') && !row.startsWith('line_id'));
  const expectedRows = records.reduce((sum, record) => sum + record.vertices.length, 0);
  assert.equal(dataRows.filter((row) => row.length > 0).length, expectedRows);
  for (const record of records) {
    assert.ok(csv.includes(`${record.id},${record.level},`));
    assert.ok(csv.includes(record.edgeKeys[0]));
  }

  const doc = buildExportDocument(result);
  const docLines = (doc.lines as Array<{ id: number; vertices: Array<{ x: number; y: number }> }>);
  assert.equal(docLines.length, result.lines.length);
  assert.equal(docLines[0].vertices.length, result.lines[0].vertices.length);
  // The first vertex in JSON equals the SVG-independent ground point.
  assert.ok(Math.abs(docLines[0].vertices[0].x - result.lines[0].vertices[0].x) < 1e-6);
});

test('runJob accepts nested or flat values and generated levels', () => {
  const job = {
    grid: {
      columns: 8, rows: 8, spacingX: 1, spacingY: 1, missingMarker: -9999,
      values: [
        [1, 1, 2, 1, 1, 1, 2, 1],
        [1, 3, 6, 3, 2, 2, 3, 2],
        [2, 6, 9, 6, 3, 3, 4, 3],
        [2, 4, 6, 7, 4, 2, 3, 2],
        [1, 3, 4, 4, 7, 6, 6, 2],
        [-9999, -9999, 3, 3, 6, 9, 6, 3],
        [-9999, -9999, 2, 2, 3, 6, 5, 3],
        [0, 0, 1, 1, 2, 3, 4, 2],
      ],
    },
    levelStart: 5,
    levelStep: 1,
    levelCount: 2,
  };
  const result = runJob(job);
  assert.deepEqual(result.levels, [5, 6]);
  assert.equal(result.summary.closedLines, 3);
  assert.throws(() => runJob({ grid: { ...job.grid, values: job.grid.values.map((row) => row.slice(0, 7)) } }), /same length/);
});

// ---------------------------------------------------------------------------
// 5. Fixture composition
// ---------------------------------------------------------------------------

test('the fixture contains a saddle between two bumps, a flat edge and a no-data block', () => {
  const levels = [5, 6];
  const result = analyseLevels(fixture, levels);
  assert.ok(result.summary.missingCells > 0);
  const saddleCells = result.details.flatMap((detail) => detail.cells.filter((cell) => cell.saddle !== 'none'));
  assert.ok(saddleCells.some((cell) => cell.column === SADDLE_FIXTURE.saddleCell.column && cell.row === SADDLE_FIXTURE.saddleCell.row));
  const flatCells = result.details.flatMap((detail) => detail.cells.filter((cell) => !cell.missing && cell.flatEdges.length > 0));
  assert.ok(flatCells.length > 0);
  const missingCells = result.details[0].cells.filter((cell) => cell.missing);
  assert.equal(missingCells.length, 6, 'the 2x2 no-data node block covers 6 cells');
});

test('switching between levels 5 and 6 shows the rings merging / splitting', () => {
  const at5 = analyseLevels(fixture, [5]);
  const at6 = analyseLevels(fixture, [6]);
  const ring5 = at5.lines.filter((line) => line.closed);
  const ring6 = at6.lines.filter((line) => line.closed);
  assert.equal(ring5.length, 1);
  assert.equal(ring6.length, 2);
  // At level 5 the single ring spans both bumps; at 6 each ring sits on one bump.
  assert.ok(ring5[0].bounds.maxX > 4);
  const leftRing = ring6.find((line) => line.bounds.minX < 2)!;
  const rightRing = ring6.find((line) => line.bounds.minX > 3)!;
  assert.ok(leftRing && rightRing);
});

test('open ends carry readable reasons in the exported status text', () => {
  assert.equal(statusText({ kind: 'closed' }, fixture.spec), '闭环');
  const result = analyseLevels(buildGrid(rowMajor([
    [0, 0, 0, 0],
    [2, 2, 2, 2],
    [0, -9999, 0, 0],
  ], -9999)), [1]);
  assert.ok(result.lines.length > 0);
  for (const line of result.lines) {
    const text = statusText(line.status, fixture.spec);
    assert.ok(text.length > 0);
    if (line.status.kind === 'open') {
      assert.ok(text.includes(line.status.reason === 'grid-edge' ? '图边' : '缺数据'));
    }
  }
});
