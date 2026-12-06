/**
 * 精确有理数：所有概率运算均使用 bigint 分子/分母，保证整数权重下结果可手算复核。
 * 分数在构造时约分；分母恒为正。
 */
export class Fraction {
  readonly num: bigint;
  readonly den: bigint;

  constructor(num: bigint, den: bigint = 1n) {
    if (den === 0n) throw new Error('Fraction: 分母为 0');
    if (den < 0n) {
      num = -num;
      den = -den;
    }
    if (num !== 0n) {
      const g = gcd(num < 0n ? -num : num, den);
      num /= g;
      den /= g;
    } else {
      den = 1n;
    }
    this.num = num;
    this.den = den;
  }

  static ZERO = new Fraction(0n);
  static ONE = new Fraction(1n);

  add(other: Fraction): Fraction {
    return new Fraction(
      this.num * other.den + other.num * this.den,
      this.den * other.den,
    );
  }

  sub(other: Fraction): Fraction {
    return new Fraction(
      this.num * other.den - other.num * this.den,
      this.den * other.den,
    );
  }

  mul(other: Fraction): Fraction {
    return new Fraction(this.num * other.num, this.den * other.den);
  }

  div(other: Fraction): Fraction {
    if (other.num === 0n) throw new Error('Fraction: 除以 0');
    return new Fraction(this.num * other.den, this.den * other.num);
  }

  /** 连加工具。 */
  sumList(list: Fraction[]): Fraction {
    return list.reduce((acc, f) => acc.add(f), Fraction.ZERO);
  }

  isZero(): boolean {
    return this.num === 0n;
  }

  equals(other: Fraction): boolean {
    return this.num === other.num && this.den === other.den;
  }

  /** 百分比，保留指定小数位（仅用于展示，不参与运算）。 */
  toPercent(digits = 4): string {
    const scaled =
      (this.num * 100n * 10n ** BigInt(digits) * 2n + this.den) /
      (this.den * 2n);
    const s = scaled.toString();
    const whole = s.slice(0, s.length - digits) || '0';
    const frac = s.slice(s.length - digits).padStart(digits, '0');
    return `${whole}.${frac}%`;
  }

  /** "分子/分母"，整数时省略 /1。 */
  toFractionString(): string {
    return this.den === 1n ? this.num.toString() : `${this.num}/${this.den}`;
  }

  toString(): string {
    return this.toFractionString();
  }
}

export function gcd(a: bigint, b: bigint): bigint {
  a = a < 0n ? -a : a;
  b = b < 0n ? -b : b;
  while (b !== 0n) {
    [a, b] = [b, a % b];
  }
  return a;
}

/** 权重列表 -> 每项权重/总权重 的精确分数。 */
export function weightFractions(weights: bigint[]): Fraction[] {
  const total = weights.reduce((a, b) => a + b, 0n);
  if (total === 0n) return weights.map(() => Fraction.ZERO);
  return weights.map((w) => new Fraction(w, total));
}
