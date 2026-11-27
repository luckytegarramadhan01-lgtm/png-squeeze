// PNG squeeze compressor: lossless, deterministic, Node built-ins only.
// Strategy: analyse each image, reduce its colour type (palette / grey / RGB / RGBA,
// tRNS key when one transparent value exists), screen every filter mode (the five
// fixed filters, minimum-sum, fewest-pairs and brute-force per-row choice) at zlib
// level 6, re-check the best three at level 9 with both strategies, and write the
// smallest stream. No clock, no randomness, no network, fixed iteration order:
// same input writes the same bytes.
import { deflateSync, constants } from 'node:zlib';
import { pngOf, ihdrOf, filterImage, filterRow } from './png.mjs';

/** What an RGBA image holds: opaque?, grey?, and its colours when at most 256. */
export function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = rgba.byteOffset % 4 === 0
    ? new Uint32Array(rgba.buffer, rgba.byteOffset, n)
    : new Uint32Array(rgba.slice().buffer, 0, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  // Colours as [r, g, b, a], read back from the word's bytes (never from the word).
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}

/**
 * The one fully transparent value (grey sample or RGB triple) the image may key by
 * tRNS instead of an alpha channel: every pixel opaque or that exact value at
 * alpha 0, and no opaque pixel of the same value. Null when there is none.
 */
export function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

/** The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA. */
function samplesOf(rgba, ct) {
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

/** A palette's entries in trial order: transparent ones first, then by `order`. */
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

/** The palette form: {plte, trns, indices}. */
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = rgba.byteOffset % 4 === 0
    ? new Uint32Array(rgba.buffer, rgba.byteOffset, n)
    : new Uint32Array(rgba.slice().buffer, 0, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// Distinct-pair counting with a stamp array (no clearing between rows).
const pairStamp = new Uint32Array(65536);
let pairMark = 1;
function pairsOf(row) {
  const mark = pairMark++;
  if (pairMark === 0xffffffff) { pairStamp.fill(0); pairMark = 1; }
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const p = (row[i - 1] << 8) | row[i];
    if (pairStamp[p] !== mark) { pairStamp[p] = mark; n++; }
  }
  return n;
}

/**
 * The raw data of an image's samples with each row filtered by the type holding
 * the fewest distinct adjacent byte pairs (the lower type on a tie).
 */
function filterPairs(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      const s = pairsOf(trial[t]);
      if (s < best) { best = s; type = t; }
    }
    raw.set(trial[type], y * (stride + 1) + 1);
    raw[y * (stride + 1)] = type;
  }
  return raw;
}

/**
 * The raw data of an image's samples with each row filtered by the type whose
 * row compresses smallest: each of the five filters is tried on the row with
 * the previous 32 KiB of chosen output as the deflate dictionary (level 6),
 * and the smallest trial wins. This is the reference's brute-force filter
 * choice, and it sees what the signed-sum and pairs heuristics cannot: the
 * actual compressed size, including run-length effects.
 */
function filterBrute(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const input = new Uint8Array(stride + 1);
  let at = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const dict = raw.subarray(Math.max(0, at - 32768), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      input[0] = t;
      input.set(trial[t], 1);
      const z = deflateSync(input, { level: 6, dictionary: dict });
      if (z.length < best) { best = z.length; type = t; }
    }
    raw[at] = type;
    at++;
    raw.set(trial[type], at);
    at += stride;
  }
  return raw;
}

/** The smaller of the two level-9 deflates of `raw` (default vs filtered strategy). */
function deflateBest(raw) {
  const a = deflateSync(raw, { level: 9, strategy: constants.Z_DEFAULT_STRATEGY });
  const b = deflateSync(raw, { level: 9, strategy: constants.Z_FILTERED });
  return a.length <= b.length ? a : b;
}

/** A level-6 deflate of `raw` (the screening pass: fast, ranks filter modes). */
function deflateScreen(raw) {
  return deflateSync(raw, { level: 6, strategy: constants.Z_DEFAULT_STRATEGY });
}

/**
 * Encode one RGBA image (width x height) as the smallest PNG we can find:
 * {bytes, colourType, detail}. Deterministic: fixed candidate order, fixed
 * tie-breaking, no clock, no randomness.
 */
export function encode(rgba, width, height) {
  const { opaque, grey, colours } = analyse(rgba);
  const key = transparentKey(rgba, grey);

  // Candidate sample sets: {ct, samples, bpp, plte, trns}.
  const candidates = [];
  if (colours !== null && !grey) {
    // Palette: 1 byte a pixel. Try both palette orders.
    for (const order of ['count', 'luminance']) {
      const { plte, trns, indices } = paletteForm(rgba, colours, order);
      candidates.push({ ct: 3, samples: indices, bpp: 1, plte, trns });
    }
  } else if (grey) {
    if (key !== null) {
      // Grey + tRNS key: no alpha channel at all.
      candidates.push({ ct: 0, samples: samplesOf(rgba, 0), bpp: 1, plte: null, trns: Uint8Array.of(0, key) });
    } else if (opaque) {
      candidates.push({ ct: 0, samples: samplesOf(rgba, 0), bpp: 1, plte: null, trns: null });
    } else {
      candidates.push({ ct: 4, samples: samplesOf(rgba, 4), bpp: 2, plte: null, trns: null });
    }
  } else if (key !== null) {
    // One transparent value, every other pixel opaque: RGB + tRNS key.
    candidates.push({ ct: 2, samples: samplesOf(rgba, 2), bpp: 3, plte: null, trns: Uint8Array.of(0, key >> 16, 0, (key >> 8) & 255, 0, key & 255) });
  } else if (opaque) {
    candidates.push({ ct: 2, samples: samplesOf(rgba, 2), bpp: 3, plte: null, trns: null });
  } else {
    candidates.push({ ct: 6, samples: rgba, bpp: 4, plte: null, trns: null });
  }

  // Screen every candidate with every filter mode — the five fixed filters, the
  // minimum-sum choice, the fewest-pairs choice and the brute-force choice
  // (each row's filter by its actual level-6 deflate cost) — at level 6 (fast,
  // ranks filter modes). Then re-check the best two screened raws at level 9
  // with both strategies and keep the smallest stream: level 6 and level 9 do
  // not always rank the same way.
  // (Fixed filter 0 matters: unfiltered rows hold long runs that LZ77 loves,
  // which the signed-sum heuristic cannot see.)
  const screened = [];
  for (const c of candidates) {
    const raws = [
      filterImage(c.samples, width, height, c.bpp, 0),
      filterImage(c.samples, width, height, c.bpp, 1),
      filterImage(c.samples, width, height, c.bpp, 2),
      filterImage(c.samples, width, height, c.bpp, 3),
      filterImage(c.samples, width, height, c.bpp, 4),
      filterImage(c.samples, width, height, c.bpp, 'minsum'),
      filterPairs(c.samples, width, height, c.bpp),
      filterBrute(c.samples, width, height, c.bpp),
    ];
    for (const raw of raws) {
      screened.push({ raw, z: deflateScreen(raw), c });
    }
  }
  screened.sort((a, b) => a.z.length - b.z.length);
  let best = null;
  for (const s of screened.slice(0, 2)) {
    const z = deflateBest(s.raw);
    if (best === null || z.length < best.z.length) best = { z, c: s.c };
  }
  const chunks = [['IHDR', ihdrOf(width, height, best.c.ct)]];
  if (best.c.plte !== null) chunks.push(['PLTE', best.c.plte]);
  if (best.c.trns !== null) chunks.push(['tRNS', best.c.trns]);
  chunks.push(['IDAT', new Uint8Array(best.z)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return { bytes: pngOf(chunks), colourType: best.c.ct, detail: `type ${best.c.ct}` };
}
