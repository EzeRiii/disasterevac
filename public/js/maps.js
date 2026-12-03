/*
 * Loads Leaflet from a CDN without blocking the app. If it can't load
 * (offline, blocked, slow network) the app keeps using its built-in
 * drawn map, so sending an alert never depends on map tiles.
 */
const VERSION = '1.9.4';
const BASE = `https://cdnjs.cloudflare.com/ajax/libs/leaflet/${VERSION}`;
let loading = null;

export function loadLeaflet(timeoutMs = 8000) {
  if (window.L?.map) return Promise.resolve(window.L);
  if (loading) return loading;
  loading = new Promise((resolve, reject) => {
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = `${BASE}/leaflet.min.css`;
    css.crossOrigin = '';
    document.head.appendChild(css);

    const s = document.createElement('script');
    s.src = `${BASE}/leaflet.min.js`;
    s.async = true;
    s.crossOrigin = '';
    const timer = setTimeout(() => reject(new Error('Leaflet timed out')), timeoutMs);
    s.onload = () => { clearTimeout(timer); window.L?.map ? resolve(window.L) : reject(new Error('Leaflet missing')); };
    s.onerror = () => { clearTimeout(timer); reject(new Error('Leaflet failed to load')); };
    document.head.appendChild(s);
  });
  loading.catch(() => { loading = null; });
  return loading;
}

const cssVar = (el, name) => getComputedStyle(el).getPropertyValue(name).trim();

/**
 * Creates a Leaflet map inside `host` (a data-keep element).
 * kind 'preview': static map with accuracy circle. kind 'pin': draggable, the
 * fixed pin overlay in the page marks the map centre.
 */
export function createMap(L, host, { kind, lat, lng, acc, zoom, tileUrl, attribution, full, onMove, label }) {
  const el = document.createElement('div');
  el.style.cssText = 'position:absolute;inset:0;background:var(--map)';
  host.appendChild(el);
  const interactive = kind === 'pin';
  const map = L.map(el, {
    zoomControl: false,
    attributionControl: true,
    dragging: interactive,
    touchZoom: interactive ? 'center' : false,
    scrollWheelZoom: interactive ? 'center' : false,
    doubleClickZoom: interactive ? 'center' : false,
    boxZoom: false,
    keyboard: interactive,
    tap: false,
  }).setView([lat, lng], zoom);
  map.attributionControl.setPrefix(false);
  L.tileLayer(tileUrl, { maxZoom: 19, attribution }).addTo(map);
  if (full) el.classList.add('leaf-full');

  const view = { host, map, kind, lat, lng, acc, circle: null, dot: null };
  if (interactive) {
    el.setAttribute('role', 'application');
    el.setAttribute('aria-label', label);
    map.on('move', () => { const c = map.getCenter(); onMove(c.lat, c.lng, map.getZoom()); });
  } else {
    const color = cssVar(host, '--acc') || '#B45309';
    view.circle = L.circle([lat, lng], { radius: acc || 0, color, weight: 2, fillOpacity: 0.16, interactive: false }).addTo(map);
    view.dot = L.circleMarker([lat, lng], {
      radius: 10, weight: 4, color: cssVar(host, '--pinStroke') || '#F59E0B', fillColor: cssVar(host, '--pin') || '#0B1220', fillOpacity: 1, interactive: false,
    }).addTo(map);
    fitAccuracy(view);
  }
  return view;
}

function fitAccuracy(view) {
  if (view.acc && view.acc > 60) view.map.fitBounds(view.circle.getBounds(), { padding: [16, 16], maxZoom: 18 });
  else view.map.setView([view.lat, view.lng], 17);
}

/** Moves the preview map when a better GPS fix arrives. */
export function updatePreview(view, lat, lng, acc) {
  if (view.lat === lat && view.lng === lng && view.acc === acc) return;
  Object.assign(view, { lat, lng, acc });
  view.circle.setLatLng([lat, lng]).setRadius(acc || 0);
  view.dot.setLatLng([lat, lng]);
  fitAccuracy(view);
}
