// 极简方向光模型，供预览与边两侧亮度比对共用，保证两处数值一致。
import { dot, normalize } from './vec3.js';

// 环境光 + 朗伯特漫反射，亮度范围 0..1。
export function lambert(normal, lightDir, ambient = 0.15) {
  if (!normal) return null;
  const L = normalize(lightDir);
  if (!L) return ambient;
  const diffuse = Math.max(0, dot(normal, L));
  return Math.min(1, ambient + (1 - ambient) * diffuse);
}

// 面级亮度（平面着色）。
export function faceBrightness(face, lightDir, ambient) {
  return lambert(face.normal, lightDir, ambient);
}

// 把 0..1 亮度转成可直接放进 ImageData 的 RGB 三元组（固定基础色，sRGB 近似）。
export function brightnessToRGB(brightness, base = [96, 150, 205]) {
  if (brightness === null) return [42, 42, 46]; // 退化面：无方向，灰黑
  const linear = Math.max(0, Math.min(1, brightness));
  const v = Math.pow(linear, 1 / 2.2);
  return base.map((c) => Math.round(c * v));
}
