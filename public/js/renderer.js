/*
 * Tiny template renderer used by the prototype, kept so the UI markup in
 * index.html stays almost identical to the design.
 *
 *   {{ path }}            text / attribute interpolation
 *   <sc-if value="{{x}}"> render children when x is truthy
 *   <sc-for list="{{xs}}" as="x">  repeat children
 *   ev-click="{{ fn }}"   event handlers (not onclick=, which CSP flags);  ref="{{ fn }}" gets the element
 *   data-keep             renderer manages attributes only, never children
 *                         (used for the Leaflet map containers)
 */
const HTML_NS = 'http://www.w3.org/1999/xhtml';
const WHOLE = /^\s*\{\{\s*([^}]+?)\s*\}\}\s*$/;
const HOLE = /\{\{\s*([^}]+?)\s*\}\}/g;

let root, tpl, comp;
let scheduled = false;
let mounted = false;
let pendingCbs = [];
let refsQueue = [];
let idc = 0;

export class DCLogic {
  constructor(props) { this.props = props || {}; this.state = {}; }
  setState(u, cb) {
    const part = typeof u === 'function' ? u(this.state, this.props) : u;
    if (part) this.state = Object.assign({}, this.state, part);
    if (cb) pendingCbs.push(cb);
    schedule();
  }
  forceUpdate() { schedule(); }
}

function schedule() {
  if (scheduled) return;
  scheduled = true;
  Promise.resolve().then(flush);
}

function flush() {
  scheduled = false;
  render();
  const cbs = pendingCbs;
  pendingCbs = [];
  if (!mounted) { mounted = true; comp.componentDidMount?.(); } else comp.componentDidUpdate?.();
  cbs.forEach((f) => f());
}

function lookup(p, scope) {
  p = (p || '').trim();
  if (p === 'true') return true;
  if (p === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(p)) return +p;
  let v = scope;
  for (const part of p.split('.')) { if (v == null) return undefined; v = v[part]; }
  return v;
}
const whole = (s) => { const m = WHOLE.exec(s || ''); return m ? m[1] : null; };
const interp = (s, scope) => s.replace(HOLE, (_, p) => { const v = lookup(p, scope); return v == null ? '' : String(v); });

function build(nodes, scope, out, key) {
  for (const n of nodes) {
    if (n.nodeType === 3) { out.push({ t: '#text', v: n.data.includes('{{') ? interp(n.data, scope) : n.data }); continue; }
    if (n.nodeType !== 1) continue;
    const tag = n.localName;
    if (tag === 'sc-if') {
      if (n.__id == null) n.__id = ++idc;
      if (lookup(whole(n.getAttribute('value')), scope)) build(n.childNodes, scope, out, n.__id);
      continue;
    }
    if (tag === 'sc-for') {
      const list = lookup(whole(n.getAttribute('list')), scope) || [];
      const as = n.getAttribute('as') || 'item';
      list.forEach((item, j) => { const s = Object.create(scope); s[as] = item; s.$index = j; build(n.childNodes, s, out); });
      continue;
    }
    const attrs = {}; const ev = {}; let ref = null;
    for (const at of n.attributes) {
      const name = at.name; const val = at.value; const w = whole(val);
      if (name.startsWith('hint-')) continue;
      if (name.startsWith('ev-') && w) { ev[name.slice(3)] = lookup(w, scope); continue; }
      if (name === 'ref' && w) { ref = lookup(w, scope); continue; }
      attrs[name] = w !== null ? lookup(w, scope) : (val.includes('{{') ? interp(val, scope) : val);
    }
    const kids = [];
    build(n.childNodes, scope, kids);
    out.push({ t: tag, ns: n.namespaceURI, attrs, ev, ref, kids, k: key });
  }
}

function setAttrs(d, v) {
  const want = v.attrs;
  for (const k in want) {
    const val = want[k];
    if (k === 'value' && (d.localName === 'input' || d.localName === 'textarea')) { const sv = val == null ? '' : String(val); if (d.value !== sv) d.value = sv; continue; }
    if (k === 'checked') { d.checked = !!val; continue; }
    if (val === false || val == null) { if (d.hasAttribute(k)) d.removeAttribute(k); continue; }
    const s = val === true ? '' : String(val);
    if (d.getAttribute(k) !== s) d.setAttribute(k, s);
  }
  for (const at of [...d.attributes]) if (!(at.name in want)) d.removeAttribute(at.name);
  d._h = d._h || {}; d._b = d._b || {};
  for (const k in d._h) d._h[k] = null;
  for (const k in v.ev) {
    let evn = k;
    if (k === 'change') {
      const ty = (d.getAttribute('type') || '').toLowerCase();
      if (d.localName === 'textarea' || (d.localName === 'input' && !['checkbox', 'radio', 'file'].includes(ty))) evn = 'input';
    }
    if (k === 'blur') evn = 'focusout';
    if (!d._b[evn]) { d._b[evn] = true; d.addEventListener(evn, (e) => { const f = d._h[evn]; if (f) f(e); }); }
    d._h[evn] = v.ev[k];
  }
}

function patch(parent, vk) {
  for (let i = 0; i < vk.length; i++) {
    const v = vk[i];
    let d = parent.childNodes[i];
    if (v.t === '#text') {
      if (d && d.nodeType === 3) { if (d.data !== v.v) d.data = v.v; } else { const tn = document.createTextNode(v.v); if (d) parent.replaceChild(tn, d); else parent.appendChild(tn); }
      continue;
    }
    if (!(d && d.nodeType === 1 && d.localName === v.t && d.namespaceURI === v.ns && d._k === v.k)) {
      const e = document.createElementNS(v.ns || HTML_NS, v.t);
      e._k = v.k;
      if (d) parent.replaceChild(e, d); else parent.appendChild(e);
      d = e;
    }
    setAttrs(d, v);
    if (!('data-keep' in v.attrs)) patch(d, v.kids);
    if (typeof v.ref === 'function') refsQueue.push([v.ref, d]);
  }
  while (parent.childNodes.length > vk.length) parent.removeChild(parent.lastChild);
}

function render() {
  const out = [];
  build(tpl.content.childNodes, comp.renderVals(), out);
  refsQueue = [];
  patch(root, out);
  refsQueue.forEach(([fn, el]) => fn(el));
}

export function mount(Component, rootEl, tplEl, props) {
  root = rootEl;
  tpl = tplEl;
  comp = new Component(props);
  schedule();
  return comp;
}
