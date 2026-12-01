// Minimal, dependency-free PNG encoder/decoder.
//
// Why not just use <canvas>?  Some browsers (Safari private mode, Firefox with
// fingerprinting resistance, Brave) add random noise to canvas pixel reads, and
// color management can shift values by ±1.  That would silently destroy a
// parity-based message.  So we write the PNG bytes ourselves and, when decoding,
// read the pixel values straight out of the PNG file.
//
// Supported for decoding: 8-bit grayscale / gray+alpha / RGB / RGBA,
// non-interlaced, all five scanline filters.  The encoder writes 8-bit RGB.

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function streamThrough(bytes, stream) {
  const out = new Response(new Blob([bytes]).stream().pipeThrough(stream));
  return new Uint8Array(await out.arrayBuffer());
}

function requireStreams() {
  if (typeof CompressionStream === 'undefined' || typeof DecompressionStream === 'undefined') {
    throw new Error('This browser is too old (no CompressionStream). Please update it or use a recent Chrome, Safari, Edge or Firefox.');
  }
}

const deflate = (b) => (requireStreams(), streamThrough(b, new CompressionStream('deflate')));
const inflate = (b) => (requireStreams(), streamThrough(b, new DecompressionStream('deflate')));

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/**
 * Encode an 8-bit RGB image as PNG.
 * @param {{width:number,height:number,data:Uint8Array|Uint8ClampedArray,channels?:number}} img
 *        data is row-major RGB (channels=3) or RGBA (channels=4; alpha is dropped).
 * @returns {Promise<Uint8Array>}
 */
export async function encodePNG(img) {
  const { width, height, data } = img;
  const ch = img.channels || 3;
  const bpp = 3;
  const stride = width * bpp;
  const raw = new Uint8Array((stride + 1) * height);
  let prev = new Uint8Array(stride);
  let cur = new Uint8Array(stride);
  const cand = [0, 1, 2, 3, 4].map(() => new Uint8Array(stride));

  for (let y = 0; y < height; y++) {
    // gather the row as RGB
    for (let x = 0, s = y * width * ch, d = 0; x < width; x++, s += ch, d += 3) {
      cur[d] = data[s]; cur[d + 1] = data[s + 1]; cur[d + 2] = data[s + 2];
    }
    // try all filters, keep the one with the smallest sum of |signed bytes| (standard heuristic)
    let best = 0, bestScore = Infinity;
    for (let f = 0; f < 5; f++) {
      const o = cand[f];
      let score = 0;
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? cur[i - bpp] : 0;
        const b = prev[i];
        const c = i >= bpp ? prev[i - bpp] : 0;
        let v;
        switch (f) {
          case 0: v = cur[i]; break;
          case 1: v = cur[i] - a; break;
          case 2: v = cur[i] - b; break;
          case 3: v = cur[i] - ((a + b) >> 1); break;
          default: v = cur[i] - paeth(a, b, c);
        }
        v &= 0xff;
        o[i] = v;
        score += v < 128 ? v : 256 - v;
        if (score >= bestScore) break;
      }
      if (score < bestScore) { bestScore = score; best = f; }
    }
    const off = y * (stride + 1);
    raw[off] = best;
    raw.set(cand[best], off + 1);
    [prev, cur] = [cur, prev];
  }

  const idat = await deflate(raw);
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width); dv.setUint32(4, height);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 2;  // color type RGB
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;

  const chunks = [chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', new Uint8Array(0))];
  const total = 8 + chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  out.set(PNG_SIGNATURE, 0);
  let p = 8;
  for (const c of chunks) { out.set(c, p); p += c.length; }
  return out;
}

function chunk(type, payload) {
  const out = new Uint8Array(12 + payload.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, payload.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  dv.setUint32(8 + payload.length, crc32(out, 4, 8 + payload.length));
  return out;
}

export function isPNG(bytes) {
  if (!bytes || bytes.length < 8) return false;
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIGNATURE[i]) return false;
  return true;
}

/**
 * Decode PNG bytes into raw pixel values exactly as stored in the file.
 * @param {Uint8Array|ArrayBuffer} input
 * @returns {Promise<{width:number,height:number,channels:number,data:Uint8Array}>}
 *          data is RGB (channels=3) or RGBA (channels=4) row-major.
 */
export async function decodePNG(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (!isPNG(bytes)) throw new Error('Not a PNG file.');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let p = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = -1, interlace = 0;
  const idat = [];
  let sawEnd = false;
  while (p + 12 <= bytes.length) {
    const len = dv.getUint32(p);
    const type = String.fromCharCode(bytes[p + 4], bytes[p + 5], bytes[p + 6], bytes[p + 7]);
    const start = p + 8, end = start + len;
    if (end + 4 > bytes.length) throw new Error('PNG is truncated.');
    if (crc32(bytes, p + 4, end) !== dv.getUint32(end)) throw new Error(`PNG chunk ${type} is corrupted (bad CRC).`);
    if (type === 'IHDR') {
      width = dv.getUint32(start); height = dv.getUint32(start + 4);
      bitDepth = bytes[start + 8]; colorType = bytes[start + 9]; interlace = bytes[start + 12];
    } else if (type === 'IDAT') {
      idat.push(bytes.subarray(start, end));
    } else if (type === 'IEND') { sawEnd = true; break; }
    p = end + 4;
  }
  if (!sawEnd) throw new Error('PNG is truncated (no IEND).');
  if (bitDepth !== 8) throw new Error(`Unsupported PNG bit depth ${bitDepth}.`);
  if (interlace !== 0) throw new Error('Interlaced PNG is not supported.');
  const srcCh = { 0: 1, 2: 3, 4: 2, 6: 4 }[colorType];
  if (!srcCh) throw new Error(`Unsupported PNG color type ${colorType}.`);

  const zlen = idat.reduce((n, c) => n + c.length, 0);
  const z = new Uint8Array(zlen);
  let q = 0;
  for (const c of idat) { z.set(c, q); q += c.length; }
  const raw = await inflate(z);

  const stride = width * srcCh;
  if (raw.length < (stride + 1) * height) throw new Error('PNG pixel data is incomplete.');
  const px = new Uint8Array(stride * height);
  const bpp = srcCh;
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    const up = dst - stride;
    for (let i = 0; i < stride; i++) {
      const x = raw[src + i];
      const a = i >= bpp ? px[dst + i - bpp] : 0;
      const b = y > 0 ? px[up + i] : 0;
      const c = i >= bpp && y > 0 ? px[up + i - bpp] : 0;
      let v;
      switch (f) {
        case 0: v = x; break;
        case 1: v = x + a; break;
        case 2: v = x + b; break;
        case 3: v = x + ((a + b) >> 1); break;
        case 4: v = x + paeth(a, b, c); break;
        default: throw new Error(`Bad PNG filter type ${f}.`);
      }
      px[dst + i] = v & 0xff;
    }
  }

  // Normalise to RGB / RGBA so callers can always read channel 2 as blue.
  if (srcCh === 3 || srcCh === 4) return { width, height, channels: srcCh, data: px };
  const outCh = srcCh === 1 ? 3 : 4;
  const out = new Uint8Array(width * height * outCh);
  for (let i = 0, j = 0; i < px.length; i += srcCh, j += outCh) {
    out[j] = out[j + 1] = out[j + 2] = px[i];
    if (outCh === 4) out[j + 3] = px[i + 1];
  }
  return { width, height, channels: outCh, data: out };
}

export async function sha256Hex(bytes) {
  if (!globalThis.crypto || !crypto.subtle) return null; // insecure context (plain http on a LAN IP)
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(h, (b) => b.toString(16).padStart(2, '0')).join('');
}
