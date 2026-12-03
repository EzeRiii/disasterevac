import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import { HttpError } from './http.js';

export const STATUSES = ['pending', 'acknowledged', 'responding', 'resolved'];
export const NEEDS = ['medical', 'trapped', 'food', 'evac'];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS alerts (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id       TEXT    NOT NULL UNIQUE,          -- idempotency key from the phone
  lat             REAL    NOT NULL,
  lng             REAL    NOT NULL,
  accuracy        REAL,                             -- metres; NULL when placed by pin
  source          TEXT    NOT NULL CHECK (source IN ('gps','pin')),
  people          INTEGER NOT NULL DEFAULT 1,
  needs           TEXT    NOT NULL DEFAULT '[]',    -- JSON array
  danger          INTEGER NOT NULL DEFAULT 0,
  note            TEXT    NOT NULL DEFAULT '',
  phone           TEXT    NOT NULL DEFAULT '',
  status          TEXT    NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending','acknowledged','responding','resolved')),
  team            TEXT,
  photo_file      TEXT,
  photo_mime      TEXT,
  photo_bytes     INTEGER,
  created_at      TEXT    NOT NULL,
  updated_at      TEXT    NOT NULL,
  acknowledged_at TEXT,
  responding_at   TEXT,
  resolved_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_alerts_status ON alerts(status, danger, created_at);

CREATE TABLE IF NOT EXISTS alert_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  alert_id   INTEGER NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
  type       TEXT    NOT NULL,       -- created | status | team | photo
  status     TEXT,
  detail     TEXT,
  actor      TEXT    NOT NULL,       -- citizen | dispatcher
  created_at TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_alert ON alert_events(alert_id);
`;

export const publicId = (id) => 'A-' + String(id).padStart(4, '0');
export const parsePublicId = (pid) => {
  const m = /^A-(\d{1,12})$/.exec(pid || '');
  return m ? Number(m[1]) : null;
};

export function toView(r) {
  return {
    id: publicId(r.id),
    status: r.status,
    lat: r.lat,
    lng: r.lng,
    accuracy: r.accuracy,
    source: r.source,
    people: r.people,
    needs: JSON.parse(r.needs),
    danger: !!r.danger,
    note: r.note,
    phone: r.phone,
    team: r.team,
    hasPhoto: !!r.photo_file,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    acknowledgedAt: r.acknowledged_at,
    respondingAt: r.responding_at,
    resolvedAt: r.resolved_at,
  };
}

export function openDb(file) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);

  const getMeta = db.prepare('SELECT value FROM meta WHERE key = ?');
  const setMeta = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  const meta = (key, make) => {
    const row = getMeta.get(key);
    if (row) return row.value;
    const value = make();
    setMeta.run(key, value);
    return value;
  };

  const q = {
    insert: db.prepare(`INSERT INTO alerts
      (client_id, lat, lng, accuracy, source, people, needs, danger, note, phone, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`),
    byClient: db.prepare('SELECT * FROM alerts WHERE client_id = ?'),
    byId: db.prepare('SELECT * FROM alerts WHERE id = ?'),
    event: db.prepare('INSERT INTO alert_events (alert_id, type, status, detail, actor, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
    events: db.prepare('SELECT type, status, detail, actor, created_at AS at FROM alert_events WHERE alert_id = ? ORDER BY id'),
    setPhoto: db.prepare('UPDATE alerts SET photo_file = ?, photo_mime = ?, photo_bytes = ?, updated_at = ? WHERE id = ?'),
  };

  const tx = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  };

  return {
    raw: db,
    close: () => db.close(),

    /** Persistent random secret, created on first run. */
    secret: () => meta('token_secret', () => crypto.randomBytes(32).toString('hex')),
    generatedDispatchKey: () => meta('dispatch_key', () => crypto.randomBytes(18).toString('base64url')),

    /** Inserts an alert, or returns the existing one for a repeated client_id. */
    createAlert(a) {
      return tx(() => {
        const existing = q.byClient.get(a.clientId);
        if (existing) return { row: existing, created: false };
        const now = new Date().toISOString();
        const r = q.insert.run(a.clientId, a.lat, a.lng, a.accuracy, a.source, a.people,
          JSON.stringify(a.needs), a.danger ? 1 : 0, a.note, a.phone, now, now);
        const id = Number(r.lastInsertRowid);
        q.event.run(id, 'created', 'pending', null, 'citizen', now);
        return { row: q.byId.get(id), created: true };
      });
    },

    get: (id) => q.byId.get(id) || null,

    list({ statuses, limit = 100 } = {}) {
      const where = statuses?.length ? `WHERE status IN (${statuses.map(() => '?').join(',')})` : '';
      const sql = `SELECT * FROM alerts ${where}
        ORDER BY CASE status WHEN 'resolved' THEN 1 ELSE 0 END, danger DESC, created_at ASC
        LIMIT ?`;
      return db.prepare(sql).all(...(statuses || []), limit);
    },

    /** Moves an alert forward through STATUSES and/or sets the team. */
    update(id, { status, team }, actor = 'dispatcher') {
      return tx(() => {
        const row = q.byId.get(id);
        if (!row) throw new HttpError(404, 'Alert not found');
        const now = new Date().toISOString();
        const sets = [];
        const args = [];
        let changed = false;
        if (status !== undefined && status !== row.status) {
          if (STATUSES.indexOf(status) < STATUSES.indexOf(row.status)) {
            throw new HttpError(409, `Cannot move an alert back from "${row.status}" to "${status}"`);
          }
          sets.push('status = ?', `${status}_at = COALESCE(${status}_at, ?)`);
          args.push(status, now);
          q.event.run(id, 'status', status, null, actor, now);
          changed = true;
        }
        if (team !== undefined && team !== row.team) {
          sets.push('team = ?');
          args.push(team);
          q.event.run(id, 'team', null, team, actor, now);
          changed = true;
        }
        if (changed) {
          sets.push('updated_at = ?');
          args.push(now, id);
          db.prepare(`UPDATE alerts SET ${sets.join(', ')} WHERE id = ?`).run(...args);
        }
        return { row: q.byId.get(id), changed };
      });
    },

    setPhoto(id, file, mime, bytes) {
      const now = new Date().toISOString();
      return tx(() => {
        q.setPhoto.run(file, mime, bytes, now, id);
        q.event.run(id, 'photo', null, `${bytes} bytes`, 'citizen', now);
        return q.byId.get(id);
      });
    },

    events: (id) => q.events.all(id),
  };
}
