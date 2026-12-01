// Raster helpers shared by the preview and diff writers: composites straight-
// alpha images over a flat background, crops, and draws simple overlays.

export function createSurface(width, height, background = [0, 0, 0, 0]) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    data[i * 4] = background[0];
    data[i * 4 + 1] = background[1];
    data[i * 4 + 2] = background[2];
    data[i * 4 + 3] = background[3];
  }
  return { width, height, data };
}

export function fillRect(surface, x, y, width, height, colour) {
  const left = Math.max(0, Math.floor(x));
  const top = Math.max(0, Math.floor(y));
  const right = Math.min(surface.width, Math.ceil(x + width));
  const bottom = Math.min(surface.height, Math.ceil(y + height));
  for (let py = top; py < bottom; py += 1) {
    for (let px = left; px < right; px += 1) {
      const offset = (py * surface.width + px) * 4;
      surface.data[offset] = colour[0];
      surface.data[offset + 1] = colour[1];
      surface.data[offset + 2] = colour[2];
      surface.data[offset + 3] = colour.length > 3 ? colour[3] : 255;
    }
  }
}

export function strokeRect(surface, x, y, width, height, colour, thickness = 1) {
  fillRect(surface, x, y, width, thickness, colour);
  fillRect(surface, x, y + height - thickness, width, thickness, colour);
  fillRect(surface, x, y, thickness, height, colour);
  fillRect(surface, x + width - thickness, y, thickness, height, colour);
}

// Source-over composite of a straight-alpha image onto a surface.
export function compositOver(surface, image, dx = 0, dy = 0) {
  for (let y = 0; y < image.height; y += 1) {
    const ty = dy + y;
    if (ty < 0 || ty >= surface.height) continue;
    for (let x = 0; x < image.width; x += 1) {
      const tx = dx + x;
      if (tx < 0 || tx >= surface.width) continue;
      const sourceOffset = (y * image.width + x) * 4;
      const alpha = image.data[sourceOffset + 3] / 255;
      if (alpha <= 0) continue;
      const targetOffset = (ty * surface.width + tx) * 4;
      const destinationAlpha = surface.data[targetOffset + 3] / 255;
      const outAlpha = alpha + destinationAlpha * (1 - alpha);
      if (outAlpha <= 0) continue;
      surface.data[targetOffset] = Math.round(
        (image.data[sourceOffset] * alpha + surface.data[targetOffset] * destinationAlpha * (1 - alpha)) / outAlpha,
      );
      surface.data[targetOffset + 1] = Math.round(
        (image.data[sourceOffset + 1] * alpha + surface.data[targetOffset + 1] * destinationAlpha * (1 - alpha)) / outAlpha,
      );
      surface.data[targetOffset + 2] = Math.round(
        (image.data[sourceOffset + 2] * alpha + surface.data[targetOffset + 2] * destinationAlpha * (1 - alpha)) / outAlpha,
      );
      surface.data[targetOffset + 3] = Math.round(outAlpha * 255);
    }
  }
}

// Nearest-neighbour magnification for preview only. Pixel edges are therefore
// honest: the reader sees exactly the pixels that exist in the result.
export function magnify(image, scale) {
  if (scale === 1) return { width: image.width, height: image.height, data: Uint8Array.from(image.data) };
  const width = image.width * scale;
  const height = image.height * scale;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const sy = Math.min(image.height - 1, Math.floor(y / scale));
    for (let x = 0; x < width; x += 1) {
      const sx = Math.min(image.width - 1, Math.floor(x / scale));
      const from = (sy * image.width + sx) * 4;
      const to = (y * width + x) * 4;
      data[to] = image.data[from];
      data[to + 1] = image.data[from + 1];
      data[to + 2] = image.data[from + 2];
      data[to + 3] = image.data[from + 3];
    }
  }
  return { width, height, data };
}

// Draws a 1px overlay rectangle using straight alpha so it is visible on both
// the light checkerboard and the artwork itself.
export function overlayRect(surface, x, y, width, height, colour, alpha = 1) {
  for (let px = Math.floor(x); px < Math.ceil(x + width); px += 1) {
    markPixel(surface, px, Math.floor(y), colour, alpha);
    markPixel(surface, px, Math.ceil(y + height) - 1, colour, alpha);
  }
  for (let py = Math.floor(y); py < Math.ceil(y + height); py += 1) {
    markPixel(surface, Math.floor(x), py, colour, alpha);
    markPixel(surface, Math.ceil(x + width) - 1, py, colour, alpha);
  }
}

function markPixel(surface, x, y, colour, alpha) {
  if (x < 0 || y < 0 || x >= surface.width || y >= surface.height) return;
  const offset = (y * surface.width + x) * 4;
  const destinationAlpha = surface.data[offset + 3] / 255;
  const outAlpha = alpha + destinationAlpha * (1 - alpha);
  if (outAlpha <= 0) return;
  surface.data[offset] = Math.round((colour[0] * alpha + surface.data[offset] * destinationAlpha * (1 - alpha)) / outAlpha);
  surface.data[offset + 1] = Math.round((colour[1] * alpha + surface.data[offset + 1] * destinationAlpha * (1 - alpha)) / outAlpha);
  surface.data[offset + 2] = Math.round((colour[2] * alpha + surface.data[offset + 2] * destinationAlpha * (1 - alpha)) / outAlpha);
  surface.data[offset + 3] = Math.round(outAlpha * 255);
}

// Source-over a single pixel of a straight-alpha surface. Used for region
// outlines and fragment boxes, which must stay visible over any artwork.
export function blendPixel(surface, x, y, colour, alpha) {
  markPixel(surface, x, y, colour, alpha);
}
