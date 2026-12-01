// 零依赖的可分离高斯模糊（边界按 clamp 处理），用于掩码羽化、
// 明暗场平滑与局部背景估计。全部为确定性纯函数。

function gaussianKernel(sigma) {
  const s = Math.max(sigma, 0.05);
  const radius = Math.max(1, Math.ceil(s * 3));
  const kernel = new Float32Array(radius * 2 + 1);
  let sum = 0;
  const twoSigmaSq = 2 * s * s;
  for (let k = -radius; k <= radius; k += 1) {
    const w = Math.exp(-(k * k) / twoSigmaSq);
    kernel[k + radius] = w;
    sum += w;
  }
  for (let i = 0; i < kernel.length; i += 1) kernel[i] /= sum;
  return { kernel, radius };
}

/** 对单通道 Float32 平面做高斯模糊，返回新数组。 */
export function blurGray(src, width, height, sigma) {
  if (sigma <= 0) return new Float32Array(src);
  const { kernel, radius } = gaussianKernel(sigma);
  const tmp = new Float32Array(width * height);
  const dst = new Float32Array(width * height);

  // 水平方向
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      let acc = 0;
      for (let k = -radius; k <= radius; k += 1) {
        let xx = x + k;
        if (xx < 0) xx = 0;
        else if (xx >= width) xx = width - 1;
        acc += src[row + xx] * kernel[k + radius];
      }
      tmp[row + x] = acc;
    }
  }
  // 垂直方向
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let acc = 0;
      for (let k = -radius; k <= radius; k += 1) {
        let yy = y + k;
        if (yy < 0) yy = 0;
        else if (yy >= height) yy = height - 1;
        acc += tmp[yy * width + x] * kernel[k + radius];
      }
      dst[y * width + x] = acc;
    }
  }
  return dst;
}

/** 对交错三通道 Float32 RGB 做高斯模糊，返回新的 {width,height,data}。 */
export function blurRGB(rgb, sigma) {
  const { width, height } = rgb;
  const src = rgb.data;
  if (sigma <= 0) return { width, height, data: new Float32Array(src) };
  const { kernel, radius } = gaussianKernel(sigma);
  const tmp = new Float32Array(src.length);
  const dst = new Float32Array(src.length);
  const channels = 3;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const di = (y * width + x) * channels;
      for (let c = 0; c < channels; c += 1) {
        let acc = 0;
        for (let k = -radius; k <= radius; k += 1) {
          let xx = x + k;
          if (xx < 0) xx = 0;
          else if (xx >= width) xx = width - 1;
          acc += src[(y * width + xx) * channels + c] * kernel[k + radius];
        }
        tmp[di + c] = acc;
      }
    }
  }
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const di = (y * width + x) * channels;
      for (let c = 0; c < channels; c += 1) {
        let acc = 0;
        for (let k = -radius; k <= radius; k += 1) {
          let yy = y + k;
          if (yy < 0) yy = 0;
          else if (yy >= height) yy = height - 1;
          acc += tmp[(yy * width + x) * channels + c] * kernel[k + radius];
        }
        dst[di + c] = acc;
      }
    }
  }
  return { width, height, data: dst };
}

/** 对 8bit RGB 光栅做轻量高斯模糊（用于浏览器端可选预处理等）。 */
export function blurRaster8(raster, sigma) {
  const { width, height, channels, data } = raster;
  const asFloat = { width, height, data: new Float32Array(width * height * channels) };
  for (let i = 0; i < data.length; i += 1) asFloat.data[i] = data[i];
  const blurred = channels === 3 ? blurRGB(asFloat, sigma) : blurGrayPlaneChannels(asFloat, channels, sigma);
  const out = new Uint8Array(data.length);
  for (let i = 0; i < out.length; i += 1) {
    const v = Math.round(blurred.data[i]);
    out[i] = v < 0 ? 0 : v > 255 ? 255 : v;
  }
  return { width, height, channels, data: out };
}

function blurGrayPlaneChannels(rgb, channels, sigma) {
  // 兜底：单/双/四通道按平面分别模糊（本工具主链路不使用）。
  const { width, height, data } = rgb;
  const out = new Float32Array(data.length);
  for (let c = 0; c < channels; c += 1) {
    const plane = new Float32Array(width * height);
    for (let p = 0; p < width * height; p += 1) plane[p] = data[p * channels + c];
    const bp = blurGray(plane, width, height, sigma);
    for (let p = 0; p < width * height; p += 1) out[p * channels + c] = bp[p];
  }
  return { width, height, data: out };
}
