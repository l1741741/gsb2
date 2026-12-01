// Dev-only: rasterise the exported SVG lines to PNG so a human (or a model)
// can eyeball the wireframe without a browser. Not part of the package.
import fs from 'node:fs';
import zlib from 'node:zlib';
import { parseSVGLines } from '../src/wireframe/svg.js';

function drawLine(buffer, width, height, x1, y1, x2, y2, thickness, color) {
  const steps = Math.max(2, Math.ceil(Math.hypot(x2 - x1, y2 - y1) * 2));
  const half = thickness / 2;
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const cx = x1 + (x2 - x1) * t;
    const cy = y1 + (y2 - y1) * t;
    const r = Math.ceil(half);
    for (let dy = -r; dy <= r; dy += 1) {
      for (let dx = -r; dx <= r; dx += 1) {
        if (dx * dx + dy * dy > half * half + 0.25) continue;
        const px = Math.round(cx + dx);
        const py = Math.round(cy + dy);
        if (px < 0 || py < 0 || px >= width || py >= height) continue;
        const offset = (py * width + px) * 3;
        buffer[offset] = color[0];
        buffer[offset + 1] = color[1];
        buffer[offset + 2] = color[2];
      }
    }
  }
}

function hexColor(hex) {
  const value = hex.replace('#', '');
  return [parseInt(value.slice(0, 2), 16), parseInt(value.slice(2, 4), 16), parseInt(value.slice(4, 6), 16)];
}

function png(width, height, rgb) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (width * 3 + 1)] = 0;
    rgb.copy(raw, y * (width * 3 + 1) + 1, y * width * 3, (y + 1) * width * 3);
  }
  const chunks = [];
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const typeBuffer = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])) >>> 0);
    return Buffer.concat([length, typeBuffer, data, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  chunks.push(chunk('IHDR', header));
  chunks.push(chunk('IDAT', zlib.deflateSync(raw)));
  chunks.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat([signature, ...chunks]);
}

let table = null;
function crc32(buffer) {
  if (!table) {
    table = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const byte of buffer) crc = table[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

const [input, output] = process.argv.slice(2);
const svg = fs.readFileSync(input, 'utf8');
const width = Number(/width="(\d+)"/.exec(svg)[1]);
const height = Number(/height="(\d+)"/.exec(svg)[1]);
const buffer = Buffer.alloc(width * height * 3);
for (let i = 0; i < width * height; i += 1) {
  buffer[i * 3] = 247;
  buffer[i * 3 + 1] = 245;
  buffer[i * 3 + 2] = 239;
}
for (const line of parseSVGLines(svg)) {
  drawLine(buffer, width, height, line.x1, line.y1, line.x2, line.y2, Math.max(1, line.width), hexColor(line.stroke));
}
fs.writeFileSync(output, png(width, height, buffer));
console.log('wrote', output);
