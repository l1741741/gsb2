/**
 * 确定性伪随机数生成器。
 *
 * 使用 mulberry32（32 位整数运算），同一种子产生完全相同的序列，
 * 不依赖 Math.random，保证同配置 + 同种子的重复推演逐条事件一致。
 */

export class Random {
  private state: number;

  constructor(seed: number) {
    // >>> 0 归一化为无符号 32 位整数；种子 0 也能正常工作。
    this.state = seed >>> 0;
  }

  /** 返回 [0, 2^32) 内的无符号 32 位整数。 */
  nextUint(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let z = this.state;
    z = Math.imul(z ^ (z >>> 15), z | 1);
    z ^= z + Math.imul(z ^ (z >>> 7), z | 61);
    return (z ^ (z >>> 14)) >>> 0;
  }

  /** 返回 [0, 1) 内的浮点数。 */
  nextFloat(): number {
    return this.nextUint() / 4294967296;
  }

  /**
   * 按非负整数权重做带权选择，返回被选项下标。
   * 调用方必须保证至少一个权重为正，且总权重不超过 2^32。
   * 权重为 0 的项不会被选中。
   */
  pickWeighted(weights: number[]): number {
    let total = 0;
    for (const weight of weights) total += weight;
    // 用整数抽样而非浮点，边界完全确定。
    const roll = this.nextUint() % total;
    let cursor = 0;
    for (let i = 0; i < weights.length; i += 1) {
      cursor += weights[i];
      if (roll < cursor) return i;
    }
    // 理论上不可达：整数取模必然落在 [0, total)。
    return weights.length - 1;
  }
}
