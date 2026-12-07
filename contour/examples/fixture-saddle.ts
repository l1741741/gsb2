/**
 * Small hand-made elevation raster used by the preview and the tests.
 *
 * 8 columns x 8 rows, 1 m spacing, ground origin (0,0), Y grows south.
 *
 * Features placed on purpose:
 *   - two diagonal bumps: A around node (2,2) (peak 9) and B around node (5,5)
 *     (peak 9), separated by a single saddle cell at (3,3);
 *   - the saddle cell (3,3) has corners TL=7, TR=4, BR=7, BL=4 (centre 5.5).
 *     At level 5 the high corners are joined through the centre (5.5 >= 5), so
 *     A and B belong to one high region and their rings merge into one loop.
 *     At level 6 the high corners are separated (5.5 < 6), so A and B split
 *     into two closed rings. The two levels are adjacent, so switching between
 *     them demonstrates exactly the merge / split the preview is for;
 *   - node (3,2) is exactly 6.0 (a vertex exactly at the level) to exercise the
 *     tie rule;
 *   - nodes (5,4) and (6,4) are both exactly 6.0: a flat edge exactly at a level;
 *   - a no-data block: nodes (0,5), (1,5), (0,6), (1,6) are null (4 cells), so
 *     contours that reach it stay open with a recorded hole reason.
 */
export const SADDLE_FIXTURE = {
  name: 'saddle-fixture',
  columns: 8,
  rows: 8,
  spacingX: 1,
  spacingY: 1,
  originX: 0,
  originY: 0,
  missingMarker: null,
  /** Row-major heights; null means no data. */
  values: [
    [1, 1, 2, 1, 1, 1, 2, 1], // row 0
    [1, 3, 6, 3, 2, 2, 3, 2], // row 1
    [2, 6, 9, 6, 3, 3, 4, 3], // row 2
    [2, 4, 6, 7, 4, 2, 3, 2], // row 3
    [1, 3, 4, 4, 7, 6, 6, 2], // row 4  (5,4) and (6,4) are the flat edge at 6
    [1, 2, 3, 3, 6, 9, 6, 3], // row 5
    [0, 1, 2, 2, 3, 6, 5, 3], // row 6
    [0, 0, 1, 1, 2, 3, 4, 2], // row 7
  ],
  /** Null nodes as [column, row]. */
  missing: [[0, 5], [1, 5], [0, 6], [1, 6]],
  /** The saddle cell that flips between levels 5 and 6. */
  saddleCell: { column: 3, row: 3 },
};

/** Flattened row-major values with the no-data block applied. */
export function fixtureValues(): Array<number | null> {
  const flat: Array<number | null> = [];
  for (let row = 0; row < SADDLE_FIXTURE.rows; row += 1) {
    for (let column = 0; column < SADDLE_FIXTURE.columns; column += 1) {
      const isMissing = SADDLE_FIXTURE.missing.some(([c, r]) => c === column && r === row);
      flat.push(isMissing ? null : SADDLE_FIXTURE.values[row][column]);
    }
  }
  return flat;
}
