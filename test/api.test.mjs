// API tests: start the real server on a random port with a temp data dir.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { encodePNG, decodePNG } from '../docs/js/png.js';
import { embed, decode, readTile } from '../docs/js/stego.js';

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
const put = (url, body, headers = {}) => fetch(BASE + url, { method: 'PUT', headers: { 'Content-Type': 'image/png', ...headers }, body }).then(j);

async function stegoPNG(msg, seed) {
  const w = 320, h = 240, data = new Uint8Array(w * h * 3);
  for (let i = 0; i < data.length; i++) data[i] = (i * seed * 2654435761) >>> 24;
  const img = { width: w, height: h, channels: 3, data };
  embed(img, msg);
  return encodePNG(img);
}

async function setupClass(names, submitCount) {
  const { body: cls } = await post('/classes');
  const T = { 'X-Teacher-Key': cls.teacherKey };
  const cid = cls.classId;
  const st = [];
  for (const n of names) st.push((await post(`/classes/${cid}/join`, { nickname: n })).body);
  const msgs = names.map((n) => `Secret from ${n}`);
  for (let i = 0; i < submitCount; i++) {
    const r = await put(`/classes/${cid}/me/image`, await stegoPNG(msgs[i], i + 3), { 'X-Student-Token': st[i].token });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  const S = st.map((s) => ({ 'X-Student-Token': s.token }));
  return { cid, T, st, S, msgs };
}

test('round 1: shuffle, submissions close, assignment is a derangement and idempotent', async () => {
  const { cid, T, st, S } = await setupClass(['Ana', 'Ben', 'Cy', 'Ana'], 3);
  assert.equal(st[3].nickname, 'Ana 2');
  // non-PNG and PNG without a message are rejected
  assert.equal((await put(`/classes/${cid}/me/image`, 'hello', S[3])).status, 415);
  const blank = await encodePNG({ width: 64, height: 64, channels: 3, data: new Uint8Array(64 * 64 * 3) });
  assert.equal((await put(`/classes/${cid}/me/image`, blank, S[3])).status, 422);

  assert.equal((await get(`/classes/${cid}/teacher`)).status, 403);
  let tv = (await get(`/classes/${cid}/teacher`, T)).body;
  assert.deepEqual(tv.counts, { joined: 4, submitted: 3 });
  assert.equal(tv.round, null);

  const s1 = (await post(`/classes/${cid}/shuffle`, {}, T)).body;
  const s2 = (await post(`/classes/${cid}/shuffle`, {}, T)).body;
  assert.deepEqual(s1.round.assignments, s2.round.assignments);
  assert.equal(s1.round.n, 1);
  assert.equal(s1.round.participants, 3);
  for (const a of s1.round.assignments) assert.notEqual(a.receiver, a.giver);
  assert.deepEqual(s1.round.assignments.map((a) => a.giver).sort(), ['Ana', 'Ben', 'Cy']);
  assert.equal(s1.round.answerReleased, false);
  assert.equal(s1.round.samplingOpen, false);

  assert.equal((await put(`/classes/${cid}/me/image`, await stegoPNG('late', 9), S[3])).status, 409);
  const late = (await get(`/classes/${cid}/me`, S[3])).body;
  assert.equal(late.shuffled, true);
  assert.equal(late.round.assignment, null);
});

test('phases: answer and sampling are locked until the teacher opens them; viewed counts once', async () => {
  const { cid, T, S, msgs } = await setupClass(['Ana', 'Ben', 'Cy'], 3);
  await post(`/classes/${cid}/shuffle`, {}, T);
  const me = (await get(`/classes/${cid}/me`, S[0])).body;
  assert.ok(me.round.assignment.imageId);
  assert.ok(msgs.map((m) => 8 + 8 * m.length).includes(me.round.assignment.msgTiles));
  assert.equal(JSON.stringify(me).includes('Secret'), false); // no plaintext anywhere in the response

  // locked
  assert.equal((await get(`/classes/${cid}/rounds/1/answer`, S[0])).status, 403);
  assert.equal((await post(`/classes/${cid}/rounds/1/viewed`, {}, S[0])).status, 403);
  const sample = { tile: 8, guess: 1, k: 16, odd: 10, even: 6 };
  assert.equal((await post(`/classes/${cid}/rounds/1/samples`, sample, S[0])).status, 403);
  // students cannot release
  assert.equal((await post(`/classes/${cid}/rounds/1/release`, {}, S[0])).status, 403);

  // ① Release Answer
  let tv = (await post(`/classes/${cid}/rounds/1/release`, {}, T)).body;
  assert.equal(tv.round.answerReleased, true);
  assert.equal(tv.round.viewed, 0);
  const ans = (await get(`/classes/${cid}/rounds/1/answer`, S[0])).body;
  assert.equal(ans.cleanImageId, me.round.assignment.imageId); // round 1: the received photo is the clean original
  const png = (await get(`/classes/${cid}/images/${ans.cleanImageId}`, S[0])).body;
  const text = decode(await decodePNG(new Uint8Array(png))).text;
  assert.ok(msgs.includes(text));
  // sampling still closed
  assert.equal((await post(`/classes/${cid}/rounds/1/samples`, sample, S[0])).status, 403);
  // viewed: counted once even when repeated
  await post(`/classes/${cid}/rounds/1/viewed`, {}, S[0]);
  await post(`/classes/${cid}/rounds/1/viewed`, {}, S[0]);
  tv = (await get(`/classes/${cid}/teacher`, T)).body;
  assert.equal(tv.round.viewed, 1);
  assert.deepEqual(tv.round.notViewed.sort(), ['Ben', 'Cy']);

  // ② Start Sampling
  await post(`/classes/${cid}/rounds/1/sampling`, {}, T);
  assert.equal((await post(`/classes/${cid}/rounds/1/samples`, { ...sample, odd: 3 }, S[1])).status, 400); // odd+even≠k
  assert.equal((await post(`/classes/${cid}/rounds/1/samples`, { ...sample, tile: 9999 }, S[1])).status, 400); // outside message
  const r = await post(`/classes/${cid}/rounds/1/samples`, sample, S[1]);
  assert.equal(r.status, 200);
  assert.equal(r.body.round.tries.length, 1);
  await post(`/classes/${cid}/rounds/1/samples`, sample, S[1]);
  tv = (await get(`/classes/${cid}/teacher`, T)).body;
  assert.equal(tv.round.tried, 1);
  assert.equal(tv.round.judgments, 2);
});

test('③ New Image + Pixel Errors: new giver, noisy fixed copy, answer re-locked, history kept', async () => {
  const names = ['Ana', 'Ben', 'Cy', 'Dee'];
  const { cid, T, S } = await setupClass(names, 4);
  await post(`/classes/${cid}/shuffle`, {}, T);
  await post(`/classes/${cid}/rounds/1/release`, {}, T);
  await post(`/classes/${cid}/rounds/1/viewed`, {}, S[0]);
  const r1 = (await get(`/classes/${cid}/teacher`, T)).body.round;

  // with only 2 participants a new round is impossible (checked in its own class below)
  assert.equal((await post(`/classes/${cid}/rounds`, { fromRound: 1, errorRate: 0.33 }, T)).status, 400);

  // double click: two concurrent requests create only one round
  const [a, b] = await Promise.all([
    post(`/classes/${cid}/rounds`, { fromRound: 1, errorRate: 0.2 }, T),
    post(`/classes/${cid}/rounds`, { fromRound: 1, errorRate: 0.2 }, T),
  ]);
  assert.equal(a.status, 200); assert.equal(b.status, 200);
  const tv = (await get(`/classes/${cid}/teacher`, T)).body;
  assert.equal(tv.round.n, 2);
  assert.equal(tv.history.length, 1);
  assert.equal(tv.history[0].viewed, 1); // previous round record kept
  assert.equal(tv.round.viewed, 0);       // new round progress reset
  assert.equal(tv.round.tried, 0);
  assert.equal(tv.round.answerReleased, false);
  assert.equal(tv.round.samplingOpen, true);
  assert.ok(Math.abs(tv.round.measuredErrorRate - 0.2) < 0.02);

  const prevGiver = Object.fromEntries(r1.assignments.map((x) => [x.receiver, x.giver]));
  for (const x of tv.round.assignments) {
    assert.notEqual(x.giver, x.receiver);
    assert.notEqual(x.giver, prevGiver[x.receiver]);
    assert.notEqual(x.imageId, x.cleanId);
  }
  assert.deepEqual(tv.round.assignments.map((x) => x.giver).sort(), names);

  // the noisy copy differs from the clean original only in blue LSBs, at about the chosen rate
  const me = (await get(`/classes/${cid}/me`, S[0])).body;
  assert.equal(me.round.n, 2);
  assert.equal(me.round.viewed, false);
  const mine = tv.round.assignments.find((x) => x.receiver === 'Ana');
  const noisy = await decodePNG(new Uint8Array((await get(`/classes/${cid}/images/${me.round.assignment.imageId}`, S[0])).body));
  const clean = await decodePNG(new Uint8Array((await get(`/classes/${cid}/images/${mine.cleanId}`, T)).body));
  let flips = 0;
  for (let i = 0; i < clean.data.length; i++) {
    const d = clean.data[i] ^ noisy.data[i];
    if (i % 3 === 2) { assert.ok(d === 0 || d === 1); flips += d; } else assert.equal(d, 0);
  }
  assert.ok(Math.abs(flips / (clean.width * clean.height) - 0.2) < 0.03);
  // the copy is fixed within the round
  const again = new Uint8Array((await get(`/classes/${cid}/images/${me.round.assignment.imageId}`, S[0])).body);
  assert.deepEqual(new Uint8Array(await encodePNG(noisy)).length > 0, true);
  assert.deepEqual((await decodePNG(again)).data, noisy.data);

  // clean original and answer stay locked until Release Answer for round 2
  assert.equal((await get(`/classes/${cid}/images/${mine.cleanId}`, S[0])).status, 403);
  assert.equal((await get(`/classes/${cid}/rounds/2/answer`, S[0])).status, 403);
  // sampling is open right away; old round no longer accepts samples
  assert.equal((await post(`/classes/${cid}/rounds/2/samples`, { tile: 8, guess: 0, k: 8, odd: 2, even: 6 }, S[0])).status, 200);
  assert.equal((await post(`/classes/${cid}/rounds/1/samples`, { tile: 8, guess: 0, k: 8, odd: 2, even: 6 }, S[0])).status, 409);

  await post(`/classes/${cid}/rounds/2/release`, {}, T);
  const ans = (await get(`/classes/${cid}/rounds/2/answer`, S[0])).body;
  assert.equal(ans.cleanImageId, mine.cleanId);
  const cleanForStudent = await decodePNG(new Uint8Array((await get(`/classes/${cid}/images/${ans.cleanImageId}`, S[0])).body));
  assert.ok(decode(cleanForStudent).text.startsWith('Secret from '));
  assert.notEqual(readTile(cleanForStudent, 8).bit, null);

  // state survives a server restart
  await new Promise((r) => setTimeout(r, 400));
  await stopServer();
  await startServer();
  const after = (await get(`/classes/${cid}/teacher`, T)).body;
  assert.equal(after.round.n, 2);
  assert.equal(after.round.answerReleased, true);
  assert.equal(after.round.judgments, 1);
});

test('New Image needs at least 3 participants', async () => {
  const { cid, T } = await setupClass(['Ana', 'Ben'], 2);
  await post(`/classes/${cid}/shuffle`, {}, T);
  const tv = (await get(`/classes/${cid}/teacher`, T)).body;
  assert.equal(tv.canNewRound, false);
  assert.equal((await post(`/classes/${cid}/rounds`, { fromRound: 1, errorRate: 0.1 }, T)).status, 409);
});

test('unknown class and CORS preflight', async () => {
  assert.equal((await get('/classes/zzzzzzzz')).status, 404);
  const r = await fetch(`${BASE}/classes`, { method: 'OPTIONS' });
  assert.equal(r.status, 204);
  assert.match(r.headers.get('access-control-allow-headers'), /X-Student-Token/);
});
