#!/usr/bin/env node
/*
 * Command-line tool for rescue teams/dispatchers, using the REST API.
 *
 *   npm run dispatch -- list [pending,acknowledged]
 *   npm run dispatch -- show A-0001
 *   npm run dispatch -- set A-0001 acknowledged [--team "Team Alpha"]
 *   npm run dispatch -- watch
 *
 * Reads DISPATCH_API_KEY and BASE_URL (default http://localhost:3000) from
 * the environment or .env. --key and --url override them.
 */
import fs from 'node:fs';

if (fs.existsSync('.env')) process.loadEnvFile('.env');

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf('--' + name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const key = flag('key') || process.env.DISPATCH_API_KEY;
const base = (flag('url') || process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, '');
const team = flag('team');
const [cmd, ...rest] = args;

if (!key) {
  console.error('Set DISPATCH_API_KEY in .env (or pass --key). The server prints a generated key on start if none is set.');
  process.exit(1);
}

async function call(method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: { Authorization: `Bearer ${key}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error(`Error ${res.status}: ${data.error || res.statusText}`);
    if (data.details) console.error(data.details);
    process.exit(1);
  }
  return data;
}

const NEED = { medical: 'Medical', trapped: 'Trapped', food: 'Food/water', evac: 'Evacuation' };
const line = (a) => [
  a.id.padEnd(7),
  a.status.padEnd(12),
  (a.danger ? 'URGENT' : '').padEnd(6),
  `${a.people}p`.padEnd(4),
  `${a.lat.toFixed(5)},${a.lng.toFixed(5)}`.padEnd(22),
  a.accuracy != null ? `±${a.accuracy}m`.padEnd(7) : 'pin'.padEnd(7),
  a.needs.map((n) => NEED[n]).join(', ') || '-',
  a.phone ? ` ☎ ${a.phone}` : '',
  a.team ? ` [${a.team}]` : '',
].join(' ');

switch (cmd) {
  case 'list': {
    const q = rest[0] ? `?status=${encodeURIComponent(rest[0])}` : '';
    const { alerts } = await call('GET', `/api/alerts${q}`);
    if (!alerts.length) console.log('No alerts.');
    alerts.forEach((a) => console.log(line(a)));
    break;
  }
  case 'show': {
    const { alert } = await call('GET', `/api/alerts/${rest[0]}`);
    const { events } = await call('GET', `/api/alerts/${rest[0]}/events`);
    console.log(alert);
    console.log(`Map: https://www.openstreetmap.org/?mlat=${alert.lat}&mlon=${alert.lng}#map=18/${alert.lat}/${alert.lng}`);
    if (alert.hasPhoto) console.log(`Photo: ${base}/api/alerts/${alert.id}/photo  (send the Authorization header)`);
    console.log('History:');
    events.forEach((e) => console.log(`  ${e.at}  ${e.type}${e.status ? ' → ' + e.status : ''}${e.detail ? ' (' + e.detail + ')' : ''}  by ${e.actor}`));
    break;
  }
  case 'set': {
    const [id, status] = rest;
    if (!id || (!status && team === undefined)) { console.error('Usage: set <A-0001> <acknowledged|responding|resolved> [--team "Name"]'); process.exit(1); }
    const body = {};
    if (status) body.status = status;
    if (team !== undefined) body.team = team;
    const { alert } = await call('PATCH', `/api/alerts/${id}`, body);
    console.log(line(alert));
    break;
  }
  case 'watch': {
    const res = await fetch(`${base}/api/stream`, { headers: { Authorization: `Bearer ${key}` } });
    if (!res.ok) { console.error(`Error ${res.status}`); process.exit(1); }
    console.log(`Watching ${base} for alerts… (Ctrl+C to stop)`);
    const dec = new TextDecoder();
    let buf = '';
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const msg = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const ev = /^event: (.+)$/m.exec(msg)?.[1];
        const data = /^data: (.+)$/m.exec(msg)?.[1];
        if (ev && data && ev.startsWith('alert.')) console.log(`${new Date().toLocaleTimeString()}  ${ev === 'alert.created' ? 'NEW    ' : 'UPDATED'}  ${line(JSON.parse(data))}`);
      }
    }
    break;
  }
  default:
    console.log(`Usage:
  npm run dispatch -- list [status,status]     list alerts (urgent + oldest first)
  npm run dispatch -- show <id>                one alert with history
  npm run dispatch -- set <id> <status> [--team "Name"]
  npm run dispatch -- watch                    live feed of new/updated alerts
Statuses: pending → acknowledged → responding → resolved`);
}
