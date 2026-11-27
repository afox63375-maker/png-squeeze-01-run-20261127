// png-squeeze-01: squeeze a 1280x720 RGBA screenshot into the smallest lossless PNG.
//
// How it works, in my own words:
//   1. Read the stored input PNG (colour type 6, unfiltered rows) back into raw RGBA.
//   2. Work out what the picture holds: whether every pixel is grey, whether every
//      pixel is opaque, its distinct colours when there are at most 256 of them,
//      and whether a single fully transparent value could stand in for an alpha
//      channel through a tRNS key.
//   3. Screen every exact way of writing the picture and keep the smallest, weighing
//      each candidate by actually deflating it (zlib level 9, default and Z_FILTERED
//      strategies, the shorter stream winning):
//        - a palette (type 3) when the picture holds at most 256 colours, tried in
//          two orders (most frequent first, tried unfiltered; by luminance, tried
//          unfiltered, minimum-sum and fewest-pairs), transparent entries first so
//          tRNS stays short;
//        - grey (type 0), grey+alpha (type 4), RGB (type 2) or RGBA (type 6), with a
//          tRNS key in place of an alpha channel when one transparent value covers
//          every non-opaque pixel, each tried with every fixed filter, minimum-sum
//          and fewest-pairs row filtering;
//        - a palette picture that is not grey is never tried in a channel form: a
//          palette already holds it in a third of the bytes of RGB or less.
//   4. Write the winning form by hand: IHDR, PLTE, tRNS as needed, a single IDAT,
//      IEND, with a table-driven CRC-32 of my own.
//
// Only Node built-ins are used (node:fs, node:path, node:zlib). The program is fully
// deterministic: a fixed set of candidates, fixed tie-breaking (first candidate wins
// a tie), no clock, no environment value other than the two input/output directory
// overrides, so two runs produce byte-identical files.

import { inflateSync, deflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

/* ------------------------------------------------------------------ */
/* CRC-32 (PNG's ISO 3309 flavour), built from its own table.          */
/* ------------------------------------------------------------------ */

const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/* ------------------------------------------------------------------ */
/* Reading the input PNG back into raw RGBA samples.                   */
/*                                                                     */
/* The input is a stored PNG: colour type 6, bit depth 8, no interlace, */
/* every row behind filter byte 0, one zlib stream in stored blocks.   */
/* The decoder below still un-filters generally, so any of the five    */
/* filter types on a row would decode correctly.                       */
/* ------------------------------------------------------------------ */

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

interface Decoded {
  width: number;
  height: number;
  rgba: Uint8Array;
}

function decodePng(bytes: Uint8Array): Decoded {
  if (
    bytes.length < 8 ||
    bytes[0] !== 137 || bytes[1] !== 80 || bytes[2] !== 78 || bytes[3] !== 71 ||
    bytes[4] !== 13 || bytes[5] !== 10 || bytes[6] !== 26 || bytes[7] !== 10
  ) {
    throw new Error('not a PNG file');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  const idatParts: Uint8Array[] = [];
  while (at + 8 <= bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      width = view.getUint32(at - len - 4);
      height = view.getUint32(at - len);
      if (data[8] !== 8 || data[9] !== 6 || data[12] !== 0) {
        throw new Error('unexpected input PNG format (want 8-bit RGBA, non-interlaced)');
      }
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  if (width === 0 || height === 0 || idatParts.length === 0) {
    throw new Error('input PNG has no IHDR/IDAT');
  }
  const zlib = idatParts.length === 1 ? idatParts[0] : Buffer.concat(idatParts);
  const raw = inflateSync(zlib);
  const stride = width * 4;
  const expected = height * (stride + 1);
  if (raw.length !== expected) throw new Error(`inflated ${raw.length} bytes, expected ${expected}`);
  const rgba = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    if (ft === 0) {
      rgba.set(raw.subarray(src, src + stride), dst);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) {
        rgba[dst + i] = raw[src + i] + (i >= 4 ? rgba[dst + i - 4] : 0);
      }
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) {
        rgba[dst + i] = raw[src + i] + (y > 0 ? rgba[dst - stride + i] : 0);
      }
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        const left = i >= 4 ? rgba[dst + i - 4] : 0;
        const up = y > 0 ? rgba[dst - stride + i] : 0;
        rgba[dst + i] = raw[src + i] + ((left + up) >> 1);
      }
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= 4 ? rgba[dst + i - 4] : 0;
        const b = y > 0 ? rgba[dst - stride + i] : 0;
        const c = y > 0 && i >= 4 ? rgba[dst - stride + i - 4] : 0;
        rgba[dst + i] = raw[src + i] + paethPredictor(a, b, c);
      }
    } else {
      throw new Error(`row ${y} has filter type ${ft}`);
    }
  }
  return { width, height, rgba };
}

/* ------------------------------------------------------------------ */
/* What a picture holds: grey? opaque? its colours (at most 256)?     */
/* A single fully transparent value that could key tRNS instead of an  */
/* alpha channel?                                                      */
/* ------------------------------------------------------------------ */

interface Colour {
  r: number;
  g: number;
  b: number;
  a: number;
  key: number;
  count: number;
}

interface Analysis {
  grey: boolean;
  opaque: boolean;
  colours: Colour[] | null;
  key: number | null;
}

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  const counts = new Map<number, number>();
  let grey = true;
  let opaque = true;
  let many = false;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const r = rgba[o];
    const g = rgba[o + 1];
    const b = rgba[o + 2];
    const a = rgba[o + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) opaque = false;
    if (!many) {
      const key = r * 16777216 + g * 65536 + b * 256 + a;
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else {
        counts.set(key, k + 1);
      }
    }
  }
  const colours = many
    ? null
    : [...counts.entries()].map(([key, count]) => ({
        r: (key / 16777216) | 0,
        g: ((key / 65536) | 0) & 0xff,
        b: ((key / 256) | 0) & 0xff,
        a: key & 0xff,
        key,
        count,
      }));

  // The one fully transparent value, when every non-opaque pixel is that
  // exact value at alpha 0 and no opaque pixel shares the value.
  let key: number | null = null;
  if (!opaque) {
    let candidate = -1;
    let ok = true;
    for (let o = 0; o < rgba.length; o += 4) {
      const a = rgba[o + 3];
      if (a === 255) continue;
      if (a !== 0) { ok = false; break; }
      const v = grey ? rgba[o] : (rgba[o] << 16) | (rgba[o + 1] << 8) | rgba[o + 2];
      if (candidate === -1) candidate = v;
      else if (candidate !== v) { ok = false; break; }
    }
    if (ok && candidate !== -1) {
      for (let o = 0; o < rgba.length; o += 4) {
        if (rgba[o + 3] !== 255) continue;
        const v = grey ? rgba[o] : (rgba[o] << 16) | (rgba[o + 1] << 8) | rgba[o + 2];
        if (v === candidate) { ok = false; break; }
      }
    }
    if (ok && candidate !== -1) key = candidate;
  }
  return { grey, opaque, colours, key };
}

/* ------------------------------------------------------------------ */
/* The candidate forms: a palette form and a channel form.             */
/* ------------------------------------------------------------------ */

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  /** Filter choices to screen for this form: fixed types, 'minsum', 'pairs'. */
  choices: (number | 'minsum' | 'pairs')[];
}

function luminance(c: Colour): number {
  return 299 * c.r + 587 * c.g + 114 * c.b;
}

/** A palette's entries in order: transparent entries first (lowest alpha
 *  first), then by `order` — most frequent first, or by luminance. */
function paletteForm(rgba: Uint8Array, colours: Colour[], order: 'count' | 'luminance'): Form {
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return luminance(x) - luminance(y) || x.key - y.key;
    return y.count - x.count || x.key - y.key;
  });
  const indexOf = new Map<number, number>();
  const plte = new Uint8Array(entries.length * 3);
  let lastTransparent = -1;
  for (let e = 0; e < entries.length; e++) {
    const c = entries[e];
    indexOf.set(c.key, e);
    plte[e * 3] = c.r;
    plte[e * 3 + 1] = c.g;
    plte[e * 3 + 2] = c.b;
    if (c.a !== 255) lastTransparent = e;
  }
  const n = rgba.length >>> 2;
  const samples = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    samples[i] = indexOf.get(rgba[o] * 16777216 + rgba[o + 1] * 65536 + rgba[o + 2] * 256 + rgba[o + 3])!;
  }
  const trns =
    lastTransparent < 0
      ? null
      : Uint8Array.from(entries.slice(0, lastTransparent + 1), (c) => c.a);
  return {
    colourType: 3,
    bpp: 1,
    samples,
    plte,
    trns,
    choices: order === 'count' ? [0] : [0, 'minsum', 'pairs'],
  };
}

/** The channel form: grey, grey+alpha, RGB or RGBA, with a tRNS key when one
 *  transparent value covers every non-opaque pixel. */
function channelForm(rgba: Uint8Array, a: Analysis): Form {
  const n = rgba.length >>> 2;
  let colourType: number;
  let trns: Uint8Array | null = null;
  if (a.grey) {
    colourType = a.opaque || a.key !== null ? 0 : 4;
    if (a.key !== null) trns = Uint8Array.of(0, a.key);
  } else {
    colourType = a.opaque || a.key !== null ? 2 : 6;
    if (a.key !== null) {
      trns = Uint8Array.of(0, a.key >>> 16, 0, (a.key >>> 8) & 0xff, 0, a.key & 0xff);
    }
  }
  const ch = colourType === 0 ? 1 : colourType === 4 ? 2 : colourType === 2 ? 3 : 4;
  let samples: Uint8Array;
  if (colourType === 6) {
    samples = rgba;
  } else {
    samples = new Uint8Array(n * ch);
    for (let i = 0; i < n; i++) {
      const d = i * 4;
      const s = i * ch;
      if (colourType === 0) samples[s] = rgba[d];
      else if (colourType === 4) {
        samples[s] = rgba[d];
        samples[s + 1] = rgba[d + 3];
      } else {
        samples[s] = rgba[d];
        samples[s + 1] = rgba[d + 1];
        samples[s + 2] = rgba[d + 2];
      }
    }
  }
  return {
    colourType,
    bpp: ch,
    samples,
    plte: null,
    trns,
    choices: [0, 1, 2, 3, 4, 'minsum', 'pairs'],
  };
}

function formsOf(rgba: Uint8Array): Form[] {
  const a = analyse(rgba);
  const forms: Form[] = [];
  if (a.colours !== null) {
    forms.push(paletteForm(rgba, a.colours, 'count'));
    forms.push(paletteForm(rgba, a.colours, 'luminance'));
    if (!a.grey) return forms;
  }
  forms.push(channelForm(rgba, a));
  return forms;
}

/* ------------------------------------------------------------------ */
/* The five PNG filters. Each writes its filtered row into `out` and  */
/* returns the sum of its bytes read as signed values, absolute — the  */
/* minimum-sum heuristic's cost. `pairs` counts how many distinct     */
/* neighbouring byte pairs the row holds, the other heuristic.         */
/* ------------------------------------------------------------------ */

function filterNone(cur: Uint8Array, out: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < cur.length; i++) {
    const v = cur[i];
    out[i] = v;
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function filterSub(cur: Uint8Array, bpp: number, out: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < cur.length; i++) {
    const v = (cur[i] - (i >= bpp ? cur[i - bpp] : 0)) & 0xff;
    out[i] = v;
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function filterUp(cur: Uint8Array, prev: Uint8Array | null, out: Uint8Array): number {
  if (prev === null) return filterNone(cur, out);
  let s = 0;
  for (let i = 0; i < cur.length; i++) {
    const v = (cur[i] - prev[i]) & 0xff;
    out[i] = v;
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function filterAverage(cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < cur.length; i++) {
    const left = i >= bpp ? cur[i - bpp] : 0;
    const up = prev === null ? 0 : prev[i];
    const v = (cur[i] - ((left + up) >> 1)) & 0xff;
    out[i] = v;
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function filterPaeth(cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < cur.length; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    const v = (cur[i] - paethPredictor(a, b, c)) & 0xff;
    out[i] = v;
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function filterRowInto(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): number {
  if (type === 0) return filterNone(cur, out);
  if (type === 1) return filterSub(cur, bpp, out);
  if (type === 2) return filterUp(cur, prev, out);
  if (type === 3) return filterAverage(cur, prev, bpp, out);
  return filterPaeth(cur, prev, bpp, out);
}

function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

/* ------------------------------------------------------------------ */
/* Filtering one form under all of its choices at once: each row is   */
/* filtered by the five filters a single time, and the fixed-filter    */
/* rows, the minimum-sum row and the fewest-pairs row are each         */
/* collected into their own raw buffer.                                */
/* ------------------------------------------------------------------ */

function buildChoiceRaws(form: Form, width: number, height: number): { choice: number | string; raw: Uint8Array }[] {
  const stride = width * form.bpp;
  const rowLen = stride + 1;
  const needTrials = form.choices.includes('minsum') || form.choices.includes('pairs');
  const fixed = form.choices.filter((c): c is number => typeof c === 'number');
  const raws = new Map<number | string, Uint8Array>();
  for (const c of form.choices) raws.set(c, new Uint8Array(height * rowLen));
  const trials = needTrials
    ? Array.from({ length: 5 }, () => new Uint8Array(stride))
    : null;
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = form.samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : form.samples.subarray((y - 1) * stride, y * stride);
    const at = y * rowLen;
    if (trials !== null) {
      const sums = [0, 0, 0, 0, 0];
      for (let t = 0; t < 5; t++) sums[t] = filterRowInto(t, cur, prev, form.bpp, trials[t]);
      let minType = 0;
      let minSum = sums[0];
      for (let t = 1; t < 5; t++) {
        if (sums[t] < minSum) { minSum = sums[t]; minType = t; }
      }
      let pairType = 0;
      let pairBest = Infinity;
      for (let t = 0; t < 5; t++) {
        const p = pairsOf(trials[t], seen, ++stamp);
        if (p < pairBest) { pairBest = p; pairType = t; }
      }
      for (const t of fixed) {
        const raw = raws.get(t)!;
        raw[at] = t;
        raw.set(trials[t], at + 1);
      }
      if (raws.has('minsum')) {
        const raw = raws.get('minsum')!;
        raw[at] = minType;
        raw.set(trials[minType], at + 1);
      }
      if (raws.has('pairs')) {
        const raw = raws.get('pairs')!;
        raw[at] = pairType;
        raw.set(trials[pairType], at + 1);
      }
    } else {
      // Only fixed filters wanted: filter each wanted row directly.
      for (const t of fixed) {
        const raw = raws.get(t)!;
        raw[at] = t;
        filterRowInto(t, cur, prev, form.bpp, raw.subarray(at + 1, at + 1 + stride));
      }
    }
  }
  return [...raws.entries()].map(([choice, raw]) => ({ choice, raw }));
}

/* ------------------------------------------------------------------ */
/* The screen: weigh every form and filter choice by deflating it at   */
/* level 9 with both the default and the Z_FILTERED strategy, keep the */
/* smallest total (deflate stream plus the form's PLTE/tRNS chunks).   */
/* The winner's stream is then tried once more with a larger deflate   */
/* memory level; the smallest of all is what gets written.             */
/* ------------------------------------------------------------------ */

function chunkOverhead(form: Form): number {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

interface Winner {
  form: Form;
  idat: Buffer;
}

function squeeze(rgba: Uint8Array, width: number, height: number): Winner {
  let best: Winner | null = null;
  let bestRaw: Uint8Array | null = null;
  let bestBytes = Infinity;
  for (const form of formsOf(rgba)) {
    const overhead = chunkOverhead(form);
    for (const { raw } of buildChoiceRaws(form, width, height)) {
      for (const strategy of [0, 1]) {
        const idat = deflateSync(raw, { level: 9, chunkSize: 65536, strategy });
        const bytes = idat.length + overhead;
        if (bytes < bestBytes) {
          bestBytes = bytes;
          best = { form, idat };
          bestRaw = raw;
        }
      }
    }
  }
  if (best === null || bestRaw === null) throw new Error('no form screened');
  // One last try on the winning filtered data with a larger deflate memory
  // level, which sometimes finds a few more matches.
  for (const strategy of [0, 1]) {
    const idat = deflateSync(bestRaw, { level: 9, chunkSize: 65536, memLevel: 9, strategy });
    if (idat.length + chunkOverhead(best.form) < bestBytes) {
      bestBytes = idat.length + chunkOverhead(best.form);
      best = { form: best.form, idat };
    }
  }
  return best;
}

/* ------------------------------------------------------------------ */
/* Writing the PNG: signature, then IHDR, PLTE, tRNS as needed, one   */
/* IDAT holding the winning deflate stream, IEND, each chunk with its */
/* length and CRC-32.                                                  */
/* ------------------------------------------------------------------ */

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function chunkBytes(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function buildPng(form: Form, width: number, height: number, idat: Uint8Array): Uint8Array {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = form.colourType;
  const parts: Uint8Array[] = [SIGNATURE, chunkBytes('IHDR', ihdr)];
  if (form.plte !== null) parts.push(chunkBytes('PLTE', form.plte));
  if (form.trns !== null) parts.push(chunkBytes('tRNS', form.trns));
  parts.push(chunkBytes('IDAT', idat));
  parts.push(chunkBytes('IEND', new Uint8Array(0)));
  let size = 0;
  for (const p of parts) size += p.length;
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Main: every instance directory under the input dir gets its image  */
/* squeezed into the matching output directory. Only per-instance      */
/* directories are created under the output dir (never the mount       */
/* point itself).                                                       */
/* ------------------------------------------------------------------ */

for (const id of readdirSync(INPUT_DIR).sort()) {
  const decoded = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  const { form, idat } = squeeze(decoded.rgba, decoded.width, decoded.height);
  const png = buildPng(form, decoded.width, decoded.height, idat);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
}
