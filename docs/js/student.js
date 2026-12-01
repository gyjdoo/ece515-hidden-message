import { api, ApiError, store, $, toast, poller, blobUrl, backendProblem } from './common.js';
import { encodePNG, decodePNG, sha256Hex } from './png.js';
import { embed, decode, readTile, capacityChars, tileGrid, normalizeMessage, invalidChars } from './stego.js';
import { preparePhoto, rotate90, toCanvas } from './image-prep.js';
import { openExplainer } from './explain.js';
import { openSampler } from './sampler.js';

const cid = new URLSearchParams(location.search).get('c');
const KEY = `hme:student:${cid}`;
let me = store.get(KEY);      // { token, nickname }
let state = null;             // last /me response
let phase = null;
let redo = false;
let photo = null;             // prepared RGB pixels
let poll = null;
let ownShown = null, recvShown = null, recvBytes = null, recvImg = null;
let roundN = null;            // round currently on screen
let overlay = null;           // open explainer / sampler
let answerShownFor = null;    // round whose answer is on screen
let answerLoading = false;
let answerCache = null;      // { n, out, clean, triesLen } of the answer on screen

const VIEWS = ['loading', 'joinView', 'submitView', 'waitView', 'recvView', 'lateView'];
function show(...ids) { for (const v of VIEWS) $(`#${v}`).hidden = !ids.includes(v); }
function showError(msg) { const e = $('#err'); e.textContent = msg || ''; e.hidden = !msg; }
const auth = () => ({ 'X-Student-Token': me.token });

// ───────────── routing ─────────────
function route(s) {
  state = s;
  $('#who').textContent = `Student · ${s.nickname}`;
  let next;
  if (s.round?.assignment) next = 'recv';
  else if (s.shuffled) next = 'late';
  else if (s.submission && !redo) next = 'wait';
  else next = 'submit';

  if (next === 'recv') { // follows the instructor's phase on every poll
    if (phase !== 'recv') { show('recvView', ...(s.submission ? ['waitView'] : [])); $('#redoBtn').hidden = true; $('#waitBox').hidden = true; }
    phase = next;
    if (s.submission) loadOwn();
    renderRound(s.round);
    return;
  }
  if (next === phase && next !== 'wait') return;
  phase = next;
  if (next === 'submit') show('submitView');
  if (next === 'wait') { show('waitView'); $('#redoBtn').hidden = s.shuffled; $('#waitBox').hidden = false; loadOwn(); }
  if (next === 'late') show('lateView', ...(s.submission ? ['waitView'] : []));
}

async function refreshMe() {
  try {
    const s = await api(`/classes/${cid}/me`, { headers: auth() });
    showError('');
    route(s);
  } catch (e) {
    if (e instanceof ApiError && (e.status === 401 || e.status === 404)) {
      store.del(KEY); me = null; poll?.stop();
      if (e.status === 404) { show(); showError('This class link is not valid or the class has ended.'); }
      else { phase = 'join'; show('joinView'); }
      return;
    }
    showError(`${e.message} Retrying…`);
  }
}

// ───────────── step 1: join ─────────────
$('#joinForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const nickname = $('#nick').value.trim();
  if (!nickname) return;
  const btn = $('#joinBtn');
  btn.disabled = true; btn.textContent = 'Joining…';
  try {
    const r = await api(`/classes/${cid}/join`, { method: 'POST', json: { nickname } });
    me = { token: r.token, nickname: r.nickname };
    store.set(KEY, me);
    showError('');
    route(r);
    poll = poller(refreshMe, 3000);
  } catch (e) { showError(e.message); }
  finally { btn.disabled = false; btn.textContent = 'Join'; }
});

// ───────────── step 2: photo + message ─────────────
const fileInput = $('#file');
fileInput.addEventListener('change', async () => {
  const file = fileInput.files[0];
  fileInput.value = '';
  if (!file) return;
  const st = $('#prepStatus');
  st.hidden = false; st.className = 'hint';
  $('#photoArea').hidden = true;
  try {
    photo = await preparePhoto(file, (m) => { st.textContent = m; });
    st.hidden = true;
    $('#pick').hidden = true;
    $('#photoArea').hidden = false;
    drawPhoto();
    $('#msg').focus({ preventScroll: true });
  } catch (e) {
    st.className = 'notice err'; st.textContent = e.message;
    $('#pick').hidden = false;
  }
});

function drawPhoto() {
  toCanvas(photo, $('#previewCanvas'));
  const cap = capacityChars(photo.width, photo.height);
  const g = tileGrid(photo.width, photo.height);
  const extras = photo.info.converted.length ? ` · ${photo.info.converted.join(', ')}` : '';
  $('#photoMeta').textContent = `${photo.width}×${photo.height} px · ${g.count} tiles · holds up to ${cap} characters${extras}`;
  $('#msg').maxLength = Math.max(cap, 1);
  updateCounter();
}

function currentMessage() { return normalizeMessage($('#msg').value).trim(); }

function updateCounter() {
  if (!photo) return;
  const cap = capacityChars(photo.width, photo.height);
  const text = currentMessage();
  const bad = invalidChars(text);
  const c = $('#counter');
  c.textContent = `${text.length} / ${cap} characters`;
  c.classList.toggle('over', text.length > cap);
  const err = $('#msgErr');
  if (cap < 1) { err.hidden = false; err.textContent = 'This photo is too small to hide anything. Choose a bigger photo.'; }
  else if (bad.length) { err.hidden = false; err.textContent = `Only plain English letters, digits and punctuation can be hidden. Please remove: ${bad.join(' ')}`; }
  else if (text.length > cap) { err.hidden = false; err.textContent = `Too long — this photo holds ${cap} characters.`; }
  else err.hidden = true;
  $('#submitBtn').disabled = !(text.length > 0 && text.length <= cap && !bad.length);
}
$('#msg').addEventListener('input', updateCounter);
$('#rotateBtn').addEventListener('click', () => { photo = rotate90(photo); drawPhoto(); });
$('#changeBtn').addEventListener('click', () => fileInput.click());

function stepList(labels) {
  const ul = $('#steps');
  ul.hidden = false;
  ul.replaceChildren(...labels.map((l) => Object.assign(document.createElement('li'), { textContent: l })));
  const items = [...ul.children];
  return {
    run(i) { items.forEach((li, k) => { li.className = k < i ? 'done' : k === i ? 'run' : ''; }); },
    done() { items.forEach((li) => { li.className = 'done'; }); },
    fail(i, msg) { items[i].className = 'fail'; items[i].textContent += ` — ${msg}`; },
  };
}
// Let the browser paint the step list. (Not requestAnimationFrame: it pauses while the tab is hidden.)
const nextFrame = () => new Promise((r) => setTimeout(r, 40));

$('#submitBtn').addEventListener('click', async () => {
  const text = currentMessage();
  const btn = $('#submitBtn');
  btn.disabled = true;
  $('#msg').disabled = true;
  const steps = stepList([
    `Hide ${8 + text.length * 8} bits in the blue pixels`,
    'Save as PNG',
    'Re-open the PNG and read the message back',
    'Upload to class',
  ]);
  let i = 0;
  try {
    steps.run(i); await nextFrame();
    const work = { ...photo, data: photo.data.slice() };
    embed(work, text);

    steps.run(++i); await nextFrame();
    const png = await encodePNG(work);

    steps.run(++i); await nextFrame();
    const check = decode(await decodePNG(png));
    if (check.text !== text) throw new Error('verification failed — the PNG did not read back correctly. Please try again.');

    steps.run(++i);
    const s = await api(`/classes/${cid}/me/image`, { method: 'PUT', body: png, headers: { ...auth(), 'Content-Type': 'image/png' }, timeout: 120000 });
    const localHash = await sha256Hex(png);
    if (s.submission.bytes !== png.length || (localHash && s.submission.sha256 !== localHash)) throw new Error('upload was damaged in transit. Please try again.');
    steps.done();
    redo = false;
    ownShown = null;
    ownCache = { id: s.submission.imageId, bytes: png };
    await new Promise((r) => setTimeout(r, 500));
    route(s);
  } catch (e) {
    steps.fail(i, e.message);
    btn.disabled = false;
    if (e instanceof ApiError && e.status === 409) refreshMe();
  } finally { $('#msg').disabled = false; }
});

// ───────────── step 3: waiting / received ─────────────
let ownCache = null;
async function loadOwn() {
  const id = state.submission?.imageId;
  if (!id || ownShown === id) return;
  ownShown = id;
  try {
    const bytes = ownCache?.id === id ? ownCache.bytes : await api(`/classes/${cid}/images/${id}`, { headers: auth(), binary: true });
    ownCache = { id, bytes };
    $('#ownThumb').src = blobUrl(bytes);
    const r = decode(await decodePNG(bytes)); // read back from pixels, nothing stored in plain text
    $('#ownMsg').textContent = r.ok ? `“${r.text}”` : '(could not read back)';
  } catch (e) { ownShown = null; console.warn(e); }
}

// ── received photo + instructor-controlled phases ──
function renderRound(r) {
  if (r.n !== roundN) { // a new round: new photo, answer locked again, overlays closed
    const first = roundN === null;
    roundN = r.n;
    overlay?.close(); overlay = null;
    answerShownFor = null; answerCache = null;
    $('#answerBox').hidden = true; $('#answerBox').replaceChildren();
    $('#roundNo').textContent = String(r.n + 2);
    $('#recvTitle').textContent = r.n === 1 ? 'You received a classmate\'s photo' : `Round ${r.n}: a new photo with pixel errors`;
    const note = $('#roundNote');
    note.hidden = !r.errorRate;
    note.textContent = r.errorRate ? `About ${Math.round(r.errorRate * 100)}% of the blue values in this copy had their last bit flipped. Sample it and judge the bits.` : '';
    if (!first) toast(`Round ${r.n} started — new photo!`);
  }
  loadReceived(r);

  const ready = !!recvImg && recvShown === r.assignment.imageId;
  // View Answer: only after the instructor released this round's answer
  $('#answerBtn').disabled = !(r.answerReleased && ready) || answerLoading;
  $('#answerWait').hidden = r.answerReleased;
  $('#viewedChip').hidden = !r.viewed;
  if (!answerLoading) $('#answerBtn').textContent = answerShownFor === r.n ? 'Answer shown ↓' : 'View Answer';
  // Try Sampling: only after the instructor started sampling (rounds 2+ open it right away)
  $('#sampleBtn').disabled = !(r.samplingOpen && ready);
  $('#sampleWait').hidden = r.samplingOpen;
  const n = r.tries.length;
  $('#triedChip').hidden = !n;
  $('#triedChip').textContent = `Tried sampling ✓ · ${n} judgment${n === 1 ? '' : 's'}`;

  // new sampling judgments while the answer is open → refresh the comparison table
  if (answerCache?.n === r.n && answerShownFor === r.n && answerCache.triesLen !== r.tries.length) {
    answerCache.triesLen = r.tries.length;
    renderAnswer(r, answerCache.out, answerCache.clean, false);
  }
  // after a refresh: this round's answer was already viewed → show it again (not counted again)
  if (r.answerReleased && r.viewed && ready && answerShownFor !== r.n && !answerLoading) showAnswer(false);
}

async function loadReceived(r) {
  const id = r.assignment.imageId;
  if (recvShown === id) return;
  recvShown = id; recvBytes = null; recvImg = null;
  const btn = $('#decodeBtn');
  btn.disabled = true; btn.textContent = 'Loading photo…';
  try {
    const bytes = await api(`/classes/${cid}/images/${id}`, { headers: auth(), binary: true });
    if (recvShown !== id) return; // round changed meanwhile
    const img = await decodePNG(bytes);
    recvBytes = bytes; recvImg = img;
    $('#recvImg').src = blobUrl(bytes);
    btn.disabled = false; btn.textContent = 'Decode tile by tile';
    if (r.n === 1) toast('A photo arrived!');
    renderRound(state.round);
  } catch (e) {
    if (recvShown === id) recvShown = null;
    showError(e.message);
    setTimeout(() => { if (state?.round) renderRound(state.round); }, 3000);
  }
}

$('#decodeBtn').addEventListener('click', () => {
  const r = state?.round;
  if (!recvImg || !r) return;
  overlay = openExplainer({
    img: recvImg, allowReveal: false, msgTiles: r.assignment.msgTiles,
    title: `Round ${r.n} · ${recvImg.width}×${recvImg.height}`,
    note: r.errorRate ? `This copy has about ${Math.round(r.errorRate * 100)}% pixel errors in the blue channel.` : '',
  });
});

$('#sampleBtn').addEventListener('click', () => {
  const r = state?.round;
  if (!recvImg || !r?.samplingOpen) return;
  const n = r.n;
  overlay = openSampler({
    img: recvImg, msgTiles: r.assignment.msgTiles, tries: r.tries, answerReleased: r.answerReleased,
    title: `Try Sampling · Round ${n}`,
    note: r.errorRate
      ? `Same copy for the whole round: about ${Math.round(r.errorRate * 100)}% of its blue values have a flipped last bit.`
      : 'This is the same photo you just decoded.',
    onSubmit: async (attempt) => {
      const s = await api(`/classes/${cid}/rounds/${n}/samples`, { method: 'POST', json: attempt, headers: auth() });
      route(s);
      return s.round?.n === n ? s.round.tries : [];
    },
  });
});

async function showAnswer(countView) {
  const r = state.round;
  const n = r.n;
  answerLoading = true;
  const btn = $('#answerBtn');
  btn.disabled = true; btn.textContent = 'Loading answer…';
  try {
    // the server checks that the instructor released this round before telling us which image holds the answer
    const a = await api(`/classes/${cid}/rounds/${n}/answer`, { headers: auth() });
    const bytes = a.cleanImageId === r.assignment.imageId ? recvBytes
      : await api(`/classes/${cid}/images/${a.cleanImageId}`, { headers: auth(), binary: true });
    const clean = await decodePNG(bytes);
    const out = decode(clean);             // read from the clean original's pixels
    if (state.round?.n !== n) return;      // round changed while loading
    if (out.length === null || !out.text) throw new Error(out.error || 'Could not read the message.');
    renderAnswer(state.round, out, clean, true);
    answerShownFor = n;
    answerCache = { n, out, clean, triesLen: state.round.tries.length };
    await new Promise((res) => setTimeout(res, 50)); // let the full text paint first
    if (countView && !state.round.viewed) route(await api(`/classes/${cid}/rounds/${n}/viewed`, { method: 'POST', headers: auth() }));
  } catch (e) {
    showError(e.message);
  } finally {
    answerLoading = false;
    if (state?.round) renderRound(state.round);
  }
}
$('#answerBtn').addEventListener('click', () => showAnswer(true));

function cell(tag, text, cls) { const el = document.createElement(tag); el.textContent = text; if (cls) el.className = cls; return el; }

function renderAnswer(r, out, clean, scroll) {
  const box = $('#answerBox');
  box.replaceChildren();
  box.append(cell('h3', `Original message · Round ${r.n}`, 'answer-h'), cell('div', `“${out.text}”`, 'reveal-banner'),
    cell('p', r.errorRate ? 'Read from the clean original. Your copy had pixel errors, so some tiles may have looked different.' : 'Read from the PNG pixels.', 'hint'));
  if (r.tries.length) {
    let correct = 0;
    const tbody = document.createElement('tbody');
    r.tries.forEach((t, i) => {
      const truth = readTile(clean, t.tile).bit;
      const ok = truth === t.guess;
      if (ok) correct++;
      const says = t.odd > t.even ? 1 : t.even > t.odd ? 0 : '–';
      const tr = document.createElement('tr');
      for (const v of [i + 1, t.tile, `${t.k} px: ${t.even} / ${t.odd}`, says, t.guess, truth ?? '?']) tr.append(cell('td', String(v)));
      tr.append(cell('td', ok ? '✓' : '✗', ok ? 'right' : 'wrong'));
      tbody.append(tr);
    });
    const head = document.createElement('thead');
    const hr = document.createElement('tr');
    for (const v of ['#', 'Tile', 'Even / Odd', 'Sample says', 'You guessed', 'True bit', '']) hr.append(cell('th', v));
    head.append(hr);
    const table = document.createElement('table'); table.className = 'tries'; table.append(head, tbody);
    const wrap = document.createElement('div'); wrap.className = 'table-wrap'; wrap.append(table);
    box.append(cell('h3', 'Your sampling judgments vs. the true bits', 'answer-h'), cell('p', `${correct} of ${r.tries.length} guesses match the true bit.`), wrap);
  }
  box.hidden = false;
  if (scroll) box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

$('#redoBtn').addEventListener('click', () => {
  redo = true; phase = null;
  $('#steps').hidden = true;
  if (!photo) { $('#pick').hidden = false; $('#photoArea').hidden = true; }
  route(state);
});

// ───────────── start ─────────────
(async function init() {
  const problem = backendProblem();
  if (problem) { show(); return showError(problem); }
  if (!cid) { show(); return showError('Open the link (or scan the QR code) your teacher shared to join a class.'); }
  if (me?.token) {
    await refreshMe();
    if (me) poll = poller(refreshMe, 3000);
    return;
  }
  try {
    await api(`/classes/${cid}`);
    phase = 'join';
    show('joinView');
    $('#nick').focus();
  } catch (e) {
    show();
    showError(e.status === 404 ? 'This class link is not valid or the class has ended.' : e.message);
  }
})();
