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

// ───────────────────────────── views ─────────────────────────────
function teacherView(cls) {
  const list = cls.order.map((sid) => cls.students[sid]);
  const nick = (sid) => cls.students[sid]?.nickname;
  const a = cls.assignment;
  return {
    classId: cls.id,
    createdAt: cls.createdAt,
    version: cls.version,
    counts: { joined: list.length, submitted: list.filter((s) => s.image).length },
    shuffled: a ? { at: a.at, count: Object.keys(a.receives).length } : null,
    students: list.map((s) => ({
      id: s.id,
      nickname: s.nickname,
      joinedAt: s.joinedAt,
      submitted: !!s.image,
      submittedAt: s.image?.at || null,
      imageId: s.image?.id || null,
      receivesFrom: a?.receives[s.id] ? nick(a.receives[s.id]) : null,
      inShuffle: a ? !!a.receives[s.id] : null,
    })),
  };
}

function studentView(cls, s) {
  const a = cls.assignment;
  const giverId = a?.receives[s.id];
  return {
    classId: cls.id,
    version: cls.version,
    studentId: s.id,
    nickname: s.nickname,
    submission: s.image ? { imageId: s.image.id, bytes: s.image.bytes, sha256: s.image.sha256, at: s.image.at } : null,
    shuffled: !!a,
    assignment: giverId ? { imageId: cls.students[giverId].image.id } : null,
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
    const cls = { id, teacherKeyHash: hash(teacherKey), createdAt: Date.now(), updatedAt: Date.now(), version: 0, students: {}, order: [], assignment: null };
    classes.set(id, cls);
    saveClass(cls);
    return send(res, 201, { classId: id, teacherKey });
  }

  const cls = await requireClass(parts[1]);
  const rest = parts.slice(2).join('/');

  // GET /api/classes/:id → public info (student landing page check)
  if (rest === '' && m === 'GET') {
    return send(res, 200, { classId: cls.id, createdAt: cls.createdAt, shuffled: !!cls.assignment });
  }

  // GET /api/classes/:id/teacher → live progress
  if (rest === 'teacher' && m === 'GET') {
    requireTeacher(cls, req);
    return send(res, 200, teacherView(cls));
  }

  // POST /api/classes/:id/shuffle → random distribution (idempotent)
  if (rest === 'shuffle' && m === 'POST') {
    requireTeacher(cls, req);
    if (!cls.assignment) {
      const submitted = randomShuffle(cls.order.filter((sid) => cls.students[sid].image));
      if (submitted.length < 2) throw new HttpError(409, 'At least two students must submit a photo first.');
      // Random single cycle: everyone gets someone else's photo, every photo is used exactly once.
      const receives = {};
      submitted.forEach((sid, i) => { receives[sid] = submitted[(i + 1) % submitted.length]; });
      cls.assignment = { at: Date.now(), receives };
      saveClass(cls);
    }
    return send(res, 200, teacherView(cls));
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
    if (cls.assignment) throw new HttpError(409, 'Photos were already shuffled and sent, so submissions are closed.');
    const buf = await readBody(req, MAX_IMAGE_BYTES);
    if (!isPNG(buf)) throw new HttpError(415, 'Upload must be a PNG file.');
    const imageId = randomId(16);
    await fsp.mkdir(classDir(cls.id), { recursive: true });
    await fsp.writeFile(imagePath(cls.id, imageId), buf);
    if (cls.assignment) { // teacher shuffled while this upload was in flight
      await fsp.rm(imagePath(cls.id, imageId), { force: true });
      throw new HttpError(409, 'Photos were already shuffled and sent, so submissions are closed.');
    }
    const old = s.image;
    s.image = { id: imageId, bytes: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex'), at: Date.now() };
    saveClass(cls);
    if (old) fsp.rm(imagePath(cls.id, old.id), { force: true }).catch(() => {});
    return send(res, 200, studentView(cls, s));
  }

  // GET /api/classes/:id/images/:imageId → PNG bytes (teacher, owner, or assigned receiver)
  if (parts[2] === 'images' && parts.length === 4 && m === 'GET') {
    const imageId = parts[3];
    const owner = Object.values(cls.students).find((s) => s.image?.id === imageId);
    if (!owner) throw new HttpError(404, 'Image not found.');
    let allowed = false;
    if (req.headers['x-teacher-key']) { requireTeacher(cls, req); allowed = true; }
    else {
      const s = findStudent(cls, req);
      allowed = !!s && (s.id === owner.id || cls.assignment?.receives[s.id] === owner.id);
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
