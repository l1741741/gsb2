/**
 * Shared analysis types that both the matcher and the lap analyser use.
 * Kept in one file so the two modules can import them without a cycle.
 */

import type { SampleStatus } from './matching.js';

export interface MatchedSample {
  readonly index: number;
  readonly t: number;
  readonly x: number;
  readonly y: number;
  /** Wrapped track progress in [0, totalLength), null when unplaceable. */
  readonly s: number | null;
  /** Unwrapped progress; steps across a flagged reacquire. */
  readonly u: number | null;
  /** Distance to the matched projection, null when unplaceable. */
  readonly distance: number | null;
  readonly status: SampleStatus;
  readonly note: string | null;
}

export interface GateCrossing {
  readonly gateId: string;
  /** Sector index, -1 for the start/finish line. */
  readonly gateIndex: number;
  readonly kind: 'start' | 'sector';
  /** +1 when the car crossed in the racing direction, -1 otherwise. */
  readonly direction: 1 | -1;
  /** Absolute sample-clock time of the interpolated crossing. */
  readonly time: number;
  /** Parameter along the raw car segment, 0..1. */
  readonly pathT: number;
  readonly fromSample: number;
  readonly point: { readonly x: number; readonly y: number };
}
