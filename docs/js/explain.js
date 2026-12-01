// Step-by-step decoding view, used on the projector (teacher) and on phones (students).
// Every number shown here is computed from the PNG's own pixel values.

import { h, store } from './common.js';
import { toCanvas } from './image-prep.js';
import { TILE, THRESHOLD, PIXELS_PER_TILE, LENGTH_BITS, BITS_PER_CHAR, tileGrid, tileRect, readTile, decode, bitsToByte, charLabel } from './stego.js';

const VIEWS = [['photo', 'Photo'], ['blue', 'Blue only'], ['parity', 'Odd / Even'], ['values', 'Blue values']];

/**
 * @param {object} o
 * @param {{width,height,channels,data}} o.img   decoded PNG pixels
 * @param {string} o.title
 * @param {boolean} [o.projector]
 * @param {boolean} [o.allowReveal]  teacher: true (Finish letter / Reveal Message). Students: false — the page
 *                                    never decodes the whole message; the answer comes via View Answer.
 * @param {number|null} [o.msgTiles] tiles used by the message (from the server); limits stepping.
 * @param {string} [o.note]          short line shown under the title (e.g. pixel-error info)
 */
export function openExplainer({ img, title, projector = false, allowReveal = true, msgTiles = null, note = '' }) {
  const grid = tileGrid(img.width, img.height);
  // Full decode only where revealing is allowed (teacher). Students only ever read tile by tile.
  const full = allowReveal ? decode(img) : null;
  const msgEnd = msgTiles ?? (full && full.length !== null ? LENGTH_BITS + full.length * BITS_PER_CHAR : grid.count);
  const lastTile = Math.max(0, Math.min(grid.count, msgEnd) - 1);
  const cache = new Map();
  const tile = (i) => { if (!cache.has(i)) cache.set(i, readTile(img, i)); return cache.get(i); };

  const st = {
    pos: Math.max(0, Math.min(LENGTH_BITS, lastTile)), // start at the first tile of the message body
    revealed: new Set(),
    guesses: new Map(),
    view: store.get('hme:view') || 'photo',
    showMessage: false,
  };

  const photoCanvas = toCanvas(img);
  const whereCanvas = h('canvas', { 'aria-label': 'Photo with the current tile highlighted' });
  const zoomCanvas = h('canvas', { width: 480, height: 480, 'aria-label': 'Zoomed 16 by 16 tile' });

  const root = h('div', { class: `explainer${projector ? ' projector' : ''}`, role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Decode step by step' });
  const top = h('div', { class: 'ex-top' },
    h('h2', {}, title),
    h('button', { class: 'btn small', onclick: () => close() }, '✕ Close'));
  const body = h('div', { class: 'ex-body' });
  root.append(top, body);

  // layout skeleton
  const tileInfo = h('div', { class: 'tile-label' });
  const seg = h('div', { class: 'seg', role: 'tablist' });
  const bars = h('div', { class: 'bars' });
  const verdict = h('div', { class: 'verdict' });
  const controls = h('div', { class: 'ex-controls' });
  const bytesBox = h('div', { class: 'bytes' });
  const banner = h('div');

  body.append(
    h('div', { class: 'ex-grid' },
      h('section', { class: 'ex-panel ex-where' }, h('h3', {}, 'Where in the photo'), whereCanvas, h('p', { class: 'tile-label' }, `${grid.cols} × ${grid.rows} = ${grid.count} full tiles of 16×16 px`)),
      h('section', { class: 'ex-panel ex-zoom' }, h('h3', {}, 'Zoom: one 16×16 tile'), h('div', { style: 'text-align:center' }, seg), zoomCanvas, tileInfo),
      h('section', { class: 'ex-panel' }, h('h3', {}, 'Count the 256 blue values'), bars,
        h('div', { class: 'bar-names' }, h('span', { style: 'color:var(--even)' }, 'Even'), h('span', { style: 'color:var(--odd)' }, 'Odd')),
        verdict)),
    controls,
    h('section', { class: 'ex-panel' }, h('h3', {}, 'Bits → letters'), bytesBox, banner),
    h('p', { class: 'rule' },
      'Rule: each full 16×16 tile holds one bit in its blue channel. More odd values → 1, more even → 0, 128 vs 128 → can\'t tell. ',
      'Tiles 0–7 give the number of characters; then every 8 tiles make one ASCII letter.',
      projector && allowReveal ? h('span', {}, ' Keys: ', h('span', { class: 'kbd' }, '0'), ' / ', h('span', { class: 'kbd' }, '1'), ' guess · ', h('span', { class: 'kbd' }, 'Space'), ' reveal / next · ', h('span', { class: 'kbd' }, '←'), ' back · ', h('span', { class: 'kbd' }, 'M'), ' message') : ''),
  );

  for (const [key, label] of VIEWS) {
    seg.append(h('button', { 'data-v': key, onclick: () => { st.view = key; store.set('hme:view', key); render(); } }, label));
  }

  // ── actions ──
  const isRevealed = (i) => st.revealed.has(i);
  function reveal(guess) {
    if (guess !== undefined && !isRevealed(st.pos)) st.guesses.set(st.pos, guess);
    st.revealed.add(st.pos);
    render();
  }
  function next() {
    if (!isRevealed(st.pos)) return reveal();
    if (st.pos < lastTile) { st.pos++; render(); }
  }
  function back() { if (st.pos > 0) { st.pos--; render(); } }
  function finishLetter() {
    if (!allowReveal) return;
    const start = st.pos < LENGTH_BITS ? 0 : st.pos - ((st.pos - LENGTH_BITS) % BITS_PER_CHAR);
    const end = Math.min(lastTile, start + BITS_PER_CHAR - 1);
    for (let i = start; i <= end; i++) st.revealed.add(i);
    st.pos = end;
    render();
  }
  function showLength() { for (let i = 0; i < LENGTH_BITS; i++) st.revealed.add(i); render(); }
  function walkLength() { st.pos = 0; render(); }
  function revealMessage() { if (!allowReveal) return; st.showMessage = true; render(); banner.scrollIntoView({ behavior: 'smooth', block: 'center' }); }

  function onKey(e) {
    if (e.target?.closest?.('input, textarea') || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'Escape') close();
    else if (e.key === '0' || e.key === '1') { if (!isRevealed(st.pos)) reveal(Number(e.key)); }
    else if (e.key === ' ' || e.key === 'Enter' || e.key === 'ArrowRight') { e.preventDefault(); next(); }
    else if (e.key === 'ArrowLeft') back();
    else if (e.key === 'l' || e.key === 'L') finishLetter();
    else if (e.key === 'm' || e.key === 'M') revealMessage();
  }
  document.addEventListener('keydown', onKey);
  const prevOverflow = document.body.style.overflow;
  document.body.style.overflow = 'hidden';

  function close() {
    document.removeEventListener('keydown', onKey);
    document.body.style.overflow = prevOverflow;
    root.remove();
  }

  // ── drawing ──
  function drawWhere() {
    const maxW = 900;
    const s = Math.min(1, maxW / img.width);
    whereCanvas.width = Math.round(img.width * s);
    whereCanvas.height = Math.round(img.height * s);
    const c = whereCanvas.getContext('2d');
    c.imageSmoothingQuality = 'high';
    c.drawImage(photoCanvas, 0, 0, whereCanvas.width, whereCanvas.height);
    // shade tiles already read
    c.fillStyle = 'rgba(39,71,209,0.28)';
    for (const i of st.revealed) { const r = tileRect(img.width, img.height, i); c.fillRect(r.x * s, r.y * s, TILE * s, TILE * s); }
    const r = tileRect(img.width, img.height, st.pos);
    const cx = (r.x + TILE / 2) * s, cy = (r.y + TILE / 2) * s;
    const box = Math.max(TILE * s, 10);
    c.lineWidth = Math.max(2, whereCanvas.width / 250);
    c.strokeStyle = 'rgba(255,255,255,0.9)';
    c.setLineDash([6, 5]);
    c.beginPath(); c.moveTo(0, cy); c.lineTo(whereCanvas.width, cy); c.moveTo(cx, 0); c.lineTo(cx, whereCanvas.height); c.stroke();
    c.setLineDash([]);
    c.strokeStyle = '#ff3b30';
    c.lineWidth = Math.max(3, whereCanvas.width / 160);
    c.strokeRect(cx - box / 2, cy - box / 2, box, box);
  }

  function drawZoom() {
    const { x, y } = tileRect(img.width, img.height, st.pos);
    const ch = img.channels || 3;
    const N = zoomCanvas.width, cell = N / TILE;
    const c = zoomCanvas.getContext('2d');
    const css = getComputedStyle(root);
    const oddC = css.getPropertyValue('--odd').trim() || '#e8590c';
    const evenC = css.getPropertyValue('--even').trim() || '#0b7a8a';
    c.clearRect(0, 0, N, N);
    c.font = `600 ${Math.floor(cell * 0.42)}px ui-monospace, Menlo, Consolas, monospace`;
    c.textAlign = 'center'; c.textBaseline = 'middle';
    for (let dy = 0; dy < TILE; dy++) for (let dx = 0; dx < TILE; dx++) {
      const p = ((y + dy) * img.width + (x + dx)) * ch;
      const R = img.data[p], G = img.data[p + 1], B = img.data[p + 2];
      const odd = B & 1;
      let fill;
      if (st.view === 'photo') fill = `rgb(${R},${G},${B})`;
      else if (st.view === 'blue') fill = `rgb(0,0,${B})`;
      else if (st.view === 'parity') fill = odd ? oddC : evenC;
      else fill = odd ? 'rgba(232,89,12,0.18)' : 'rgba(11,122,138,0.16)';
      c.fillStyle = fill;
      c.fillRect(dx * cell, dy * cell, cell, cell);
      if (st.view === 'values') {
        c.fillStyle = odd ? oddC : evenC;
        c.fillText(String(B), dx * cell + cell / 2, dy * cell + cell / 2 + 1);
      }
    }
    c.strokeStyle = st.view === 'photo' || st.view === 'blue' ? 'rgba(255,255,255,0.25)' : 'rgba(255,255,255,0.55)';
    c.lineWidth = 1;
    c.beginPath();
    for (let i = 1; i < TILE; i++) { c.moveTo(i * cell + 0.5, 0); c.lineTo(i * cell + 0.5, N); c.moveTo(0, i * cell + 0.5); c.lineTo(N, i * cell + 0.5); }
    c.stroke();
  }

  function where(i) {
    if (i < LENGTH_BITS) return { kind: 'len', bit: i };
    const k = i - LENGTH_BITS;
    return { kind: 'char', char: Math.floor(k / BITS_PER_CHAR), bit: k % BITS_PER_CHAR };
  }

  function renderBars() {
    const t = tile(st.pos);
    const H = (v) => `${(v / PIXELS_PER_TILE) * 100}%`;
    bars.replaceChildren(
      h('div', { class: 'line', style: `bottom:${(THRESHOLD / PIXELS_PER_TILE) * 100}%` }, h('span', {}, `${THRESHOLD}`)),
      h('div', { class: 'line', style: `bottom:${(128 / PIXELS_PER_TILE) * 100}%;opacity:.25` }, h('span', {}, '128')),
      h('div', { class: 'bar even' }, h('div', { class: 'num' }, t.even), h('div', { class: 'fill', style: `height:${H(t.even)}` })),
      h('div', { class: 'bar odd' }, h('div', { class: 'num' }, t.odd), h('div', { class: 'fill', style: `height:${H(t.odd)}` })),
    );
    const shown = isRevealed(st.pos);
    const g = st.guesses.get(st.pos);
    const box = h('div', { class: `bitbox${shown ? (t.bit === null ? ' tie' : ' shown') : ''}` }, shown ? (t.bit === null ? '?' : t.bit) : '');
    let line;
    if (!shown) line = h('p', { class: 'guess' }, 'More even or more odd? Guess 0 or 1!');
    else if (t.bit === null) line = h('p', {}, `Tie: ${t.even} even vs ${t.odd} odd — cannot decide this bit.`);
    else {
      const why = t.bit ? `${t.odd} odd > ${t.even} even → 1` : `${t.even} even > ${t.odd} odd → 0`;
      line = h('p', {}, why, g !== undefined ? h('span', { class: g === t.bit ? 'right' : 'wrong' }, g === t.bit ? '  ✓ your guess was right' : `  ✗ you guessed ${g}`) : '');
    }
    verdict.replaceChildren(box, line);
  }

  function renderControls() {
    const shown = isRevealed(st.pos);
    const atEnd = st.pos >= lastTile;
    const btns = [h('button', { class: 'btn', onclick: back, disabled: st.pos === 0 }, '◀ Back')];
    if (!shown) {
      btns.push(
        h('button', { class: 'btn', onclick: () => reveal(0) }, 'Guess 0'),
        h('button', { class: 'btn', onclick: () => reveal(1) }, 'Guess 1'),
        h('button', { class: 'btn primary', onclick: () => reveal() }, 'Reveal bit'));
    } else {
      btns.push(h('button', { class: 'btn primary', onclick: next, disabled: atEnd }, atEnd ? 'End of message' : 'Next tile ▶'));
    }
    if (allowReveal) {
      btns.push(h('button', { class: 'btn', onclick: finishLetter }, st.pos < LENGTH_BITS ? 'Finish length' : 'Finish letter'));
      btns.push(h('button', { class: 'btn ok', onclick: revealMessage }, 'Reveal Message'));
    }
    controls.replaceChildren(...btns);
  }

  function bitCells(start, count, curIdx) {
    const cells = [];
    const vals = [];
    for (let i = start; i < start + count; i++) {
      const known = isRevealed(i) && i < grid.count;
      const b = known ? tile(i).bit : undefined;
      vals.push(b);
      cells.push(h('span', { class: `${known ? 'v' : ''}${i === curIdx ? ' cur' : ''}${known && b === null ? ' tie' : ''}` }, known ? (b === null ? '?' : b) : '·'));
    }
    return { el: h('span', { class: 'bitcells' }, cells), vals, complete: vals.every((v) => v !== undefined) };
  }

  function renderBytes() {
    // length field
    const lenCells = bitCells(0, LENGTH_BITS, st.pos);
    let lenEq;
    if (lenCells.complete) {
      lenEq = lenCells.vals.includes(null)
        ? h('span', { class: 'eq' }, '= ? (tie, unknown length)')
        : h('span', { class: 'eq' }, '= ', h('b', {}, bitsToByte(lenCells.vals)), ' characters');
    } else {
      lenEq = h('span', { class: 'row' },
        h('button', { class: 'btn small', onclick: showLength }, 'Show length'),
        h('button', { class: 'btn small ghost', onclick: walkLength }, 'Walk through it'));
    }
    const lenRow = h('div', { class: 'byte-row' }, h('span', { class: 'lbl' }, 'Length (tiles 0–7)'), lenCells.el, lenEq);

    // current character
    const w = where(st.pos);
    const charIdx = w.kind === 'char' ? w.char : 0;
    const cStart = LENGTH_BITS + charIdx * BITS_PER_CHAR;
    const cc = bitCells(cStart, BITS_PER_CHAR, st.pos);
    let eq = h('span', { class: 'eq' }, `${cc.vals.filter((v) => v !== undefined).length} / 8 bits`);
    if (cc.complete) {
      eq = cc.vals.includes(null)
        ? h('span', { class: 'eq' }, '→ ', h('b', {}, '?'), ' (a tile was a tie)')
        : (() => { const v = bitsToByte(cc.vals); return h('span', { class: 'eq' }, `= ${v} → `, h('b', {}, charLabel(v))); })();
    }
    const charRow = h('div', { class: 'byte-row' }, h('span', { class: 'lbl' }, `Letter ${charIdx + 1}`), cc.el, eq);

    // message so far
    const lengthKnown = lenCells.complete && !lenCells.vals.includes(null);
    const strip = h('div', { class: 'msg-strip', 'aria-label': 'Message decoded so far' });
    const total = lengthKnown ? bitsToByte(lenCells.vals) : Math.max(0, Math.ceil((st.pos - LENGTH_BITS + 1) / BITS_PER_CHAR));
    for (let k = 0; k < Math.min(total, 255); k++) {
      const s = LENGTH_BITS + k * BITS_PER_CHAR;
      let label = '_', blank = true;
      let all = true; const v = [];
      for (let i = s; i < s + BITS_PER_CHAR; i++) { if (!isRevealed(i) || i >= grid.count) { all = false; break; } v.push(tile(i).bit); }
      if (all) { label = v.includes(null) ? '?' : charLabel(bitsToByte(v)); blank = false; }
      strip.append(h('span', { class: `${blank ? 'blank' : ''}${w.kind === 'char' && k === charIdx ? ' cur' : ''}` }, label));
    }
    const msgRow = h('div', {}, h('div', { class: 'lbl', style: 'font-weight:700' }, 'Message so far'), strip);
    bytesBox.replaceChildren(lenRow, charRow, msgRow);

    if (st.showMessage && full) {
      banner.replaceChildren(full.length === null || (full.error && !full.text)
        ? h('div', { class: 'notice err' }, full.error || 'No message found.')
        : h('div', { class: 'reveal-banner' }, `“${full.text}”`),
      full.ties ? h('p', { class: 'notice warn' }, full.error) : '');
    } else banner.replaceChildren();
  }

  function render() {
    const w = where(st.pos);
    const r = tileRect(img.width, img.height, st.pos);
    tileInfo.replaceChildren(
      h('b', {}, `Tile ${st.pos}`), ` · row ${r.row}, col ${r.col} · `,
      w.kind === 'len' ? `length field, bit ${w.bit + 1} of 8` : `letter ${w.char + 1}, bit ${w.bit + 1} of 8`);
    for (const b of seg.children) b.classList.toggle('on', b.dataset.v === st.view);
    drawWhere(); drawZoom(); renderBars(); renderControls(); renderBytes();
  }

  if (note) body.prepend(h('div', { class: 'notice info' }, note));
  if (full && (full.length === null || full.length > grid.count)) {
    body.prepend(h('div', { class: 'notice warn' }, full.error || 'This photo does not seem to contain a message.'));
  }
  document.body.append(root);
  render();
  return { close };
}
