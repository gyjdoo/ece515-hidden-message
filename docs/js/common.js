// Shared helpers: backend calls, storage, small DOM utilities.

const cfg = window.HME_CONFIG || {};
// Served by a local / LAN backend (npm start)? Then talk to that same server, not the configured one.
const LOCAL_HOST = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|.+\.localhost|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$/i.test(location.hostname);
export const API_BASE = LOCAL_HOST ? '' : String(cfg.apiBase || '').replace(/\/+$/, '');

export function backendProblem() {
  if (!API_BASE && /\.github\.io$/i.test(location.hostname)) {
    return 'The backend URL is not configured. Edit docs/config.js and set apiBase to your backend URL (see README).';
  }
  return null;
}

export class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/** fetch wrapper: JSON in/out, readable errors. */
export async function api(path, { method = 'GET', json, body, headers = {}, binary = false, timeout = 60000 } = {}) {
  const problem = backendProblem();
  if (problem) throw new ApiError(0, problem);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  let res;
  try {
    res = await fetch(`${API_BASE}/api${path}`, {
      method,
      headers: json !== undefined ? { 'Content-Type': 'application/json', ...headers } : headers,
      body: json !== undefined ? JSON.stringify(json) : body,
      signal: ctrl.signal,
      cache: 'no-store',
    });
  } catch (e) {
    throw new ApiError(0, e.name === 'AbortError' ? 'The class server took too long to answer.' : 'Cannot reach the class server. Check your internet connection.');
  } finally { clearTimeout(timer); }
  if (!res.ok) {
    let msg = `Server error (${res.status}).`;
    try { msg = (await res.json()).error || msg; } catch {}
    throw new ApiError(res.status, msg);
  }
  return binary ? new Uint8Array(await res.arrayBuffer()) : res.json();
}

export const store = {
  get(key) { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } },
  set(key, v) { try { localStorage.setItem(key, JSON.stringify(v)); } catch {} },
  del(key) { try { localStorage.removeItem(key); } catch {} },
};

export const $ = (sel, root = document) => root.querySelector(sel);

export function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'html') el.innerHTML = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
  return el;
}

let toastTimer;
export function toast(text) {
  let t = $('.toast');
  if (!t) { t = h('div', { class: 'toast', role: 'status' }); document.body.append(t); }
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 1800);
}

export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); toast('Copied'); return; } catch {}
  const ta = h('textarea', { style: 'position:fixed;opacity:0' });
  ta.value = text; document.body.append(ta); ta.select();
  try { document.execCommand('copy'); toast('Copied'); } catch { prompt('Copy this link:', text); }
  ta.remove();
}

/** Render a QR code (vendored qrcode-generator) as a crisp SVG. */
export function qrSVG(text) {
  const qr = window.qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount(), m = 2, size = n + m * 2;
  let d = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + m} ${r + m}h1v1h-1z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges" role="img" aria-label="QR code for the student link"><rect width="${size}" height="${size}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}

/** Poll fn every `ms`; refresh immediately when the tab becomes visible again (phone unlock). */
export function poller(fn, ms) {
  let timer = null, stopped = false, busy = false;
  const tick = async () => {
    if (stopped || busy) return;
    busy = true;
    try { await fn(); } catch (e) { console.warn(e); } finally { busy = false; }
    if (!stopped) { clearTimeout(timer); timer = setTimeout(tick, document.hidden ? ms * 3 : ms); }
  };
  const onVis = () => { if (!document.hidden) { clearTimeout(timer); tick(); } };
  document.addEventListener('visibilitychange', onVis);
  window.addEventListener('pageshow', onVis);
  window.addEventListener('online', onVis);
  tick();
  return { stop() { stopped = true; clearTimeout(timer); document.removeEventListener('visibilitychange', onVis); }, now: () => { clearTimeout(timer); tick(); } };
}

export const blobUrl = (bytes) => URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
