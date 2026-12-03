import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';

const KEY = 'test-dispatch-key';
const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

let app, base, tmp;

function makeApp(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devac-'));
  const config = loadConfig({ PORT: '0', HOST: '127.0.0.1', DATA_DIR: dir, DISPATCH_API_KEY: KEY, MAX_PHOTO_MB: '0.01', LOG: '0', ...extra });
  return { app: createApp(config), dir };
}

before(async () => {
  ({ app, dir: tmp } = makeApp());
  const addr = await app.start();
  base = `http://127.0.0.1:${addr.port}`;
});
after(async () => {
  await app.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const j = (method, url, body, headers = {}) => fetch(base + url, {
  method,
  headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
  body: body !== undefined ? JSON.stringify(body) : undefined,
});
const auth = { Authorization: `Bearer ${KEY}` };
const newAlert = (over = {}) => ({ clientId: crypto.randomUUID(), lat: 10.3157, lng: 123.8854, accuracy: 8, source: 'gps', ...over });

test('health and config', async () => {
  assert.equal((await j('GET', '/api/health')).status, 200);
  const cfg = await (await j('GET', '/api/config')).json();
  assert.equal(cfg.hotline, '911');
  assert.deepEqual(cfg.statuses, ['pending', 'acknowledged', 'responding', 'resolved']);
});

test('creating an alert returns an id and a token; retries are idempotent', async () => {
  const body = newAlert({ people: 3, needs: ['medical', 'trapped'], danger: true, note: ' Second floor ', phone: '0917 123 4567' });
  const r1 = await j('POST', '/api/alerts', body);
  assert.equal(r1.status, 201);
  const a = await r1.json();
  assert.match(a.alert.id, /^A-\d{4}$/);
  assert.equal(a.alert.status, 'pending');
  assert.equal(a.alert.note, 'Second floor');
  assert.equal(a.alert.danger, true);
  assert.ok(a.token.length > 20);

  const r2 = await j('POST', '/api/alerts', body);
  assert.equal(r2.status, 200);
  const b = await r2.json();
  assert.equal(b.alert.id, a.alert.id);
  assert.equal(b.token, a.token);
});

test('location-only alert (the one-tap path) works with minimal fields', async () => {
  const r = await j('POST', '/api/alerts', { clientId: crypto.randomUUID(), lat: 10.3, lng: 123.9, accuracy: null });
  assert.equal(r.status, 201);
  const { alert } = await r.json();
  assert.equal(alert.source, 'pin');
  assert.equal(alert.people, 1);
  assert.deepEqual(alert.needs, []);
});

test('invalid alerts are rejected with field errors', async () => {
  const r = await j('POST', '/api/alerts', newAlert({ lat: 200, needs: ['pizza'], note: 'x'.repeat(281), phone: '12', people: 0 }));
  assert.equal(r.status, 400);
  const e = await r.json();
  assert.deepEqual(Object.keys(e.details).sort(), ['lat', 'needs', 'note', 'people', 'phone']);
  assert.equal((await fetch(base + '/api/alerts', { method: 'POST', body: 'hi' })).status, 415);
});

test('reading an alert needs its token or the dispatcher key', async () => {
  const { alert, token } = await (await j('POST', '/api/alerts', newAlert())).json();
  assert.equal((await j('GET', `/api/alerts/${alert.id}`)).status, 401);
  assert.equal((await j('GET', `/api/alerts/${alert.id}`, undefined, { 'X-Alert-Token': 'nope' })).status, 401);
  assert.equal((await j('GET', `/api/alerts/${alert.id}`, undefined, { 'X-Alert-Token': token })).status, 200);
  assert.equal((await j('GET', `/api/alerts/${alert.id}?token=${token}`)).status, 200);
  assert.equal((await j('GET', `/api/alerts/${alert.id}`, undefined, auth)).status, 200);
  assert.equal((await j('GET', '/api/alerts/A-9999', undefined, auth)).status, 404);
});

test('dispatcher list puts open, urgent alerts first', async () => {
  assert.equal((await j('GET', '/api/alerts')).status, 401);
  await j('POST', '/api/alerts', newAlert({ danger: false }));
  const urgent = await (await j('POST', '/api/alerts', newAlert({ danger: true }))).json();
  const { alerts } = await (await j('GET', '/api/alerts?status=pending', undefined, auth)).json();
  assert.ok(alerts.length >= 2);
  assert.equal(alerts[0].danger, true);
  assert.ok(alerts.some((a) => a.id === urgent.alert.id));
  assert.equal((await j('GET', '/api/alerts?status=bogus', undefined, auth)).status, 400);
});

test('status only moves forward, and only with the dispatcher key', async () => {
  const { alert, token } = await (await j('POST', '/api/alerts', newAlert())).json();
  const url = `/api/alerts/${alert.id}`;
  assert.equal((await j('PATCH', url, { status: 'acknowledged' }, { 'X-Alert-Token': token })).status, 401);
  assert.equal((await j('PATCH', url, { status: 'flying' }, auth)).status, 400);

  const r = await (await j('PATCH', url, { status: 'responding', team: 'Team Alpha' }, auth)).json();
  assert.equal(r.alert.status, 'responding');
  assert.equal(r.alert.team, 'Team Alpha');
  assert.ok(r.alert.respondingAt);

  assert.equal((await j('PATCH', url, { status: 'pending' }, auth)).status, 409);
  const ev = await (await j('GET', `${url}/events`, undefined, auth)).json();
  assert.deepEqual(ev.events.map((e) => e.type), ['created', 'status', 'team']);
});

test('citizen stream receives status changes live', async () => {
  const { alert, token } = await (await j('POST', '/api/alerts', newAlert())).json();
  const ctrl = new AbortController();
  const res = await fetch(`${base}/api/alerts/${alert.id}/stream?token=${token}`, { signal: ctrl.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const nextStatus = async () => {
    for (;;) {
      const i = buf.indexOf('\n\n');
      if (i >= 0) {
        const chunk = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const data = /event: status\ndata: (.*)/.exec(chunk);
        if (data) return JSON.parse(data[1]);
        continue;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error('stream ended');
      buf += dec.decode(value, { stream: true });
    }
  };
  assert.equal((await nextStatus()).status, 'pending');
  await j('PATCH', `/api/alerts/${alert.id}`, { status: 'acknowledged' }, auth);
  assert.equal((await nextStatus()).status, 'acknowledged');
  ctrl.abort();
});

test('photo upload checks type and size, and can be fetched back', async () => {
  const { alert, token } = await (await j('POST', '/api/alerts', newAlert())).json();
  const url = `${base}/api/alerts/${alert.id}/photo`;
  const put = (body, type = 'image/png', t = token) => fetch(url, { method: 'POST', headers: { 'Content-Type': type, 'X-Alert-Token': t }, body });

  assert.equal((await put(PNG_1PX, 'image/png', 'bad')).status, 401);
  assert.equal((await put(Buffer.from('not an image'))).status, 415);
  assert.equal((await put(Buffer.alloc(20000, 1))).status, 413);
  const ok = await put(PNG_1PX);
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).alert.hasPhoto, true);

  const img = await fetch(`${url}?token=${token}`);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await img.arrayBuffer()), PNG_1PX);
});

test('rate limit applies to new alerts, not to retries', async () => {
  const { app: limited, dir } = makeApp({ RATE_LIMIT_MAX: '2' });
  const { port } = await limited.start();
  const post = (body) => fetch(`http://127.0.0.1:${port}/api/alerts`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const first = newAlert();
  assert.equal((await post(first)).status, 201);
  assert.equal((await post(newAlert())).status, 201);
  assert.equal((await post(first)).status, 200); // retry of an existing alert still works
  const blocked = await post(newAlert());
  assert.equal(blocked.status, 429);
  assert.ok(blocked.headers.get('retry-after'));
  await limited.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('static files are served with security headers; no path traversal', async () => {
  const r = await fetch(base + '/');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/html/);
  assert.match(r.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal((await fetch(base + '/..%2fserver%2fapp.js')).status, 404);
  assert.equal((await fetch(base + '/api/nope')).status, 404);
  assert.equal((await fetch(base + '/api/alerts', { method: 'DELETE' })).status, 405);
});
