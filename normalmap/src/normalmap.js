// 高度场 -> 切线空间法线贴图。
//
// 坐标约定（关键，决定 G 通道的符号）：
//   图像坐标 x 向右、y 向下；物理单位与 heightRange 相同（如 mm）。
//   GL 风格切线空间（OpenGL / Blender GLSL / Unity / three.js / glTF）：
//     X 向右、Y 向上、Z 向外（朝观察者），是右手坐标系。
//   DX 风格切线空间（DirectX / Unreal，默认设置）：
//     X 向右、Y 向下、Z 向外，是左手坐标系。
//   两者只有 G 通道符号相反。
//
// 物理尺度：
//   像素间距 sx = physicalSize.width / 像素宽，sy = physicalSize.height / 像素高。
//   Sobel 先得到“每像素”的高度差，再除以像素间距换算成“每毫米”梯度。
//   同一张高度图贴到更大的物体上，像素间距变大、坡度变缓——这正是
//   “同一高度图在不同大小物体上凹凸完全不同”的来源，必须显式输入实物尺寸。

export const EDGE_TILE = 'tile';
export const EDGE_CLAMP = 'clamp';
export const CONVENTION_GL = 'gl'; // Y 向上
export const CONVENTION_DX = 'dx'; // Y 向下

function sampleAt(field, x, y, mode) {
  const { width, height, values, valid } = field;
  let sx = x;
  let sy = y;
  if (mode === EDGE_TILE) {
    // 环绕铺贴：左边界的邻居取自右边界，重复铺贴时接缝连续。
    sx = (x + width) % width;
    sy = (y + height) % height;
  } else {
    // 非平铺：夹到边缘像素，超出部分重复边界值。
    sx = Math.max(0, Math.min(width - 1, x));
    sy = Math.max(0, Math.min(height - 1, y));
  }
  const index = sy * width + sx;
  // 无数据点不参与梯度：返回 null，由调用方用中心高度替代（零高度差）。
  return valid[index] ? values[index] : null;
}

// Sobel 3x3，返回以物理单位表示的梯度 dh/dx、dh/dy（高度单位 / 长度单位）。
function sobel(field, x, y, mode, pixelSizeX, pixelSizeY) {
  let gx = 0;
  let gy = 0;
  const centerHeight = field.values[y * field.width + x];
  for (let oy = -1; oy <= 1; oy += 1) {
    for (let ox = -1; ox <= 1; ox += 1) {
      if (ox === 0 && oy === 0) continue;
      const sampled = sampleAt(field, x + ox, y + oy, mode);
      const h = sampled === null ? centerHeight : sampled;
      const weightX = ox * (oy === 0 ? 2 : 1);
      const weightY = oy * (ox === 0 ? 2 : 1);
      gx += weightX * h;
      gy += weightY * h;
    }
  }
  // Sobel 核的公共因子 1/8；再除以像素间距换成每物理单位的高度变化。
  return {
    dhdx: (gx / 8) / pixelSizeX,
    dhdyImage: (gy / 8) / pixelSizeY,
  };
}

// 计算每像素法线（GL 约定向量：x 向右、y 向上、z 向外）及原始梯度。
// 选项：
//   physicalSize: { width, height } 样品实物宽高，单位与 heightRange 相同
//   edgeMode: 'tile'（默认，环绕铺贴）或 'clamp'（夹边，非平铺）
export function computeNormals(field, options = {}) {
  const { width, height } = field;
  const physicalSize = options.physicalSize;
  if (!physicalSize || !Number.isFinite(physicalSize.width) || !Number.isFinite(physicalSize.height)) {
    throw new TypeError('physicalSize 必须包含有限的 width 与 height');
  }
  if (!(physicalSize.width > 0) || !(physicalSize.height > 0)) {
    throw new RangeError('physicalSize 的 width 与 height 必须为正数');
  }
  const edgeMode = options.edgeMode ?? EDGE_TILE;
  if (edgeMode !== EDGE_TILE && edgeMode !== EDGE_CLAMP) {
    throw new RangeError("edgeMode 只能是 'tile' 或 'clamp'");
  }
  const pixelSizeX = physicalSize.width / width;
  const pixelSizeY = physicalSize.height / height;
  const count = width * height;
  const nx = new Float32Array(count);
  const ny = new Float32Array(count);
  const nz = new Float32Array(count);
  const gradients = new Float32Array(count * 2); // [dhdx, dhdyImage]
  const valid = new Uint8Array(count);

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      if (!field.valid[i]) {
        // 无数据点：输出平坦法线占位，Alpha 在编码阶段保持 0。
        nx[i] = 0; ny[i] = 0; nz[i] = 1;
        continue;
      }
      valid[i] = 1;
      const { dhdx, dhdyImage } = sobel(field, x, y, edgeMode, pixelSizeX, pixelSizeY);
      gradients[i * 2] = dhdx;
      gradients[i * 2 + 1] = dhdyImage;
      // 图像 y 向下而 GL 切线空间 y 向上，故 y 分量取负号。
      let vx = -dhdx;
      let vy = dhdyImage;
      let vz = 1;
      const len = Math.hypot(vx, vy, vz);
      vx /= len; vy /= len; vz /= len;
      nx[i] = vx; ny[i] = vy; nz[i] = vz;
    }
  }
  return { width, height, nx, ny, nz, gradients, valid, convention: CONVENTION_GL, edgeMode };
}

// 法线向量 -> 8 位 RGBA。无数据格 RGB 写平坦法线 (128,128,255)、Alpha=0；
// 有效格 Alpha=255。这样透明格即使被误采样也不会带入偏色。
export function encodeNormalMap(normals, convention = CONVENTION_GL) {
  if (convention !== CONVENTION_GL && convention !== CONVENTION_DX) {
    throw new RangeError("convention 只能是 'gl' 或 'dx'");
  }
  const { width, height, nx, ny, nz, valid } = normals;
  const rgba = new Uint8ClampedArray(width * height * 4);
  const encode = (v) => Math.round((v * 0.5 + 0.5) * 255);
  for (let i = 0; i < width * height; i += 1) {
    const p = i * 4;
    const yValue = convention === CONVENTION_GL ? ny[i] : -ny[i];
    rgba[p] = encode(nx[i]);
    rgba[p + 1] = encode(yValue);
    rgba[p + 2] = encode(nz[i]);
    rgba[p + 3] = valid[i] ? 255 : 0;
  }
  return { width, height, rgba };
}

// 方位角/仰角（度）-> GL 切线空间光方向（单位向量，指向光源）。
// 方位角 0°=正上（北），顺时针增加；90°=右，180°=下，270°=左。
// 仰角 0°=贴着水平面，90°=正上方。
export function lightDirectionGL(azimuthDegrees, elevationDegrees) {
  if (!Number.isFinite(azimuthDegrees) || !Number.isFinite(elevationDegrees)) {
    throw new TypeError('光源方位角与仰角必须是有限数值');
  }
  const az = (azimuthDegrees * Math.PI) / 180;
  const el = (elevationDegrees * Math.PI) / 180;
  const horizontal = Math.cos(el);
  const x = horizontal * Math.sin(az);
  const y = horizontal * Math.cos(az); // GL y 向上
  const z = Math.sin(el);
  const len = Math.hypot(x, y, z) || 1;
  return { x: x / len, y: y / len, z: z / len };
}

// 朗伯漫反射预览。光照与法线都在 GL 约定下做点积，因此结果与导出约定无关
// （GL/DX 只改 G 通道符号，在匹配的引擎里点积一致）。
// 选项：light（GL 光向量）、ambient（0..1，环境光，默认 0.15）
// 无数据格输出黑色且 Alpha=0，不会在有效区域留下透明色污染。
export function litPreview(normals, options = {}) {
  const light = options.light;
  if (!light || !Number.isFinite(light.x) || !Number.isFinite(light.y) || !Number.isFinite(light.z)) {
    throw new TypeError('light 必须是包含 x/y/z 的光方向向量');
  }
  const ambient = options.ambient ?? 0.15;
  const { width, height, nx, ny, nz, valid } = normals;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const p = i * 4;
    if (!valid[i]) {
      rgba[p] = 0; rgba[p + 1] = 0; rgba[p + 2] = 0; rgba[p + 3] = 0;
      continue;
    }
    const diffuse = Math.max(0, nx[i] * light.x + ny[i] * light.y + nz[i] * light.z);
    const shade = Math.min(1, ambient + (1 - ambient) * diffuse);
    const byte = Math.round(shade * 255);
    rgba[p] = byte;
    rgba[p + 1] = byte;
    rgba[p + 2] = byte;
    rgba[p + 3] = 255;
  }
  return { width, height, rgba };
}

// 把单格图像重复成 repeats x repeats 的大图，用于观察铺贴接缝。
export function repeatImage(image, repeatsX, repeatsY = repeatsX) {
  const { width, height, rgba } = image;
  if (!Number.isInteger(repeatsX) || !Number.isInteger(repeatsY) || repeatsX < 1 || repeatsY < 1) {
    throw new RangeError('重复次数必须是正整数');
  }
  const out = new Uint8ClampedArray(width * repeatsX * height * repeatsY * 4);
  for (let ty = 0; ty < repeatsY; ty += 1) {
    for (let tx = 0; tx < repeatsX; tx += 1) {
      for (let y = 0; y < height; y += 1) {
        const srcStart = (y * width) * 4;
        const dstY = ty * height + y;
        const dstStart = (dstY * width * repeatsX + tx * width) * 4;
        out.set(rgba.subarray(srcStart, srcStart + width * 4), dstStart);
      }
    }
  }
  return { width: width * repeatsX, height: height * repeatsY, rgba: out };
}

// 接缝对比：量取两条边界模式在四条边上的法线差异。
// tile 模式对真正周期化的高度图应与邻边平滑衔接（差异接近 0）；
// clamp 模式会在边缘把坡度压向 0，非周期图在接缝处形成假沟槽。
// 统计基于 GL 法线向量的逐分量差，输出每条边的最大/平均绝对差与受影响格数。
export function compareSeams(tileNormals, clampNormals) {
  if (tileNormals.width !== clampNormals.width || tileNormals.height !== clampNormals.height) {
    throw new RangeError('两组法线的尺寸必须一致');
  }
  const { width, height } = tileNormals;
  const edges = [
    { name: 'top', cells: Array.from({ length: width }, (_, x) => ({ x, y: 0 })) },
    { name: 'bottom', cells: Array.from({ length: width }, (_, x) => ({ x, y: height - 1 })) },
    { name: 'left', cells: Array.from({ length: height }, (_, y) => ({ x: 0, y })) },
    { name: 'right', cells: Array.from({ length: height }, (_, y) => ({ x: width - 1, y })) },
  ];
  const result = {};
  for (const edge of edges) {
    let maxAbs = 0;
    let sumAbs = 0;
    let measured = 0;
    for (const { x, y } of edge.cells) {
      const i = y * width + x;
      if (!tileNormals.valid[i] || !clampNormals.valid[i]) continue;
      const diff = Math.abs(tileNormals.nx[i] - clampNormals.nx[i])
        + Math.abs(tileNormals.ny[i] - clampNormals.ny[i])
        + Math.abs(tileNormals.nz[i] - clampNormals.nz[i]);
      maxAbs = Math.max(maxAbs, diff);
      sumAbs += diff;
      measured += 1;
    }
    result[edge.name] = {
      maxAbs,
      meanAbs: measured ? sumAbs / measured : 0,
      cells: measured,
    };
  }
  return result;
}
