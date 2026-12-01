// Exact rational arithmetic for the clockwork puzzle.
//
// Every shaft rotation is a signed rational number of turns. BigInt
// numerators/denominators mean a dial never drifts after repeated turns or
// reversals: 5/12 of a turn stays 5/12 forever, no matter how many steps were
// taken. Floating point is used only for drawing, never for state or winning.

export const ONE = Object.freeze({ n: 1n, d: 1n });

function absBigInt(value) {
  return value < 0n ? -value : value;
}

export function gcdBigInt(a, b) {
  let x = absBigInt(a);
  let y = absBigInt(b);
  while (y !== 0n) {
    const remainder = x % y;
    x = y;
    y = remainder;
  }
  return x === 0n ? 1n : x;
}

function toBigInt(value, name) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new TypeError(`${name} must be a safe integer`);
    }
    return BigInt(value);
  }
  if (typeof value === 'string' && /^[+-]?\d+$/.test(value)) return BigInt(value);
  throw new TypeError(`${name} must be an integer`);
}

export function rat(numerator, denominator = 1n) {
  let n = toBigInt(numerator, 'numerator');
  let d = toBigInt(denominator, 'denominator');
  if (d === 0n) throw new RangeError('denominator must not be zero');
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  const factor = gcdBigInt(n, d);
  return Object.freeze({ n: n / factor, d: d / factor });
}

export function add(a, b) {
  return rat(a.n * b.d + b.n * a.d, a.d * b.d);
}

export function sub(a, b) {
  return rat(a.n * b.d - b.n * a.d, a.d * b.d);
}

export function mul(a, b) {
  return rat(a.n * b.n, a.d * b.d);
}

export function div(a, b) {
  if (b.n === 0n) throw new RangeError('cannot divide by zero');
  return rat(a.n * b.d, a.d * b.n);
}

export function neg(a) {
  return rat(-a.n, a.d);
}

export function sign(a) {
  return a.n === 0n ? 0 : a.n < 0n ? -1 : 1;
}

export function eql(a, b) {
  return a.n === b.n && a.d === b.d;
}

export function isInteger(a) {
  return a.d === 1n;
}

function floorDiv(n, d) {
  const quotient = n / d;
  const remainder = n % d;
  return remainder !== 0n && remainder < 0n ? quotient - 1n : quotient;
}

// Wrap a tick count onto a dial with `period` ticks, returning a value in
// [0, period). This operates on ticks, not turns: a reading of -60 on an
// 8-tick dial is 4, regardless of how many shaft turns produced it.
export function wrapTicks(ticks, period) {
  const p = toBigInt(period, 'period');
  if (p <= 0n) throw new RangeError('period must be positive');
  const turns = floorDiv(ticks.n, ticks.d * p);
  return rat(ticks.n - turns * ticks.d * p, ticks.d);
}

export function format(a) {
  return a.d === 1n ? `${a.n}` : `${a.n}/${a.d}`;
}

// Exact fractional digit display for ratio readouts. `maxDigits` is a display
// limit only; the underlying value remains exact.
export function formatDecimal(a, maxDigits = 4) {
  if (a.d === 1n) return `${a.n}`;
  const negative = a.n < 0n;
  const numerator = negative ? -a.n : a.n;
  const whole = numerator / a.d;
  let remainder = numerator % a.d;
  let digits = '';
  for (let index = 0; index < maxDigits && remainder !== 0n; index += 1) {
    remainder *= 10n;
    digits += `${remainder / a.d}`;
    remainder %= a.d;
  }
  const signText = negative ? '−' : '';
  return `${signText}${whole}${digits ? `.${digits}` : ''}`;
}

// Evenly spaced tick angles on a dial, starting at twelve o'clock. Drawing
// only: the returned angles are floats and never feed back into game state.
export function equidistant(count) {
  const n = Number(toBigInt(count, 'count'));
  if (!Number.isSafeInteger(n) || n <= 0) throw new RangeError('count must be a positive integer');
  return Array.from({ length: n }, (_, index) => -Math.PI / 2 + (index / n) * Math.PI * 2);
}
