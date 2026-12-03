# DisasterEvac

[![CI](https://github.com/EzeRiii/DisasterEvac/actions/workflows/ci.yml/badge.svg)](https://github.com/EzeRiii/DisasterEvac/actions/workflows/ci.yml)
[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/EzeRiii/DisasterEvac)

Citizens use DisasterEvac to send their location to rescue teams in one tap, with no account. They can add headcount, needs, a note, a phone number and a photo. After sending, they watch the alert's status update live: **Pending → Acknowledged → Responding → Resolved**.

This is the full-stack version of the clickable prototype (`DisasterEvac-Prototype.html`). It includes:

- **Citizen web app** (`public/`). It keeps the prototype's screens and design, but uses real GPS, a real map, real sending with retries, real photo upload and live status.
- **REST API + live updates** (`server/`). It uses only Node.js built-ins: `http`, `node:sqlite` and Server-Sent Events.
- **SQLite database** (`data/disasterevac.db`). Every status change is recorded in an audit log.
- **Dispatcher CLI** (`scripts/dispatch.js`). Use it to list alerts, watch new ones arrive and move them through the statuses.

There are **no npm dependencies**. You need **Node.js 22.13 or newer** and nothing else.

---

## Quick start

```bash
cp .env.example .env        # optional; edit HOTLINE, DISPATCH_API_KEY, etc.
npm start                   # http://localhost:3000
npm test                    # API test suite (11 tests)
```

Open http://localhost:3000. The browser asks for your location.

Move an alert through its statuses from a second terminal:

```bash
npm run dispatch -- list
npm run dispatch -- set A-0001 acknowledged
npm run dispatch -- set A-0001 responding --team "Team Alpha"
npm run dispatch -- set A-0001 resolved
npm run dispatch -- watch          # live feed of new/updated alerts
```

The citizen's page updates the moment you run each command.

> `npm run dev` restarts the server whenever you edit a server file.

### Testing on a real phone

Browsers only share GPS with **HTTPS pages or `localhost`**. Over plain `http://192.168.x.x` the app still works, but it goes straight to "Place your pin" and explains why. To get GPS on a phone, use one of these:

- **Android + Chrome:** plug in by USB, open `chrome://inspect` on your PC, add port forwarding `3000 → localhost:3000`, then open `localhost:3000` on the phone.
- **Any phone:** run an HTTPS tunnel such as `cloudflared tunnel --url http://localhost:3000` or `ngrok http 3000`, and open the `https://` link it gives you. Set `TRUST_PROXY=1` so rate limiting sees real client IPs.

---

## How the prototype's demo controls map to the real app

| Prototype demo control | Real app |
|---|---|
| Location: Found / Blocked / Unavailable | Real `navigator.geolocation`. Blocked = permission denied. Unavailable = no GPS, timeout or non-HTTPS. Both lead to the pin screen. A "Taking too long?" link lets people skip ahead. |
| Low accuracy warning | Shown when the GPS accuracy is worse than ±100 m. The app keeps watching for a better fix while the screen is open. |
| Send result: fails / recovers | Real network errors. Retries back off at 3 s, 6 s, 12 s, 20 s, then every 30 s forever. "Try again now" retries immediately, and coming back online triggers a retry. To test, use DevTools → Network → Offline. |
| Photo upload fails at 60% | Real upload progress (XHR). On failure: "Connection lost at N%", with retry or skip. |
| Auto-advance status (7 s) | Replaced by real status changes from the API (`PATCH /api/alerts/:id`), pushed live over SSE. |
| Hotline number | `HOTLINE` in `.env`, served by `/api/config`. |
| Theme | Follows the phone's light/dark setting. Add `?theme=hivis`, `?theme=night` or `?theme=light` to force one. |

### What makes it reliable in a disaster

- **Retries never create duplicates.** Each alert carries a `clientId` (a UUID made on the phone). If a retry repeats an alert the server already saved, the server returns that same alert and token.
- **The alert survives closing the page.** A pending alert waits in `localStorage` (the "outbox") and resends when the page reopens. An accepted alert's status screen also comes back after a reload.
- **The location goes first; the photo follows.** Photos are shrunk on the phone (longest side 1600 px, JPEG) before upload.
- **Maps are optional.** Leaflet and OpenStreetMap tiles load in the background. If they can't load (offline, slow, blocked), the app uses the prototype's drawn map, and sending still works.
- **Works offline after the first visit.** A service worker caches the app shell, so the page still opens on a bad connection and can queue an alert.

---

## Project structure

```
server/
  index.js      starts the server, prints URL and key, handles shutdown
  app.js        routes, auth, rate limiting, photo upload, security headers
  db.js         SQLite schema + queries (alerts, alert_events, meta)
  validate.js   input validation, image type sniffing
  sse.js        Server-Sent Events hub (per-alert + dispatcher feed)
  static.js     static file server for public/
  config.js     environment settings
  http.js       JSON/body helpers, HttpError
public/
  index.html    all screens (template markup from the prototype)
  styles.css
  js/app.js     screen logic: GPS, pin, details, send/retry, photo, live status
  js/renderer.js  tiny template renderer used by the prototype
  js/api.js     fetch + XHR upload helpers
  js/maps.js    Leaflet loader with fallback
  js/photo.js   photo shrinking
  js/store.js   localStorage + UUID helpers
  sw.js         service worker (offline app shell)
scripts/dispatch.js   dispatcher CLI
test/api.test.js      node:test API suite
```

---

## API reference

Citizen endpoints need no account. When an alert is created, the server returns a **token** for it. That token unlocks reading the alert, its live stream and photo upload. Dispatcher endpoints need `Authorization: Bearer <DISPATCH_API_KEY>`. The dispatcher key also works on every citizen endpoint.

| Method & path | Who | What |
|---|---|---|
| `GET /api/health` | anyone | `{ ok, time }` |
| `GET /api/config` | anyone | hotline, default map centre, tile URL, max photo size, statuses |
| `POST /api/alerts` | citizen | Create an alert. Returns `201 { alert, token }`, or `200` with the same alert when the `clientId` repeats. |
| `GET /api/alerts/:id` | token / key | One alert |
| `GET /api/alerts/:id/stream?token=…` | token / key | SSE stream of `status` events (`{ id, status, team, updatedAt }`) |
| `PUT` or `POST /api/alerts/:id/photo` | token / key | Raw image bytes as the body (JPEG, PNG, WebP or HEIC, ≤ `MAX_PHOTO_MB`). Replaces any earlier photo. |
| `GET /api/alerts/:id/photo` | token / key | The photo |
| `GET /api/alerts?status=pending,acknowledged&limit=100` | key | List. Open alerts come first, then urgent, then oldest. |
| `PATCH /api/alerts/:id` | key | `{ "status": "acknowledged", "team": "Team Alpha" }`. Status can only move forward (`409` if not). |
| `GET /api/alerts/:id/events` | key | Audit history |
| `GET /api/stream` | key | SSE feed: `alert.created`, `alert.updated` |

Send the token as the `X-Alert-Token` header, or as `?token=` where headers aren't possible (EventSource, `<img>`).

**Create alert body.** Only `clientId`, `lat` and `lng` are required:

```json
{
  "clientId": "6f1c2e0a-…",
  "lat": 10.3157, "lng": 123.8854,
  "accuracy": 12,            // metres, or null when placed by pin
  "source": "gps",           // "gps" | "pin"
  "people": 3,               // 1–99
  "needs": ["medical", "trapped", "food", "evac"],
  "danger": true,
  "note": "Second floor, water rising",   // ≤ 280 chars
  "phone": "0917 123 4567"   // 7–15 digits, or ""
}
```

Errors look like `{ "error": "Some fields are invalid", "details": { "lat": "…" } }`, with status 400, 401, 404, 409, 413, 415 or 429.

**curl examples**

```bash
curl -X POST localhost:3000/api/alerts -H 'Content-Type: application/json' \
  -d '{"clientId":"demo-0001","lat":10.3157,"lng":123.8854,"accuracy":10}'

curl -X PATCH localhost:3000/api/alerts/A-0001 -H "Authorization: Bearer $DISPATCH_API_KEY" \
  -H 'Content-Type: application/json' -d '{"status":"acknowledged"}'
```

---

## Data model (SQLite)

- **alerts**: id, client_id (unique), lat, lng, accuracy, source, people, needs (JSON), danger, note, phone, status, team, photo_file/mime/bytes, created_at, updated_at, acknowledged_at, responding_at, resolved_at
- **alert_events**: one row per created / status / team / photo change, with actor (`citizen` or `dispatcher`) and time
- **meta**: server secret for alert tokens, and the generated dispatcher key if you didn't set one

Public IDs look like `A-0001`. Alert tokens are an HMAC of the alert id, so no token is stored and a retried create gets the same token back.

---

## Security notes

- Validation on every field, a 16 KB JSON body limit, and photo size limits. Photos are accepted only if their bytes are really an image, whatever the declared `Content-Type`.
- Rate limit: `RATE_LIMIT_MAX` new alerts per IP per `RATE_LIMIT_WINDOW_MIN` (retries don't count). Errors say to call the hotline.
- Strict Content-Security-Policy, `nosniff`, no referrer, no framing.
- The server does not store IP addresses.
- **Before real use:** serve over HTTPS (Caddy, nginx or a host such as Render/Fly), set a long random `DISPATCH_API_KEY`, use your own tile provider (OpenStreetMap's public tiles are for light use only), and back up `data/`.

## Deploying

Any host that runs Node 22.13+ works. Run `npm start`, keep `data/` on persistent storage, and set `TRUST_PROXY=1` behind a proxy.

- **Render (free demo):** click the button at the top, or **New → Blueprint** with this repo. `render.yaml` sets everything up. On the free plan the database is wiped whenever the service sleeps or redeploys.
- **Railway (keeps data):** **New Project → Deploy from GitHub repo**, then attach a volume with mount path `/app/data` and set `TRUST_PROXY=1` and `DISPATCH_API_KEY`.

GitHub Actions (`.github/workflows/ci.yml`) runs the tests on Node 22 and 24 for every push and pull request.

SQLite handles a single server well. To run several servers you'd move to PostgreSQL and use a shared pub/sub for the live updates.

## Ideas for next steps

- Dispatcher web dashboard (map of alerts, filters, one-click status), built on `GET /api/alerts` and `GET /api/stream`
- Per-responder accounts instead of one shared key
- SMS fallback for phones with no data, and push notifications for status changes
- Keep the photo in IndexedDB so it survives a page reload before upload
