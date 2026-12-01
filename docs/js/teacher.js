import { api, ApiError, store, $, h, toast, copyText, qrSVG, poller, backendProblem } from './common.js';
import { decodePNG } from './png.js';
import { openExplainer } from './explain.js';
import { openSampler } from './sampler.js';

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
      v.round && s.inShuffle === false ? h('span', { class: 'to' }, s.submitted ? '(late)' : '(no photo)') : '',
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

  renderRound(v);
  renderDemoList(v);
}

const pct = (r) => `${Math.round(r * 100)}%`;
let actionBusy = false;

function renderRound(v) {
  const r = v.round;
  $('#roundCard').hidden = !r;
  $('#demoNo').textContent = r ? '4' : '3';
  if (!r) return;
  $('#roundTitle').textContent = r.n === 1 ? 'Round 1 · original photos' : `Round ${r.n} · new photos, ${pct(r.errorRate)} pixel errors`;
  $('#roundChips').replaceChildren(
    h('span', { class: `chip ${r.answerReleased ? 'ok' : 'lock'}` }, r.answerReleased ? 'Answer released' : 'Answer locked'),
    h('span', { class: `chip ${r.samplingOpen ? 'open' : 'lock'}` }, r.samplingOpen ? 'Sampling open' : 'Sampling closed'));

  $('#statReceived').textContent = r.participants;
  $('#statReceivedLbl').textContent = `received · ${r.viewed} viewed`;
  $('#statViewed').textContent = `${r.viewed}/${r.participants}`;
  $('#notViewedBox').hidden = !r.notViewed.length;
  $('#notViewed').textContent = r.notViewed.join(', ');
  $('#statTried').textContent = `${r.tried}/${r.participants}`;
  $('#statTriedLbl').textContent = `${r.n === 1 ? 'tried sampling' : 'submitted judgments'} · ${r.judgments} total`;
  $('#notTriedBox').hidden = !r.notTried.length;
  $('#notTried').textContent = r.notTried.join(', ');

  const rel = $('#releaseBtn');
  rel.disabled = r.answerReleased || actionBusy;
  rel.className = `btn ${r.answerReleased ? 'ok' : 'primary'}`;
  rel.textContent = r.answerReleased ? 'Answer released ✓' : '① Release Answer';
  $('#releaseNote').textContent = r.answerReleased
    ? `View Answer is unlocked for round ${r.n}.`
    : `View Answer is grey for students until you click this${r.n > 1 ? ' (round ' + r.n + ')' : ''}.`;

  const smp = $('#samplingBtn');
  smp.disabled = r.samplingOpen || actionBusy;
  smp.className = `btn ${r.samplingOpen ? 'ok' : 'primary'}`;
  smp.textContent = r.samplingOpen ? 'Sampling open ✓' : '② Start Sampling';
  $('#samplingNote').textContent = r.samplingOpen
    ? (r.n === 1 ? 'Students sample the same photo: guess a bit, then see the sample.' : 'Open since this round started.')
    : 'Try Sampling is grey for students until you click this.';

  const sel = $('#errRate');
  if (!sel.options.length) {
    for (const e of v.errorRates) sel.append(h('option', { value: e, selected: e === 0.1 }, pct(e)));
  }
  const nb = $('#newRoundBtn');
  nb.disabled = !v.canNewRound || v.preparingRound || actionBusy;
  nb.className = `btn ${v.canNewRound ? 'primary' : ''}`;
  nb.textContent = v.preparingRound ? 'Preparing new photos…' : '③ New Image + Pixel Errors';
  $('#newRoundNote').textContent = !v.canNewRound
    ? `Needs at least 3 participants (this round has ${r.participants}).`
    : 'Everyone gets a different classmate\'s photo with flipped blue bits. Sampling opens; the answer locks again.';

  $('#historyBox').hidden = !v.history.length;
  $('#historyRows').replaceChildren(...v.history.map((x) => h('tr', {},
    h('td', {}, x.n), h('td', {}, x.errorRate ? pct(x.errorRate) : 'none'), h('td', {}, x.participants),
    h('td', {}, `${x.viewed}/${x.participants}`), h('td', {}, `${x.tried}/${x.participants}`), h('td', {}, x.judgments))));
}

function renderDemoList(v) {
  const list = $('#demoList');
  const r = v.round;
  if (r) {
    list.replaceChildren(...r.assignments.map((a) => h('li', {},
      h('div', { class: 'who' }, h('b', {}, `${a.giver}'s photo`), h('small', {}, `round ${r.n} → ${a.receiver}${r.errorRate ? ` · ${pct(r.errorRate)} errors` : ''}`)),
      h('div', { class: 'row', style: 'gap:6px;justify-content:flex-end' },
        h('button', { class: 'btn small primary', onclick: (e) => explain(a.imageId, `${a.giver}'s photo · round ${r.n}${r.errorRate ? ` (copy with ${pct(r.errorRate)} errors)` : ''}`, e.currentTarget) }, 'Explain on Projector'),
        r.errorRate ? h('button', { class: 'btn small', onclick: (e) => explain(a.cleanId, `${a.giver}'s photo · clean original`, e.currentTarget) }, 'Clean original') : '',
        h('button', { class: 'btn small', onclick: (e) => sampleDemo(a, r, e.currentTarget) }, 'Sampling demo')))));
    return;
  }
  const subs = v.students.filter((s) => s.submitted);
  list.replaceChildren(...(subs.length ? subs.map((s) => h('li', {},
    h('div', { class: 'who' }, h('b', {}, `${s.nickname}'s photo`), h('small', {}, 'not sent yet')),
    h('button', { class: 'btn small primary', onclick: (e) => explain(s.imageId, `${s.nickname}'s photo`, e.currentTarget) }, 'Explain on Projector')))
    : [h('li', { class: 'muted', style: 'border:0' }, 'No photos submitted yet.')]));
}

async function loadImage(imageId) {
  let bytes = imageCache.get(imageId);
  if (!bytes) {
    bytes = await api(`/classes/${session.classId}/images/${imageId}`, { headers: { 'X-Teacher-Key': session.teacherKey }, binary: true });
    imageCache.set(imageId, bytes);
  }
  return decodePNG(bytes);
}

async function withButton(btn, fn) {
  const label = btn.textContent;
  btn.disabled = true; btn.textContent = 'Loading…';
  try { await fn(); } catch (e) { toast(e.message); } finally { btn.disabled = false; btn.textContent = label; }
}

function explain(imageId, title, btn) {
  return withButton(btn, async () => {
    const img = await loadImage(imageId);
    openExplainer({ img, title: `${title} · ${img.width}×${img.height}`, projector: true });
  });
}

function sampleDemo(a, r, btn) {
  return withButton(btn, async () => {
    const img = await loadImage(a.imageId);
    openSampler({ img, msgTiles: a.msgTiles, projector: true, onSubmit: null,
      title: `Sampling demo · ${a.giver}'s photo · round ${r.n}`,
      note: r.errorRate ? `This is the copy students see, with about ${pct(r.errorRate)} of blue values bit-flipped.` : '' });
  });
}

async function teacherPost(path, json) {
  actionBusy = true; if (last) render(last);
  try {
    const v = await api(`/classes/${session.classId}${path}`, { method: 'POST', json: json || {}, headers: { 'X-Teacher-Key': session.teacherKey }, timeout: 180000 });
    last = v;
    return v;
  } catch (e) { showError(e.message); return null; }
  finally { actionBusy = false; if (last) render(last); }
}

$('#releaseBtn').addEventListener('click', async () => {
  if (!last?.round) return;
  if (await teacherPost(`/rounds/${last.round.n}/release`)) toast(`Answer released for round ${last.round.n}`);
});
$('#samplingBtn').addEventListener('click', async () => {
  if (!last?.round) return;
  if (await teacherPost(`/rounds/${last.round.n}/sampling`)) toast('Sampling started');
});
$('#newRoundBtn').addEventListener('click', async () => {
  if (!last?.round) return;
  const errorRate = Number($('#errRate').value);
  const from = last.round.n;
  $('#newRoundBtn').textContent = 'Preparing new photos…';
  const v = await teacherPost('/rounds', { fromRound: from, errorRate });
  if (v && v.round.n > from) toast(`Round ${v.round.n} sent with ${pct(errorRate)} pixel errors`);
});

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
