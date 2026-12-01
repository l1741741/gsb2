// 确定性数值/形态工具：不依赖 Math.random()，测试结果可复现。

/** mulberry32 PRNG，种子相同时序列完全一致 */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 高斯近似（Box-Muller），用于合成测量噪声 */
export function gaussian(rand) {
  let u = 0, v = 0;
  while (u === 0) u = rand();
  while (v === 0) v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

export function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

/** 四邻域连通域标注，返回 {labels, count}，labels 中 0 表示背景（mask=false） */
export function labelComponents(mask, width, height) {
  const labels = new Int32Array(width * height);
  let count = 0;
  const stack = [];
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i] || labels[i] !== 0) continue;
    count++;
    labels[i] = count;
    stack.push(i);
    while (stack.length) {
      const p = stack.pop();
      const x = p % width, y = (p / width) | 0;
      if (x > 0) { const q = p - 1; if (mask[q] && labels[q] === 0) { labels[q] = count; stack.push(q); } }
      if (x + 1 < width) { const q = p + 1; if (mask[q] && labels[q] === 0) { labels[q] = count; stack.push(q); } }
      if (y > 0) { const q = p - width; if (mask[q] && labels[q] === 0) { labels[q] = count; stack.push(q); } }
      if (y + 1 < height) { const q = p + width; if (mask[q] && labels[q] === 0) { labels[q] = count; stack.push(q); } }
    }
  }
  return { labels, count };
}

/**
 * 多源 BFS 最近源填充（4 邻域，距离相同取先入队源，确定性）。
 * @param {Uint8Array} needFill 1 = 需要被填充
 * @param {Int32Array|null} sourceLabel 每个源像素的标签（-1 = 非源）；
 *        填充像素会继承最近源的标签
 * @returns {Int32Array} 每个像素对应的源标签，无源可达时为 -1
 */
export function nearestSourceFill(needFill, sourceLabel, width, height) {
  const n = width * height;
  const assigned = new Int32Array(n).fill(-1);
  const queue = new Int32Array(n);
  let head = 0, tail = 0;
  for (let i = 0; i < n; i++) {
    // labels 中 0 是背景（非源），偏移 +1 后 0 保留给“无源”语义
    if (sourceLabel && sourceLabel[i] > 0) {
      assigned[i] = sourceLabel[i] + 1;
      queue[tail++] = i;
    }
  }
  while (head < tail) {
    const p = queue[head++];
    const x = p % width, y = (p / width) | 0;
    const tryPush = (q) => {
      // 距离场可穿过任意像素传播，使被填充区包围的孤岛也能拿到最近源标签
      if (assigned[q] === -1) {
        assigned[q] = assigned[p];
        queue[tail++] = q;
      }
    };
    // 8 邻域：对角步长可穿过 4 邻域会被阻断的窄带
    for (let dy = -1; dy <= 1; dy++) {
      const yy = y + dy;
      if (yy < 0 || yy >= height) continue;
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const xx = x + dx;
        if (xx < 0 || xx >= width) continue;
        tryPush(yy * width + xx);
      }
    }
  }
  return assigned;
}

/**
 * 按连通域汇总面积与包围盒。
 * @returns {Array<{label:number,count:number,minX:number,minY:number,maxX:number,maxY:number}>}
 */
export function componentStats(labels, count, width, height) {
  const stats = new Array(count + 1);
  for (let l = 1; l <= count; l++) {
    stats[l] = { label: l, count: 0, minX: width, minY: height, maxX: -1, maxY: -1 };
  }
  for (let i = 0; i < labels.length; i++) {
    const l = labels[i];
    if (l === 0) continue;
    const s = stats[l];
    s.count++;
    const x = i % width, y = (i / width) | 0;
    if (x < s.minX) s.minX = x;
    if (x > s.maxX) s.maxX = x;
    if (y < s.minY) s.minY = y;
    if (y > s.maxY) s.maxY = y;
  }
  return stats.slice(1).sort((a, b) => b.count - a.count);
}
