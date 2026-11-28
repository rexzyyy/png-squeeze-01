import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync } from 'node:zlib';

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  crcTable[n] = c >>> 0;
}
function crc32(data: Uint8Array, start = 0, end = data.length) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = crcTable[(c ^ data[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function parsePng(file: Uint8Array) {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  let at = 8, width = 0, height = 0, ct = 0;
  const ids: Uint8Array[] = [];
  while (at + 12 <= file.length) {
    const len = view.getUint32(at), type = String.fromCharCode(...file.subarray(at + 4, at + 8));
    const data = file.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') { width = view.getUint32(at + 8); height = view.getUint32(at + 12); ct = data[9]; }
    if (type === 'IDAT') ids.push(data);
    at += len + 12;
    if (type === 'IEND') break;
  }
  if (!width || !height || ct !== 6) throw new Error('expected RGBA PNG');
  const total = ids.reduce((s, x) => s + x.length, 0);
  const z = new Uint8Array(total); let p = 0;
  for (const x of ids) { z.set(x, p); p += x.length; }
  const filtered = inflateSync(z), stride = width * 4;
  const rgba = new Uint8Array(stride * height);
  let q = 0;
  for (let y = 0; y < height; y++) {
    const f = filtered[q++], row = y * stride, prev = row - stride;
    for (let x = 0; x < stride; x++) {
      const raw = filtered[q++], a = x >= 4 ? rgba[row + x - 4] : 0;
      const b = y ? rgba[prev + x] : 0, c = y && x >= 4 ? rgba[prev + x - 4] : 0;
      let pred = 0;
      if (f === 1) pred = a;
      else if (f === 2) pred = b;
      else if (f === 3) pred = (a + b) >> 1;
      else if (f === 4) {
        const v = a + b - c, pa = Math.abs(v - a), pb = Math.abs(v - b), pc = Math.abs(v - c);
        pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else if (f !== 0) throw new Error('bad PNG filter');
      rgba[row + x] = (raw + pred) & 255;
    }
  }
  return { width, height, rgba };
}
function makeChunk(type: string, data: Uint8Array) {
  const out = new Uint8Array(data.length + 12), v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8); v.setUint32(data.length + 8, crc32(out, 4, data.length + 8));
  return out;
}
function png(width: number, height: number, ct: number, chunks: [string, Uint8Array][]) {
  const ihdr = new Uint8Array(13), v = new DataView(ihdr.buffer);
  v.setUint32(0, width); v.setUint32(4, height); ihdr[8] = 8; ihdr[9] = ct;
  const parts = [SIG, makeChunk('IHDR', ihdr), ...chunks.map(([t, d]) => makeChunk(t, d)), makeChunk('IEND', new Uint8Array(0))];
  const size = parts.reduce((n, x) => n + x.length, 0), out = new Uint8Array(size);
  let at = 0; for (const x of parts) { out.set(x, at); at += x.length; }
  return out;
}
function paeth(a: number, b: number, c: number) {
  const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}
function encodeRows(samples: Uint8Array, width: number, height: number, bpp: number, strategy: number) {
  const stride = width * bpp, raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const hist = new Uint32Array(256);
  for (let y = 0; y < height; y++) {
    const off = y * stride, prev = off - stride;
    let absType = 0, absBest = Infinity, entropyType = 0, entropyBest = Infinity;
    for (let t = 0; t < 5; t++) {
      let score = 0;
      hist.fill(0);
      for (let x = 0; x < stride; x++) {
        const a = x >= bpp ? samples[off + x - bpp] : 0;
        const b = y ? samples[prev + x] : 0, c = y && x >= bpp ? samples[prev + x - bpp] : 0;
        const pred = t === 1 ? a : t === 2 ? b : t === 3 ? (a + b) >> 1 : t === 4 ? paeth(a, b, c) : 0;
        const val = (samples[off + x] - pred) & 255;
        trial[t][x] = val; hist[val]++;
        score += val < 128 ? val : 256 - val;
      }
      if (score < absBest) { absBest = score; absType = t; }
      let entropy = 0;
      for (let k = 0; k < 256; k++) if (hist[k]) {
        const p = hist[k] / stride; entropy -= p * Math.log2(p);
      }
      if (entropy < entropyBest) { entropyBest = entropy; entropyType = t; }
    }
    const type = strategy === 0 ? absType : strategy === 1 ? 4 : strategy === 2 ? 1 : strategy === 3 ? entropyType : strategy === 4 ? 2 : 0;
    const dest = y * (stride + 1); raw[dest] = type; raw.set(trial[type], dest + 1);
  }
  return raw;
}
function bestDeflate(rows: Uint8Array) {
  let best: Uint8Array | undefined, smallest = Infinity;
  const combos: Array<{ level: number; memLevel: number; strategy: number }> = [
    { level: 9, memLevel: 9, strategy: 0 },
    { level: 9, memLevel: 9, strategy: 1 },
    { level: 9, memLevel: 8, strategy: 0 },
    { level: 9, memLevel: 9, strategy: 2 },
    { level: 6, memLevel: 9, strategy: 0 },
  ];
  for (const c of combos) {
    const cand = deflateSync(rows, c);
    if (cand.length < smallest) { smallest = cand.length; best = cand; }
  }
  return new Uint8Array(best!);
}
function compressRows(samples: Uint8Array, width: number, height: number, bpp: number) {
  let winner: Uint8Array | undefined, smallest = Infinity;
  for (let strategy = 0; strategy < 6; strategy++) {
    const rows = encodeRows(samples, width, height, bpp, strategy);
    const candidate = deflateSync(rows, { level: 6 });
    if (candidate.length < smallest) { smallest = candidate.length; winner = rows; }
  }
  return bestDeflate(winner!);
}
function encode(rgba: Uint8Array, width: number, height: number) {
  let grey = true, opaque = true;
  const counts = new Map<string, number>();
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2], a = rgba[i + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) opaque = false;
    const key = `${r},${g},${b},${a}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const colors = [...counts.entries()];
  let ct: number, bpp: number, samples: Uint8Array, extra: [string, Uint8Array][] = [];
  if (grey && opaque) {
    ct = 0; bpp = 1; samples = new Uint8Array(width * height);
    for (let i = 0, j = 0; i < rgba.length; i += 4) samples[j++] = rgba[i];
  } else if (grey) {
    ct = 4; bpp = 2; samples = new Uint8Array(width * height * 2);
    for (let i = 0, j = 0; i < rgba.length; i += 4) { samples[j++] = rgba[i]; samples[j++] = rgba[i + 3]; }
  } else if (colors.length <= 256) {
    ct = 3; bpp = 1;
    colors.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const palette = new Uint8Array(colors.length * 3), alpha = new Uint8Array(colors.length), lookup = new Map<string, number>();
    for (let i = 0; i < colors.length; i++) {
      const vals = colors[i][0].split(',').map(Number), idx = i;
      palette.set(vals.slice(0, 3), i * 3); alpha[i] = vals[3]; lookup.set(colors[i][0], idx);
    }
    samples = new Uint8Array(width * height);
    for (let i = 0, j = 0; i < rgba.length; i += 4) samples[j++] = lookup.get(`${rgba[i]},${rgba[i + 1]},${rgba[i + 2]},${rgba[i + 3]}`)!;
    extra.push(['PLTE', palette]);
    let last = alpha.length; while (last && alpha[last - 1] === 255) last--;
    if (last) extra.push(['tRNS', alpha.subarray(0, last)]);
  } else if (opaque) {
    ct = 2; bpp = 3; samples = new Uint8Array(width * height * 3);
    for (let i = 0, j = 0; i < rgba.length; i += 4) { samples[j++] = rgba[i]; samples[j++] = rgba[i + 1]; samples[j++] = rgba[i + 2]; }
  } else { ct = 6; bpp = 4; samples = rgba; }
  const idat = compressRows(samples, width, height, bpp);
  return png(width, height, ct, [...extra, ['IDAT', idat]]);
}

for (const id of readdirSync(INPUT).sort()) {
  const { width, height, rgba } = parsePng(readFileSync(join(INPUT, id, 'image.png')));
  let result = encode(rgba, width, height);
  if (result.length > 4 * 1024 * 1024) {
    const fallbackRows = encodeRows(rgba, width, height, 4, 1);
    result = png(width, height, 6, [['IDAT', new Uint8Array(deflateSync(fallbackRows, { level: 9 }))]]);
  }
  const dir = join(OUTPUT, id); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'image.png'), result);
}
