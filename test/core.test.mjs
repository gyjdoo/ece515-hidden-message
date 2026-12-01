// Unit tests for the PNG codec and the hiding rule.  Run: npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { encodePNG, decodePNG } from '../docs/js/png.js';
import * as S from '../docs/js/stego.js';

function photo(width, height, seed = 1) {
  // smooth gradient + noise, like a real photo
  const data = new Uint8Array(width * height * 3);
  let s = seed;
  const rnd = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = (y * width + x) * 3;
    data[i] = (x * 255 / width + rnd() * 20) | 0;
    data[i + 1] = (y * 255 / height + rnd() * 20) | 0;
    data[i + 2] = Math.min(255, ((x + y) * 128 / (width + height) + rnd() * 40) | 0);
  }
  return { width, height, channels: 3, data };
}

test('PNG round trip is lossless and is a valid zlib stream', async () => {
  const img = photo(203, 117);
  const png = await encodePNG(img);
  const back = await decodePNG(png);
  assert.equal(back.width, 203);
  assert.equal(back.height, 117);
  assert.deepEqual(back.data, img.data);
  // cross-check IDAT with Node's own zlib
  const len = new DataView(png.buffer).getUint32(33);
  const raw = inflateSync(png.subarray(41, 41 + len));
  assert.equal(raw.length, (203 * 3 + 1) * 117);
});

test('capacity counts only full 16×16 tiles', () => {
  assert.deepEqual(S.tileGrid(1024, 768), { cols: 64, rows: 48, count: 3072 });
  assert.deepEqual(S.tileGrid(47, 40), { cols: 2, rows: 2, count: 4 });
  assert.equal(S.capacityChars(1024, 768), 255); // capped by the 8-bit length field
  assert.equal(S.capacityChars(160, 32), 1);     // 20 tiles → (20-8)/8 = 1
  assert.equal(S.capacityChars(64, 32), 0);
});

test('ASCII bit layout: length byte then 8 bits per char, MSB first', () => {
  const bits = S.messageToBits('Hi');
  assert.equal(bits.join(''), '00000010' + '01001000' + '01101001');
});

test('embed + decode, including extreme blue values 0 and 255', async () => {
  for (const blue of [0, 255, 128, null]) {
    const img = photo(640, 480, 7);
    if (blue !== null) for (let i = 2; i < img.data.length; i += 3) img.data[i] = blue;
    const orig = img.data.slice();
    const msg = 'Hello, ECE 515! The quick brown fox jumps over the lazy dog.';
    S.embed(img, msg);
    // only blue changed, and only by ±1
    for (let i = 0; i < orig.length; i++) {
      const d = Math.abs(img.data[i] - orig[i]);
      if (i % 3 === 2) assert.ok(d <= 1, `blue changed by ${d}`);
      else assert.equal(d, 0);
    }
    // every used tile meets the ≥144 rule
    S.messageToBits(msg).forEach((bit, t) => {
      const c = S.readTile(img, t);
      assert.ok((bit ? c.odd : c.even) >= S.THRESHOLD, `tile ${t}`);
    });
    const png = await encodePNG(img);
    const out = S.decode(await decodePNG(png));
    assert.equal(out.ok, true);
    assert.equal(out.text, msg);
  }
});

test('ties are reported as undecidable', () => {
  const img = photo(64, 64);
  // tile 0: exactly 128 odd
  for (let k = 0; k < 256; k++) {
    const x = k % 16, y = (k / 16) | 0;
    img.data[(y * 64 + x) * 3 + 2] = k < 128 ? 11 : 10;
  }
  assert.equal(S.readTile(img, 0).bit, null);
  const r = S.decode(img);
  assert.equal(r.ok, false);
});

test('rejects messages that are too long or not ASCII', () => {
  const img = photo(160, 32);
  assert.throws(() => S.embed(img, 'ab'), /too long/);
  assert.throws(() => S.embed(photo(320, 320), 'café'), /ASCII/);
  assert.equal(S.normalizeMessage('It’s “ok” — fine'), 'It\'s "ok" - fine');
});

test('RGBA pixel data is supported', async () => {
  const rgb = photo(160, 160);
  const rgba = { width: 160, height: 160, channels: 4, data: new Uint8Array(160 * 160 * 4) };
  for (let i = 0, j = 0; i < rgb.data.length; i += 3, j += 4) {
    rgba.data.set(rgb.data.subarray(i, i + 3), j); rgba.data[j + 3] = 255;
  }
  S.embed(rgba, 'RGBA ok');
  assert.equal(S.decode(rgba).text, 'RGBA ok');
  const back = await decodePNG(await encodePNG(rgba));
  assert.equal(S.decode(back).text, 'RGBA ok');
});
