import { blendPremultiplied, blendStraightAlpha, decontaminateTransparentColors } from './blend.js';
import { unionRect } from './placement.js';

function padRect(rect, padding) {
  const x = Math.floor(rect.x - padding);
  const y = Math.floor(rect.y - padding);
  const right = Math.ceil(rect.x + rect.width + padding);
  const bottom = Math.ceil(rect.y + rect.height + padding);
  return {
    x,
    y,
    width: Math.max(1, right - x),
    height: Math.max(1, bottom - y),
  };
}

function readPixels(context, width, height) {
  const imageData = context.getImageData(0, 0, width, height);
  return {
    data: imageData.data,
    width: imageData.width,
    height: imageData.height,
  };
}

/**
 * Composite 1..N calibrated layers into one alpha-contiguous cutout.
 *
 * Each layer is first rasterised alone into a temporary canvas that shares the
 * union rectangle. The layers are then crossfaded in premultiplied space, which
 * prevents the transparent (often black) padding of one photograph from being
 * treated as content when the other photograph contributes weight.
 *
 * Clearing and compositing happens offline, so the result can be drawn once over
 * the scene without any accidental double-alpha darkening.
 *
 * @param {object} options
 * @param {Array<{source:CanvasImageSource,sourceRect:object,drawRect:object,weight:number}>} options.layers
 * @param {function(number,number):object} options.createCanvas returns a 2D-capable canvas
 * @param {number} [options.padding] transparent margin around the union, in pixels
 * @param {boolean} [options.decontaminate] fill RGB under alpha 0 (default true)
 */
export function compositeImposter({ layers, createCanvas, padding = 2, decontaminate = true, straightAlpha = false }) {
  if (!Array.isArray(layers) || layers.length === 0) {
    throw new TypeError('compositeImposter requires at least one layer');
  }
  if (typeof createCanvas !== 'function') {
    throw new TypeError('createCanvas must be a function');
  }
  for (const [index, layer] of layers.entries()) {
    if (!layer.source) throw new TypeError(`layer[${index}] has no drawable source`);
    if (!layer.sourceRect || !layer.drawRect) {
      throw new TypeError(`layer[${index}] needs sourceRect and drawRect`);
    }
    if (!Number.isFinite(layer.weight) || layer.weight < 0) {
      throw new TypeError(`layer[${index}].weight must be a non-negative number`);
    }
  }

  const union = unionRect(layers.map((layer) => layer.drawRect));
  const rect = padRect(union, padding);

  const frames = layers.map((layer, index) => {
    const scratch = createCanvas(rect.width, rect.height);
    const context = scratch.getContext('2d');
    if (!context || typeof context.drawImage !== 'function') {
      throw new TypeError('createCanvas must provide a 2D context');
    }
    context.clearRect(0, 0, rect.width, rect.height);
    context.imageSmoothingEnabled = true;
    context.drawImage(
      layer.source,
      layer.sourceRect.x,
      layer.sourceRect.y,
      layer.sourceRect.width,
      layer.sourceRect.height,
      layer.drawRect.x - rect.x,
      layer.drawRect.y - rect.y,
      layer.drawRect.width,
      layer.drawRect.height,
    );
    const pixels = readPixels(context, rect.width, rect.height);
    return { ...pixels, weight: layer.weight, index };
  });

  const blended = straightAlpha
    ? blendStraightAlpha(frames)
    : blendPremultiplied(frames);

  if (decontaminate && !straightAlpha) {
    decontaminateTransparentColors(blended.data, blended.width, blended.height, 2);
  }

  const output = createCanvas(rect.width, rect.height);
  const context = output.getContext('2d');
  if (!context || typeof context.putImageData !== 'function') {
    throw new TypeError('createCanvas must provide a 2D context');
  }
  const imageData = context.createImageData
    ? context.createImageData(rect.width, rect.height)
    : null;
  if (imageData) {
    imageData.data.set(blended.data);
    context.putImageData(imageData, 0, 0);
  } else {
    // Test doubles without createImageData may simply accept our raw object.
    context.putImageData({ data: blended.data, width: rect.width, height: rect.height }, 0, 0);
  }

  return {
    canvas: output,
    rect,
    width: rect.width,
    height: rect.height,
    imageData: { data: blended.data, width: blended.width, height: blended.height },
    layers: layers.map((layer) => ({
      weight: layer.weight,
      sourceRect: { ...layer.sourceRect },
      drawRect: { ...layer.drawRect },
    })),
  };
}
