import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

// Pure-Node RGBA PNG generator for crisp extension icons (zero external dependencies)
function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0;
    rgba.copy(raw, y * stride + 1, y * width * 4, (y + 1) * width * 4);
  }
  const compressed = zlib.deflateSync(raw, { level: 9 });

  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0))
  ]);
}

function drawRoundedIcon(size) {
  const buf = Buffer.alloc(size * size * 4);
  const radius = size * 0.24;

  const blendPixel = (x, y, r, g, b, a) => {
    if (x < 0 || y < 0 || x >= size || y >= size || a <= 0) return;
    const idx = (y * size + x) * 4;
    const srcA = a / 255;
    const dstA = buf[idx + 3] / 255;
    const outA = srcA + dstA * (1 - srcA);
    if (outA <= 0) return;
    buf[idx] = Math.round((r * srcA + buf[idx] * dstA * (1 - srcA)) / outA);
    buf[idx + 1] = Math.round((g * srcA + buf[idx + 1] * dstA * (1 - srcA)) / outA);
    buf[idx + 2] = Math.round((b * srcA + buf[idx + 2] * dstA * (1 - srcA)) / outA);
    buf[idx + 3] = Math.round(outA * 255);
  };

  // Gradient rounded square background (Indigo -> Cyan/Emerald accent)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const cx = Math.max(radius, Math.min(size - 1 - radius, x));
      const cy = Math.max(radius, Math.min(size - 1 - radius, y));
      const dist = Math.hypot(x - cx, y - cy);
      if (dist <= radius + 0.6) {
        const aa = Math.max(0, Math.min(1, radius + 0.6 - dist));
        const t = (x + y) / (2 * size);
        const r = Math.round(59 * (1 - t) + 14 * t);
        const g = Math.round(74 * (1 - t) + 165 * t);
        const b = Math.round(235 * (1 - t) + 233 * t);
        blendPixel(x, y, r, g, b, Math.round(aa * 255));
      }
    }
  }

  // Draw crisp stylized "译 / A" geometric bars inside icon
  const drawRect = (rx, ry, rw, rh, color) => {
    const x0 = Math.floor(rx * size);
    const y0 = Math.floor(ry * size);
    const x1 = Math.ceil((rx + rw) * size);
    const y1 = Math.ceil((ry + rh) * size);
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        blendPixel(x, y, color[0], color[1], color[2], color[3]);
      }
    }
  };

  const white = [255, 255, 255, 245];
  const frost = [224, 242, 254, 210];

  // Left CJK glyph motif ("文"-inspired geometric strokes)
  drawRect(0.28, 0.22, 0.08, 0.08, white);
  drawRect(0.18, 0.33, 0.28, 0.075, white);
  drawRect(0.23, 0.43, 0.07, 0.24, frost);
  drawRect(0.35, 0.43, 0.07, 0.24, frost);
  drawRect(0.18, 0.65, 0.28, 0.075, white);

  // Diagonal arrow / bridge
  drawRect(0.49, 0.46, 0.12, 0.07, [167, 243, 208, 255]);

  // Right "A" / English glyph motif
  drawRect(0.65, 0.28, 0.075, 0.46, white);
  drawRect(0.77, 0.28, 0.075, 0.46, white);
  drawRect(0.65, 0.28, 0.195, 0.075, white);
  drawRect(0.65, 0.48, 0.195, 0.075, white);

  return encodePng(size, size, buf);
}

export function ensureIcons(iconsDir) {
  fs.mkdirSync(iconsDir, { recursive: true });
  for (const size of [16, 32, 48, 128]) {
    const outPath = path.join(iconsDir, `icon-${size}.png`);
    if (!fs.existsSync(outPath)) {
      fs.writeFileSync(outPath, drawRoundedIcon(size));
    }
  }
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('generate-icons.mjs')) {
  ensureIcons(path.resolve(process.cwd(), 'public', 'icons'));
}
