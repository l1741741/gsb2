// Deterministic simulation clock for the water proof scene.
//
// Time is kept as an integer step count and the advection phase is recomputed
// analytically from the period-change history, never accumulated per frame.
// Because both sequential play and time jumps reduce to the same integer step
// index and the same arithmetic, they produce bit-identical phases, so:
// - the same simulation time always yields the same frame (reproducible),
// - jumping to a time and playing sequentially to that time agree exactly,
// - changing the texture loop period takes effect from "now" and never shifts
//   the current phase, so the whole frame cannot jump on a period edit.

export class SimClock {
  constructor({ step = 1 / 60, period = 4 } = {}) {
    if (!(step > 0)) throw new RangeError('step must be positive');
    if (!(period > 0)) throw new RangeError('period must be positive');
    this.step = step;
    this.steps = 0;
    this.history = [{ steps: 0, period }];
  }

  get time() {
    return this.steps * this.step;
  }

  get period() {
    return this.history[this.history.length - 1].period;
  }

  // Change the loop period from the current step onward. The phase at the
  // current time is unchanged by construction (the new segment starts now).
  setPeriod(period) {
    if (!(period > 0)) throw new RangeError('period must be positive');
    const last = this.history[this.history.length - 1];
    if (last.steps === this.steps) {
      last.period = period;
    } else {
      this.history.push({ steps: this.steps, period });
    }
  }

  // Advance one fixed step. Returns the new time.
  advance() {
    this.steps += 1;
    return this.time;
  }

  // Jump to an absolute time, quantized to the nearest fixed step. Period
  // changes recorded after the target are discarded: the future timeline is
  // rebuilt from this point on.
  jumpTo(time) {
    if (!(time >= 0)) throw new RangeError('time must be non-negative');
    this.steps = Math.round(time / this.step);
    this.history = this.history.filter((entry) => entry.steps <= this.steps);
    if (this.history.length === 0) {
      throw new RangeError('time precedes the start of the period history');
    }
    return this.time;
  }

  // Advection phase in [0, 1): integral of dt/period over the history.
  phase() {
    let phase = 0;
    for (let i = 0; i < this.history.length; i += 1) {
      const start = this.history[i].steps;
      const end = i + 1 < this.history.length
        ? Math.min(this.history[i + 1].steps, this.steps)
        : this.steps;
      if (end > start) phase += ((end - start) * this.step) / this.history[i].period;
    }
    return phase % 1;
  }

  snapshot() {
    return {
      step: this.step,
      steps: this.steps,
      time: this.time,
      phase: this.phase(),
      history: this.history.map((entry) => ({ ...entry })),
    };
  }
}
