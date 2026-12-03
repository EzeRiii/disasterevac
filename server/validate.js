import { NEEDS, STATUSES } from './db.js';
import { HttpError } from './http.js';

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

/** Validates and normalises a new-alert body. Throws 400 with per-field errors. */
export function validateAlert(b) {
  const errors = {};
  const out = {};

  if (typeof b.clientId !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(b.clientId)) errors.clientId = 'Required: 8-64 letters, digits or dashes';
  else out.clientId = b.clientId;

  if (!isNum(b.lat) || b.lat < -90 || b.lat > 90) errors.lat = 'Must be a number from -90 to 90';
  else out.lat = Math.round(b.lat * 1e6) / 1e6;

  if (!isNum(b.lng) || b.lng < -180 || b.lng > 180) errors.lng = 'Must be a number from -180 to 180';
  else out.lng = Math.round(b.lng * 1e6) / 1e6;

  if (b.accuracy == null) out.accuracy = null;
  else if (!isNum(b.accuracy) || b.accuracy < 0 || b.accuracy > 100000) errors.accuracy = 'Must be metres from 0 to 100000, or null';
  else out.accuracy = Math.round(b.accuracy);

  out.source = b.source ?? (out.accuracy == null ? 'pin' : 'gps');
  if (!['gps', 'pin'].includes(out.source)) errors.source = 'Must be "gps" or "pin"';

  out.people = b.people ?? 1;
  if (!Number.isInteger(out.people) || out.people < 1 || out.people > 99) errors.people = 'Must be a whole number from 1 to 99';

  out.needs = b.needs ?? [];
  if (!Array.isArray(out.needs) || out.needs.some((n) => !NEEDS.includes(n))) errors.needs = `Must be a list of: ${NEEDS.join(', ')}`;
  else out.needs = [...new Set(out.needs)];

  out.danger = b.danger ?? false;
  if (typeof out.danger !== 'boolean') errors.danger = 'Must be true or false';

  out.note = b.note ?? '';
  if (typeof out.note !== 'string') errors.note = 'Must be text';
  else {
    out.note = out.note.trim();
    if ([...out.note].length > 280) errors.note = 'Must be 280 characters or fewer';
  }

  out.phone = b.phone ?? '';
  if (typeof out.phone !== 'string') errors.phone = 'Must be text';
  else {
    out.phone = out.phone.trim();
    const digits = out.phone.replace(/\D/g, '').length;
    if (out.phone && (!/^[0-9+\-\s()]+$/.test(out.phone) || digits < 7 || digits > 15)) errors.phone = 'Must have 7 to 15 digits, or be empty';
  }

  if (Object.keys(errors).length) throw new HttpError(400, 'Some fields are invalid', errors);
  return out;
}

export function validatePatch(b) {
  const out = {};
  const errors = {};
  if (b.status !== undefined) {
    if (!STATUSES.includes(b.status)) errors.status = `Must be one of: ${STATUSES.join(', ')}`;
    else out.status = b.status;
  }
  if (b.team !== undefined) {
    if (b.team === null || b.team === '') out.team = null;
    else if (typeof b.team !== 'string' || b.team.trim().length > 80) errors.team = 'Must be text up to 80 characters, or null';
    else out.team = b.team.trim();
  }
  if (!Object.keys(errors).length && !Object.keys(out).length) errors.body = 'Send "status" and/or "team"';
  if (Object.keys(errors).length) throw new HttpError(400, 'Some fields are invalid', errors);
  return out;
}

/** Detects the image type from its first bytes; returns null if not an accepted image. */
export function sniffImage(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mime: 'image/png', ext: 'png' };
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  if (buf.length >= 12 && buf.toString('ascii', 4, 8) === 'ftyp' && /^(heic|heix|hevc|mif1|msf1)$/.test(buf.toString('ascii', 8, 12))) return { mime: 'image/heic', ext: 'heic' };
  return null;
}
