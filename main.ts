// Squeeze: a lossless PNG re-encoder for the make.fun png-squeeze bounty.
// For each screenshot it screens the exact-preserving forms (palette in two
// orders, grey, grey+alpha, RGB, RGBA, and a tRNS colour-key form when the
// transparent pixels share one colour) against several filtered streams
// (fixed filters, minimum-sum adaptive, and a greedy screen that weighs each
// row's filter by real zlib output), weighs each by a level-6 zlib pass,
// then writes the winner with level-9 deflate.
// Deterministic: fixed candidate order, no clock, no randomness.
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants } from 'node:zlib';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- CRC32 ----------
const crcTable = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  crcTable[n] = c;
}
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

// ---------- PNG decode (input is colour type 6, bit depth 8) ----------
function decodeRgba(buf: Buffer): { width: number; height: number; rgba: Buffer } {
  let width = 0, height = 0;
  const idat: Buffer[] = [];
  let pos = 8;
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    if (type === 'IHDR') {
      width = buf.readUInt32BE(pos + 8);
      height = buf.readUInt32BE(pos + 12);
    } else if (type === 'IDAT') {
      idat.push(Buffer.from(buf.subarray(pos + 8, pos + 8 + len)));
    }
    pos += 12 + len;
    if (type === 'IEND') break;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const bpp = 4, stride = width * bpp;
  const out = Buffer.alloc(stride * height);
  const zero = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const rowOff = y * (stride + 1) + 1;
    const cur = out.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? zero : out.subarray((y - 1) * stride, y * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let v = raw[rowOff + x];
      if (f === 1) v = (v + a) & 255;
      else if (f === 2) v = (v + b) & 255;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (f === 4) v = (v + paeth(a, b, c)) & 255;
      cur[x] = v;
    }
  }
  return { width, height, rgba: out };
}

// ---------- Filtering ----------
const FILTERS = 5;
function filterRowInto(dst: Buffer, row: Buffer, prow: Buffer, bpp: number, f: number): void {
  const stride = row.length;
  for (let x = 0; x < stride; x++) {
    const a = x >= bpp ? row[x - bpp] : 0;
    const b = prow[x];
    const c = x >= bpp ? prow[x - bpp] : 0;
    let pred = 0;
    if (f === 1) pred = a;
    else if (f === 2) pred = b;
    else if (f === 3) pred = (a + b) >> 1;
    else if (f === 4) pred = paeth(a, b, c);
    dst[x] = (row[x] - pred) & 255;
  }
}

function fixedStream(data: Buffer, width: number, height: number, bpp: number, f: number): Buffer {
  const stride = width * bpp;
  const out = Buffer.alloc((stride + 1) * height);
  const scratch = Buffer.alloc(stride);
  const zero = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const row = data.subarray(y * stride, (y + 1) * stride);
    const prow = y === 0 ? zero : data.subarray((y - 1) * stride, y * stride);
    filterRowInto(scratch, row, prow, bpp, f);
    out[y * (stride + 1)] = f;
    scratch.copy(out, y * (stride + 1) + 1);
  }
  return out;
}

// Adaptive: per row pick the filter minimising `costOf` over the filtered row.
function adaptiveStream(
  data: Buffer, width: number, height: number, bpp: number,
  costOf: (rowBuf: Buffer, stride: number, limit: number) => number,
): Buffer {
  const stride = width * bpp;
  const out = Buffer.alloc((stride + 1) * height);
  const rows: Buffer[] = [];
  for (let f = 0; f < FILTERS; f++) rows.push(Buffer.alloc(stride));
  const zero = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const row = data.subarray(y * stride, (y + 1) * stride);
    const prow = y === 0 ? zero : data.subarray((y - 1) * stride, y * stride);
    let bestFilter = 0, bestCost = Infinity;
    for (let f = 0; f < FILTERS; f++) {
      filterRowInto(rows[f], row, prow, bpp, f);
      const cost = costOf(rows[f], stride, bestCost);
      if (cost < bestCost) { bestCost = cost; bestFilter = f; }
    }
    out[y * (stride + 1)] = bestFilter;
    rows[bestFilter].copy(out, y * (stride + 1) + 1);
  }
  return out;
}

function msadCost(rowBuf: Buffer, stride: number, limit: number): number {
  let cost = 0;
  for (let x = 0; x < stride; x++) {
    const v = rowBuf[x];
    cost += v < 128 ? v : 256 - v;
    if (cost >= limit) break;
  }
  return cost;
}

// Greedy context-aware filtering: each row's filter is the one whose bytes
// compress smallest (zlib level 6) after the last 8 KiB of the stream built
// so far — a bounded form of the reference compressor's brute-force screen,
// kept as one candidate stream among the cheaper heuristics. (The 8 KiB
// window covers the vertical matches that dominate filtered screenshots and
// keeps the screen's cost well inside the set's wall budget.)
function greedyStream(data: Buffer, width: number, height: number, bpp: number): Buffer {
  const stride = width * bpp;
  const out = Buffer.alloc((stride + 1) * height);
  const rows: Buffer[] = [];
  for (let f = 0; f < FILTERS; f++) rows.push(Buffer.alloc(stride + 1));
  const zero = Buffer.alloc(stride);
  let tail: Buffer = Buffer.alloc(0);
  for (let y = 0; y < height; y++) {
    const row = data.subarray(y * stride, (y + 1) * stride);
    const prow = y === 0 ? zero : data.subarray((y - 1) * stride, y * stride);
    let bestFilter = 0, bestSize = Infinity;
    for (let f = 0; f < FILTERS; f++) {
      rows[f][0] = f;
      filterRowInto(rows[f].subarray(1), row, prow, bpp, f);
      const size = deflateSync(Buffer.concat([tail, rows[f]]), { level: 6, memLevel: 9 }).length;
      if (size < bestSize) { bestSize = size; bestFilter = f; }
    }
    rows[bestFilter].copy(out, y * (stride + 1));
    tail = Buffer.concat([tail, rows[bestFilter]]);
    if (tail.length > 8192) tail = Buffer.from(tail.subarray(tail.length - 8192));
  }
  return out;
}

// ---------- Forms ----------
interface Form {
  colorType: number;
  bpp: number;
  data: Buffer;
  plte: Buffer | null;
  trns: Buffer | null;
  trial: 'count' | 'lum' | 'full';
  overhead: number; // PLTE/tRNS chunk bytes, for screening
}

interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: { r: number; g: number; b: number; a: number; count: number }[] | null;
  transparentKey: number; // packed RGB (or grey value when grey), -1 when none
}

function analyse(rgba: Buffer): Analysis {
  const pixels = rgba.length / 4;
  let opaque = true, grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0; i < pixels; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2], a = rgba[i * 4 + 3];
    if (a !== 255) opaque = false;
    if (r !== g || g !== b) grey = false;
    if (!many) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const prev = counts.get(key);
      if (prev === undefined) {
        if (counts.size >= 256) many = true;
        else counts.set(key, 1);
      } else counts.set(key, prev + 1);
    }
  }
  const colours = many ? null : [...counts.entries()].map(([key, count]) => ({
    r: (key >>> 24) & 255, g: (key >>> 16) & 255, b: (key >>> 8) & 255, a: key & 255, count,
  }));
  // tRNS colour key: every non-opaque pixel fully transparent with one shared
  // colour, and no opaque pixel of that colour.
  let transparentKey = -1;
  if (!opaque) {
    let key = -1, ok = true;
    for (let i = 0; i < pixels && ok; i++) {
      const a = rgba[i * 4 + 3];
      if (a === 255) continue;
      if (a !== 0) { ok = false; break; }
      const v = grey ? rgba[i * 4] : (rgba[i * 4] << 16) | (rgba[i * 4 + 1] << 8) | rgba[i * 4 + 2];
      if (key === -1) key = v;
      else if (key !== v) ok = false;
    }
    if (ok && key !== -1) {
      for (let i = 0; i < pixels; i++) {
        if (rgba[i * 4 + 3] !== 255) continue;
        const v = grey ? rgba[i * 4] : (rgba[i * 4] << 16) | (rgba[i * 4 + 1] << 8) | rgba[i * 4 + 2];
        if (v === key) { ok = false; break; }
      }
      if (ok) transparentKey = key;
    }
  }
  return { opaque, grey, colours, transparentKey };
}

function samplesOf(rgba: Buffer, channels: number): Buffer {
  const pixels = rgba.length / 4;
  if (channels === 4) return rgba;
  const out = Buffer.alloc(pixels * channels);
  for (let i = 0; i < pixels; i++) {
    if (channels === 1) out[i] = rgba[i * 4];
    else if (channels === 2) { out[i * 2] = rgba[i * 4]; out[i * 2 + 1] = rgba[i * 4 + 3]; }
    else {
      out[i * 3] = rgba[i * 4];
      out[i * 3 + 1] = rgba[i * 4 + 1];
      out[i * 3 + 2] = rgba[i * 4 + 2];
    }
  }
  return out;
}

function paletteForm(rgba: Buffer, colours: Analysis['colours'], order: 'count' | 'lum'): Form {
  const lum = (c: { r: number; g: number; b: number }) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...(colours as NonNullable<Analysis['colours']>)].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0, ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'lum') return lum(x) - lum(y);
    return y.count - x.count;
  });
  const indexOf = new Map<number, number>();
  entries.forEach((c, i) => indexOf.set(((c.r << 24) | (c.g << 16) | (c.b << 8) | c.a) >>> 0, i));
  const pixels = rgba.length / 4;
  const data = Buffer.alloc(pixels);
  for (let i = 0; i < pixels; i++) {
    const key = ((rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3]) >>> 0;
    data[i] = indexOf.get(key) as number;
  }
  const plte = Buffer.alloc(entries.length * 3);
  let lastAlpha = -1;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b;
    if (c.a !== 255) lastAlpha = i;
  });
  let trns: Buffer | null = null;
  if (lastAlpha >= 0) {
    trns = Buffer.alloc(lastAlpha + 1);
    entries.forEach((c, i) => { if (i <= lastAlpha) trns[i] = c.a; });
  }
  return {
    colorType: 3, bpp: 1, data, plte, trns,
    trial: order === 'count' ? 'count' : 'lum',
    overhead: 12 + plte.length + (trns ? 12 + trns.length : 0),
  };
}

function buildForms(rgba: Buffer, an: Analysis): Form[] {
  const forms: Form[] = [];
  const plain = (colorType: number, bpp: number, channels: number): Form => ({
    colorType, bpp, data: samplesOf(rgba, channels), plte: null, trns: null, trial: 'full', overhead: 0,
  });
  if (an.colours) {
    forms.push(paletteForm(rgba, an.colours, 'count'));
    forms.push(paletteForm(rgba, an.colours, 'lum'));
  }
  if (an.grey) {
    if (an.transparentKey >= 0) {
      const trns = Buffer.alloc(2);
      trns.writeUInt16BE(an.transparentKey, 0);
      forms.push({ ...plain(0, 1, 1), trns, overhead: 12 + 2 });
    }
    if (an.opaque) forms.push(plain(0, 1, 1));
    else forms.push(plain(4, 2, 2));
  } else if (!an.colours) {
    if (an.transparentKey >= 0) {
      const trns = Buffer.alloc(6);
      trns.writeUInt16BE((an.transparentKey >> 16) & 255, 0);
      trns.writeUInt16BE((an.transparentKey >> 8) & 255, 2);
      trns.writeUInt16BE(an.transparentKey & 255, 4);
      forms.push({ ...plain(2, 3, 3), trns, overhead: 12 + 6 });
    }
    if (an.opaque) forms.push(plain(2, 3, 3));
    else forms.push(plain(6, 4, 4));
  }
  if (!an.grey && !an.opaque && !an.colours && an.transparentKey < 0) {
    // RGBA already added above; nothing more.
  }
  if (forms.length === 0) forms.push(plain(6, 4, 4));
  // When a palette exists for a non-grey image its RGB/RGBA forms are not
  // tried (the scale compressor's rule); grey images keep their grey forms.
  return forms;
}

function streamsFor(form: Form, width: number, height: number): Buffer[] {
  const { data, bpp, trial } = form;
  if (trial === 'count') return [fixedStream(data, width, height, bpp, 0)];
  const streams = [
    fixedStream(data, width, height, bpp, 0),
    adaptiveStream(data, width, height, bpp, msadCost),
    greedyStream(data, width, height, bpp),
  ];
  if (trial === 'full') {
    streams.push(fixedStream(data, width, height, bpp, 1));
    streams.push(fixedStream(data, width, height, bpp, 2));
    streams.push(fixedStream(data, width, height, bpp, 3));
    streams.push(fixedStream(data, width, height, bpp, 4));
  }
  return streams;
}

// ---------- PNG encode ----------
function encodePng(width: number, height: number, form: Form, idat: Buffer): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = form.colorType;
  const parts: Buffer[] = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
  ];
  if (form.plte) parts.push(chunk('PLTE', form.plte));
  if (form.trns) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// ---------- Main ----------
for (const id of readdirSync(INPUT_DIR).sort()) {
  const { width, height, rgba } = decodeRgba(readFileSync(join(INPUT_DIR, id, 'image.png')));
  const forms = buildForms(rgba, analyse(rgba));
  interface Screened { size6: number; form: Form; stream: Buffer }
  const screened: Screened[] = [];
  for (const form of forms) {
    for (const stream of streamsFor(form, width, height)) {
      const z = deflateSync(stream, { level: 6, memLevel: 9 });
      screened.push({ size6: z.length + form.overhead, form, stream });
    }
  }
  screened.sort((a, b) => a.size6 - b.size6);
  let best: Buffer | null = null;
  for (const cand of screened.slice(0, 2)) {
    for (const opts of [
      { level: 9, memLevel: 9 },
      { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
    ]) {
      const png = encodePng(width, height, cand.form, deflateSync(cand.stream, opts));
      if (!best || png.length < best.length) best = png;
    }
  }
  const outDir = join(OUTPUT_DIR, id);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'image.png'), best as Buffer);
}
