import { zlibSync, unzlibSync } from 'fflate';
import { sha256Hex } from './hash';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function u32be(n: number): Uint8Array {
  return new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function makeChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = new TextEncoder().encode(type);
  const crc = crc32(concatBytes([typeBytes, data]));
  return concatBytes([u32be(data.length), typeBytes, data, u32be(crc)]);
}

export interface RgbImage {
  width: number;
  height: number;
  data: Uint8Array; // RGB, length width*height*3
}

export function encodePngRgb(img: RgbImage): Uint8Array {
  const { width, height, data } = img;
  const stride = width * 3;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    raw.set(data.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const ihdr = concatBytes([
    u32be(width),
    u32be(height),
    new Uint8Array([8, 2, 0, 0, 0]), // 8-bit RGB
  ]);
  const idat = zlibSync(raw, { level: 6 });
  const signature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  return concatBytes([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', idat),
    makeChunk('IEND', new Uint8Array(0)),
  ]);
}

export function encodePngRgba(width: number, height: number, rgba: Uint8Array): Uint8Array {
  const stride = width * 4;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const ihdr = concatBytes([u32be(width), u32be(height), new Uint8Array([8, 6, 0, 0, 0])]);
  const idat = zlibSync(raw, { level: 6 });
  const signature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  return concatBytes([signature, makeChunk('IHDR', ihdr), makeChunk('IDAT', idat), makeChunk('IEND', new Uint8Array(0))]);
}

export interface DecodedPng {
  width: number;
  height: number;
  channels: 1 | 2 | 3 | 4;
  data: Uint8Array;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function decodePng(bytes: Uint8Array): DecodedPng {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) throw new Error('Not a PNG file');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 2;
  let interlace = 0;
  const idats: Uint8Array[] = [];
  while (pos + 8 <= bytes.length) {
    const len = view.getUint32(pos, false);
    const type = new TextDecoder().decode(bytes.subarray(pos + 4, pos + 8));
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === 'IHDR') {
      width = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(0, false);
      height = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(4, false);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idats.push(data);
    } else if (type === 'IEND') break;
  }
  if (bitDepth !== 8) throw new Error(`Unsupported PNG bit depth ${bitDepth}`);
  if (interlace !== 0) throw new Error('Interlaced PNG is not supported');
  const channels: 1 | 2 | 3 | 4 = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 6 ? 4 : (() => {
    throw new Error(`Unsupported PNG color type ${colorType}`);
  })();
  const raw = unzlibSync(concatBytes(idats));
  const bpp = channels;
  const stride = width * bpp;
  const out = new Uint8Array(width * height * bpp);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const cur = new Uint8Array(stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let val = row[x];
      if (filter === 1) val = (val + a) & 0xff;
      else if (filter === 2) val = (val + b) & 0xff;
      else if (filter === 3) val = (val + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (val + paeth(a, b, c)) & 0xff;
      cur[x] = val;
    }
    out.set(cur, y * stride);
    prev = cur;
  }
  return { width, height, channels, data: out };
}

export function decodedPngToRgb(png: DecodedPng): RgbImage {
  const { width, height, channels, data } = png;
  const out = new Uint8Array(width * height * 3);
  for (let i = 0, j = 0; i < width * height; i++, j += channels) {
    if (channels === 3) {
      out[i * 3] = data[j];
      out[i * 3 + 1] = data[j + 1];
      out[i * 3 + 2] = data[j + 2];
    } else if (channels === 4) {
      // Composite over white background.
      const a = data[j + 3] / 255;
      out[i * 3] = Math.round(data[j] * a + 255 * (1 - a));
      out[i * 3 + 1] = Math.round(data[j + 1] * a + 255 * (1 - a));
      out[i * 3 + 2] = Math.round(data[j + 2] * a + 255 * (1 - a));
    } else if (channels === 1) {
      out[i * 3] = out[i * 3 + 1] = out[i * 3 + 2] = data[j];
    } else {
      // Grayscale + alpha (2 channels): composite over white like the RGBA path.
      const a = data[j + 1] / 255;
      const v = Math.round(data[j] * a + 255 * (1 - a));
      out[i * 3] = out[i * 3 + 1] = out[i * 3 + 2] = v;
    }
  }
  return { width, height, data: out };
}

export interface ImageHeaderInfo {
  mime: string;
  ext: string;
  width: number | null;
  height: number | null;
}

export function readImageHeader(bytes: Uint8Array): ImageHeaderInfo {
  if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { mime: 'image/png', ext: 'png', width: dv.getUint32(16, false), height: dv.getUint32(20, false) };
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let pos = 2;
    let width: number | null = null;
    let height: number | null = null;
    while (pos + 1 < bytes.length) {
      if (bytes[pos] !== 0xff) break;
      // Skip 0xFF fill bytes preceding a marker (legal per the JPEG spec).
      while (pos + 1 < bytes.length && bytes[pos + 1] === 0xff) pos++;
      if (pos + 1 >= bytes.length) break;
      const marker = bytes[pos + 1];
      // Standalone markers (no length field).
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        pos += 2;
        continue;
      }
      if (marker === 0x00 || pos + 4 > bytes.length) break;
      const len = (bytes[pos + 2] << 8) | bytes[pos + 3];
      if (len < 2) break;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        if (pos + 9 <= bytes.length) {
          height = (bytes[pos + 5] << 8) | bytes[pos + 6];
          width = (bytes[pos + 7] << 8) | bytes[pos + 8];
        }
        break;
      }
      pos += 2 + len;
    }
    return { mime: 'image/jpeg', ext: 'jpg', width, height };
  }
  if (bytes.length >= 4 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) {
    return { mime: 'image/webp', ext: 'webp', width: null, height: null };
  }
  if (bytes.length >= 64) {
    const head = new TextDecoder().decode(bytes.subarray(0, 200)).trimStart();
    if (head.startsWith('<svg') || head.startsWith('<?xml')) {
      return { mime: 'image/svg+xml', ext: 'svg', width: null, height: null };
    }
  }
  return { mime: 'application/octet-stream', ext: 'bin', width: null, height: null };
}

/** Deterministic placeholder art for the mock image provider (abstract gradient + shapes). */
export function generatePlaceholderArt(seed: string, width = 384, height = 576): RgbImage {
  const digest = sha256Hex(seed);
  const hueBase = Number.parseInt(digest.slice(0, 2), 16) / 255;
  const accent = Number.parseInt(digest.slice(2, 4), 16) / 255;
  const data = new Uint8Array(width * height * 3);
  const hsv = (h: number, s: number, v: number): [number, number, number] => {
    const i = Math.floor(h * 6);
    const f = h * 6 - i;
    const p = v * (1 - s);
    const q = v * (1 - f * s);
    const t = v * (1 - (1 - f) * s);
    switch (((i % 6) + 6) % 6) {
      case 0:
        return [v, t, p];
      case 1:
        return [q, v, p];
      case 2:
        return [p, v, t];
      case 3:
        return [p, q, v];
      case 4:
        return [t, p, v];
      default:
        return [v, p, q];
    }
  };
  const c1 = hsv(hueBase, 0.55, 0.35);
  const c2 = hsv((hueBase + 0.12 + accent * 0.2) % 1, 0.6, 0.8);
  const cx = 0.35 + accent * 0.3;
  const cy = 0.38 + Number.parseInt(digest.slice(4, 6), 16) / 255 * 0.2;
  const r = 0.18 + Number.parseInt(digest.slice(6, 8), 16) / 255 * 0.12;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const u = x / width;
      const v = y / height;
      const t = Math.min(1, Math.max(0, v * 0.9 + u * 0.1));
      let rcol = c1[0] * (1 - t) + c2[0] * t;
      let gcol = c1[1] * (1 - t) + c2[1] * t;
      let bcol = c1[2] * (1 - t) + c2[2] * t;
      const dx = (u - cx) * (width / height);
      const dy = v - cy;
      const dist = Math.sqrt(dx * dx + dy * dy);
      if (dist < r) {
        const k = 1 - dist / r;
        rcol = Math.min(1, rcol + k * 0.55);
        gcol = Math.min(1, gcol + k * 0.45);
        bcol = Math.min(1, bcol + k * 0.3);
      }
      // Mountain silhouette band near bottom.
      const ridge = 0.68 + Math.sin(u * 9 + accent * 6) * 0.06 + Math.sin(u * 23 + hueBase * 5) * 0.025;
      if (v > ridge) {
        rcol *= 0.22;
        gcol *= 0.24;
        bcol *= 0.32;
      }
      // subtle grain
      const grain = ((x * 31 + y * 17 + Number.parseInt(digest.slice(8, 10), 16)) % 13) / 255 - 0.025;
      const i = (y * width + x) * 3;
      data[i] = Math.max(0, Math.min(255, Math.round((rcol + grain) * 255)));
      data[i + 1] = Math.max(0, Math.min(255, Math.round((gcol + grain) * 255)));
      data[i + 2] = Math.max(0, Math.min(255, Math.round((bcol + grain) * 255)));
    }
  }
  return { width, height, data };
}

export function generatePlaceholderPng(seed: string, width = 384, height = 576): Uint8Array {
  return encodePngRgb(generatePlaceholderArt(seed, width, height));
}
