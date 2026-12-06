/**
 * CSV export for sector passes and lap deltas.
 *
 * Cells are quoted only when needed; timestamps are exported both as offsets
 * from the lap's start line and as absolute sample-clock milliseconds so the
 * file can be cross-checked against the raw recording.
 */

import type { LapAnalysis, LapComparison } from './analysis.js';

/** Quote a CSV cell when it contains a delimiter, quote or line break. */
export function csvCell(value: string | number | null): string {
  if (value === null) return '';
  const text = String(value);
  if (/[",\n\r]/.test(text)) return `"${text.replaceAll('"', '""')}"`;
  return text;
}

export function csvRow(cells: readonly (string | number | null)[]): string {
  return cells.map(csvCell).join(',');
}

/** Format milliseconds with three decimals, keeping CSV machine-readable. */
export function ms(value: number | null): number | null {
  return value === null ? null : Math.round(value * 1000) / 1000;
}

export const PASS_CSV_HEADER = [
  'lap_id',
  'lap_label',
  'lap_status',
  'sector_id',
  'kind',
  'sector_progress',
  'elapsed_ms',
  'absolute_ms',
  'delta_vs_reference_ms',
  'note',
];

/**
 * Pass times for every analysed lap. Deltas are filled in only for a valid
 * reference/compare pair; suspect laps keep their times and reasons so the
 * file still explains why no delta was produced.
 */
export function buildPassCsv(
  laps: readonly LapAnalysis[],
  comparison: LapComparison | null,
): string {
  const rows: string[] = [csvRow(PASS_CSV_HEADER)];
  for (const lap of laps) {
    const pass = {
      reference: comparison?.reference.lap.id === lap.lap.id ? comparison.reference : null,
      compare: comparison?.compare.lap.id === lap.lap.id ? comparison.compare : null,
    };
    for (const sector of lap.sectors) {
      let delta: number | null = null;
      if (comparison?.comparable && sector.crossing && sector.elapsed !== null) {
        const other = comparison.sectors.find((entry) => entry.gate.id === sector.gate.id);
        if (other) {
          // Delays relative to the reference lap, so the reference is 0 and a
          // positive number always means "lost time here".
          delta = pass.compare ? other.delta : 0;
        }
      }
      rows.push(csvRow([
        lap.lap.id,
        lap.lap.label,
        lap.status === 'valid' ? 'valid' : 'suspect',
        sector.gate.id,
        'sector',
        Math.round(sector.gate.progress * 1000) / 1000,
        ms(sector.elapsed),
        ms(sector.crossing?.time ?? null),
        ms(lap.startCrossing?.time ?? null),
        ms(delta),
        lap.reasons.join('；'),
      ]));
    }
  }
  return `${rows.join('\n')}\n`;
}

export const DELTA_CSV_HEADER = [
  'reference_lap',
  'compare_lap',
  'sector_id',
  'reference_elapsed_ms',
  'compare_elapsed_ms',
  'delta_ms',
  'verdict',
];

/** Sector-by-sector deltas; empty (header only) when a lap is not comparable. */
export function buildDeltaCsv(comparison: LapComparison): string {
  const rows: string[] = [csvRow(DELTA_CSV_HEADER)];
  if (!comparison.comparable) {
    rows.push(csvRow([
      comparison.reference.lap.id,
      comparison.compare.lap.id,
      '',
      '',
      '',
      '',
      'not_comparable',
    ]));
    return `${rows.join('\n')}\n`;
  }
  for (const sector of comparison.sectors) {
    rows.push(csvRow([
      comparison.reference.lap.id,
      comparison.compare.lap.id,
      sector.gate.id,
      Math.round(sector.referenceElapsed * 1000) / 1000,
      Math.round(sector.compareElapsed * 1000) / 1000,
      Math.round(sector.delta * 1000) / 1000,
      sector.delta < 0 ? 'quicker' : sector.delta > 0 ? 'slower' : 'equal',
    ]));
  }
  return `${rows.join('\n')}\n`;
}
