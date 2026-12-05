import type { BlockTiming, Clock, ReadTiming, TimingTable } from './types.ts';

/** Rejection produced by a read whose timing says `fail`. */
export class ReadFailure extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'ReadFailure';
  }
}

/**
 * Scheduling clock for block reads. The scene owns all timers; the load
 * controller only sees a promise that resolves after `timing.delayMs` or
 * rejects when `timing.fail` is set. Nothing in the controller reads the wall
 * clock, so a caller decides exactly when each read settles.
 */
export class ManualClock implements Clock {
  #time = 0;
  #nextTicket = 0;
  #queue: { due: number; ticket: number; resolve(): void; reject(error: Error): void; fail: boolean; reason: string }[] = [];

  now(): number {
    return this.#time;
  }

  schedule(timing: ReadTiming): Promise<void> {
    const delay = timing.delayMs ?? 0;
    if (!Number.isFinite(delay) || delay < 0) {
      throw new TypeError('delayMs must be a finite non-negative number');
    }
    const ticket = this.#nextTicket++;
    return new Promise((resolve, reject) => {
      this.#queue.push({ due: this.#time + delay, ticket, resolve, reject, fail: timing.fail === true, reason: timing.reason ?? 'read rejected' });
    });
  }

  /**
   * Advance simulated time and settle every read that is now due.
   * Reads settle in due-time order; equal due times settle in request order.
   * Returns the number of reads settled.
   */
  advance(ms: number): number {
    if (!Number.isFinite(ms) || ms < 0) {
      throw new TypeError('advance(ms) needs a finite non-negative number');
    }
    this.#time += ms;
    let settled = 0;
    while (true) {
      let index = -1;
      for (let i = 0; i < this.#queue.length; i++) {
        const candidate = this.#queue[i]!;
        if (candidate.due > this.#time) continue;
        const best = index === -1 ? null : this.#queue[index]!;
        if (!best || candidate.due < best.due || (candidate.due === best.due && candidate.ticket < best.ticket)) {
          index = i;
        }
      }
      if (index === -1) break;
      const item = this.#queue.splice(index, 1)[0]!;
      if (item.fail) item.reject(new ReadFailure(item.reason));
      else item.resolve();
      settled += 1;
    }
    return settled;
  }

  /** Settle reads one at a time in due order, moving simulated time to each due time. */
  runToIdle(limit = 1000): number {
    let steps = 0;
    while (this.peekDue() !== null) {
      const due = this.peekDue()!;
      if (due > this.#time) this.#time = due;
      this.advance(0);
      if (++steps > limit) throw new Error('reads do not settle');
    }
    return steps;
  }

  /** Earliest simulated time at which some read is due, or null when idle. */
  peekDue(): number | null {
    let due: number | null = null;
    for (const item of this.#queue) {
      if (due === null || item.due < due) due = item.due;
    }
    return due;
  }

  /** Reads still waiting for time to pass. */
  get pendingReads(): number {
    return this.#queue.length;
  }
}

/** Resolve which timing applies to request `seq` (1-based) for a block. */
export function timingFor(table: TimingTable, blockId: string, seq: number, fallback: ReadTiming): ReadTiming {
  const configured: BlockTiming | undefined = table[blockId] ?? table['*'];
  if (Array.isArray(configured)) return (configured as readonly ReadTiming[])[seq - 1] ?? fallback;
  return (configured as ReadTiming | undefined) ?? fallback;
}
