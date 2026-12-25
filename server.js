/**
 * DSH-Social-Memory Standalone HTTP Server & Memory Console
 * Zero external npm dependencies (requires Node.js >= 22.5 with built-in node:sqlite).
 *
 * Usage:
 *   node server.js
 *   PORT=3108 STATE_DIR=./state node server.js
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createHakimiMemoryRuntime } from './src/index.js';

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.dirname(__filename);

function loadLocalConfig() {
  const cfgPath = path.join(ROOT, 'config.json');
  const exPath = path.join(ROOT, 'config.example.json');
  for (const p of [cfgPath, exPath]) {
    if (fs.existsSync(p)) {
      try {
        return JSON.parse(fs.readFileSync(p, 'utf8'));
      } catch (err) {
        console.warn(`[hakimi-memory+] Failed to parse ${p}:`, err?.message || err);
      }
    }
  }
  return {};
}

const cfg = loadLocalConfig();
const PORT = Number(process.env.PORT || cfg.port || 3108);
const HOST = String(process.env.HOST || cfg.host || '127.0.0.1').trim();
const STATE_DIR = path.resolve(ROOT, process.env.STATE_DIR || cfg.stateDir || './state');
const CONSOLE_TOKEN = String(
  process.env.CONSOLE_TOKEN || cfg.consoleToken || crypto.randomBytes(24).toString('hex')
).trim();

const runtime = createHakimiMemoryRuntime({
  rootDir: ROOT,
  stateDir: STATE_DIR,
  getCfg: () => cfg,
  getRoleName: () => String(cfg.roleName || 'AI伙伴'),
  getOwnerCallName: () => String(cfg.ownerCallName || '主人'),
  getVoiceGuide: () => String(cfg.voiceGuide || ''),
  getVoiceExamples: () => (Array.isArray(cfg.voiceExamples) ? cfg.voiceExamples : []),
  log: (...args) => console.log(new Date().toISOString(), ...args),
});

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

const avatarCache = new Map();

function readJsonBody(req, limitBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (buf) => {
      total += buf.length;
      if (total > limitBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({});
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, payload, status = 200) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
  });
  res.end(JSON.stringify(payload));
}

function isAuthorized(req, url) {
  const supplied = String(
    url.searchParams.get('token')
      ?? req.headers['x-console-token']
      ?? String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')
      ?? ''
  ).trim();
  if (!supplied || supplied.length !== CONSOLE_TOKEN.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(supplied, 'utf8'), Buffer.from(CONSOLE_TOKEN, 'utf8'));
  } catch {
    return false;
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);

    if (req.method === 'GET' && url.pathname === '/healthz') {
      return sendJson(res, {
        ok: true,
        service: 'dsh-social-memory',
        roleName: cfg.roleName || 'AI伙伴',
        stateDir: path.relative(ROOT, STATE_DIR) || './state',
      });
    }

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/memory' || url.pathname === '/memory/')) {
      const htmlPath = path.join(ROOT, 'public-memory', 'index.html');
      if (!fs.existsSync(htmlPath)) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
        res.end('public-memory/index.html not found');
        return;
      }
      const rawHtml = fs.readFileSync(htmlPath, 'utf8');
      const injected = rawHtml.replace('__INJECTED_TOKEN__', JSON.stringify(CONSOLE_TOKEN));
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' https://q1.qlogo.cn data: blob:; frame-ancestors 'self' http://127.0.0.1:* http://localhost:*",
        'Cache-Control': 'no-store',
        ...SECURITY_HEADERS,
      });
      res.end(injected);
      return;
    }

    if (req.method === 'GET' && url.pathname.startsWith('/memory-assets/')) {
      const rel = decodeURIComponent(url.pathname.slice('/memory-assets/'.length));
      const baseDir = path.resolve(ROOT, 'public-memory');
      const targetFile = path.resolve(baseDir, rel);
      if (!targetFile.startsWith(baseDir + path.sep) || !fs.existsSync(targetFile) || !fs.statSync(targetFile).isFile()) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
        res.end('Not found');
        return;
      }
      const ext = path.extname(targetFile).toLowerCase();
      const mime = ext === '.css' ? 'text/css; charset=utf-8'
        : ext === '.js' ? 'application/javascript; charset=utf-8'
        : ext === '.svg' ? 'image/svg+xml'
        : ext === '.png' ? 'image/png'
        : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg'
        : 'application/octet-stream';
      res.writeHead(200, { 'content-type': mime, 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
      res.end(fs.readFileSync(targetFile));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/memory-v2/avatar') {
      const uid = String(url.searchParams.get('uid') ?? '').replace(/\D/g, '');
      if (!/^\d{5,12}$/.test(uid)) {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('bad uid');
        return;
      }
      const now = Date.now();
      let cached = avatarCache.get(uid);
      if (!cached || now - cached.at > 6 * 3600 * 1000) {
        try {
          const resp = await fetch(`https://q1.qlogo.cn/g?b=qq&nk=${uid}&s=100`, { signal: AbortSignal.timeout(5000) });
          if (resp.ok) {
            const buf = Buffer.from(await resp.arrayBuffer());
            if (buf.length > 100) {
              cached = { at: now, buf, mime: String(resp.headers.get('content-type') || 'image/jpeg').split(';')[0].trim() };
              avatarCache.set(uid, cached);
            }
          }
        } catch {}
      }
      if (!cached) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('avatar not found');
        return;
      }
      res.writeHead(200, { 'content-type': cached.mime, 'Cache-Control': 'public, max-age=3600', ...SECURITY_HEADERS });
      res.end(cached.buf);
      return;
    }

    if (
      url.pathname.startsWith('/api/memory-v2/')
      || url.pathname.startsWith('/api/shared-memory/admin/')
      || url.pathname === '/api/semantic-aux'
      || url.pathname.startsWith('/api/semantic-aux/')
    ) {
      if (!isAuthorized(req, url)) {
        return sendJson(res, { ok: false, error: 'Unauthorized' }, 401);
      }
      const handled = await runtime.handleApiRequest(req, res, url, {
        sendJson: (payload, status = 200) => sendJson(res, payload, status),
        readBody: () => readJsonBody(req),
      });
      if (handled) return;
    }

    sendJson(res, { ok: false, error: 'Not Found' }, 404);
  } catch (err) {
    sendJson(res, { ok: false, error: String(err?.message || err) }, 500);
  }
});

server.listen(PORT, HOST, () => {
  console.log(`✅ DSH-Social-Memory Console running at http://${HOST}:${PORT}/memory`);
  console.log(`   State Dir: ${STATE_DIR}`);
});

function shutdown() {
  try { runtime.close?.(); } catch {}
  server.close(() => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
