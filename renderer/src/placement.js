/**
 * Turn sampled weights into screen placement.
 *
 * Two photographs of the same prop may have different frame sizes, crops and
 * anchors. Scaling uses the visible rectangle (not the whole transparent
 * frame), and each layer's anchor is placed on the same screen foot point.
 * The transparent padding therefore cannot move or resize the object.
 */
export function computePlacement(layers, { footX, footY, objectHeight }) {
  if (!Array.isArray(layers)) throw new TypeError('layers must be an array');
  if (!Number.isFinite(footX) || !Number.isFinite(footY)) {
    throw new TypeError('foot coordinates must be finite');
  }
  if (!Number.isFinite(objectHeight) || objectHeight <= 0) {
    throw new RangeError('objectHeight must be a positive number');
  }

  return layers.map(({ view, weight }) => {
    const visible = view.visible;
    if (!visible || !Number.isFinite(visible.width) || !Number.isFinite(visible.height)
      || visible.width <= 0 || visible.height <= 0) {
      throw new RangeError(`${view.id}: visible rectangle is invalid`);
    }
    const scale = objectHeight / visible.height;
    const anchorOffsetX = (view.anchor.x - visible.x) * scale;
    const anchorOffsetY = (view.anchor.y - visible.y) * scale;
    const frameWidth = view.frame?.width ?? view.imageWidth ?? null;
    const frameHeight = view.frame?.height ?? view.imageHeight ?? null;

    return {
      id: view.id,
      angle: view.angle,
      image: view.image,
      weight,
      scale,
      sourceRect: {
        x: visible.x,
        y: visible.y,
        width: visible.width,
        height: visible.height,
      },
      frameSize: frameWidth !== null && frameHeight !== null
        ? { width: frameWidth, height: frameHeight }
        : null,
      anchorSource: { x: view.anchor.x, y: view.anchor.y },
      anchorScreen: { x: footX, y: footY },
      drawRect: {
        x: footX - anchorOffsetX,
        y: footY - anchorOffsetY,
        width: visible.width * scale,
        height: visible.height * scale,
      },
      crop: view.crop,
    };
  });
}

/**
 * Union of all layer draw rectangles, used to size the offscreen composite.
 */
export function unionRect(rects) {
  if (!Array.isArray(rects) || rects.length === 0) {
    throw new TypeError('unionRect requires at least one rectangle');
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const rect of rects) {
    minX = Math.min(minX, rect.x);
    minY = Math.min(minY, rect.y);
    maxX = Math.max(maxX, rect.x + rect.width);
    maxY = Math.max(maxY, rect.y + rect.height);
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}
