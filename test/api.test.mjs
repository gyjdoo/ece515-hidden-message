// API tests: start the real server on a random port with a temp data dir.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { encodePNG, decodePNG } from '../docs/js/png.js';
import { embed, decode } from '../docs/js/stego.js';

const PORT = 18000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}/api`;
let proc, dataDir;

async function startServer() {
  proc = spawn(process.execPath, ['server/server.js'], {
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`${BASE}/health`)).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
}
async function stopServer() {
  proc.kill('SIGTERM');
  await new Promise((r) => proc.on('exit', r));
}

before(async () => { dataDir = mkdtempSync(path.join(tmpdir(), 'hme-')); await startServer(); });
after(async () => { await stopServer(); rmSync(dataDir, { recursive: true, force: true }); });

const j = async (r) => ({ status: r.status, body: r.headers.get('content-type')?.includes('json') ? await r.json() : await r.arrayBuffer() });
const post = (url, body, headers = {}) => fetch(BASE + url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body || {}) }).then(j);
const get = (url, headers = {}) => fetch(BASE + url, { headers }).then(j);

async function stegoPNG(msg, seed) {
  const w = 320, h = 240, data = new Uint8Array(w * h * 3);
  for (let i = 0; i < data.length; i++) data[i] = (i * seed * 2654435761) >>> 24;
  const img = { width: w, height: h, channels: 3, data };
  embed(img, msg);
  return encodePNG(img);
}

test('full class flow', async () => {
  const { status, body: cls } = await post('/classes');
  assert.equal(status, 201);
  const T = { 'X-Teacher-Key': cls.teacherKey };
  const cid = cls.classId;

  assert.equal((await get(`/classes/${cid}/teacher`)).status, 403);
  assert.equal((await get(`/classes/${cid}/teacher`, { 'X-Teacher-Key': 'nope' })).status, 403);

  const names = ['Ana', 'Ben', 'Cy', 'Ana'];
  const st = [];
  for (const n of names) {
    const r = await post(`/classes/${cid}/join`, { nickname: n });
    assert.equal(r.status, 201);
    st.push(r.body);
  }
  assert.equal(st[3].nickname, 'Ana 2'); // duplicate names get a suffix

  // shuffle needs ≥ 2 submissions
  assert.equal((await post(`/classes/${cid}/shuffle`, {}, T)).status, 409);

  const msgs = ['Alpha message', 'Bravo message', 'Charlie message'];
  for (let i = 0; i < 3; i++) {
    const png = await stegoPNG(msgs[i], i + 3);
    const r = await fetch(`${BASE}/classes/${cid}/me/image`, { method: 'PUT', headers: { 'Content-Type': 'image/png', 'X-Student-Token': st[i].token }, body: png }).then(j);
    assert.equal(r.status, 200);
    assert.equal(r.body.submission.bytes, png.length);
  }
  // non-PNG rejected
  const bad = await fetch(`${BASE}/classes/${cid}/me/image`, { method: 'PUT', headers: { 'X-Student-Token': st[3].token }, body: 'hello' });
  assert.equal(bad.status, 415);

  let tv = (await get(`/classes/${cid}/teacher`, T)).body;
  assert.deepEqual(tv.counts, { joined: 4, submitted: 3 });

  // a student cannot read someone else's image before the shuffle
  const otherImg = tv.students[1].imageId;
  assert.equal((await get(`/classes/${cid}/images/${otherImg}`, { 'X-Student-Token': st[0].token })).status, 403);

  const s1 = await post(`/classes/${cid}/shuffle`, {}, T);
  assert.equal(s1.status, 200);
  const s2 = await post(`/classes/${cid}/shuffle`, {}, T); // repeat click keeps the same result
  const map = (v) => Object.fromEntries(v.students.map((s) => [s.nickname, s.receivesFrom]));
  assert.deepEqual(map(s1.body), map(s2.body));
  const m = map(s1.body);
  const givers = ['Ana', 'Ben', 'Cy'].map((n) => m[n]);
  assert.deepEqual([...givers].sort(), ['Ana', 'Ben', 'Cy']); // each photo used once
  for (const n of ['Ana', 'Ben', 'Cy']) assert.notEqual(m[n], n); // nobody gets their own
  assert.equal(m['Ana 2'], null);

  // submissions are closed after the shuffle
  const late = await fetch(`${BASE}/classes/${cid}/me/image`, { method: 'PUT', headers: { 'X-Student-Token': st[3].token }, body: await stegoPNG('late', 9) });
  assert.equal(late.status, 409);

  // each student downloads the assigned PNG and decodes it from pixels
  for (let i = 0; i < 3; i++) {
    const me = (await get(`/classes/${cid}/me`, { 'X-Student-Token': st[i].token })).body;
    assert.ok(me.assignment);
    const img = await get(`/classes/${cid}/images/${me.assignment.imageId}`, { 'X-Student-Token': st[i].token });
    assert.equal(img.status, 200);
    const text = decode(await decodePNG(new Uint8Array(img.body))).text;
    const giver = names.indexOf(m[names[i]]);
    assert.equal(text, msgs[giver]);
  }
  const late4 = (await get(`/classes/${cid}/me`, { 'X-Student-Token': st[3].token })).body;
  assert.equal(late4.shuffled, true);
  assert.equal(late4.assignment, null);

  // state survives a server restart
  await new Promise((r) => setTimeout(r, 400));
  await stopServer();
  await startServer();
  const s3 = await post(`/classes/${cid}/shuffle`, {}, T);
  assert.deepEqual(map(s3.body), m);
  const me0 = (await get(`/classes/${cid}/me`, { 'X-Student-Token': st[0].token })).body;
  assert.ok(me0.assignment && me0.submission);
});

test('unknown class and CORS preflight', async () => {
  assert.equal((await get('/classes/zzzzzzzz')).status, 404);
  const r = await fetch(`${BASE}/classes`, { method: 'OPTIONS' });
  assert.equal(r.status, 204);
  assert.match(r.headers.get('access-control-allow-headers'), /X-Student-Token/);
});
