/**
 * Human-readable edge key labels shared by exports and the preview.
 *
 * Internal keys are "H<row>:<col>" for a horizontal raster edge and
 * "V<col>:<row>" for a vertical one, where the second number is the first
 * node. The labels below keep the same information but are easier to read in a
 * coordinate list.
 */

import { type EdgeRef, parseEdgeKey } from './squares.ts';

export function edgeKeyLabel(key: string): string {
  const ref = parseEdgeKey(key);
  return ref.kind === 'H' ? `H(${ref.start},${ref.fixed})` : `V(${ref.fixed},${ref.start})`;
}

export function edgeRefLabel(ref: EdgeRef): string {
  return ref.kind === 'H' ? `H(${ref.start},${ref.fixed})` : `V(${ref.fixed},${ref.start})`;
}
