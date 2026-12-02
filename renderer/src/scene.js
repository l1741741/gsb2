const DEFAULT_TRANSFORM = Object.freeze({
  x: 0,
  y: 0,
  rotation: 0,
  scaleX: 1,
  scaleY: 1,
  opacity: 1,
  visible: true,
  zIndex: 0,
});

function finiteNumber(value, name) {
  if (!Number.isFinite(value)) {
    throw new TypeError(`${name} must be a finite number`);
  }
  return value;
}

function nonNegativeNumber(value, name) {
  finiteNumber(value, name);
  if (value < 0) {
    throw new RangeError(`${name} must be non-negative`);
  }
  return value;
}

function transform(options) {
  const result = { ...DEFAULT_TRANSFORM };
  for (const key of ['x', 'y', 'rotation', 'scaleX', 'scaleY', 'zIndex']) {
    if (options[key] !== undefined) result[key] = finiteNumber(options[key], key);
  }
  if (options.opacity !== undefined) {
    result.opacity = finiteNumber(options.opacity, 'opacity');
    if (result.opacity < 0 || result.opacity > 1) {
      throw new RangeError('opacity must be between 0 and 1');
    }
  }
  if (options.visible !== undefined) {
    if (typeof options.visible !== 'boolean') {
      throw new TypeError('visible must be a boolean');
    }
    result.visible = options.visible;
  }
  return result;
}

export function group(options = {}) {
  const children = options.children ?? [];
  if (!Array.isArray(children) || children.some((child) => !child || typeof child !== 'object')) {
    throw new TypeError('children must be an array of scene nodes');
  }
  return { type: 'group', ...transform(options), children: [...children] };
}

/** Text annotation in local coordinates. */
export function text(options = {}) {
  if (typeof options.text !== 'string') throw new TypeError('text must be a string');
  return {
    type: 'text',
    ...transform(options),
    text: options.text,
    font: typeof options.font === 'string' ? options.font : '12px sans-serif',
    fill: options.fill ?? '#ffffff',
    align: ['left', 'center', 'right'].includes(options.align) ? options.align : 'left',
    maxWidth: options.maxWidth === undefined
      ? null
      : nonNegativeNumber(options.maxWidth, 'maxWidth'),
  };
}

export function rectangle(options = {}) {
  const { width, height } = options;
  if (width === undefined || height === undefined) {
    throw new TypeError('rectangle width and height are required');
  }
  return {
    type: 'rectangle',
    ...transform(options),
    width: nonNegativeNumber(width, 'width'),
    height: nonNegativeNumber(height, 'height'),
    fill: options.fill ?? null,
    stroke: options.stroke ?? null,
    lineWidth: nonNegativeNumber(options.lineWidth ?? 1, 'lineWidth'),
  };
}

export function circle(options = {}) {
  if (options.radius === undefined) {
    throw new TypeError('circle radius is required');
  }
  return {
    type: 'circle',
    ...transform(options),
    radius: nonNegativeNumber(options.radius, 'radius'),
    fill: options.fill ?? null,
    stroke: options.stroke ?? null,
    lineWidth: nonNegativeNumber(options.lineWidth ?? 1, 'lineWidth'),
  };
}

function sourceRect(source) {
  if (source === undefined || source === null) return null;
  const { x, y, width, height } = source;
  return {
    x: nonNegativeNumber(x, 'source.x'),
    y: nonNegativeNumber(y, 'source.y'),
    width: nonNegativeNumber(width, 'source.width'),
    height: nonNegativeNumber(height, 'source.height'),
  };
}

export function sprite(options = {}) {
  if (!options.image) throw new TypeError('sprite image is required');
  if (options.width === undefined || options.height === undefined) {
    throw new TypeError('sprite width and height are required');
  }
  return {
    type: 'sprite',
    ...transform(options),
    image: options.image,
    source: sourceRect(options.source),
    width: nonNegativeNumber(options.width, 'width'),
    height: nonNegativeNumber(options.height, 'height'),
  };
}

function pointsOption(value, name, minimum) {
  if (!Array.isArray(value) || value.length < minimum) {
    throw new TypeError(`${name} must be an array of at least ${minimum} points`);
  }
  return value.map((point, index) => {
    if (!point || typeof point !== 'object') {
      throw new TypeError(`${name}[${index}] must be a point`);
    }
    return {
      x: finiteNumber(point.x, `${name}[${index}].x`),
      y: finiteNumber(point.y, `${name}[${index}].y`),
    };
  });
}

/** Filled/stroked closed shape in local coordinates. */
export function polygon(options = {}) {
  if (options.points === undefined) throw new TypeError('polygon points are required');
  const fill = options.fill ?? null;
  const stroke = options.stroke ?? null;
  if (fill === null && (stroke === null || (options.lineWidth ?? 1) === 0)) {
    throw new TypeError('polygon needs a fill or a visible stroke');
  }
  return {
    type: 'polygon',
    ...transform(options),
    points: pointsOption(options.points, 'points', 3),
    fill,
    stroke,
    lineWidth: nonNegativeNumber(options.lineWidth ?? 1, 'lineWidth'),
    close: options.close !== false,
  };
}

/** Open or closed polyline stroke. */
export function polyline(options = {}) {
  if (options.points === undefined) throw new TypeError('polyline points are required');
  if (options.stroke === undefined || options.stroke === null) {
    throw new TypeError('polyline stroke is required');
  }
  return {
    type: 'polyline',
    ...transform(options),
    points: pointsOption(options.points, 'points', 2),
    stroke: options.stroke,
    lineWidth: nonNegativeNumber(options.lineWidth ?? 1, 'lineWidth'),
    close: options.close === true,
    dash: options.dash === undefined ? null : Array.isArray(options.dash) && options.dash.every((value) => Number.isFinite(value) && value >= 0)
      ? [...options.dash] : (() => { throw new TypeError('dash must be an array of non-negative numbers'); })(),
  };
}

/**
 * An image mapped onto an arbitrary quadrilateral. `points` are top-left,
 * top-right, bottom-right, bottom-left in local coordinates. The renderer
 * clips to the quad and applies the affine transform defined by the first
 * three corners; cells are kept small enough (see bottlePreview.js) that the
 * fourth-corner deviation is sub-pixel.
 */
export function texturedQuad(options = {}) {
  if (!options.image) throw new TypeError('texturedQuad image is required');
  if (options.points === undefined) throw new TypeError('texturedQuad points are required');
  return {
    type: 'texturedQuad',
    ...transform(options),
    image: options.image,
    source: sourceRect(options.source),
    points: pointsOption(options.points, 'points', 4).slice(0, 4),
  };
}
