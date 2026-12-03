import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { openDb, toView, publicId, parsePublicId, STATUSES } from './db.js';
import { HttpError, sendJson, readBody, readJson } from './http.js';
import { createHub } from './sse.js';
import { createStatic } from './static.js';
import { validateAlert, validatePatch, sniffImage } from './validate.js';

const CSP = [
  "default-src 'self'",
  "script-src 'self' https://cdnjs.cloudflare.com",
  "style-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data: blob: https:",
  "connect-src 'self' https://cdnjs.cloudflare.com",
  "worker-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const sha = (s) => crypto.createHash('sha256').update(s).digest();
const safeEqual = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));

/**
 * Builds the HTTP server. Call `start()` to listen and `close()` to stop.
 */
export function createApp(config) {
  fs.mkdirSync(config.uploadDir, { recursive: true });
  fs.mkdirSync(path.dirname(config.dbFile), { recursive: true });

  const db = openDb(config.dbFile);
  const hub = createHub();
  const serveStatic = createStatic(config.publicDir);
  const secret = db.secret();
  const dispatchKey = config.dispatchKey || db.generatedDispatchKey();

  // Citizen access token = HMAC(secret, alert id): nothing to store, and a
  // retried request with the same clientId gets the same token back.
  const tokenFor = (id) => crypto.createHmac('sha256', secret).update('alert:' + id).digest('base64url');

  // ---------- rate limiting (new alerts per IP) ----------
  const hits = new Map();
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
  }, 60_000);
  sweep.unref();
  const rateLimit = (ip) => {
    const now = Date.now();
    let h = hits.get(ip);
    if (!h || h.reset < now) { h = { n: 0, reset: now + config.rateLimit.windowMs }; hits.set(ip, h); }
    h.n += 1;
    if (h.n > config.rateLimit.max) {
      throw new HttpError(429, 'Too many alerts from this connection. Call the hotline if you need help now.', {
        retryAfter: Math.ceil((h.reset - now) / 1000),
      });
    }
  };

  const clientIp = (req) => {
    if (config.trustProxy && req.headers['x-forwarded-for']) return String(req.headers['x-forwarded-for']).split(',')[0].trim();
    return req.socket.remoteAddress || 'unknown';
  };

  // ---------- auth ----------
  const isDispatcher = (req) => {
    const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
    return !!m && safeEqual(m[1].trim(), dispatchKey);
  };
  const requireDispatcher = (req) => {
    if (!isDispatcher(req)) throw new HttpError(401, 'Dispatcher API key required (Authorization: Bearer <key>)');
  };
  /** Loads an alert the caller may see: dispatcher key, or the alert's citizen token. */
  const loadAlert = (req, url, pid) => {
    const id = parsePublicId(pid);
    const row = id && db.get(id);
    if (!row) throw new HttpError(404, 'Alert not found');
    if (isDispatcher(req)) return { row, role: 'dispatcher' };
    const token = req.headers['x-alert-token'] || url.searchParams.get('token') || '';
    if (token && safeEqual(String(token), tokenFor(row.id))) return { row, role: 'citizen' };
    throw new HttpError(401, 'Missing or invalid alert token');
  };

  const statusPayload = (row) => ({ id: publicId(row.id), status: row.status, team: row.team, updatedAt: row.updated_at });

  // ---------- handlers ----------
  const routes = [
    ['GET', /^\/api\/health$/, (req, res) => sendJson(res, 200, { ok: true, time: new Date().toISOString() })],

    ['GET', /^\/api\/config$/, (req, res) => sendJson(res, 200, {
      hotline: config.hotline,
      defaultCenter: config.defaultCenter,
      tileUrl: config.tileUrl,
      tileAttribution: config.tileAttribution,
      maxPhotoBytes: config.maxPhotoBytes,
      statuses: STATUSES,
    })],

    // Citizen: send an alert. Safe to retry with the same clientId.
    ['POST', /^\/api\/alerts$/, async (req, res) => {
      const body = validateAlert(await readJson(req));
      const existing = db.raw.prepare('SELECT id FROM alerts WHERE client_id = ?').get(body.clientId);
      if (!existing) rateLimit(clientIp(req));
      const { row, created } = db.createAlert(body);
      const alert = toView(row);
      if (created) hub.publishDispatch('alert.created', alert);
      sendJson(res, created ? 201 : 200, { alert, token: tokenFor(row.id) }, { Location: `/api/alerts/${alert.id}` });
    }],

    // Dispatcher: list alerts. ?status=pending,acknowledged&limit=50
    ['GET', /^\/api\/alerts$/, (req, res, url) => {
      requireDispatcher(req);
      const statuses = (url.searchParams.get('status') || '').split(',').map((s) => s.trim()).filter(Boolean);
      if (statuses.some((s) => !STATUSES.includes(s))) throw new HttpError(400, `status must be from: ${STATUSES.join(', ')}`);
      const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 100));
      sendJson(res, 200, { alerts: db.list({ statuses, limit }).map(toView) });
    }],

    // Dispatcher: live feed of every new/changed alert.
    ['GET', /^\/api\/stream$/, (req, res) => {
      requireDispatcher(req);
      hub.subscribeDispatch(req, res);
    }],

    ['GET', /^\/api\/alerts\/([^/]+)$/, (req, res, url, pid) => {
      const { row } = loadAlert(req, url, pid);
      sendJson(res, 200, { alert: toView(row) });
    }],

    // Dispatcher: advance status and/or assign a team.
    ['PATCH', /^\/api\/alerts\/([^/]+)$/, async (req, res, url, pid) => {
      requireDispatcher(req);
      const id = parsePublicId(pid);
      if (!id) throw new HttpError(404, 'Alert not found');
      const patch = validatePatch(await readJson(req));
      const { row, changed } = db.update(id, patch);
      const alert = toView(row);
      if (changed) {
        hub.publishAlert(id, 'status', statusPayload(row));
        hub.publishDispatch('alert.updated', alert);
      }
      sendJson(res, 200, { alert });
    }],

    // Citizen: live status for one alert. EventSource can't send headers, so ?token=.
    ['GET', /^\/api\/alerts\/([^/]+)\/stream$/, (req, res, url, pid) => {
      const { row } = loadAlert(req, url, pid);
      hub.subscribeAlert(row.id, req, res, statusPayload(row));
    }],

    ['GET', /^\/api\/alerts\/([^/]+)\/events$/, (req, res, url, pid) => {
      requireDispatcher(req);
      const id = parsePublicId(pid);
      if (!id || !db.get(id)) throw new HttpError(404, 'Alert not found');
      sendJson(res, 200, { events: db.events(id) });
    }],

    // Citizen: attach a photo (raw image bytes as the body). Replaces any earlier photo.
    ['PUT', /^\/api\/alerts\/([^/]+)\/photo$/, (...a) => uploadPhoto(...a)],
    ['POST', /^\/api\/alerts\/([^/]+)\/photo$/, (...a) => uploadPhoto(...a)],

    ['GET', /^\/api\/alerts\/([^/]+)\/photo$/, async (req, res, url, pid) => {
      const { row } = loadAlert(req, url, pid);
      if (!row.photo_file) throw new HttpError(404, 'No photo for this alert');
      const file = path.join(config.uploadDir, row.photo_file);
      const st = await fs.promises.stat(file).catch(() => null);
      if (!st) throw new HttpError(404, 'Photo file is missing');
      res.writeHead(200, {
        'Content-Type': row.photo_mime,
        'Content-Length': st.size,
        'Cache-Control': 'private, max-age=300',
        'Content-Disposition': `inline; filename="${publicId(row.id)}.${row.photo_file.split('.').pop()}"`,
      });
      fs.createReadStream(file).pipe(res);
    }],
  ];

  async function uploadPhoto(req, res, url, pid) {
    const { row } = loadAlert(req, url, pid);
    const buf = await readBody(req, config.maxPhotoBytes);
    if (!buf.length) throw new HttpError(400, 'Send the image bytes as the request body');
    const kind = sniffImage(buf);
    if (!kind) throw new HttpError(415, 'Photo must be a JPEG, PNG, WebP or HEIC image');
    const name = `${publicId(row.id)}-${crypto.randomBytes(6).toString('hex')}.${kind.ext}`;
    await fs.promises.writeFile(path.join(config.uploadDir, name), buf);
    const updated = db.setPhoto(row.id, name, kind.mime, buf.length);
    if (row.photo_file) fs.promises.unlink(path.join(config.uploadDir, row.photo_file)).catch(() => {});
    hub.publishDispatch('alert.updated', toView(updated));
    sendJson(res, 200, { alert: toView(updated) });
  }

  // ---------- request entry ----------
  async function handle(req, res) {
    const started = Date.now();
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Permissions-Policy', 'geolocation=(self), camera=(self)');
    res.setHeader('Content-Security-Policy', CSP);
    if (config.corsOrigin) {
      res.setHeader('Access-Control-Allow-Origin', config.corsOrigin);
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Alert-Token');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, OPTIONS');
      res.setHeader('Vary', 'Origin');
    }

    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { return sendJson(res, 400, { error: 'Bad URL' }); }

    if (config.log) {
      res.on('finish', () => {
        if (url.pathname.startsWith('/api/')) console.log(`${req.method} ${url.pathname} ${res.statusCode} ${Date.now() - started}ms`);
      });
    }

    try {
      if (req.method === 'OPTIONS' && config.corsOrigin) { res.writeHead(204); return res.end(); }

      if (url.pathname.startsWith('/api/')) {
        let pathMatched = false;
        for (const [method, re, fn] of routes) {
          const m = re.exec(url.pathname);
          if (!m) continue;
          pathMatched = true;
          if (method !== req.method) continue;
          return await fn(req, res, url, ...m.slice(1));
        }
        throw new HttpError(pathMatched ? 405 : 404, pathMatched ? 'Method not allowed' : 'Not found');
      }

      if (await serveStatic(req, res, url.pathname)) return;
      throw new HttpError(404, 'Not found');
    } catch (err) {
      if (res.headersSent) { res.end(); return; }
      if (err instanceof HttpError) {
        const headers = err.status === 429 && err.details?.retryAfter ? { 'Retry-After': String(err.details.retryAfter) } : {};
        return sendJson(res, err.status, { error: err.message, ...(err.details ? { details: err.details } : {}) }, headers);
      }
      console.error(err);
      sendJson(res, 500, { error: 'Something went wrong on the server' });
    }
  }

  const server = http.createServer(handle);
  server.requestTimeout = 120_000;

  return {
    server,
    db,
    dispatchKey,
    usingGeneratedKey: !config.dispatchKey,
    start: () => new Promise((resolve) => server.listen(config.port, config.host, () => resolve(server.address()))),
    close: () => new Promise((resolve) => {
      hub.close();
      clearInterval(sweep);
      server.closeAllConnections?.();
      server.close(() => { db.close(); resolve(); });
    }),
  };
}
