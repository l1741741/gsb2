// 几何工具。坐标口径（全工程固定，写进位置单与 README）：
// - 原点在目标画幅左上角，x 向右、y 向下，单位为像素；
// - 矩形为 { x, y, width, height }，像素取整数；
// - 矩形覆盖的点集是半开的 [x, x+width) × [y, y+height)，
//   因此两个矩形仅在边界坐标处相接时不算相交，区间端点交接不占额外一帧。

export function rectRight(rect) {
  return rect.x + rect.width;
}

export function rectBottom(rect) {
  return rect.y + rect.height;
}

export function validateRect(rect, name = 'rect') {
  for (const key of ['x', 'y', 'width', 'height']) {
    if (!Number.isInteger(rect[key])) {
      throw new TypeError(`${name}.${key} 必须是整数`);
    }
  }
  if (rect.width < 0 || rect.height < 0) {
    throw new RangeError(`${name} 的宽高不能为负`);
  }
  return rect;
}

// 严格相交：仅边界接触（半开集合不相交）返回 false。
export function intersects(a, b) {
  return a.x < rectRight(b)
    && rectRight(a) > b.x
    && a.y < rectBottom(b)
    && rectBottom(a) > b.y;
}

export function containsRect(outer, inner) {
  return inner.x >= outer.x
    && rectRight(inner) <= rectRight(outer)
    && inner.y >= outer.y
    && rectBottom(inner) <= rectBottom(outer);
}

// 给矩形外扩 gap（用于排版间距判定，不改变半开口径）。
export function inflate(rect, gap) {
  return {
    x: rect.x - gap,
    y: rect.y - gap,
    width: rect.width + gap * 2,
    height: rect.height + gap * 2,
  };
}

export function rectsOverlapAny(rect, rects) {
  return rects.some((other) => intersects(rect, other));
}
