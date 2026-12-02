// 几何与坐标工具：全部使用原图像素坐标（输出与输入同尺寸，1:1 对应）。

export function clamp(value, min, max) {
  if (!Number.isFinite(value)) throw new TypeError(`clamp: 非有限数值 ${value}`);
  return value < min ? min : value > max ? max : value;
}

export function lerp(a, b, t) {
  return a + (b - a) * t;
}

/** 三次平滑阶跃：t 不在 [0,1] 时截断。 */
export function smoothstep(edge0, edge1, x) {
  const span = edge1 - edge0;
  if (Math.abs(span) < 1e-12) return x < edge0 ? 0 : 1;
  const t = clamp((x - edge0) / span, 0, 1);
  return t * t * (3 - 2 * t);
}

/** 归一化拖拽矩形（起点/终点任意方向），返回 {x,y,width,height}。 */
export function rectFromPoints(x0, y0, x1, y1) {
  return {
    x: Math.min(x0, x1),
    y: Math.min(y0, y1),
    width: Math.abs(x1 - x0),
    height: Math.abs(y1 - y0),
  };
}

export function pointInRect(x, y, rect) {
  return x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height;
}

export function rectsIntersect(a, b) {
  return a.x < b.x + b.width && b.x < a.x + a.width &&
    a.y < b.y + b.height && b.y < a.y + a.height;
}

/** 返回两矩形交集；不相交返回 null。 */
export function intersectRect(a, b) {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  if (right <= x || bottom <= y) return null;
  return { x, y, width: right - x, height: bottom - y };
}

export function scaleRect(rect, factor) {
  return {
    x: rect.x * factor,
    y: rect.y * factor,
    width: rect.width * factor,
    height: rect.height * factor,
  };
}

export function rectArea(rect) {
  return Math.max(0, rect.width) * Math.max(0, rect.height);
}

/**
 * 指针在显示画布上的位置 -> 原图像素坐标。
 * @param {number} clientX 指针视口 X
 * @param {number} clientY 指针视口 Y
 * @param {DOMRect} bounds 画布元素 getBoundingClientRect()
 * @param {number} imageWidth 原图宽
 * @param {number} imageHeight 原图高
 */
export function clientToImage(clientX, clientY, bounds, imageWidth, imageHeight) {
  return {
    x: ((clientX - bounds.left) / bounds.width) * imageWidth,
    y: ((clientY - bounds.top) / bounds.height) * imageHeight,
  };
}

/** 把矩形限制在图像范围内（返回新对象）。 */
export function clampRectToImage(rect, width, height) {
  const x = clamp(rect.x, 0, width);
  const y = clamp(rect.y, 0, height);
  const right = clamp(rect.x + rect.width, 0, width);
  const bottom = clamp(rect.y + rect.height, 0, height);
  return { x, y, width: Math.max(0, right - x), height: Math.max(0, bottom - y) };
}

/** 两个 RGB 颜色的线性插值。 */
export function mixRgb(a, b, t) {
  return [
    Math.round(lerp(a[0], b[0], t)),
    Math.round(lerp(a[1], b[1], t)),
    Math.round(lerp(a[2], b[2], t)),
  ];
}

export function hexToRgb(hex) {
  let h = String(hex).trim().replace(/^#/, '');
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  if (h.length !== 6 || !/^[0-9a-fA-F]{6}$/.test(h)) {
    throw new TypeError(`非法颜色值: ${hex}`);
  }
  const n = parseInt(h, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function rgbToCss([r, g, b], alpha = 1) {
  return alpha >= 1 ? `rgb(${r},${g},${b})` : `rgba(${r},${g},${b},${alpha})`;
}
