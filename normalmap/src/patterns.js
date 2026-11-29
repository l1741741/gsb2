// 可生成的验证高度图：水平面、线性斜坡、跨缝周期波形。
// 每个图形同时给出解析导数（每物理单位），测试与 CLI 自检可以据此
// 直接核对 Sobel 数值与灯光方向，而不依赖目视判断。
//
// 所有图形输出统一结构：
//   { width, height, rgba, heightRange, physicalSize, derivativeAt(x, y) }
// derivativeAt 返回 { dhdx, dhdyImage }，单位为 高度单位/长度单位，
// dhdyImage 的方向与图像 y 轴一致（向下为正）。

import { DEFAULT_ALPHA_THRESHOLD } from './heightfield.js';

function grayPixel(value) {
  const g = Math.max(0, Math.min(255, Math.round(value)));
  return [g, g, g, 255];
}

function buildImage(width, height, pixelFn) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const p = (y * width + x) * 4;
      const pixel = pixelFn(x, y);
      rgba[p] = pixel[0];
      rgba[p + 1] = pixel[1];
      rgba[p + 2] = pixel[2];
      rgba[p + 3] = pixel[3];
    }
  }
  return rgba;
}

// 水平面：全图同一灰度，解析梯度恒为 0，法线必须恒为 (0,0,1)。
// 可选 hole 挖出一个透明无数据点，用于验证无效格处理。
export function planePattern(options = {}) {
  const width = options.width ?? 16;
  const height = options.height ?? 16;
  const physicalSize = options.physicalSize ?? { width: 100, height: 100 };
  const heightRange = options.heightRange ?? [0, 10];
  const level = options.level ?? 0.5; // 0..1 灰度比例
  const hole = options.hole ?? null; // { x, y }
  const rgba = buildImage(width, height, (x, y) => {
    if (hole && x === hole.x && y === hole.y) return [0, 0, 0, 0];
    return grayPixel(level * 255);
  });
  return {
    width, height, rgba, physicalSize, heightRange,
    alphaThreshold: DEFAULT_ALPHA_THRESHOLD,
    derivativeAt: () => ({ dhdx: 0, dhdyImage: 0 }),
  };
}

// 线性斜坡：高度沿图像 x 方向从 heightRange[0] 线性增长到 heightRange[1]。
// 解析 dhdx = 高度跨度 / 实物宽度，dhdyImage = 0。
export function rampPattern(options = {}) {
  const width = options.width ?? 32;
  const height = options.height ?? 16;
  const physicalSize = options.physicalSize ?? { width: 200, height: 100 };
  const heightRange = options.heightRange ?? [0, 12];
  const [hMin, hMax] = heightRange;
  const span = hMax - hMin;
  const rgba = buildImage(width, height, (x) => {
    const t = x / (width - 1);
    return grayPixel(t * 255);
  });
  const dhdx = span / physicalSize.width;
  return {
    width, height, rgba, physicalSize, heightRange,
    alphaThreshold: DEFAULT_ALPHA_THRESHOLD,
    // 内部格严格线性；边缘格的 Sobel 因夹边/环绕会偏离，测试时只核对内部。
    derivativeAt: () => ({ dhdx, dhdyImage: 0 }),
  };
}

// 跨缝波形：h(x) = 中心高度 + 振幅 * sin(2π * cycles * x / width)。
// cycles 为整数时波形周期整除图像宽度，tile 模式下左右边界完全连续，
// 是验证“重复铺贴不出现假沟槽”的标准图形。
export function wavePattern(options = {}) {
  const width = options.width ?? 64;
  const height = options.height ?? 32;
  const physicalSize = options.physicalSize ?? { width: 300, height: 150 };
  const heightRange = options.heightRange ?? [0, 12];
  const cycles = options.cycles ?? 2;
  if (!Number.isInteger(cycles) || cycles < 1) {
    throw new RangeError('cycles 必须是正整数，才能保证跨缝周期闭合');
  }
  const [hMin, hMax] = heightRange;
  const mid = (hMin + hMax) / 2;
  const amplitude = (hMax - hMin) / 2;
  const heightAt = (x) => mid + amplitude * Math.sin((2 * Math.PI * cycles * x) / width);
  const rgba = buildImage(width, height, (x, y) => {
    const t = (heightAt(x) - hMin) / (hMax - hMin);
    return grayPixel(t * 255);
  });
  return {
    width, height, rgba, physicalSize, heightRange,
    alphaThreshold: DEFAULT_ALPHA_THRESHOLD,
    heightAt,
    derivativeAt: (x) => ({
      dhdx: amplitude * (2 * Math.PI * cycles / width)
        * Math.cos((2 * Math.PI * cycles * x) / width)
        * (width / physicalSize.width),
      dhdyImage: 0,
    }),
  };
}
