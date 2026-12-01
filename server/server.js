// ECE 515 · Hidden Message Exchange — lightweight shared backend.
//
// Zero dependencies (Node ≥ 18).  Keeps class state in memory, persists it to
// DATA_DIR as JSON + PNG files, and (optionally) serves the static front end.
//
//   PORT          default 8787
//   DATA_DIR      default ./data
//   STATIC_DIR    default ./docs   (set to "" to disable static serving)
//   ALLOW_ORIGIN  default *        (e.g. https://you.github.io to lock CORS)
//   CLASS_TTL_HOURS default 72     (classes older than this are deleted)

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
// The server reuses the front end's PNG codec and hiding rule (plain ES modules).
import { decodePNG, encodePNG } from '../docs/js/png.js';
import { readTile, bitsToByte, capacityChars, LENGTH_BITS, BITS_PER_CHAR } from '../docs/js/stego.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '::';
const DATA_DIR = path.resolve(ROOT, process.env.DATA_DIR || 'data');
const STATIC_DIR = process.env.STATIC_DIR === '' ? null : path.resolve(ROOT, process.env.STATIC_DIR || 'docs');
const ALLOW_ORIGIN = process.env.ALLOW_ORIGIN || '*';
const CLASS_TTL_MS = Number(process.env.CLASS_TTL_HOURS || 72) * 3600e3;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_JSON_BYTES = 8 * 1024;
const MAX_STUDENTS = 300;
const MAX_NICK = 24;

const ID_ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz';
function randomId(len) {
  const bytes = crypto.randomBytes(len);
  let s = '';
  for (let i = 0; i < len; i++) s += ID_ALPHABET[bytes[i] % ID_ALPHABET.length];
  return s;
}
const secret = () => crypto.randomBytes(24).toString('base64url');
const hash = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// ───────────────────────────── storage ─────────────────────────────
const classes = new Map(); // id → class object
const writeTimers = new Map();

const classDir = (id) => path.join(DATA_DIR, id);
const imagePath = (cid, imageId) => path.join(classDir(cid), `${imageId}.png`);

async function loadClass(id) {
  if (!/^[a-z0-9]{6,16}$/.test(id)) return null;
  if (classes.has(id)) return classes.get(id);
  try {
    const cls = JSON.parse(await fsp.readFile(path.join(classDir(id), 'state.json'), 'utf8'));
    if (classes.has(id)) return classes.get(id); // loaded concurrently
    if (!cls.rounds) { // state saved by the first version (single assignment, no rounds)
      cls.rounds = [];
      if (cls.assignment) {
        const assign = {};
        for (const [r, g] of Object.entries(cls.assignment.receives)) {
          const img = cls.students[g].image;
          assign[r] = { giver: g, imageId: img.id, cleanId: img.id, msgTiles: img.msgTiles ?? null };
        }
        cls.rounds.push({ n: 1, createdAt: cls.assignment.at, errorRate: 0, samplingOpen: false, answerReleased: false, assign, viewed: {}, tried: {} });
      }
      delete cls.assignment;
    }
    classes.set(id, cls);
    return cls;
  } catch { return null; }
}

function saveClass(cls) {
  cls.version++;
  cls.updatedAt = Date.now();
  clearTimeout(writeTimers.get(cls.id));
  writeTimers.set(cls.id, setTimeout(() => flushClass(cls).catch((e) => console.error('save failed', e)), 150));
}

async function flushClass(cls) {
  writeTimers.delete(cls.id);
  await fsp.mkdir(classDir(cls.id), { recursive: true });
  const file = path.join(classDir(cls.id), 'state.json');
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(cls));
  await fsp.rename(tmp, file);
}

async function cleanup() {
  try {
    const now = Date.now();
    for (const name of await fsp.readdir(DATA_DIR)) {
      const dir = classDir(name);
      let created = 0;
      try { created = JSON.parse(await fsp.readFile(path.join(dir, 'state.json'), 'utf8')).createdAt; } catch { continue; }
      if (now - created > CLASS_TTL_MS) {
        classes.delete(name);
        await fsp.rm(dir, { recursive: true, force: true });
        console.log(`expired class ${name}`);
      }
    }
  } catch { /* data dir may not exist yet */ }
}

// ───────────────────────────── helpers ─────────────────────────────
function send(res, status, body, headers = {}) {
  const isBuf = Buffer.isBuffer(body);
  const payload = isBuf ? body : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': isBuf ? 'application/octet-stream' : 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const len = Number(req.headers['content-length'] || 0);
    if (len > limit) { reject(new HttpError(413, 'Upload is too large.')); req.resume(); return; }
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, 'Upload is too large.')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJSON(req) {
  const buf = await readBody(req, MAX_JSON_BYTES);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch { throw new HttpError(400, 'Bad JSON.'); }
}

async function requireClass(cid) {
  const cls = await loadClass(cid);
  if (!cls) throw new HttpError(404, 'This class link is not valid (or the class has expired).');
  return cls;
}

function requireTeacher(cls, req) {
  if (!safeEqualHex(hash(req.headers['x-teacher-key'] || ''), cls.teacherKeyHash)) {
    throw new HttpError(403, 'Teacher key is missing or wrong.');
  }
}

function findStudent(cls, req) {
  const token = req.headers['x-student-token'];
  if (!token) return null;
  const h = hash(token);
  return Object.values(cls.students).find((s) => safeEqualHex(h, s.tokenHash)) || null;
}

function requireStudent(cls, req) {
  const s = findStudent(cls, req);
  if (!s) throw new HttpError(401, 'Unknown student session. Please join again.');
  return s;
}

function cleanNickname(raw) {
  const n = String(raw || '').normalize('NFKC').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim();
  return [...n].slice(0, MAX_NICK).join('');
}

function uniqueNickname(cls, nick) {
  const taken = new Set(Object.values(cls.students).map((s) => s.nickname.toLowerCase()));
  if (!taken.has(nick.toLowerCase())) return nick;
  for (let i = 2; ; i++) if (!taken.has(`${nick} ${i}`.toLowerCase())) return `${nick} ${i}`;
}

function isPNG(buf) {
  return buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
}

function randomShuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ───────────────────────────── rounds ─────────────────────────────
// A round = one distribution of photos.  Round 1 is created by Shuffle & Send.
// Each round has its own teacher-controlled phase flags and progress:
//   answerReleased  → students may load the clean original and see the message
//   samplingOpen    → students may submit sampling judgments
//   viewed[sid]     → the student saw the full answer (first time only)
//   tried[sid]      → the student's sampling attempts this round
const ERROR_RATES = [0.01, 0.02, 0.05, 0.1, 0.15, 0.2, 0.3, 0.4, 0.5];
const MAX_TRIES = 200;
const preparing = new Map(); // classId → Promise of a round being generated

const currentRound = (cls) => cls.rounds[cls.rounds.length - 1] || null;
const roundByNumber = (cls, n) => cls.rounds.find((r) => r.n === Number(n)) || null;
const participantsOf = (cls, r) => cls.order.filter((sid) => r.assign[sid]);

/** Number of tiles the message occupies (length field + 8 per char), read from the clean PNG's header. */
function messageTiles(img) {
  const bits = [];
  for (let t = 0; t < LENGTH_BITS; t++) bits.push(readTile(img, t).bit);
  if (bits.includes(null)) return null;
  const len = bitsToByte(bits);
  if (len < 1 || len > capacityChars(img.width, img.height)) return null;
  return LENGTH_BITS + len * BITS_PER_CHAR;
}

/** Flip the blue LSB of every pixel independently with probability `rate`. Returns a new PNG file id. */
async function makeNoisyCopy(cid, cleanId, rate) {
  const img = await decodePNG(new Uint8Array(await fsp.readFile(imagePath(cid, cleanId))));
  const ch = img.channels, n = img.width * img.height;
  const rnd = new Uint32Array(crypto.randomBytes(n * 4).buffer);
  const threshold = Math.round(rate * 2 ** 32);
  let flipped = 0;
  for (let i = 0; i < n; i++) if (rnd[i] < threshold) { img.data[i * ch + 2] ^= 1; flipped++; }
  const png = await encodePNG(img);
  const id = randomId(16);
  await fsp.writeFile(imagePath(cid, id), png);
  return { id, flipped, pixels: n };
}

/** Random assignment where nobody gets their own photo nor the photo they had last round. */
function constrainedAssignment(sids, prev) {
  for (let attempt = 0; attempt < 50000; attempt++) {
    const perm = randomShuffle(sids);
    if (sids.every((r, i) => perm[i] !== r && prev[r] !== perm[i])) return Object.fromEntries(sids.map((r, i) => [r, perm[i]]));
  }
  return null;
}

async function createNoisyRound(cls, errorRate) {
  const prevRound = currentRound(cls);
  const sids = participantsOf(cls, prevRound);
  const prev = Object.fromEntries(sids.map((r) => [r, prevRound.assign[r].giver]));
  const map = constrainedAssignment(sids, prev);
  if (!map) throw new HttpError(409, 'Could not find a new assignment. At least 3 participants are needed.');
  const assign = {};
  let flipped = 0, pixels = 0;
  for (const r of sids) {
    const giver = cls.students[map[r]];
    const copy = await makeNoisyCopy(cls.id, giver.image.id, errorRate);
    flipped += copy.flipped; pixels += copy.pixels;
    assign[r] = { giver: giver.id, imageId: copy.id, cleanId: giver.image.id, msgTiles: giver.image.msgTiles ?? null };
  }
  const round = {
    n: prevRound.n + 1, createdAt: Date.now(), errorRate, measuredErrorRate: pixels ? flipped / pixels : 0,
    samplingOpen: true, answerReleased: false, assign, viewed: {}, tried: {},
  };
  cls.rounds.push(round);
  saveClass(cls);
  return round;
}

function roundSummary(cls, r) {
  const sids = participantsOf(cls, r);
  const nick = (sid) => cls.students[sid]?.nickname;
  const viewed = sids.filter((s) => r.viewed[s]);
  const tried = sids.filter((s) => r.tried[s]?.length);
  return {
    n: r.n, createdAt: r.createdAt, errorRate: r.errorRate, measuredErrorRate: r.measuredErrorRate ?? 0,
    samplingOpen: r.samplingOpen, answerReleased: r.answerReleased,
    participants: sids.length,
    viewed: viewed.length, tried: tried.length,
    judgments: sids.reduce((n, s) => n + (r.tried[s]?.length || 0), 0),
    notViewed: sids.filter((s) => !r.viewed[s]).map(nick),
    notTried: sids.filter((s) => !r.tried[s]?.length).map(nick),
  };
}

// ───────────────────────────── views ─────────────────────────────
function teacherView(cls) {
  const list = cls.order.map((sid) => cls.students[sid]);
  const nick = (sid) => cls.students[sid]?.nickname;
  const cur = currentRound(cls);
  const first = cls.rounds[0];
  return {
    classId: cls.id,
    createdAt: cls.createdAt,
    version: cls.version,
    counts: { joined: list.length, submitted: list.filter((s) => s.image).length },
    shuffled: first ? { at: first.createdAt, count: participantsOf(cls, first).length } : null,
    round: cur ? {
      ...roundSummary(cls, cur),
      assignments: participantsOf(cls, cur).map((sid) => {
        const a = cur.assign[sid];
        return { receiver: nick(sid), giver: nick(a.giver), imageId: a.imageId, cleanId: a.cleanId, msgTiles: a.msgTiles };
      }),
    } : null,
    history: cls.rounds.slice(0, -1).map((r) => roundSummary(cls, r)),
    canNewRound: !!cur && participantsOf(cls, cur).length >= 3,
    preparingRound: preparing.has(cls.id),
    errorRates: ERROR_RATES,
    students: list.map((s) => ({
      id: s.id,
      nickname: s.nickname,
      joinedAt: s.joinedAt,
      submitted: !!s.image,
      submittedAt: s.image?.at || null,
      imageId: s.image?.id || null,
      msgTiles: s.image?.msgTiles ?? null,
      inShuffle: cur ? !!cur.assign[s.id] : null,
    })),
  };
}

function studentView(cls, s) {
  const cur = currentRound(cls);
  const a = cur?.assign[s.id];
  return {
    classId: cls.id,
    version: cls.version,
    studentId: s.id,
    nickname: s.nickname,
    submission: s.image ? { imageId: s.image.id, bytes: s.image.bytes, sha256: s.image.sha256, at: s.image.at } : null,
    shuffled: cls.rounds.length > 0,
    // Never contains the message text: only phase flags, the image id to download, and the student's own records.
    round: cur ? {
      n: cur.n,
      errorRate: cur.errorRate,
      samplingOpen: cur.samplingOpen,
      answerReleased: cur.answerReleased,
      assignment: a ? { imageId: a.imageId, msgTiles: a.msgTiles } : null,
      viewed: !!cur.viewed[s.id],
      tries: cur.tried[s.id] || [],
    } : null,
  };
}

// ───────────────────────────── routes ─────────────────────────────
const createLimiter = new Map(); // ip → [timestamps]
function rateLimitCreate(req) {
  const ip = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress || '?';
  const now = Date.now();
  const recent = (createLimiter.get(ip) || []).filter((t) => now - t < 3600e3);
  if (recent.length >= 30) throw new HttpError(429, 'Too many classes created from this address. Try again later.');
  recent.push(now);
  createLimiter.set(ip, recent);
}

const isInt = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

async function api(req, res, parts) {
  const m = req.method;

  if (parts[0] === 'health' && m === 'GET') return send(res, 200, { ok: true, time: Date.now() });

  if (parts[0] !== 'classes') throw new HttpError(404, 'Not found.');

  // POST /api/classes → start a class
  if (parts.length === 1 && m === 'POST') {
    rateLimitCreate(req);
    let id;
    do { id = randomId(8); } while (await loadClass(id));
    const teacherKey = secret();
    const cls = { id, teacherKeyHash: hash(teacherKey), createdAt: Date.now(), updatedAt: Date.now(), version: 0, students: {}, order: [], rounds: [] };
    classes.set(id, cls);
    saveClass(cls);
    return send(res, 201, { classId: id, teacherKey });
  }

  const cls = await requireClass(parts[1]);
  const rest = parts.slice(2).join('/');

  // GET /api/classes/:id → public info (student landing page check)
  if (rest === '' && m === 'GET') {
    return send(res, 200, { classId: cls.id, createdAt: cls.createdAt, shuffled: cls.rounds.length > 0 });
  }

  // GET /api/classes/:id/teacher → live progress
  if (rest === 'teacher' && m === 'GET') {
    requireTeacher(cls, req);
    return send(res, 200, teacherView(cls));
  }

  // POST /api/classes/:id/shuffle → round 1 (idempotent)
  if (rest === 'shuffle' && m === 'POST') {
    requireTeacher(cls, req);
    if (!cls.rounds.length) {
      const submitted = randomShuffle(cls.order.filter((sid) => cls.students[sid].image));
      if (submitted.length < 2) throw new HttpError(409, 'At least two students must submit a photo first.');
      // Random single cycle: everyone gets someone else's photo, every photo is used exactly once.
      const assign = {};
      submitted.forEach((sid, i) => {
        const giver = cls.students[submitted[(i + 1) % submitted.length]];
        assign[sid] = { giver: giver.id, imageId: giver.image.id, cleanId: giver.image.id, msgTiles: giver.image.msgTiles ?? null };
      });
      cls.rounds.push({ n: 1, createdAt: Date.now(), errorRate: 0, samplingOpen: false, answerReleased: false, assign, viewed: {}, tried: {} });
      saveClass(cls);
    }
    return send(res, 200, teacherView(cls));
  }

  // POST /api/classes/:id/rounds → { fromRound, errorRate }: New Image + Pixel Errors (idempotent per fromRound)
  if (rest === 'rounds' && m === 'POST') {
    requireTeacher(cls, req);
    const body = await readJSON(req);
    const cur = currentRound(cls);
    if (!cur) throw new HttpError(409, 'Shuffle & Send first.');
    if (Number(body.fromRound) !== cur.n) return send(res, 200, teacherView(cls)); // already advanced (double click / refresh)
    const rate = Number(body.errorRate);
    if (!ERROR_RATES.includes(rate)) throw new HttpError(400, 'Pick one of the listed error rates.');
    if (participantsOf(cls, cur).length < 3) throw new HttpError(409, 'A new image round needs at least 3 participants.');
    if (!preparing.has(cls.id)) {
      const job = createNoisyRound(cls, rate).finally(() => { preparing.delete(cls.id); });
      preparing.set(cls.id, job);
    }
    await preparing.get(cls.id);
    return send(res, 200, teacherView(cls));
  }

  // POST /api/classes/:id/rounds/:n/release | /sampling → teacher phase controls (idempotent)
  if (parts[2] === 'rounds' && parts.length === 5 && m === 'POST' && (parts[4] === 'release' || parts[4] === 'sampling')) {
    requireTeacher(cls, req);
    const r = roundByNumber(cls, parts[3]);
    if (!r) throw new HttpError(404, 'No such round.');
    if (parts[4] === 'release' && !r.answerReleased) { r.answerReleased = true; r.releasedAt = Date.now(); saveClass(cls); }
    if (parts[4] === 'sampling' && !r.samplingOpen) { r.samplingOpen = true; r.samplingAt = Date.now(); saveClass(cls); }
    return send(res, 200, teacherView(cls));
  }

  // GET /api/classes/:id/rounds/:n/answer → where to read the answer (only after the teacher released it)
  if (parts[2] === 'rounds' && parts[4] === 'answer' && parts.length === 5 && m === 'GET') {
    const s = requireStudent(cls, req);
    const r = roundByNumber(cls, parts[3]);
    const a = r?.assign[s.id];
    if (!a) throw new HttpError(404, 'You are not part of this round.');
    if (!r.answerReleased) throw new HttpError(403, 'Waiting for instructor: the answer has not been released yet.');
    return send(res, 200, { round: r.n, cleanImageId: a.cleanId, msgTiles: a.msgTiles });
  }

  // POST /api/classes/:id/rounds/:n/viewed → student saw the full answer (counted once)
  if (parts[2] === 'rounds' && parts[4] === 'viewed' && parts.length === 5 && m === 'POST') {
    const s = requireStudent(cls, req);
    const r = roundByNumber(cls, parts[3]);
    if (!r?.assign[s.id]) throw new HttpError(404, 'You are not part of this round.');
    if (!r.answerReleased) throw new HttpError(403, 'Waiting for instructor: the answer has not been released yet.');
    if (!r.viewed[s.id]) { r.viewed[s.id] = Date.now(); saveClass(cls); }
    return send(res, 200, studentView(cls, s));
  }

  // POST /api/classes/:id/rounds/:n/samples → { tile, guess, k, odd, even }: one sampling attempt
  if (parts[2] === 'rounds' && parts[4] === 'samples' && parts.length === 5 && m === 'POST') {
    const s = requireStudent(cls, req);
    const r = roundByNumber(cls, parts[3]);
    const a = r?.assign[s.id];
    if (!a) throw new HttpError(404, 'You are not part of this round.');
    if (r !== currentRound(cls)) throw new HttpError(409, 'This round is over. Your page will switch to the new round.');
    if (!r.samplingOpen) throw new HttpError(403, 'Waiting for instructor: sampling has not started yet.');
    const b = await readJSON(req);
    const maxTile = (a.msgTiles ?? 256 * 256) - 1;
    if (!isInt(b.tile, 0, maxTile) || !isInt(b.guess, 0, 1) || !isInt(b.k, 1, 256) || !isInt(b.odd, 0, 256) || !isInt(b.even, 0, 256) || b.odd + b.even !== b.k) {
      throw new HttpError(400, 'Invalid sampling result.');
    }
    const list = (r.tried[s.id] ||= []);
    if (list.length >= MAX_TRIES) throw new HttpError(429, 'That is plenty of samples for this round!');
    list.push({ tile: b.tile, guess: b.guess, k: b.k, odd: b.odd, even: b.even, at: Date.now() });
    saveClass(cls);
    return send(res, 200, studentView(cls, s));
  }

  // POST /api/classes/:id/join → { nickname }
  if (rest === 'join' && m === 'POST') {
    const body = await readJSON(req);
    const nick = cleanNickname(body.nickname);
    if (!nick) throw new HttpError(400, 'Please enter a nickname.');
    if (cls.order.length >= MAX_STUDENTS) throw new HttpError(409, 'This class is full.');
    const token = secret();
    const s = { id: randomId(10), nickname: uniqueNickname(cls, nick), tokenHash: hash(token), joinedAt: Date.now(), image: null };
    cls.students[s.id] = s;
    cls.order.push(s.id);
    saveClass(cls);
    return send(res, 201, { token, ...studentView(cls, s) });
  }

  // GET /api/classes/:id/me → my status
  if (rest === 'me' && m === 'GET') {
    const s = requireStudent(cls, req);
    return send(res, 200, studentView(cls, s));
  }

  // PUT /api/classes/:id/me/image → upload the stego PNG (raw body)
  if (rest === 'me/image' && m === 'PUT') {
    const s = requireStudent(cls, req);
    const closed = () => new HttpError(409, 'Photos were already shuffled and sent, so submissions are closed.');
    if (cls.rounds.length) throw closed();
    const buf = await readBody(req, MAX_IMAGE_BYTES);
    if (!isPNG(buf)) throw new HttpError(415, 'Upload must be a PNG file.');
    let msgTiles;
    try { msgTiles = messageTiles(await decodePNG(new Uint8Array(buf))); } catch { throw new HttpError(415, 'This PNG could not be read.'); }
    if (!msgTiles) throw new HttpError(422, 'This PNG does not contain a valid hidden message.');
    const imageId = randomId(16);
    await fsp.mkdir(classDir(cls.id), { recursive: true });
    await fsp.writeFile(imagePath(cls.id, imageId), buf);
    if (cls.rounds.length) { // teacher shuffled while this upload was in flight
      await fsp.rm(imagePath(cls.id, imageId), { force: true });
      throw closed();
    }
    const old = s.image;
    s.image = { id: imageId, bytes: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex'), at: Date.now(), msgTiles };
    saveClass(cls);
    if (old) fsp.rm(imagePath(cls.id, old.id), { force: true }).catch(() => {});
    return send(res, 200, studentView(cls, s));
  }

  // GET /api/classes/:id/images/:imageId → PNG bytes
  //   teacher: any image · owner: their own submission · receiver: the copy they were sent in any round,
  //   plus the clean original of a round only after that round's answer was released.
  if (parts[2] === 'images' && parts.length === 4 && m === 'GET') {
    const imageId = parts[3];
    const isSubmission = Object.values(cls.students).some((s) => s.image?.id === imageId);
    const isCopy = cls.rounds.some((r) => Object.values(r.assign).some((a) => a.imageId === imageId));
    if (!isSubmission && !isCopy) throw new HttpError(404, 'Image not found.');
    let allowed = false;
    if (req.headers['x-teacher-key']) { requireTeacher(cls, req); allowed = true; }
    else {
      const s = findStudent(cls, req);
      allowed = !!s && (s.image?.id === imageId
        || cls.rounds.some((r) => r.assign[s.id]?.imageId === imageId)
        || cls.rounds.some((r) => r.answerReleased && r.assign[s.id]?.cleanId === imageId));
    }
    if (!allowed) throw new HttpError(403, 'You do not have access to this image.');
    const buf = await fsp.readFile(imagePath(cls.id, imageId));
    return send(res, 200, buf, { 'Content-Type': 'image/png', 'Cache-Control': 'private, max-age=86400, immutable' });
  }

  throw new HttpError(404, 'Not found.');
}


// ───────────────────────────── static files ─────────────────────────────
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8' };

async function serveStatic(req, res, pathname) {
  if (!STATIC_DIR || (req.method !== 'GET' && req.method !== 'HEAD')) return send(res, 404, { error: 'Not found.' });
  let rel = decodeURIComponent(pathname);
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.resolve(STATIC_DIR, '.' + rel);
  if (!file.startsWith(STATIC_DIR + path.sep)) return send(res, 403, { error: 'Forbidden.' });
  try {
    const st = await fsp.stat(file);
    if (st.isDirectory()) { res.writeHead(301, { Location: pathname + '/' }); return res.end(); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': 'no-cache' });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  } catch {
    send(res, 404, { error: 'Not found.' });
  }
}

// ───────────────────────────── server ─────────────────────────────
const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', ALLOW_ORIGIN);
  res.setHeader('Vary', 'Origin');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname.startsWith('/api/')) {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, X-Teacher-Key, X-Student-Token',
          'Access-Control-Max-Age': '86400',
        });
        return res.end();
      }
      const parts = url.pathname.slice(5).split('/').filter(Boolean);
      await api(req, res, parts);
    } else {
      await serveStatic(req, res, url.pathname);
    }
  } catch (e) {
    if (!(e instanceof HttpError)) console.error(e);
    if (!res.headersSent) send(res, e.status || 500, { error: e.status ? e.message : 'Server error.' });
    else res.end();
  }
});

await fsp.mkdir(DATA_DIR, { recursive: true });
await cleanup();
setInterval(cleanup, 3600e3).unref();

async function shutdown() {
  for (const [id, t] of writeTimers) { clearTimeout(t); await flushClass(classes.get(id)).catch(() => {}); }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.on('error', (e) => {
  if (HOST === '::' && (e.code === 'EAFNOSUPPORT' || e.code === 'EADDRNOTAVAIL')) server.listen(PORT, '0.0.0.0'); // no IPv6 on this host
  else throw e;
});
server.listen(PORT, HOST, () => {
  console.log(`Hidden Message Exchange backend on http://localhost:${PORT}`);
  console.log(`  data:   ${DATA_DIR}`);
  console.log(`  static: ${STATIC_DIR || '(disabled)'}`);
});
