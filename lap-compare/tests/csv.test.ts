import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseSession } from '../src/track.js';
import { measureTrack } from '../src/model.js';
import { analyzeLap, compareLaps } from '../src/analysis.js';
import { buildDeltaCsv, buildPassCsv, csvCell, csvRow } from '../src/csv.js';

const here = dirname(fileURLToPath(import.meta.url));
const dataPath = join(here, '..', '..', 'data', 'demo-session.json');

async function demo() {
  const session = parseSession(JSON.parse(await readFile(dataPath, 'utf8')));
  const track = measureTrack(session.track);
  const laps = session.laps.map((lap) => analyzeLap(track, lap));
  const fast = laps.find((lap) => lap.lap.id === 'fast')!;
  const slow = laps.find((lap) => lap.lap.id === 'slow')!;
  return { session, track, laps, comparison: compareLaps(fast, slow) };
}

test('CSV cells quote delimiters, quotes and line breaks', () => {
  assert.equal(csvCell('plain'), 'plain');
  assert.equal(csvCell(3.5), '3.5');
  assert.equal(csvCell(null), '');
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(csvCell('line\nbreak'), '"line\nbreak"');
  assert.equal(csvRow(['a', 1, null, 'x,y']), 'a,1,,x,y'.replace('x,y', '"x,y"'));
});

test('pass CSV has one row per sector per lap, with millisecond precision', async () => {
  const { laps } = await demo();
  const csv = buildPassCsv(laps, null);
  const lines = csv.trim().split('\n');
  assert.equal(lines.length, 1 + laps.reduce((sum, lap) => sum + lap.sectors.length, 0));
  assert.match(lines[0]!, /lap_id,.*sector_id/);
  for (const line of lines.slice(1)) {
    const cells = line.split(',');
    assert.ok(cells.length >= 8);
  }
  // The pit lap has no S2 crossing, so its elapsed cell is empty.
  const pitRow = lines.find((line) => line.startsWith('pit,') && line.includes(',S2,'));
  assert.ok(pitRow !== undefined);
  const pitCells = pitRow!.split(',');
  assert.equal(pitCells[6], '', 'missing sector leaves its elapsed blank');
});

test('delta CSV compares sector by sector and refuses suspect laps', async () => {
  const { laps, comparison } = await demo();
  const csv = buildDeltaCsv(comparison);
  const lines = csv.trim().split('\n');
  assert.equal(lines.length, 1 + comparison.sectors.length);
  assert.match(lines[0]!, /reference_elapsed_ms,compare_elapsed_ms,delta_ms,verdict/);
  for (const line of lines.slice(1)) {
    const cells = line.split(',');
    assert.equal(cells.length, 7);
    assert.ok(['quicker', 'slower', 'equal'].includes(cells[6]!));
  }

  const pit = laps.find((lap) => lap.lap.id === 'pit')!;
  const blocked = buildDeltaCsv(compareLaps(laps.find((lap) => lap.lap.id === 'fast')!, pit));
  assert.equal(blocked.trim().split('\n').length, 2);
  assert.match(blocked, /not_comparable/);
  assert.equal(blocked.trim().split('\n')[1]!.split(',')[2], '');
});
