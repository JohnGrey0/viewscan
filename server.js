// Viewscan server — indexes DICOM folders and serves the viewer.
// No dependencies. Everything stays on this machine: it listens on 127.0.0.1
// unless HOST is set, and only ever serves files it found while indexing.
//
//   node server.js            → http://localhost:8127
//
// Settings (environment variables):
//   PORT           port to listen on (8127)
//   HOST           address to listen on (127.0.0.1; use 0.0.0.0 to serve the home network)
//   SCANS_DIR      folder whose sub-folders are the projects (default: this folder)
//   VIEWSCAN_DIRS  extra project folders, separated by ";"
//   CACHE_DIR      where the header index is kept (default: .cache here)
//   BASIC_AUTH     "user:password" to ask for a login (scans are medical data)
//   ALLOWED_HOSTS  extra hostnames accepted in the Host header (comma, semicolon or space separated)

import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readDicom } from './public/js/dicom.js';
import { summarize, organize } from './public/js/series.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const CACHE_DIR = process.env.CACHE_DIR || path.join(ROOT, '.cache');
const SCANS_DIR = path.resolve(process.env.SCANS_DIR || ROOT);
const BASIC_AUTH = process.env.BASIC_AUTH || '';
const BASIC_AUTH_HASH = BASIC_AUTH ? crypto.createHash('sha256').update(Buffer.from(BASIC_AUTH, 'utf8')).digest() : null;
const ALLOWED_HOSTS = new Set((process.env.ALLOWED_HOSTS || '').split(/[,;\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean));
const CACHE_FILE = path.join(CACHE_DIR, 'index.json');
const FIX_DIR = path.join(CACHE_DIR, 'fixes'); // marks made by hand on the slices ("Fix brain"): one file per series, never in a scan folder
const MAX_FIX_BYTES = 4 * 1024 * 1024;
const PORT = Number(process.env.PORT || 8127);
const HOST = process.env.HOST || '127.0.0.1';
const CACHE_VERSION = 5;

// Folders in the project that are part of the app, not scan data.
const APP_DIRS = new Set(['public', 'test', 'node_modules', '.cache', '.git', 'docs', '.claude', 'models']);
// Extensions that are never DICOM; skipped without opening the file.
const SKIP_EXT = new Set(('.exe .dll .ocx .bat .cmd .txt .xml .htm .html .js .css .json .jpg .jpeg .png .gif .bmp .tif .tiff .ico .cur .wav ' +
  '.pdf .ini .inf .db .sql .gz .zip .7z .md .log .idx .blo .emd .fix .sif .bag .manifest .htc .site .base .ark .aar .dpf .dps .dpp .cls ' +
  '.tls .dct .mcwebhelp .mclog .flmsp .storagereg .lnk .stl .obj .glb .nii .mjs .cjs .map .svg .woff .woff2 .ttf .csv').split(' '));
const HEAD_BYTES = 65536;
const MAX_HEADER_BYTES = 16 * 1024 * 1024;

function scanRoots() {
  const roots = [];
  let entries = [];
  try { entries = fs.readdirSync(SCANS_DIR, { withFileTypes: true }); } catch (err) { console.error(`Cannot read ${SCANS_DIR}: ${err.message}`); }
  for (const d of entries) {
    if (d.isDirectory() && !APP_DIRS.has(d.name) && !d.name.startsWith('.') && !d.name.startsWith('@')) roots.push(path.join(SCANS_DIR, d.name));
  }
  for (const extra of (process.env.VIEWSCAN_DIRS || '').split(';').map((s) => s.trim()).filter(Boolean)) roots.push(path.resolve(extra));
  return roots;
}

async function walk(dir, out) {
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) await walk(p, out);
    else if (e.isFile() && !SKIP_EXT.has(path.extname(e.name).toLowerCase()) && e.name.toUpperCase() !== 'DICOMDIR') out.push(p);
  }
}

const writeLocks = new Map();
async function writeFileAtomic(file, data) {
  const prev = writeLocks.get(file) || Promise.resolve();
  const run = prev.catch(() => {}).then(async () => {
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    try {
      await fsp.writeFile(tmp, data);
      await fsp.rename(tmp, file);
    } catch (err) {
      await fsp.unlink(tmp).catch(() => {});
      throw err;
    }
  });
  writeLocks.set(file, run);
  try {
    await run;
  } finally {
    if (writeLocks.get(file) === run) writeLocks.delete(file);
  }
}

async function checkCacheWritable() {
  try {
    await fsp.mkdir(CACHE_DIR, { recursive: true });
    await fsp.access(CACHE_DIR, fs.constants.W_OK);
  } catch (err) {
    if (err && err.code === 'EACCES') {
      console.warn(`Warning: cache directory ${CACHE_DIR} is not writable (EACCES). Header index and "Fix brain" saves will fail until permissions are fixed (e.g., chown -R node:node ${CACHE_DIR} or recreate the viewscan-cache volume).`);
    } else {
      console.warn(`Warning: cache directory ${CACHE_DIR} is not writable (${err.message}).`);
    }
  }
}

async function headerOf(file, size) {
  const fh = await fsp.open(file, 'r');
  try {
    const len = Math.min(size, HEAD_BYTES);
    const buf = Buffer.allocUnsafe(len);
    const { bytesRead: firstRead } = await fh.read(buf, 0, len, 0);
    const head = buf.subarray(0, firstRead);
    const isDcm = /\.(dcm|dicom|ima)$/i.test(file);
    const magic = firstRead >= 132 && head.toString('latin1', 128, 132) === 'DICM';
    if (!magic && !isDcm) return null;
    let ds = await readDicom(new Uint8Array(head.buffer, head.byteOffset, firstRead), { stopAtPixel: true, partial: firstRead < size });
    // Header longer than the head we read (enhanced multi-frame files can carry megabytes of
    // per-frame data): read 16 times more each round instead of the whole file at once,
    // since the rest is pixel data that can run to gigabytes.
    const limit = Math.min(size, MAX_HEADER_BYTES);
    for (let have = firstRead; ds._truncated && limit > have;) {
      if (firstRead < len) break; // short read on initial head: file shrank while reading
      have = Math.min(limit, have * 16);
      const more = Buffer.allocUnsafe(have);
      const { bytesRead } = await fh.read(more, 0, have, 0);
      ds = await readDicom(new Uint8Array(more.buffer, more.byteOffset, bytesRead), { stopAtPixel: true, partial: bytesRead < size });
      if (bytesRead < have) break; // the file got shorter while we read it
    }
    return summarize(ds);
  } catch {
    return null;
  } finally {
    await fh.close();
  }
}

const state = { status: 'idle', scanned: 0, total: 0, studies: [], files: new Map(), error: null, promise: null, roots: [] };
const fileId = (p) => crypto.createHash('sha1').update(p).digest('hex').slice(0, 16);

async function buildIndex() {
  state.status = 'scanning'; state.scanned = 0; state.total = 0; state.error = null;
  const t0 = Date.now();
  let cache = {};
  try {
    const c = JSON.parse(await fsp.readFile(CACHE_FILE, 'utf8'));
    if (c.version === CACHE_VERSION) cache = c.files;
  } catch { /* no cache yet */ }

  state.roots = scanRoots();
  const paths = [];
  const projectOf = new Map(); // file path -> project (the top-level folder it was found in)
  for (const r of state.roots) {
    const from = paths.length;
    await walk(r, paths);
    for (let i = from; i < paths.length; i++) projectOf.set(paths[i], path.basename(r));
  }
  state.total = paths.length;

  const fresh = {};
  const summaries = [];
  const files = new Map();
  let next = 0, reused = 0;
  const worker = async () => {
    while (next < paths.length) {
      const p = paths[next++];
      try {
        const st = await fsp.stat(p);
        const hit = cache[p];
        let entry;
        if (hit && hit.size === st.size && hit.mtime === st.mtimeMs) { entry = hit; reused++; }
        else entry = { size: st.size, mtime: st.mtimeMs, s: await headerOf(p, st.size) };
        fresh[p] = entry;
        if (entry.s) {
          const id = fileId(p);
          files.set(id, { path: p, size: st.size, mtime: st.mtimeMs });
          summaries.push({ file: id, info: entry.s.info, frames: entry.s.frames, project: projectOf.get(p) });
        }
      } catch { /* unreadable file: ignore */ }
      state.scanned++;
    }
  };
  await Promise.all(Array.from({ length: 12 }, worker));

  // organize each project separately so the same study in two folders stays in both
  const byProject = new Map();
  for (const s of summaries) {
    if (!byProject.has(s.project)) byProject.set(s.project, []);
    byProject.get(s.project).push(s);
  }
  state.studies = [];
  for (const [project, list] of byProject) for (const st of organize(list)) state.studies.push({ ...st, project });
  state.files = files;
  state.status = 'ready';
  // The index is only a speed-up: a full or read-only cache folder must not take the library
  // down. Written to a side file and renamed, so a crash mid-write leaves the old index whole.
  try {
    await fsp.mkdir(CACHE_DIR, { recursive: true });
    await writeFileAtomic(CACHE_FILE, JSON.stringify({ version: CACHE_VERSION, files: fresh }));
  } catch (err) {
    console.error(`Could not save the header index in ${CACHE_DIR}: ${err.message}`);
  }
  const nSeries = state.studies.reduce((n, s) => n + s.series.length, 0);
  console.log(`Indexed ${files.size} DICOM files (${paths.length} checked, ${reused} from cache) → ${state.studies.length} studies, ${nSeries} series in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

function startIndex() {
  if (state.status === 'scanning') return state.promise;
  state.promise = buildIndex().catch((err) => { state.status = 'error'; state.error = String(err.message || err); console.error(err); });
  return state.promise;
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.wasm': 'application/wasm', '.onnx': 'application/octet-stream', '.bin': 'application/octet-stream',
};

const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; worker-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'",
};

function send(res, code, body, headers = {}) {
  res.writeHead(code, { ...SEC_HEADERS, 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}

function hostAllowed(req) {
  const raw = req.headers.host;
  if (typeof raw !== 'string' || !raw) return false;
  const host = raw.trim().toLowerCase();
  if (!host || /\s/.test(host)) return false;
  let hostname;
  if (host.startsWith('[')) {
    const m = /^\[([^\]]+)\](?::(\d{1,5}))?$/.exec(host);
    if (!m || (m[2] !== undefined && Number(m[2]) > 65535)) return false;
    hostname = m[1];
    if (!net.isIPv6(hostname)) return false;
  } else {
    const colon = host.indexOf(':');
    if (colon !== -1) {
      const port = host.slice(colon + 1);
      if (!/^\d{1,5}$/.test(port) || Number(port) > 65535) return false;
      hostname = host.slice(0, colon);
    } else {
      hostname = host;
    }
    if (!hostname || hostname.includes(']')) return false;
  }
  if (/[/?#@\\]/.test(hostname)) return false;
  return hostname === 'localhost' || net.isIP(hostname) !== 0 || ALLOWED_HOSTS.has(hostname);
}

function sameOrigin(req) {
  const fetchSite = req.headers['sec-fetch-site'];
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') return false;
  const from = req.headers.origin;
  if (from === undefined) return true;
  if (!from || from === 'null') return false;
  try { return new URL(from).host === req.headers.host; }
  catch { return false; }
}

function validFixMarks(marks) {
  if (!marks || typeof marks !== 'object' || Array.isArray(marks)) return false;
  if (!Array.isArray(marks.dims) || marks.dims.length !== 3 || !marks.dims.every((n) => Number.isInteger(n) && n > 0 && n <= 4096)) return false;
  if (typeof marks.gz !== 'string' || !marks.gz.length || !/^[A-Za-z0-9+/=]+$/.test(marks.gz)) return false;
  if (marks.v !== undefined && marks.v !== 1) return false;
  for (const k of ['origin', 'dx', 'dy', 'dz']) {
    if (marks[k] !== undefined && (!Array.isArray(marks[k]) || marks[k].length !== 3 || !marks[k].every((n) => typeof n === 'number' && Number.isFinite(n)))) return false;
  }
  if (marks.marks !== undefined && (!Number.isInteger(marks.marks) || marks.marks < 0)) return false;
  return true;
}

function cleanFixMarks(marks) {
  const out = {};
  if (marks.v !== undefined) out.v = marks.v;
  out.dims = [...marks.dims];
  for (const k of ['origin', 'dx', 'dy', 'dz']) if (marks[k] !== undefined) out[k] = [...marks[k]];
  if (marks.marks !== undefined) out.marks = marks.marks;
  if (typeof marks.saved === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.+Z-]{5,30}$/.test(marks.saved)) out.saved = marks.saved;
  out.gz = marks.gz;
  return out;
}

const server = http.createServer(async (req, res) => {
  try {
    let url, p;
    try {
      url = new URL(req.url, 'http://x');
      p = decodeURIComponent(url.pathname);
    } catch {
      return send(res, 400, 'Bad request');
    }
    const savingFix = req.method === 'PUT' && p.startsWith('/api/fix/');
    const rescanning = req.method === 'POST' && p === '/api/library/rescan';
    if (req.method !== 'GET' && req.method !== 'HEAD' && !savingFix && !rescanning) return send(res, 405, 'Method not allowed');
    if (p === '/healthz') return send(res, 200, state.status === 'error' ? 'error' : 'ok', { 'Content-Type': 'text/plain' });
    if (!hostAllowed(req)) return send(res, 421, 'Misdirected Request');
    if (BASIC_AUTH_HASH) {
      const auth = req.headers.authorization || '';
      const ok = /^Basic /i.test(auth) && crypto.timingSafeEqual(
        crypto.createHash('sha256').update(Buffer.from(auth.slice(6).trim(), 'base64')).digest(),
        BASIC_AUTH_HASH,
      );
      if (!ok) {
        return send(res, 401, 'Login needed', { 'WWW-Authenticate': 'Basic realm="Viewscan", charset="UTF-8"' });
      }
    }

    if (rescanning) {
      if (!sameOrigin(req)) return send(res, 403, 'Forbidden');
      startIndex();
      const body = { status: state.status, scanned: state.scanned, total: state.total, error: state.error };
      return send(res, 202, JSON.stringify(body), { 'Content-Type': 'application/json' });
    }

    if (p === '/api/library') {
      const body = state.status === 'ready'
        ? { status: 'ready', studies: state.studies, roots: state.roots.map((r) => path.basename(r)) }
        : { status: state.status, scanned: state.scanned, total: state.total, error: state.error };
      return send(res, 200, JSON.stringify(body), { 'Content-Type': 'application/json' });
    }

    if (p.startsWith('/api/fix/')) {
      const id = p.slice(9);
      if (!/^[\w.-]{1,150}$/.test(id) || id.includes('..')) return send(res, 400, 'Bad name');
      const file = path.join(FIX_DIR, id + '.json');
      if (!savingFix) {
        const body = await fsp.readFile(file).catch(() => null);
        return send(res, 200, body || 'null', { 'Content-Type': 'application/json' }); // null: no marks saved for this series
      }
      if (!sameOrigin(req)) return send(res, 403, 'Forbidden');
      const ct = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (ct !== 'application/json') return send(res, 415, 'Unsupported media type');
      const chunks = []; let size = 0;
      for await (const c of req) { size += c.length; if (size > MAX_FIX_BYTES) return send(res, 413, 'Too large'); chunks.push(c); }
      const body = Buffer.concat(chunks);
      let marks;
      try { marks = JSON.parse(body.toString('utf8')); } catch { return send(res, 400, 'Invalid JSON'); }
      if (!validFixMarks(marks)) return send(res, 400, 'Not a set of marks');
      const clean = JSON.stringify(cleanFixMarks(marks));
      await fsp.mkdir(FIX_DIR, { recursive: true });
      await writeFileAtomic(file, clean);
      return send(res, 200, 'saved', { 'Content-Type': 'text/plain' });
    }

    if (p.startsWith('/api/file/')) {
      const f = state.files.get(p.slice(10));
      if (!f) return send(res, 404, 'Unknown file');
      const etag = `"${f.size}-${Math.round(f.mtime)}"`;
      const cc = BASIC_AUTH_HASH ? 'no-store' : 'private, max-age=86400';
      if (req.headers['if-none-match'] === etag) return send(res, 304, null, { ETag: etag, 'Cache-Control': cc });
      res.writeHead(200, { ...SEC_HEADERS, 'Content-Type': 'application/dicom', 'Content-Length': f.size, ETag: etag, 'Cache-Control': cc });
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(f.path).on('error', () => res.destroy()).pipe(res);
    }

    // static files
    const rel = p === '/' ? 'index.html' : p.replace(/^\/+/, '');
    if (rel.split(/[\\/]/).some((seg) => seg.startsWith('.'))) return send(res, 403, 'Forbidden');
    const file = path.normalize(path.join(PUBLIC, rel));
    if (!file.startsWith(PUBLIC + path.sep)) return send(res, 403, 'Forbidden');
    const st = await fsp.stat(file).catch(() => null);
    if (!st || !st.isFile()) return send(res, 404, 'Not found');
    res.writeHead(200, {
      ...SEC_HEADERS,
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size, 'Cache-Control': 'no-cache',
      // lets the page use SharedArrayBuffer / threads if a codec wants them
      'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp',
    });
    if (req.method === 'HEAD') return res.end();
    // a file locked or removed after the stat (a network share does this) must not stop the server
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) send(res, 500, 'Internal server error');
    else res.destroy();
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') console.error(`Port ${PORT} is already in use. Viewscan may already be running: http://localhost:${PORT}`);
  else console.error(err);
  process.exit(1);
});
server.listen(PORT, HOST, () => {
  console.log(`Viewscan → http://localhost:${PORT}  (scans: ${SCANS_DIR}${BASIC_AUTH ? ', login on' : ''})`);
  if (!BASIC_AUTH) console.warn('Warning: BASIC_AUTH is not set. Scans are medical data; set BASIC_AUTH="user:password" if anyone else can reach this server.');
  checkCacheWritable();
  startIndex();
});
