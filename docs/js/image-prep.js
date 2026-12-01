// Turn whatever the student picked (JPEG, PNG, WebP, GIF, AVIF, HEIC…) into an
// upright, reasonably sized RGB pixel array — all before any bit is written.

export const MAX_SIDE = 1024;          // longest side after downscaling
const HEIC_LIB = new URL('../vendor/heic2any-0.0.4.min.js', import.meta.url).href;

async function sniff(file) {
  const head = new Uint8Array(await file.slice(0, 64 * 1024).arrayBuffer());
  const ascii = (a, b) => String.fromCharCode(...head.subarray(a, b));
  const isHeic = (/^image\/hei[cf]/i.test(file.type) || /\.(heic|heif)$/i.test(file.name || '')) ||
    (ascii(4, 8) === 'ftyp' && /^(heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/.test(ascii(8, 12)));
  return { head, isHeic, isJpeg: head[0] === 0xff && head[1] === 0xd8 };
}

/** Read EXIF orientation (1–8) and the stored pixel size from a JPEG header. */
function jpegInfo(b) {
  let orientation = 1, width = 0, height = 0;
  let p = 2;
  while (p + 4 < b.length) {
    if (b[p] !== 0xff) { p++; continue; }
    const marker = b[p + 1];
    const len = (b[p + 2] << 8) | b[p + 3];
    if (marker === 0xe1 && String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]) === 'Exif') {
      const t = p + 10; // TIFF header
      const le = b[t] === 0x49;
      const u16 = (o) => le ? b[o] | (b[o + 1] << 8) : (b[o] << 8) | b[o + 1];
      const u32 = (o) => le ? (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0 : ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
      const ifd = t + u32(t + 4);
      const n = u16(ifd);
      for (let i = 0; i < n && ifd + 2 + i * 12 + 12 <= b.length; i++) {
        const e = ifd + 2 + i * 12;
        if (u16(e) === 0x0112) orientation = u16(e + 8);
      }
    } else if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
      height = (b[p + 5] << 8) | b[p + 6];
      width = (b[p + 7] << 8) | b[p + 8];
      break;
    } else if (marker === 0xda) break;
    p += 2 + len;
  }
  return { orientation: orientation >= 1 && orientation <= 8 ? orientation : 1, width, height };
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src; s.onload = resolve; s.onerror = () => reject(new Error('Could not load the HEIC decoder.'));
    document.head.append(s);
  });
}

async function decodeWithImg(blob) {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = 'async';
    img.style.imageOrientation = 'from-image';
    // Use load/error events (img.decode() can stall while a tab is not being painted).
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout')), 15000);
      img.onload = () => { clearTimeout(timer); resolve(); };
      img.onerror = () => { clearTimeout(timer); reject(new Error('decode failed')); };
      img.src = url;
    });
    if (!img.naturalWidth) throw new Error('empty image');
    return { source: img, width: img.naturalWidth, height: img.naturalHeight, cleanup: () => URL.revokeObjectURL(url) };
  } catch (e) { URL.revokeObjectURL(url); throw e; }
}

async function decodeAny(blob) {
  try { return await decodeWithImg(blob); } catch {}
  for (const opts of [{ imageOrientation: 'from-image' }, undefined]) {
    try {
      const bmp = await createImageBitmap(blob, opts);
      return { source: bmp, width: bmp.width, height: bmp.height, cleanup: () => bmp.close?.() };
    } catch {}
  }
  throw new Error('decode failed');
}

/**
 * @param {File} file
 * @param {(msg:string)=>void} [onStatus]
 * @returns {Promise<{width,height,channels:3,data:Uint8Array, info:object}>}
 */
export async function preparePhoto(file, onStatus = () => {}) {
  const { head, isHeic, isJpeg } = await sniff(file);
  const info = { name: file.name, type: file.type || (isHeic ? 'image/heic' : 'unknown'), sizeBytes: file.size, heic: isHeic, converted: [] };

  onStatus('Reading photo…');
  let dec;
  try { dec = await decodeAny(file); }
  catch {
    if (!isHeic) throw new Error('This file could not be opened as a photo. Try a JPEG or PNG.');
    onStatus('Converting HEIC photo…');
    if (!window.heic2any) await loadScript(HEIC_LIB);
    let out;
    try { out = await window.heic2any({ blob: file, toType: 'image/jpeg', quality: 0.95 }); }
    catch { throw new Error('This HEIC photo could not be decoded. On iPhone, try Settings → Camera → Formats → Most Compatible, or pick another photo.'); }
    dec = await decodeAny(Array.isArray(out) ? out[0] : out);
    info.converted.push('HEIC decoded');
  }

  // Safety net for EXIF rotation: if the JPEG says "rotate 90°" but the browser
  // handed us the un-rotated pixels, rotate ourselves.
  let manualTurn = 0;
  if (isJpeg) {
    const j = jpegInfo(head);
    info.exifOrientation = j.orientation;
    if (j.orientation >= 5 && j.width && j.width !== j.height && dec.width === j.width && dec.height === j.height) {
      manualTurn = j.orientation === 6 || j.orientation === 5 ? 90 : 270;
      info.converted.push('rotated by EXIF');
    } else if (j.orientation !== 1) info.converted.push('rotated by EXIF');
  }

  const srcW = manualTurn ? dec.height : dec.width;
  const srcH = manualTurn ? dec.width : dec.height;
  info.originalSize = `${srcW}×${srcH}`;
  const scale = Math.min(1, MAX_SIDE / Math.max(srcW, srcH));
  const w = Math.max(1, Math.round(srcW * scale));
  const hgt = Math.max(1, Math.round(srcH * scale));
  if (scale < 1) info.converted.push(`resized to ${w}×${hgt}`);
  onStatus('Resizing…');

  // Step down by halves for a sharp result, then draw the final size.
  let src = dec.source, sw = dec.width, sh = dec.height;
  const targetW = manualTurn ? hgt : w, targetH = manualTurn ? w : hgt;
  while (sw / 2 >= targetW * 1.05 && sh / 2 >= targetH * 1.05) {
    const c = document.createElement('canvas');
    c.width = Math.round(sw / 2); c.height = Math.round(sh / 2);
    const cx = c.getContext('2d');
    cx.imageSmoothingQuality = 'high';
    cx.drawImage(src, 0, 0, c.width, c.height);
    src = c; sw = c.width; sh = c.height;
  }
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = hgt;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff'; // flatten transparency onto white
  ctx.fillRect(0, 0, w, hgt);
  ctx.imageSmoothingQuality = 'high';
  if (manualTurn) {
    ctx.translate(w / 2, hgt / 2);
    ctx.rotate((manualTurn * Math.PI) / 180);
    ctx.drawImage(src, -targetW / 2, -targetH / 2, targetW, targetH);
  } else {
    ctx.drawImage(src, 0, 0, w, hgt);
  }
  dec.cleanup();

  const rgba = ctx.getImageData(0, 0, w, hgt).data;
  const data = new Uint8Array(w * hgt * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) { data[j] = rgba[i]; data[j + 1] = rgba[i + 1]; data[j + 2] = rgba[i + 2]; }
  info.converted.push('converted to PNG');
  return { width: w, height: hgt, channels: 3, data, info };
}

/** Rotate an RGB image 90° clockwise (manual fix if a photo still looks sideways). */
export function rotate90(img) {
  const { width: w, height: h, data } = img;
  const out = new Uint8Array(data.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const s = (y * w + x) * 3, d = (x * h + (h - 1 - y)) * 3;
    out[d] = data[s]; out[d + 1] = data[s + 1]; out[d + 2] = data[s + 2];
  }
  return { ...img, width: h, height: w, data: out };
}

/** Draw an RGB(A) pixel array into a canvas (display only). */
export function toCanvas(img, canvas = document.createElement('canvas')) {
  const { width: w, height: h, data } = img;
  const ch = img.channels || 3;
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  const id = ctx.createImageData(w, h);
  for (let i = 0, j = 0; j < id.data.length; i += ch, j += 4) {
    id.data[j] = data[i]; id.data[j + 1] = data[i + 1]; id.data[j + 2] = data[i + 2]; id.data[j + 3] = 255;
  }
  ctx.putImageData(id, 0, 0);
  return canvas;
}
