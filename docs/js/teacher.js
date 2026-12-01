import { api, ApiError, store, $, h, toast, copyText, qrSVG, poller, backendProblem } from './common.js';
import { decodePNG } from './png.js';
import { openExplainer } from './explain.js';

const KEY = 'hme:teacher';
let session = null;   // { classId, teacherKey }
let poll = null;
let last = null;      // last teacher view
const imageCache = new Map();

function showError(msg) { const e = $('#err'); e.textContent = msg || ''; e.hidden = !msg; }

function parseHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  const classId = p.get('class'), teacherKey = p.get('key');
  return classId && teacherKey ? { classId, teacherKey } : null;
}

const pageUrl = (file) => new URL(file, location.href.split('#')[0]);
const joinUrl = (cid) => { const u = pageUrl('join.html'); u.search = `?c=${cid}`; return u.href; };
const teacherUrl = (s) => { const u = pageUrl('index.html'); u.hash = `class=${s.classId}&key=${s.teacherKey}`; return u.href; };

function showLanding() {
  poll?.stop();
  $('#dash').hidden = true;
  $('#classTag').hidden = true;
  $('#landing').hidden = false;
  const prev = store.get(KEY);
  $('#resumeBtn').hidden = !prev;
  if (prev) $('#resumeBtn').textContent = `Resume class ${prev.classId}`;
}

async function startClass() {
  showError('');
  const btn = $('#startBtn');
  btn.disabled = true; btn.textContent = 'Starting…';
  try {
    const r = await api('/classes', { method: 'POST' });
    openClass({ classId: r.classId, teacherKey: r.teacherKey });
  } catch (e) {
    showError(e.message);
  } finally { btn.disabled = false; btn.textContent = 'Start Class'; }
}

function openClass(s) {
  session = s;
  store.set(KEY, s);
  history.replaceState(null, '', `#class=${s.classId}&key=${s.teacherKey}`);
  $('#landing').hidden = true;
  $('#dash').hidden = false;
  $('#classTag').hidden = false;
  $('#classTag').textContent = `class ${s.classId}`;
  const link = joinUrl(s.classId);
  $('#joinLink').textContent = link;
  $('#qr').innerHTML = qrSVG(link);
  $('#teacherLink').textContent = teacherUrl(s);
  last = null;
  poll?.stop();
  poll = poller(refresh, 2000);
}

async function refresh() {
  try {
    const v = await api(`/classes/${session.classId}/teacher`, { headers: { 'X-Teacher-Key': session.teacherKey } });
    showError('');
    if (last && last.version === v.version) return;
    last = v;
    render(v);
  } catch (e) {
    if (e instanceof ApiError && (e.status === 403 || e.status === 404)) {
      poll?.stop();
      store.del(KEY);
      history.replaceState(null, '', location.pathname + location.search);
      showLanding();
      showError(e.status === 404 ? 'That class no longer exists (classes expire after a few days). Start a new one.' : 'That teacher link is not valid.');
      return;
    }
    showError(`${e.message} Retrying…`);
  }
}

function render(v) {
  $('#nJoined').textContent = v.counts.joined;
  $('#nSubmitted').textContent = v.counts.submitted;

  const roster = $('#roster');
  roster.replaceChildren(...(v.students.length ? v.students.map((s) =>
    h('li', { class: s.submitted ? 'sub' : '', title: s.submitted ? 'Photo submitted' : 'Joined, no photo yet' },
      h('span', { class: 'dot' }), s.nickname,
      v.shuffled && s.inShuffle === false ? h('span', { class: 'to' }, s.submitted ? '(late)' : '(no photo)') : '',
    )) : [h('li', { class: 'empty' }, 'Waiting for students to join…')]));

  const btn = $('#shuffleBtn');
  const note = $('#shuffleNote');
  if (v.shuffled) {
    btn.disabled = true;
    btn.className = 'btn ok xl block';
    btn.textContent = `Sent ✓  ${v.shuffled.count} photos`;
    note.textContent = `Shuffled at ${new Date(v.shuffled.at).toLocaleTimeString()}. Every submitter received one classmate's photo. This assignment is fixed.`;
    $('#step2no').classList.add('done');
  } else {
    btn.disabled = v.counts.submitted < 2;
    btn.className = 'btn primary xl block';
    btn.textContent = v.counts.submitted >= 2 ? `Shuffle & Send (${v.counts.submitted})` : 'Shuffle & Send';
    note.textContent = v.counts.submitted >= 2 ? 'Each submitter gets one random classmate\'s photo. Sending closes submissions.' : 'Needs at least 2 submitted photos.';
  }

  const list = $('#demoList');
  const subs = v.students.filter((s) => s.submitted);
  list.replaceChildren(...(subs.length ? subs.map((s) => {
    const receiver = v.students.find((r) => r.receivesFrom === s.nickname);
    return h('li', {},
      h('div', { class: 'who' }, h('b', {}, `${s.nickname}'s photo`), h('small', {}, receiver ? `sent to ${receiver.nickname}` : 'not sent yet')),
      h('button', { class: 'btn small primary', onclick: (e) => explain(s, e.currentTarget) }, 'Explain on Projector'));
  }) : [h('li', { class: 'muted', style: 'border:0' }, 'No photos submitted yet.')]));
}

async function explain(s, btn) {
  const label = btn.textContent;
  btn.disabled = true; btn.textContent = 'Loading…';
  try {
    let bytes = imageCache.get(s.imageId);
    if (!bytes) {
      bytes = await api(`/classes/${session.classId}/images/${s.imageId}`, { headers: { 'X-Teacher-Key': session.teacherKey }, binary: true });
      imageCache.set(s.imageId, bytes);
    }
    const img = await decodePNG(bytes);
    openExplainer({ img, title: `${s.nickname}'s photo · ${img.width}×${img.height}`, projector: true });
  } catch (e) {
    toast(e.message);
  } finally { btn.disabled = false; btn.textContent = label; }
}

async function shuffle() {
  const btn = $('#shuffleBtn');
  btn.disabled = true; btn.textContent = 'Shuffling…';
  try {
    const v = await api(`/classes/${session.classId}/shuffle`, { method: 'POST', headers: { 'X-Teacher-Key': session.teacherKey } });
    last = v; render(v);
    toast('Photos sent to students');
  } catch (e) {
    showError(e.message);
    if (last) render(last);
  }
}

$('#startBtn').addEventListener('click', startClass);
$('#resumeBtn').addEventListener('click', () => { const p = store.get(KEY); if (p) openClass(p); });
$('#copyJoin').addEventListener('click', () => copyText($('#joinLink').textContent));
$('#copyTeacher').addEventListener('click', () => copyText($('#teacherLink').textContent));
$('#shuffleBtn').addEventListener('click', shuffle);
$('#newClass').addEventListener('click', () => {
  if (!confirm('Start a new class? The current class stays available through its teacher control link.')) return;
  poll?.stop(); session = null; history.replaceState(null, '', location.pathname + location.search);
  startClass();
});

const problem = backendProblem();
if (problem) { showError(problem); showLanding(); $('#startBtn').disabled = true; }
else {
  const fromHash = parseHash();
  if (fromHash) openClass(fromHash); else showLanding();
}
