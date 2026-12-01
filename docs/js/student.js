import { api, ApiError, store, $, toast, poller, blobUrl, backendProblem } from './common.js';
import { encodePNG, decodePNG, sha256Hex } from './png.js';
import { embed, decode, capacityChars, tileGrid, normalizeMessage, invalidChars } from './stego.js';
import { preparePhoto, rotate90, toCanvas } from './image-prep.js';
import { openExplainer } from './explain.js';

const cid = new URLSearchParams(location.search).get('c');
const KEY = `hme:student:${cid}`;
let me = store.get(KEY);      // { token, nickname }
let state = null;             // last /me response
let phase = null;
let redo = false;
let photo = null;             // prepared RGB pixels
let poll = null;
let ownShown = null, recvShown = null, recvBytes = null;

const VIEWS = ['loading', 'joinView', 'submitView', 'waitView', 'recvView', 'lateView'];
function show(...ids) { for (const v of VIEWS) $(`#${v}`).hidden = !ids.includes(v); }
function showError(msg) { const e = $('#err'); e.textContent = msg || ''; e.hidden = !msg; }
const auth = () => ({ 'X-Student-Token': me.token });

// ───────────── routing ─────────────
function route(s) {
  state = s;
  $('#who').textContent = `Student · ${s.nickname}`;
  let next;
  if (s.assignment) next = 'recv';
  else if (s.shuffled) next = s.submission ? 'wait' : 'late';
  else if (s.submission && !redo) next = 'wait';
  else next = 'submit';

  if (next === phase && next !== 'wait') return;
  phase = next;
  if (next === 'submit') show('submitView');
  if (next === 'wait') { show('waitView'); $('#redoBtn').hidden = s.shuffled; $('#waitBox').hidden = false; loadOwn(); }
  if (next === 'late') show('lateView');
  if (next === 'recv') { show('recvView', ...(s.submission ? ['waitView'] : [])); $('#redoBtn').hidden = true; $('#waitBox').hidden = true; if (s.submission) loadOwn(); loadReceived(); poll?.stop(); }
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

async function loadReceived() {
  const id = state.assignment.imageId;
  if (recvShown === id) return;
  recvShown = id;
  const btn = $('#decodeBtn');
  btn.disabled = true; btn.textContent = 'Loading photo…';
  try {
    recvBytes = await api(`/classes/${cid}/images/${id}`, { headers: auth(), binary: true });
    $('#recvImg').src = blobUrl(recvBytes);
    btn.disabled = false; btn.textContent = 'Decode';
    toast('A photo arrived!');
  } catch (e) { recvShown = null; showError(e.message); setTimeout(() => { if (state) { phase = null; route(state); } }, 3000); }
}

$('#decodeBtn').addEventListener('click', async () => {
  if (!recvBytes) return;
  const btn = $('#decodeBtn');
  btn.disabled = true;
  try {
    const img = await decodePNG(recvBytes);
    openExplainer({ img, title: `Received photo · ${img.width}×${img.height}` });
  } catch (e) { showError(e.message); }
  finally { btn.disabled = false; }
});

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
    if (me && phase !== 'recv') poll = poller(refreshMe, 3000);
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
