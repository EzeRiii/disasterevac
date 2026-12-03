import { DCLogic, mount } from './renderer.js';
import { api, uploadPhoto } from './api.js';
import { store, uuid } from './store.js';
import { preparePhoto, formatBytes } from './photo.js';
import { loadLeaflet, createMap, updatePreview } from './maps.js';

const DEFAULT_CONFIG = {
  hotline: '911',
  defaultCenter: { lat: 10.3157, lng: 123.8854 },
  tileUrl: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
  tileAttribution: '&copy; OpenStreetMap contributors',
  maxPhotoBytes: 10 * 1048576,
};

const NEEDS = [
  { id: 'medical', label: 'Medical help', icon: 'M12 5v14M5 12h14' },
  { id: 'trapped', label: 'Trapped', icon: 'M4 11h16v9H4zM8 11V8a4 4 0 018 0v3' },
  { id: 'food', label: 'Food & water', icon: 'M12 3s6 6.5 6 11a6 6 0 01-12 0c0-4.5 6-11 6-11z' },
  { id: 'evac', label: 'Evacuation', icon: 'M5 12h14M13 6l6 6-6 6' },
];

const STATUSES = ['pending', 'acknowledged', 'responding', 'resolved'];
const STAT = [
  { name: 'Pending', short: 'Pending', desc: 'Waiting for a responder to accept' },
  { name: 'Acknowledged', short: 'Accepted', desc: 'A rescue team accepted your alert' },
  { name: 'Responding', short: 'On the way', desc: 'The team is on the way to you' },
  { name: 'Resolved', short: 'Resolved', desc: 'Help has reached you' },
];

const RETRY_DELAYS = [3, 6, 12, 20, 30]; // seconds; the last one repeats forever
const FORM_KEYS = ['lat', 'lng', 'acc', 'source', 'count', 'needs', 'danger', 'note', 'phone'];

function pickTheme() {
  const q = new URLSearchParams(location.search).get('theme');
  if (q === 'hivis') return 'Hi-vis';
  if (q === 'night') return 'Night';
  if (q === 'light') return 'Midnight & amber';
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'Night' : 'Midnight & amber';
}

class Component extends DCLogic {
  constructor(props) {
    super(props);
    this.timers = [];
    this.drag = null;
    this.leaf = null;
    this.watchId = null;
    this.es = null;
    this.pollIv = null;
    this.active = null; // { id, token } once the server accepted the alert
    this.config = { ...DEFAULT_CONFIG, ...(store.get('config') || {}) };
    this.mapRef = (el) => { this.mapEl = el; };
    this.previewRef = (el) => this.attachMap('preview', el);
    this.pinRef = (el) => this.attachMap('pin', el);
    this.state = this.fresh();
  }

  fresh() {
    const c = this.config.defaultCenter;
    return {
      screen: 'locating', lat: c.lat, lng: c.lng, acc: null, source: 'gps',
      baseLat: c.lat, baseLng: c.lng, pinLat: c.lat, pinLng: c.lng, zoom: 1, pinZoom: 17,
      pinMode: 'manual', from: 'location', dragging: false, pinFull: false, mapW: 350, mapH: 300,
      mapsReady: !!window.L?.map, mapsFailed: false,
      danger: false, count: 1, needs: [], note: '', phone: '', phoneErr: false,
      photo: null, photoErr: '', preparingPhoto: false, photoUploaded: false, photoFailMsg: '',
      clientId: uuid(), inFlight: true, photoPct: 0, attempt: 0, trying: false, retryLeft: 0, retryTotal: 1, fatal: '',
      alertId: '', status: 'pending', statusAt: null, team: null, live: false, gone: false,
    };
  }

  // ---------------- lifecycle ----------------
  componentDidMount() {
    this.loadConfig();
    loadLeaflet()
      .then(() => this.setState({ mapsReady: true }))
      .catch(() => this.setState({ mapsFailed: true }));
    addEventListener('online', () => {
      if (this.state.screen === 'failed' && !this.state.trying && !this.state.fatal) this.attemptSend();
      if (this.state.screen === 'sent' && this.active) this.connectStatus();
    });
    matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => this.forceUpdate());

    // Resume where the person left off: an accepted alert, or one still waiting to send.
    const active = store.get('active');
    const outbox = store.get('outbox');
    if (active?.id && active?.token) {
      this.active = { id: active.id, token: active.token };
      this.setState({ ...active.form, alertId: active.id, photoUploaded: !!active.photoUploaded, screen: 'sent' }, () => this.connectStatus());
    } else if (outbox?.payload) {
      this.setState({ ...outbox.form, clientId: outbox.payload.clientId }, () => this.startSend());
    } else {
      this.locate();
    }
  }

  componentDidUpdate() {
    if (this.leaf && !this.leaf.host.isConnected) this.detachMap();
    if (this.leaf?.kind === 'preview') updatePreview(this.leaf, this.state.lat, this.state.lng, this.state.acc);
    if (this.state.screen !== 'location') this.stopWatch();
    this.measure();
  }

  async loadConfig() {
    try {
      const cfg = await api('/api/config', { timeout: 8000 });
      this.config = { ...DEFAULT_CONFIG, ...cfg };
      store.set('config', this.config);
      this.forceUpdate();
    } catch { /* keep cached/default config */ }
  }

  later(fn, ms) { const t = setTimeout(fn, ms); this.timers.push(t); return t; }
  every(fn, ms) { const t = setInterval(fn, ms); this.timers.push(t); return t; }
  clearTimers() { this.timers.forEach((t) => { clearTimeout(t); clearInterval(t); }); this.timers = []; }

  formSnapshot() {
    const s = this.state;
    const out = {};
    FORM_KEYS.forEach((k) => { out[k] = s[k]; });
    return out;
  }

  // ---------------- location ----------------
  locate() {
    this.stopWatch();
    if (!navigator.geolocation || !window.isSecureContext) {
      this.later(() => this.toPin('unavailable'), 300);
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (p) => {
        if (this.state.screen !== 'locating') return;
        const fix = { lat: p.coords.latitude, lng: p.coords.longitude, acc: Math.max(1, Math.round(p.coords.accuracy)) };
        store.set('lastLoc', { lat: fix.lat, lng: fix.lng });
        this.setState({ screen: 'location', source: 'gps', ...fix }, () => this.startWatch());
      },
      (err) => {
        if (this.state.screen !== 'locating') return;
        this.toPin(err.code === 1 ? 'blocked' : 'unavailable');
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 },
    );
  }

  /** Keeps improving the fix while the person looks at the "Location found" screen. */
  startWatch() {
    if (!navigator.geolocation || this.watchId != null) return;
    this.watchId = navigator.geolocation.watchPosition((p) => {
      const s = this.state;
      if (s.screen !== 'location' || s.source !== 'gps') return;
      const acc = Math.max(1, Math.round(p.coords.accuracy));
      if (s.acc && acc >= s.acc * 0.8) return;
      store.set('lastLoc', { lat: p.coords.latitude, lng: p.coords.longitude });
      this.setState({ lat: p.coords.latitude, lng: p.coords.longitude, acc });
    }, () => {}, { enableHighAccuracy: true, maximumAge: 0 });
  }

  stopWatch() {
    if (this.watchId != null) { navigator.geolocation.clearWatch(this.watchId); this.watchId = null; }
  }

  toPin(pinMode) {
    const last = store.get('lastLoc');
    const c = last || this.config.defaultCenter;
    this.setState({
      screen: 'pin', pinMode, pinLat: c.lat, pinLng: c.lng, baseLat: c.lat, baseLng: c.lng,
      zoom: 1, pinZoom: last ? 17 : 13, acc: null, pinFull: false,
    });
  }

  usePin(next) {
    this.setState((s) => ({ lat: s.pinLat, lng: s.pinLng, acc: null, source: 'pin', from: 'pin', pinFull: false }), next);
  }

  fmt(lat, lng) {
    return Math.abs(lat).toFixed(4) + '° ' + (lat >= 0 ? 'N' : 'S') + ', ' + Math.abs(lng).toFixed(4) + '° ' + (lng >= 0 ? 'E' : 'W');
  }

  // ---------------- maps ----------------
  attachMap(kind, host) {
    if (this.leaf && this.leaf.host === host) return;
    this.detachMap();
    const s = this.state;
    const pin = kind === 'pin';
    try {
      this.leaf = createMap(window.L, host, {
        kind,
        lat: pin ? s.pinLat : s.lat,
        lng: pin ? s.pinLng : s.lng,
        acc: s.acc,
        zoom: pin ? s.pinZoom : 17,
        full: pin && s.pinFull,
        tileUrl: this.config.tileUrl,
        attribution: this.config.tileAttribution,
        label: 'Map. Drag or use arrow keys to move it under the pin.',
        onMove: (lat, lng, zoom) => this.setState({ pinLat: lat, pinLng: lng, pinZoom: zoom }),
      });
    } catch {
      this.leaf = null;
      this.setState({ mapsReady: false, mapsFailed: true });
    }
  }

  detachMap() {
    if (!this.leaf) return;
    try { this.leaf.map.remove(); } catch { /* already gone */ }
    this.leaf = null;
  }

  measure() {
    const el = this.mapEl;
    if (!el || !el.isConnected) return;
    const w = el.clientWidth;
    const h = el.clientHeight;
    if (w && h && (w !== this.state.mapW || h !== this.state.mapH)) this.setState({ mapW: w, mapH: h });
  }

  /** Fallback (drawn) map: dragging moves the pin. ~2 m per pixel at zoom 1. */
  movePin(dx, dy) {
    const k = 0.00002 / this.state.zoom;
    this.setState((s) => ({ pinLng: s.pinLng - dx * k, pinLat: s.pinLat + dy * k }));
  }

  // ---------------- sending ----------------
  startSend() {
    this.clearTimers();
    this.stopWatch();
    const s = this.state;
    const digits = s.phone.replace(/\D/g, '').length;
    const payload = {
      clientId: s.clientId,
      lat: s.lat,
      lng: s.lng,
      accuracy: s.acc,
      source: s.source,
      people: s.count,
      needs: s.needs,
      danger: s.danger,
      note: s.note.trim(),
      phone: digits >= 7 && digits <= 15 ? s.phone.trim() : '',
    };
    store.set('outbox', { payload, form: this.formSnapshot() });
    this.setState({ screen: 'sending', inFlight: true, attempt: 0, trying: false, photoPct: 0, fatal: '' }, () => this.attemptSend());
  }

  async attemptSend() {
    if (this.sendingNow) return;
    const box = store.get('outbox');
    if (!box) return;
    this.sendingNow = true;
    this.clearTimers();
    const attempt = this.state.attempt + 1;
    this.setState({ attempt, trying: true });
    try {
      const res = await api('/api/alerts', { method: 'POST', body: box.payload });
      this.active = { id: res.alert.id, token: res.token };
      store.set('active', { id: res.alert.id, token: res.token, form: box.form });
      store.remove('outbox');
      this.setState({ alertId: res.alert.id, status: res.alert.status, statusAt: res.alert.updatedAt, team: res.alert.team, trying: false });
      this.alertSent();
    } catch (e) {
      // 4xx (other than timeouts/rate limits) won't fix itself by retrying.
      const fatal = e.status >= 400 && e.status < 500 && ![408, 425, 429].includes(e.status);
      this.scheduleRetry(attempt, fatal ? e.message : '', e.status === 429 ? e.data?.details?.retryAfter : null);
    } finally {
      this.sendingNow = false;
    }
  }

  scheduleRetry(attempt, fatal, minDelay) {
    let total = RETRY_DELAYS[Math.min(attempt - 1, RETRY_DELAYS.length - 1)];
    if (minDelay) total = Math.max(total, Math.min(minDelay, 600));
    this.setState({ screen: 'failed', trying: false, fatal, retryTotal: total, retryLeft: fatal ? 0 : total });
    if (fatal) return;
    this.every(() => {
      const left = this.state.retryLeft - 1;
      if (left <= 0) this.attemptSend();
      else this.setState({ retryLeft: left });
    }, 1000);
  }

  alertSent() {
    this.clearTimers();
    if (this.state.photo) this.setState({ screen: 'sending', inFlight: false }, () => this.uploadPhotoNow());
    else this.toSent();
  }

  uploadPhotoNow() {
    const photo = this.state.photo;
    if (!photo || !this.active) return this.toSent();
    this.setState({ screen: 'sending', inFlight: false, photoPct: 0 });
    uploadPhoto(this.active.id, this.active.token, photo.file, (pct) => this.setState({ photoPct: pct }))
      .then(() => {
        const active = store.get('active');
        if (active) store.set('active', { ...active, photoUploaded: true });
        this.setState({ photoPct: 100, photoUploaded: true });
        this.later(() => this.toSent(), 350);
      })
      .catch((e) => {
        const msg = e.status === 413 ? 'Photo is too large for the server'
          : e.status === 415 ? 'This file type isn’t supported'
            : `Connection lost at ${this.state.photoPct}%`;
        this.setState({ screen: 'photoFailed', photoFailMsg: msg });
      });
  }

  toSent() {
    this.clearTimers();
    this.setState({ screen: 'sent' });
    this.connectStatus();
  }

  // ---------------- live status ----------------
  connectStatus() {
    this.disconnectStatus();
    if (!this.active) return;
    const { id, token } = this.active;
    if ('EventSource' in window) {
      const es = new EventSource(`/api/alerts/${encodeURIComponent(id)}/stream?token=${encodeURIComponent(token)}`);
      es.addEventListener('status', (ev) => { try { this.applyStatus(JSON.parse(ev.data)); } catch { /* ignore */ } });
      es.onopen = () => this.setState({ live: true });
      es.onerror = () => this.setState({ live: false });
      this.es = es;
    }
    // Polling backs up the stream (proxies that buffer SSE, closed streams, old browsers).
    this.pollIv = setInterval(() => {
      if (this.es && this.es.readyState === 2 && this.state.status !== 'resolved') this.connectStatus();
      else if (!this.state.live) this.refreshStatus();
    }, 15000);
    this.refreshStatus();
  }

  disconnectStatus() {
    if (this.es) { this.es.close(); this.es = null; }
    if (this.pollIv) { clearInterval(this.pollIv); this.pollIv = null; }
  }

  async refreshStatus() {
    if (!this.active) return;
    try {
      const { alert } = await api(`/api/alerts/${encodeURIComponent(this.active.id)}`, { token: this.active.token, timeout: 10000 });
      this.applyStatus(alert);
    } catch (e) {
      if (e.status === 404 || e.status === 401) { this.disconnectStatus(); this.setState({ gone: true, live: false }); }
    }
  }

  applyStatus(d) {
    this.setState({ status: d.status, statusAt: d.updatedAt, team: d.team ?? null });
    if (d.status === 'resolved') { this.disconnectStatus(); this.setState({ live: false }); }
  }

  reset() {
    this.clearTimers();
    this.disconnectStatus();
    this.active = null;
    store.remove('active');
    store.remove('outbox');
    if (this.state.photo) URL.revokeObjectURL(this.state.photo.url);
    this.setState({ ...this.fresh(), mapsReady: this.state.mapsReady, mapsFailed: this.state.mapsFailed }, () => this.locate());
  }

  // ---------------- view model ----------------
  theme() {
    const lightSt = [['#FEE2E2', '#7F1D1D', '#B91C1C'], ['#FEF3C7', '#78350F', '#B45309'], ['#DBEAFE', '#1E3A8A', '#1D4ED8'], ['#CCFBF1', '#134E4A', '#0F766E']];
    const T = {
      Night: { bg: '#070B14', band: '#0F1729', bandText: '#F1F5F9', bandMuted: '#A3B1C6', pillBg: 'transparent', pillBorder: '#334155', pillText: '#CBD5E1',
        accent: '#60A5FA', accentIcon: '#60A5FA', track: '#1E293B', surface: '#131C2E', border: '#26324A', seg: '#26324A', text: '#F1F5F9', muted: '#A3B1C6',
        ctl: '#64748B', inputBg: '#0F1729', secBg: 'transparent', secText: '#F1F5F9', secBorder: '#94A3B8', priBg: '#2563EB', priText: '#FFFFFF',
        red: '#DC2626', redGlow: 'rgba(239,68,68,.35)', link: '#93C5FD', focus: '#93C5FD', map: '#121A2B', mapBlock: '#1C2740', mapWater: '#16324F', mapRoad: '#2A3752',
        pin: '#60A5FA', pinStroke: '#0F1729', acc: '#60A5FA', chipBg: '#1E3A5F', chipBorder: '#60A5FA', chipIcon: '#93C5FD',
        dangerBg: '#3A1218', dangerBorder: '#EF4444', dangerText: '#FECACA', okBg: '#14532D', okFg: '#86EFAC', warnBg: '#2E2208', warnBorder: '#B45309', warnText: '#FCD34D',
        errText: '#FCA5A5', footShadow: 'rgba(0,0,0,.5)', cardShadow: 'none', skA: '#1A2336', skB: '#243049', live: '#86EFAC',
        st: [['#3A1218', '#FECACA', '#EF4444'], ['#2E2208', '#FCD34D', '#F59E0B'], ['#1E3A5F', '#BFDBFE', '#60A5FA'], ['#0F3B36', '#99F6E4', '#2DD4BF']] },
      'Midnight & amber': { bg: '#F5F3EE', band: '#0B1220', bandText: '#FFFFFF', bandMuted: '#C9CED8', pillBg: '#1A1F2B', pillBorder: '#4B4A3A', pillText: '#FCD34D',
        accent: '#F59E0B', accentIcon: '#F59E0B', track: '#273041', surface: '#FFFFFF', border: '#DCD6C9', seg: '#ECE8DF', text: '#0B1220', muted: '#525A6B',
        ctl: '#6B7280', inputBg: '#FFFFFF', secBg: '#0B1220', secText: '#FFFFFF', secBorder: '#0B1220', priBg: '#F59E0B', priText: '#0B1220',
        red: '#C81E1E', redGlow: 'rgba(200,30,30,.3)', link: '#92400E', focus: '#B45309', map: '#ECE8DF', mapBlock: '#DCD6C9', mapWater: '#C8DCEB', mapRoad: '#FFFFFF',
        pin: '#0B1220', pinStroke: '#F59E0B', acc: '#B45309', chipBg: '#FEF3C7', chipBorder: '#B45309', chipIcon: '#92400E',
        dangerBg: '#FEE2E2', dangerBorder: '#C81E1E', dangerText: '#7F1D1D', okBg: '#DCFCE7', okFg: '#166534', warnBg: '#FEF3C7', warnBorder: '#B45309', warnText: '#78350F',
        errText: '#7F1D1D', footShadow: 'rgba(11,18,32,.1)', cardShadow: '0 10px 28px rgba(11,18,32,.16)', skA: '#E7E2D8', skB: '#F5F3EE', live: '#86EFAC', st: lightSt },
      'Hi-vis': { bg: '#FAFAF7', band: '#FACC15', bandText: '#111111', bandMuted: '#3A3200', pillBg: '#111111', pillBorder: '#111111', pillText: '#FACC15',
        accent: '#111111', accentIcon: '#111111', track: 'rgba(17,17,17,.2)', surface: '#FFFFFF', border: '#111111', seg: '#E5E5DF', text: '#111111', muted: '#44443E',
        ctl: '#111111', inputBg: '#FFFFFF', secBg: '#FFFFFF', secText: '#111111', secBorder: '#111111', priBg: '#111111', priText: '#FACC15',
        red: '#DC2626', redGlow: 'rgba(220,38,38,.3)', link: '#111111', focus: '#111111', map: '#EDEDE8', mapBlock: '#D6D6CE', mapWater: '#BFDBFE', mapRoad: '#FFFFFF',
        pin: '#111111', pinStroke: '#FACC15', acc: '#111111', chipBg: '#FEF9C3', chipBorder: '#111111', chipIcon: '#111111',
        dangerBg: '#FEE2E2', dangerBorder: '#DC2626', dangerText: '#7F1D1D', okBg: '#DCFCE7', okFg: '#166534', warnBg: '#FEF3C7', warnBorder: '#111111', warnText: '#3A3200',
        errText: '#7F1D1D', footShadow: 'rgba(17,17,17,.1)', cardShadow: 'none', skA: '#E5E5DF', skB: '#F4F4EF', live: '#16A34A', st: lightSt },
    };
    this.themeName = pickTheme();
    return T[this.themeName];
  }

  renderVals() {
    const s = this.state;
    const th = this.theme();
    const vars = [];
    Object.keys(th).forEach((k) => { if (k !== 'st') vars.push('--' + k + ':' + th[k]); });
    th.st.forEach((c, i) => { vars.push('--st' + i + 'bg:' + c[0], '--st' + i + 'fg:' + c[1], '--st' + i + 'dot:' + c[2]); });

    const coords = this.fmt(s.lat, s.lng);
    const coordsAcc = s.acc ? coords + ' · ±' + s.acc + '\u00A0m' : coords + ' · pin';
    const needItems = NEEDS.map((n) => {
      const on = s.needs.includes(n.id);
      return {
        label: n.label, pressed: on ? 'true' : 'false', icon: on ? 'M5 12l5 5 9-10' : n.icon,
        iconStyle: on ? 'color:var(--chipIcon);stroke-width:2.6' : 'color:var(--text)',
        style: on ? 'background:var(--chipBg);border:2px solid var(--chipBorder)' : 'background:var(--surface);border:2px solid var(--ctl)',
        toggle: () => this.setState((st) => ({ needs: st.needs.includes(n.id) ? st.needs.filter((x) => x !== n.id) : st.needs.concat(n.id) })),
      };
    });
    const needLabels = NEEDS.filter((n) => s.needs.includes(n.id)).map((n) => n.label);
    const parts = [s.count + (s.count === 1 ? ' person' : ' people')];
    if (needLabels.length) parts.push(needLabels.join(', '));
    if (s.danger) parts.push('Urgent');
    if (s.photo) parts.push('1 photo');

    const ci = Math.max(0, STATUSES.indexOf(s.status));
    const track = STAT.map((t, i) => ({
      name: t.short, ariaCurrent: i === ci ? 'step' : 'false',
      barStyle: i <= ci ? 'background:var(--st' + ci + 'dot)' : 'background:var(--seg)',
      labelStyle: i === ci ? 'font-weight:800;color:var(--text)' : (i < ci ? 'font-weight:600;color:var(--text)' : 'color:var(--muted)'),
    }));

    const z = s.zoom;
    const ox = (z * (s.baseLng - s.pinLng)) / 0.00002;
    const oy = (z * (s.pinLat - s.baseLat)) / 0.00002;
    const digits = s.phone.replace(/\D/g, '').length;
    const hotline = this.config.hotline || '911';
    const left = 280 - s.note.length;
    const hasPhoto = !!s.photo;
    const photoSize = s.photo ? formatBytes(s.photo.file.size) : '';
    const statusTime = s.statusAt ? new Date(s.statusAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
    const hasLeaflet = s.mapsReady && !!window.L?.map;
    const pinCoords = this.fmt(s.pinLat, s.pinLng);

    return {
      themeVars: vars.join(';'), isHivis: this.themeName === 'Hi-vis',
      isLocating: s.screen === 'locating', isLocation: s.screen === 'location',
      isPinNormal: s.screen === 'pin' && !s.pinFull, isPinFull: s.screen === 'pin' && s.pinFull,
      isDetails: s.screen === 'details', isSending: s.screen === 'sending', isFailed: s.screen === 'failed',
      isPhotoFailed: s.screen === 'photoFailed', isSent: s.screen === 'sent',

      // maps
      useLeaflet: hasLeaflet, noLeaflet: !hasLeaflet, showMapFallbackNote: !hasLeaflet && s.mapsFailed,
      mapRef: this.mapRef, previewRef: this.previewRef, pinRef: this.pinRef,
      expandMap: () => this.setState({ pinFull: true }), collapseMap: () => this.setState({ pinFull: false }),
      coords, coordsAcc, mapLabel: 'Map showing your detected location at ' + coordsAcc,
      accRadius: s.acc ? Math.min(90, 22 + s.acc * 0.45) : 0, lowAcc: !!s.acc && s.acc > 100,
      manualPin: () => this.toPin('manual'),
      sendNow: () => this.startSend(),
      toDetailsFromLoc: () => this.setState({ screen: 'details', from: 'location' }),
      adjustPin: () => this.setState((st) => ({ screen: 'pin', pinMode: 'adjust', pinLat: st.lat, pinLng: st.lng, baseLat: st.lat, baseLng: st.lng, zoom: 1, pinZoom: 18, pinFull: false })),
      pinBlocked: s.pinMode === 'blocked', pinUnavailable: s.pinMode === 'unavailable',
      pinUnavailText: window.isSecureContext ? 'Location isn’t available on this device.' : 'Location needs a secure (https) connection. Place your pin by hand.',
      pinSub: s.pinMode === 'adjust' ? 'Drag the map so the pin is where you are.' : 'Move the map to where you are.',
      pinCoords,
      pinMapLabel: 'Map with your pin at ' + pinCoords + '. Drag or use arrow keys to move the map.',
      patternTf: 'translate(' + (s.mapW / 2 + ox).toFixed(1) + ' ' + (s.mapH / 2 + oy).toFixed(1) + ') scale(' + z + ') translate(-175 -150)',
      mapCursor: s.dragging ? 'grabbing' : 'grab',
      dragStart: (e) => { this.drag = { x: e.clientX, y: e.clientY }; try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ } this.setState({ dragging: true }); },
      dragMove: (e) => { if (!this.drag) return; const dx = e.clientX - this.drag.x; const dy = e.clientY - this.drag.y; this.drag = { x: e.clientX, y: e.clientY }; this.movePin(dx, dy); },
      dragEnd: () => { this.drag = null; this.setState({ dragging: false }); },
      mapKey: (e) => {
        if (e.key === 'Escape' && this.state.pinFull) { this.setState({ pinFull: false }); return; }
        if (this.leaf) return; // Leaflet handles arrows and +/- itself
        const m = { ArrowLeft: [24, 0], ArrowRight: [-24, 0], ArrowUp: [0, 24], ArrowDown: [0, -24] }[e.key];
        if (m) { e.preventDefault(); this.movePin(m[0], m[1]); }
      },
      zoomIn: () => { if (this.leaf?.kind === 'pin') this.leaf.map.zoomIn(); else this.setState((st) => ({ zoom: Math.min(4, st.zoom * 1.5) })); },
      zoomOut: () => { if (this.leaf?.kind === 'pin') this.leaf.map.zoomOut(); else this.setState((st) => ({ zoom: Math.max(0.5, st.zoom / 1.5) })); },
      sendFromPin: () => this.usePin(() => this.startSend()),
      toDetailsFromPin: () => this.usePin(() => this.setState({ screen: 'details' })),

      // details
      danger: s.danger, toggleDanger: () => this.setState((st) => ({ danger: !st.danger })),
      dangerStyle: s.danger ? 'background:var(--dangerBg);border:2px solid var(--dangerBorder);color:var(--dangerText)' : 'background:var(--surface);border:2px solid var(--ctl);color:var(--text)',
      count: s.count, atMin: s.count <= 1, atMax: s.count >= 99,
      dec: () => this.setState((st) => ({ count: Math.max(1, st.count - 1) })),
      inc: () => this.setState((st) => ({ count: Math.min(99, st.count + 1) })),
      needItems, needText: needLabels.length ? needLabels.join(', ') : 'Not specified',
      note: s.note, onNote: (e) => this.setState({ note: e.target.value.slice(0, 280) }),
      showLeft: s.note.length >= 240, leftText: left + ' left',
      phone: s.phone, phoneErr: s.phoneErr, phoneInvalid: s.phoneErr ? 'true' : 'false',
      phoneBorder: s.phoneErr ? 'border:2px solid var(--dangerBorder)' : 'border:2px solid var(--ctl)',
      onPhone: (e) => this.setState({ phone: e.target.value.replace(/[^0-9+\-\s()]/g, ''), phoneErr: false }),
      phoneValid: digits >= 7 && digits <= 15,
      phoneBlur: () => this.setState({ phoneErr: digits > 0 && (digits < 7 || digits > 15) }),
      hasPhoto, noPhoto: !hasPhoto && !s.preparingPhoto, preparingPhoto: s.preparingPhoto,
      photoUrl: s.photo ? s.photo.url : '', photoName: s.photo ? s.photo.file.name : '', photoSize, photoErr: s.photoErr,
      onPhoto: async (e) => {
        const f = e.target.files && e.target.files[0];
        e.target.value = '';
        if (!f) return;
        if (!/^image\//.test(f.type) && f.type) { this.setState({ photoErr: 'Choose an image file.' }); return; }
        this.setState({ preparingPhoto: true, photoErr: '' });
        const file = await preparePhoto(f);
        if (file.size > this.config.maxPhotoBytes) {
          this.setState({ preparingPhoto: false, photoErr: `This photo is too large (${formatBytes(file.size)}). Try another.` });
          return;
        }
        this.setState({ preparingPhoto: false, photo: { file, url: URL.createObjectURL(file) } });
      },
      removePhoto: () => { URL.revokeObjectURL(s.photo.url); this.setState({ photo: null, photoErr: '' }); },
      back: () => this.setState({ screen: s.from === 'pin' ? 'pin' : 'location' }),
      sendDetails: () => {
        if (digits > 0 && (digits < 7 || digits > 15)) { this.setState({ phoneErr: true }); document.getElementById('ph')?.focus(); return; }
        this.startSend();
      },
      summary: parts.join(' · '),

      // sending / failed
      sendTitle: s.inFlight ? 'Sending your alert…' : 'Alert sent',
      sendSub: s.inFlight ? 'This takes a few seconds.' : 'Now uploading your photo.',
      alertInFlight: s.inFlight, alertDone: !s.inFlight, alertId: s.alertId,
      step2Border: hasPhoto ? 'border-bottom:1px solid var(--border)' : '',
      photoPct: s.photoPct, sendBtn: s.inFlight ? 'Sending…' : 'Uploading photo…',
      attempt: s.attempt, trying: s.trying,
      failSub: s.fatal ? s.fatal : (navigator.onLine === false ? 'You’re offline. We’ll keep trying.' : 'No connection to the server. We’ll keep trying.'),
      retryLabel: s.trying ? 'Trying now…' : (s.fatal ? 'Not retrying automatically' : 'Retrying in ' + s.retryLeft + ' s'),
      retryShort: s.trying ? 'Trying now…' : (s.fatal ? 'Tap to try once more' : 'Or wait: auto-retry in ' + s.retryLeft + ' s'),
      retryPct: s.trying ? 100 : (s.fatal ? 0 : Math.round((100 * (s.retryTotal - s.retryLeft)) / s.retryTotal)),
      tryNow: () => this.attemptSend(),
      hotline, hotlineHref: 'tel:' + hotline.replace(/[^0-9+]/g, ''),
      retryPhoto: () => this.uploadPhotoNow(),
      photoFailMsg: s.photoFailMsg,
      skipPhoto: () => this.setState({ photo: null }, () => this.toSent()),

      // sent
      sentSub: ci === 0 ? 'rescue teams can see you' : (ci === 3 ? 'resolved' : (s.team ? s.team + ' is on it' : 'a team is on it')),
      statusName: STAT[ci].name,
      statusDesc: s.team && ci > 0 && ci < 3 ? STAT[ci].desc.replace(/^(A rescue team|The team)/, s.team) : STAT[ci].desc,
      statusTime,
      statusBoxStyle: 'background:var(--st' + ci + 'bg);color:var(--st' + ci + 'fg)',
      st0: ci === 0, st1: ci === 1, st2: ci === 2, st3: ci === 3,
      liveText: ci === 3 ? 'Closed' : (s.live ? 'Live' : 'Reconnecting…'),
      liveDot: s.live ? 'var(--live)' : '#94A3B8',
      sentFootnote: s.gone ? 'This alert is no longer on the server. Report again if you still need help.'
        : (ci === 3 ? 'Glad help reached you. Stay safe.' : 'Keep this page open. The status updates here, even after a reload.'),
      hasNote: s.note.trim().length > 0, track, photoUploaded: s.photoUploaded,
      reset: () => this.reset(),
    };
  }
}

mount(Component, document.getElementById('app'), document.getElementById('tpl'), {});

if ('serviceWorker' in navigator && window.isSecureContext) {
  addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
}
