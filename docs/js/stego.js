// The hiding rule (small enough for a blackboard):
//
//   • Cut the image into full 16×16 tiles, read left→right, top→bottom.
//     Partial tiles on the right/bottom edge are ignored.
//   • Each tile stores ONE bit, using only the BLUE channel (256 values per tile).
//       bit 1 → make at least 144 of the 256 blue values ODD
//       bit 0 → make at least 144 of the 256 blue values EVEN
//     A value is only ever changed by ±1, so the photo looks identical.
//   • Reading: count odd vs. even blue values. More odd → 1, more even → 0,
//     a 128/128 tie → "can't tell".
//   • Message layout: first 8 tiles = number of characters (0–255),
//     then 8 tiles per character, 8-bit ASCII, most significant bit first.

export const TILE = 16;
export const PIXELS_PER_TILE = TILE * TILE; // 256
export const THRESHOLD = 144;
export const LENGTH_BITS = 8;
export const BITS_PER_CHAR = 8;
export const MAX_CHARS = (1 << LENGTH_BITS) - 1; // 255

export function tileGrid(width, height) {
  const cols = Math.floor(width / TILE);
  const rows = Math.floor(height / TILE);
  return { cols, rows, count: cols * rows };
}

export function tileRect(width, height, index) {
  const { cols } = tileGrid(width, height);
  const col = index % cols, row = Math.floor(index / cols);
  return { col, row, x: col * TILE, y: row * TILE, w: TILE, h: TILE };
}

/** Maximum number of characters an image of this size can hide. */
export function capacityChars(width, height) {
  const { count } = tileGrid(width, height);
  return Math.max(0, Math.min(MAX_CHARS, Math.floor((count - LENGTH_BITS) / BITS_PER_CHAR)));
}

const SMART = { '‘': "'", '’': "'", '‚': "'", '‛': "'", '′': "'",
  '“': '"', '”': '"', '„': '"', '″': '"', '–': '-', '—': '-',
  '−': '-', '…': '...', ' ': ' ', ' ': ' ', ' ': ' ' };

/** Turn phone-keyboard punctuation into plain ASCII and collapse line breaks. */
export function normalizeMessage(text) {
  return String(text)
    .replace(/[‘’‚‛′“”„″–—−…   ]/g, (c) => SMART[c])
    .replace(/[\r\n\t]+/g, ' ');
}

/** Characters that are not printable 7-bit ASCII (code 32–126). */
export function invalidChars(text) {
  const bad = new Set();
  for (const ch of text) {
    const c = ch.codePointAt(0);
    if (c < 32 || c > 126) bad.add(ch);
  }
  return [...bad];
}

export function byteToBits(v) {
  const bits = [];
  for (let i = 7; i >= 0; i--) bits.push((v >> i) & 1);
  return bits;
}

export function bitsToByte(bits) {
  return bits.reduce((v, b) => (v << 1) | b, 0);
}

/** [length byte, char bytes...] → flat bit list, MSB first. */
export function messageToBits(text) {
  const bits = byteToBits(text.length);
  for (let i = 0; i < text.length; i++) bits.push(...byteToBits(text.charCodeAt(i)));
  return bits;
}

/** Count even/odd blue values in one tile. Works for RGB (3) or RGBA (4) pixel data. */
export function tileCounts(img, index) {
  const { width, data } = img;
  const ch = img.channels || 3;
  const { x, y } = tileRect(img.width, img.height, index);
  let odd = 0;
  for (let dy = 0; dy < TILE; dy++) {
    let p = ((y + dy) * width + x) * ch + 2; // +2 → blue
    for (let dx = 0; dx < TILE; dx++, p += ch) odd += data[p] & 1;
  }
  return { even: PIXELS_PER_TILE - odd, odd };
}

/** Read one bit: { even, odd, bit } where bit is 0, 1 or null for a tie. */
export function readTile(img, index) {
  const c = tileCounts(img, index);
  return { ...c, bit: c.odd > c.even ? 1 : c.even > c.odd ? 0 : null };
}

function randomInt(n) {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return a[0] % n;
}

/**
 * Hide `text` in the image (mutates img.data). Returns stats for the UI.
 * Throws if the message does not fit or is not plain ASCII.
 */
export function embed(img, text) {
  const bad = invalidChars(text);
  if (bad.length) throw new Error(`Only plain English (ASCII) characters can be hidden. Remove: ${bad.join(' ')}`);
  const cap = capacityChars(img.width, img.height);
  if (text.length > cap) throw new Error(`Message is too long: ${text.length} characters, this photo holds ${cap}.`);
  if (text.length === 0) throw new Error('Type a message first.');

  const ch = img.channels || 3;
  const { width, data } = img;
  const bits = messageToBits(text);
  let changed = 0;
  const idx = new Int32Array(PIXELS_PER_TILE);

  bits.forEach((bit, t) => {
    const { x, y } = tileRect(img.width, img.height, t);
    // collect the blue-channel offsets whose parity is "wrong" for this bit
    let n = 0, right = 0;
    for (let dy = 0; dy < TILE; dy++) {
      let p = ((y + dy) * width + x) * ch + 2;
      for (let dx = 0; dx < TILE; dx++, p += ch) {
        if ((data[p] & 1) === bit) right++;
        else idx[n++] = p;
      }
    }
    let need = THRESHOLD - right;
    // flip randomly chosen wrong-parity pixels by ±1 until the threshold is met
    while (need > 0) {
      const k = randomInt(n);
      const p = idx[k];
      idx[k] = idx[--n];
      const v = data[p];
      const step = v === 0 ? 1 : v === 255 ? -1 : (randomInt(2) ? 1 : -1);
      data[p] = v + step;
      need--; changed++;
    }
  });

  return { bitsWritten: bits.length, tilesUsed: bits.length, pixelsChanged: changed, capacity: cap };
}

/**
 * Read the whole message back from pixels.
 * @returns {{ok:boolean, length:number|null, text:string, bits:(0|1|null)[], ties:number, error?:string}}
 */
export function decode(img) {
  const { count } = tileGrid(img.width, img.height);
  if (count < LENGTH_BITS + BITS_PER_CHAR) return { ok: false, length: null, text: '', bits: [], ties: 0, error: 'Image is too small to hold a message.' };
  const lenBits = [];
  for (let t = 0; t < LENGTH_BITS; t++) lenBits.push(readTile(img, t).bit);
  if (lenBits.includes(null)) return { ok: false, length: null, text: '', bits: lenBits, ties: lenBits.filter((b) => b === null).length, error: 'The length field has a tie, so the message length cannot be determined.' };
  const length = bitsToByte(lenBits);
  const cap = capacityChars(img.width, img.height);
  if (length > cap) return { ok: false, length, text: '', bits: lenBits, ties: 0, error: `The length field says ${length} characters, but this image can only hold ${cap}. Probably no hidden message.` };

  const bits = [...lenBits];
  let text = '', ties = 0;
  for (let i = 0; i < length; i++) {
    const cb = [];
    for (let b = 0; b < BITS_PER_CHAR; b++) {
      const bit = readTile(img, LENGTH_BITS + i * BITS_PER_CHAR + b).bit;
      cb.push(bit); bits.push(bit);
    }
    if (cb.includes(null)) { ties++; text += '�'; } else text += String.fromCharCode(bitsToByte(cb));
  }
  return { ok: ties === 0, length, text, bits, ties, error: ties ? `${ties} character(s) contain a tied tile.` : undefined };
}

/** Pretty label for a decoded byte (handles non-printable values). */
export function charLabel(code) {
  if (code === null || code === undefined) return '?';
  if (code === 32) return '␣';
  if (code < 32 || code > 126) return `\\x${code.toString(16).padStart(2, '0')}`;
  return String.fromCharCode(code);
}
