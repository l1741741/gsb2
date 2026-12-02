// Demo artwork generator and PNG loader for the browser. Kept out of src/ so
// the analysis modules stay DOM-free.

export const DEFAULT_ARTWORK_PIXEL_WIDTH = 1600;

/** Draw a recognisable wrap label at a truthful aspect ratio. */
export function makeDefaultArtwork({ widthMm, heightMm, name = '示例贴纸' }) {
  const pixelWidth = DEFAULT_ARTWORK_PIXEL_WIDTH;
  const pixelHeight = Math.max(64, Math.round((pixelWidth * heightMm) / widthMm));
  const canvas = document.createElement('canvas');
  canvas.width = pixelWidth;
  canvas.height = pixelHeight;
  const context = canvas.getContext('2d');
  const { width: w, height: h } = canvas;

  // Transparent background: the bottle preview must show paper, never black.
  context.clearRect(0, 0, w, h);

  // Saturated field so curvature squeeze is easy to see.
  const gradient = context.createLinearGradient(0, 0, w, 0);
  gradient.addColorStop(0, '#1f5fa8');
  gradient.addColorStop(0.45, '#2f8fb8');
  gradient.addColorStop(1, '#1f5fa8');
  context.fillStyle = gradient;
  context.fillRect(0, 0, w, h);

  // Directional marks: an arrow pointing along the wrap means a mirrored
  // mapping would be obvious.
  context.strokeStyle = '#f7f2e8';
  context.lineWidth = Math.max(2, h * 0.02);
  context.beginPath();
  context.moveTo(w * 0.08, h * 0.5);
  context.lineTo(w * 0.92, h * 0.5);
  context.stroke();
  for (const tip of [{ x: 0.92, dir: 1 }, { x: 0.08, dir: -1 }]) {
    const x = w * tip.x;
    const size = h * 0.06;
    context.beginPath();
    context.moveTo(x, h * 0.5);
    context.lineTo(x - size * tip.dir, h * 0.5 - size);
    context.lineTo(x - size * tip.dir, h * 0.5 + size);
    context.closePath();
    context.fillStyle = '#f7f2e8';
    context.fill();
  }

  // Ruler ticks every 10% of the printed width, with the seam edges marked.
  context.fillStyle = 'rgba(247,242,232,0.85)';
  const tickHeight = h * 0.16;
  for (let index = 0; index <= 10; index += 1) {
    const x = (w * index) / 10;
    const tickWidth = index % 5 === 0 ? Math.max(2, w * 0.004) : Math.max(1, w * 0.002);
    context.fillRect(Math.min(w - tickWidth, Math.max(0, x - tickWidth / 2)), 0, tickWidth, tickHeight);
    context.fillRect(Math.min(w - tickWidth, Math.max(0, x - tickWidth / 2)), h - tickHeight, tickWidth, tickHeight);
  }

  // Text: upright, readable, and asymmetric so rotation and mirroring are
  // both visible at a glance.
  context.fillStyle = '#f7f2e8';
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.font = `600 ${Math.round(h * 0.2)}px ui-sans-serif, system-ui, sans-serif`;
  context.fillText(name, w / 2, h * 0.34);
  context.font = `${Math.round(h * 0.1)}px ui-sans-serif, system-ui, sans-serif`;
  context.fillText(`${widthMm} × ${heightMm} mm · 环形包覆`, w / 2, h * 0.74);

  // Frame marks at the artwork edges (inside the artwork, so they survive the
  // transparent margin): the left edge has a solid bar, the right edge a
  // dashed bar. At the seam they must meet as bar|dash, not dash|solid.
  context.fillStyle = '#f2b84b';
  context.fillRect(0, h * 0.86, Math.max(2, w * 0.012), h * 0.1);
  context.fillStyle = '#63bfe6';
  const dashWidth = Math.max(2, w * 0.006);
  for (let y = h * 0.86; y < h * 0.96; y += dashWidth * 2) {
    context.fillRect(w - dashWidth, y, dashWidth, dashWidth);
  }

  return {
    name,
    widthMm,
    heightMm,
    dataUrl: canvas.toDataURL('image/png'),
    // Pixel dimensions under the same names the preview layer expects.
    width: pixelWidth,
    height: pixelHeight,
  };
}

/** Decode a data URL (or object URL) into a drawable image. */
export function decodeArtwork(dataUrl, { name = '贴纸', widthMm, heightMm } = {}) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve({
      name,
      widthMm,
      heightMm,
      dataUrl,
      image,
      width: image.naturalWidth,
      height: image.naturalHeight,
    });
    image.onerror = () => reject(new Error('无法解码贴纸 PNG'));
    image.src = dataUrl;
  });
}

/** Read a user-selected PNG file into a data URL, preserving transparency. */
export function readPngFile(file) {
  if (!file) return Promise.reject(new Error('未选择文件'));
  if (file.type && file.type !== 'image/png' && file.type !== 'image/jpeg') {
    return Promise.reject(new Error('请选择 PNG（推荐带透明通道）'));
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ dataUrl: reader.result, name: file.name });
    reader.onerror = () => reject(new Error('读取文件失败'));
    reader.readAsDataURL(file);
  });
}
