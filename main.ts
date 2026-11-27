// Squeeze screenshots into the smallest PNG, losslessly.
//
// For every 1280x720 RGBA screenshot the program tries several exact
// representations (palette / grey / grey+alpha / RGB / RGBA, plus a
// single-colour transparency key where one exists), filters each row
// several ways, and compresses every candidate with zlib, keeping the
// smallest file. The best candidates are then re-compressed with
// zlib's strongest settings before the winner is written out.
//
// Everything is deterministic: the work per instance is fixed, no clock
// or environment value is ever read, so two runs write byte-identical
// files. Node 22 standard library only, nothing installed.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

const IN_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------------------
// CRC-32 (the one PNG uses) and the chunk writer.
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const PNG_SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function assemblePng(chunks) {
  let size = PNG_SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(PNG_SIGNATURE, 0);
  let at = PNG_SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrData(width, height, colourType) {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, width);
  new DataView(d.buffer).setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------------------
// PNG decoding: signature, chunks, inflate, unfilter, expand to RGBA.
// ---------------------------------------------------------------------------

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paethPredict(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  if (bytes.length < 8 || PNG_SIGNATURE.some((b, i) => bytes[i] !== b)) {
    throw new Error('input is not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], interlace: data[12] };
      if (header.depth !== 8 || header.interlace !== 0 || !Object.hasOwn(CHANNELS, header.colourType)) {
        throw new Error('unsupported IHDR');
      }
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
  }
  if (!header || idat.length === 0) throw new Error('missing IHDR or IDAT');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  if (raw.length !== height * (stride + 1)) throw new Error('IDAT inflates to an unexpected length');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paethPredict(a, b, c);
      }
    } else throw new Error(`unknown filter type ${ft} on row ${y}`);
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Filtering: the five PNG row filters, plus the row-choice heuristics.
// ---------------------------------------------------------------------------

function filterInto(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paethPredict(a, b, c);
    }
  }
}

// Sum of a filtered row's bytes read as signed values: the minimum-sum
// heuristic's cost for one row.
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// How many distinct neighbouring byte pairs a filtered row holds.
function pairCount(row, seen, stamp) {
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

// Filter every row of `samples` by `choice`: one fixed filter type for all
// rows, or per-row 'minsum' (least signed sum), 'pairs' (fewest distinct
// byte pairs) or 'brute' (each filter compressed with the 32 KiB written
// before it as the dictionary, smallest kept).
function filterAll(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  for (let t = 0; t < 5; t++) trials[t][0] = t;
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterInto(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    if (choice === 'brute') {
      const before = raw.subarray(Math.max(0, at - 32768), at);
      for (let t = 0; t < 5; t++) {
        filterInto(t, cur, prev, bpp, trials[t].subarray(1));
        const cost = deflateSync(trials[t], before.length === 0
          ? { level: 4, memLevel: 9 }
          : { level: 4, memLevel: 9, dictionary: before }).length;
        if (cost < best) {
          best = cost;
          type = t;
        }
      }
    } else {
      for (let t = 0; t < 5; t++) {
        filterInto(t, cur, prev, bpp, trials[t].subarray(1));
        const cost = choice === 'minsum'
          ? signedSum(trials[t].subarray(1))
          : pairCount(trials[t].subarray(1), seen, ++stamp);
        if (cost < best) {
          best = cost;
          type = t;
        }
      }
    }
    raw[at] = type;
    filterInto(type, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}

// ---------------------------------------------------------------------------
// What the image holds: opaque? grey? at most 256 colours?
// ---------------------------------------------------------------------------

function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let overflow = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || g !== b) grey = false;
    if (!overflow) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size >= 256) overflow = true;
        else counts.set(key, 1);
      } else counts.set(key, k + 1);
    }
  }
  const colours = overflow ? null : [...counts.entries()].map(([key, count]) => ({
    r: key >>> 24,
    g: (key >>> 16) & 0xff,
    b: (key >>> 8) & 0xff,
    a: key & 0xff,
    key,
    count,
  }));
  return { opaque, grey, colours };
}

// The one fully transparent value the image may key by tRNS instead of an
// alpha channel: every non-opaque pixel is that exact value at alpha 0,
// and no opaque pixel uses it. Null when there is none.
function transparentKey(rgba, grey) {
  const value = (d) => grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = value(d);
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    if (value(d) === key) return null;
  }
  return key;
}

// ---------------------------------------------------------------------------
// The exact representations: palette forms and channel forms.
// ---------------------------------------------------------------------------

function luminance(c) {
  return 299 * c.r + 587 * c.g + 114 * c.b;
}

// Order a palette's entries: transparent ones first (by alpha), then the
// opaque ones by `order` — most used, by luminance, or first seen.
function orderPalette(colours, order) {
  const entries = [...colours];
  entries.sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return luminance(x) - luminance(y) || x.key - y.key;
    if (order === 'first') return 0;
    return y.count - x.count || x.key - y.key;
  });
  return entries;
}

function paletteForm(rgba, colours, order) {
  const entries = orderPalette(colours, order);
  const index = new Map(entries.map((c, i) => [c.key, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const key = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
    indices[i] = index.get(key);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function channelSamples(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

function channelForm(rgba, opaque, grey) {
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  return { colourType: ct, bpp, samples: channelSamples(rgba, ct), plte: null, trns };
}

// The filter choices each form is screened with. The palette ordered by
// count gets the full menu too: on flat screenshots its index stream is
// often far smoother under Sub or a per-row choice than unfiltered, and
// the count order's indices are not the luminance order's, so the two
// forms' filtered streams are genuinely different candidates.
const FORM_FILTERS = {
  paletteCount: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'],
  paletteLuminance: [0, 'minsum', 'pairs', 'brute'],
  paletteFirst: [0, 'minsum'],
  channel: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'],
};

function allForms(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push({ form: paletteForm(rgba, colours, 'count'), filters: FORM_FILTERS.paletteCount });
    forms.push({ form: paletteForm(rgba, colours, 'luminance'), filters: FORM_FILTERS.paletteLuminance });
    forms.push({ form: paletteForm(rgba, colours, 'first'), filters: FORM_FILTERS.paletteFirst });
    if (!grey) return forms;
  }
  forms.push({ form: channelForm(rgba, opaque, grey), filters: FORM_FILTERS.channel });
  return forms;
}

// Bytes a form's PLTE and tRNS chunks add to its file.
function chunkOverhead(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length)
    + (form.trns === null ? 0 : 12 + form.trns.length);
}

// ---------------------------------------------------------------------------
// The screen: weigh every form and filter choice by zlib, keep the best,
// re-compress the leaders with the strongest zlib settings.
// ---------------------------------------------------------------------------

const SCREEN_OPTS = { level: 6, memLevel: 8 };
const FINAL_OPTS = [
  { level: 9, memLevel: 9 },
  { level: 9, memLevel: 8 },
  { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
  { level: 9, memLevel: 8, strategy: constants.Z_FILTERED },
  { level: 6, memLevel: 9 },
];

function compressImage(rgba, width, height) {
  const ranked = [];
  for (const { form, filters } of allForms(rgba)) {
    const overhead = chunkOverhead(form);
    for (const choice of filters) {
      const data = filterAll(form.samples, width, height, form.bpp, choice);
      const z = deflateSync(data, SCREEN_OPTS);
      ranked.push({ form, choice, data, bytes: z.length + overhead });
    }
  }
  ranked.sort((a, b) => a.bytes - b.bytes);
  // The leaders, skipping any whose filtered data repeats an earlier one.
  const leaders = [];
  for (const cand of ranked) {
    if (leaders.length >= 2) break;
    if (leaders.some((l) => l.data.length === cand.data.length && Buffer.from(l.data).equals(Buffer.from(cand.data)))) continue;
    leaders.push(cand);
  }
  let winner = null;
  for (const cand of leaders) {
    for (const opts of FINAL_OPTS) {
      const z = deflateSync(cand.data, opts);
      const bytes = z.length + chunkOverhead(cand.form);
      if (winner === null || bytes < winner.bytes) {
        winner = { form: cand.form, bytes, zlib: z };
      }
    }
  }
  const chunks = [['IHDR', ihdrData(width, height, winner.form.colourType)]];
  if (winner.form.plte !== null) chunks.push(['PLTE', winner.form.plte]);
  if (winner.form.trns !== null) chunks.push(['tRNS', winner.form.trns]);
  chunks.push(['IDAT', winner.zlib]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return assemblePng(chunks);
}

// ---------------------------------------------------------------------------
// One run: every instance directory under the input dir, in order.
// ---------------------------------------------------------------------------

for (const id of readdirSync(IN_DIR).sort()) {
  const dir = join(IN_DIR, id);
  const src = join(dir, 'image.png');
  if (!existsSync(src) || !statSync(dir).isDirectory()) continue;
  const { width, height, rgba } = decodePng(readFileSync(src));
  const png = compressImage(rgba, width, height);
  mkdirSync(join(OUT_DIR, id), { recursive: true });
  writeFileSync(join(OUT_DIR, id, 'image.png'), png);
}
