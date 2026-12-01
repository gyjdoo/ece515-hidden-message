// "Try Sampling": instead of counting all 256 blue values of a tile, look at a random
// sample of k of them. The student first guesses the tile's bit, then sees what the
// sample says. Repeating only changes which pixels are drawn — the image stays the same.

import { h } from './common.js';
import { TILE, PIXELS_PER_TILE, LENGTH_BITS, BITS_PER_CHAR, tileGrid, tileRect } from './stego.js';

const SIZES = [8, 16, 32, 64];

function randomPositions(k) {
  const idx = Array.from({ length: PIXELS_PER_TILE }, (_, i) => i);
  const r = new Uint32Array(k);
  crypto.getRandomValues(r);
  for (let i = 0; i < k; i++) {
    const j = i + (r[i] % (PIXELS_PER_TILE - i));
    [idx[i], idx[j]] = [idx[j], idx[i]];
  }
  return idx.slice(0, k);
}

function tileText(t) {
  if (t < LENGTH_BITS) return `length field, bit ${t + 1} of 8`;
  const k = t - LENGTH_BITS;
  return `letter ${Math.floor(k / BITS_PER_CHAR) + 1}, bit ${(k % BITS_PER_CHAR) + 1} of 8`;
}

/**
 * @param {object} o
 * @param {{width,height,channels,data}} o.img  pixels of the PNG the student received
 * @param {string} o.title
 * @param {string} [o.note]
 * @param {number|null} [o.msgTiles]
 * @param {Array} [o.tries]   previous attempts this round (from the server)
 * @param {null|((attempt)=>Promise<Array>)} o.onSubmit  records an attempt, resolves to the updated tries; null = demo
 * @param {boolean} [o.projector]
 */
export function openSampler({ img, title, note = '', msgTiles = null, tries = [], onSubmit = null, projector = false, answerReleased = false }) {
  const grid = tileGrid(img.width, img.height);
  const lastTile = Math.max(0, Math.min(grid.count, msgTiles ?? grid.count) - 1);
  const st = { tile: Math.min(LENGTH_BITS, lastTile), k: 16, sample: null, guess: null, busy: false, error: '', tries: tries.slice() };

  const zoom = h('canvas', { width: 480, height: 480, 'aria-label': 'Tile with sampled pixels' });
  const controls = h('div');
  const result = h('div', { class: 'verdict' });
  const history = h('div');

  const root = h('div', { class: `explainer${projector ? ' projector' : ''}`, role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Try sampling' },
    h('div', { class: 'ex-top' }, h('h2', {}, title), h('button', { class: 'btn small', onclick: () => close() }, '✕ Close')),
    h('div', { class: 'ex-body' },
      note ? h('div', { class: 'notice info' }, note) : '',
      h('div', { class: 'ex-grid sampler-grid' },
        h('section', { class: 'ex-panel ex-zoom' }, h('h3', {}, 'The tile'), zoom, h('p', { class: 'tile-label' }, 'Highlighted cells are the sampled pixels; the number is their blue value.')),
        h('section', { class: 'ex-panel' }, h('h3', {}, '1 · Guess, then sample'), controls, result)),
      h('section', { class: 'ex-panel', style: 'margin-top:16px' }, h('h3', {}, onSubmit ? 'Your judgments this round' : 'Demo (nothing is recorded)'), history),
      h('p', { class: 'rule' }, `A tile has ${PIXELS_PER_TILE} blue values. A sample looks at only k of them, chosen at random. More odd in the sample suggests 1, more even suggests 0. Small samples, or photos with pixel errors, make the call less certain.`)));

  const prevOverflow = document.body.style.overflow;
  document.body.style.overflow = 'hidden';
  function close() { document.body.style.overflow = prevOverflow; root.remove(); }

  function moveTile(d) { st.tile = Math.min(lastTile, Math.max(0, st.tile + d)); st.sample = null; st.guess = null; render(); }

  async function guess(bit) {
    if (st.busy) return;
    const positions = randomPositions(st.k);
    const { x, y } = tileRect(img.width, img.height, st.tile);
    const ch = img.channels || 3;
    let odd = 0;
    for (const p of positions) odd += img.data[((y + Math.floor(p / TILE)) * img.width + x + (p % TILE)) * ch + 2] & 1;
    st.guess = bit;
    st.sample = { positions, odd, even: st.k - odd, k: st.k };
    st.error = '';
    render();
    if (onSubmit) {
      st.busy = true; render();
      try { st.tries = await onSubmit({ tile: st.tile, guess: bit, k: st.k, odd, even: st.k - odd }); }
      catch (e) { st.error = e.message; }
      finally { st.busy = false; render(); }
    }
  }
  function again() { st.sample = null; st.guess = null; render(); }

  function drawZoom() {
    const { x, y } = tileRect(img.width, img.height, st.tile);
    const ch = img.channels || 3;
    const N = zoom.width, cell = N / TILE;
    const c = zoom.getContext('2d');
    const css = getComputedStyle(root);
    const oddC = css.getPropertyValue('--odd').trim() || '#e8590c';
    const evenC = css.getPropertyValue('--even').trim() || '#0b7a8a';
    const picked = new Set(st.sample?.positions || []);
    c.clearRect(0, 0, N, N);
    c.font = `700 ${Math.floor(cell * 0.4)}px ui-monospace, Menlo, Consolas, monospace`;
    c.textAlign = 'center'; c.textBaseline = 'middle';
    for (let p = 0; p < PIXELS_PER_TILE; p++) {
      const dx = p % TILE, dy = Math.floor(p / TILE);
      const i = ((y + dy) * img.width + x + dx) * ch;
      const B = img.data[i + 2];
      c.fillStyle = `rgb(${img.data[i]},${img.data[i + 1]},${B})`;
      c.fillRect(dx * cell, dy * cell, cell, cell);
      if (st.sample) {
        if (picked.has(p)) {
          c.fillStyle = B & 1 ? oddC : evenC;
          c.fillRect(dx * cell + 1, dy * cell + 1, cell - 2, cell - 2);
          c.fillStyle = '#fff';
          c.fillText(String(B), dx * cell + cell / 2, dy * cell + cell / 2 + 1);
        } else {
          c.fillStyle = 'rgba(128,128,128,0.72)';
          c.fillRect(dx * cell, dy * cell, cell, cell);
        }
      }
    }
    c.strokeStyle = 'rgba(255,255,255,0.35)';
    c.beginPath();
    for (let i = 1; i < TILE; i++) { c.moveTo(i * cell + 0.5, 0); c.lineTo(i * cell + 0.5, N); c.moveTo(0, i * cell + 0.5); c.lineTo(N, i * cell + 0.5); }
    c.stroke();
  }

  function render() {
    const seg = h('div', { class: 'seg' }, SIZES.map((k) => h('button', {
      class: k === st.k ? 'on' : '', disabled: !!st.sample,
      onclick: () => { st.k = k; render(); },
    }, `${k} px`)));
    controls.replaceChildren(
      h('div', { class: 'row', style: 'justify-content:center;margin-bottom:10px' },
        h('button', { class: 'btn small', onclick: () => moveTile(-1), disabled: st.tile === 0 || !!st.sample, 'aria-label': 'Previous tile' }, '◀'),
        h('div', { style: 'text-align:center;min-width:180px' }, h('b', {}, `Tile ${st.tile}`), h('div', { class: 'hint', style: 'margin:0' }, tileText(st.tile))),
        h('button', { class: 'btn small', onclick: () => moveTile(1), disabled: st.tile >= lastTile || !!st.sample, 'aria-label': 'Next tile' }, '▶')),
      h('div', { style: 'text-align:center' }, h('div', { class: 'hint', style: 'margin:0 0 4px' }, 'Sample size'), seg),
      st.sample
        ? h('div', { class: 'row', style: 'justify-content:center;margin-top:8px' },
            h('button', { class: 'btn primary', onclick: again, disabled: st.busy }, 'Sample again'),
            h('button', { class: 'btn', onclick: () => moveTile(1), disabled: st.busy || st.tile >= lastTile }, 'Next tile ▶'))
        : h('div', { style: 'text-align:center;margin-top:8px' },
            h('p', { class: 'guess', style: 'margin:0 0 8px' }, 'What bit does this tile hold? Guess first:'),
            h('div', { class: 'row', style: 'justify-content:center' },
              h('button', { class: 'btn primary xl', onclick: () => guess(0) }, 'Guess 0'),
              h('button', { class: 'btn primary xl', onclick: () => guess(1) }, 'Guess 1'))),
    );

    if (st.sample) {
      const s = st.sample;
      const says = s.odd > s.even ? 1 : s.even > s.odd ? 0 : null;
      const pct = (v) => `${(v / s.k) * 100}%`;
      result.replaceChildren(
        h('div', { class: 'bars', style: 'height:170px' },
          h('div', { class: 'line', style: 'bottom:50%;opacity:.3' }, h('span', {}, 'half')),
          h('div', { class: 'bar even' }, h('div', { class: 'num' }, s.even), h('div', { class: 'fill', style: `height:${pct(s.even)}` })),
          h('div', { class: 'bar odd' }, h('div', { class: 'num' }, s.odd), h('div', { class: 'fill', style: `height:${pct(s.odd)}` }))),
        h('div', { class: 'bar-names' }, h('span', { style: 'color:var(--even)' }, 'Even'), h('span', { style: 'color:var(--odd)' }, 'Odd')),
        h('p', {}, `Sample of ${s.k}: `, says === null ? 'a tie — the sample cannot decide.' : h('b', {}, `suggests ${says}`), ` · your guess: ${st.guess}`),
        onSubmit ? h('p', { class: st.error ? 'wrong' : 'right' }, st.busy ? 'Saving…' : st.error || (answerReleased ? 'Recorded ✓ — compare with the true bit under View Answer.' : 'Recorded ✓ — the true bit is shown when your instructor releases the answer.')) : '',
      );
    } else result.replaceChildren();

    history.replaceChildren(st.tries.length
      ? h('div', { class: 'table-wrap' }, h('table', { class: 'tries' },
          h('thead', {}, h('tr', {}, h('th', {}, '#'), h('th', {}, 'Tile'), h('th', {}, 'Sample'), h('th', {}, 'Even / Odd'), h('th', {}, 'Your guess'))),
          h('tbody', {}, st.tries.map((t, i) => h('tr', {}, h('td', {}, i + 1), h('td', {}, t.tile), h('td', {}, `${t.k} px`), h('td', {}, `${t.even} / ${t.odd}`), h('td', {}, t.guess))))))
      : h('p', { class: 'hint' }, onSubmit ? 'No judgments yet.' : 'Pick a tile, guess, and draw samples to show how sampling works.'));
    drawZoom();
  }

  document.body.append(root);
  render();
  return { close };
}
