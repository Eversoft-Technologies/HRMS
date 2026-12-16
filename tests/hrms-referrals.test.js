/* Exercises hrms-referrals.js in a stubbed browser:
     node tests/hrms-referrals.test.js
   The Dashboard is a fake .hrms-dash host; fetch is stubbed; nothing is painted. */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const noop = () => {};
function makeEl(tag) {
  const el = {
    tagName: tag, id: '', className: '', value: '', textContent: '', innerHTML: '', style: {},
    children: [], parentNode: null, listeners: {}, q: {},
    setAttribute: noop, getAttribute: () => null, focus: noop, select: noop,
    addEventListener(t, f) { (this.listeners[t] = this.listeners[t] || []).push(f); },
    appendChild(c) { c.parentNode = this; this.children.push(c); return c; },
    removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentNode = null; return c; },
    insertBefore(c, ref) {
      if (c.parentNode) c.parentNode.removeChild(c);
      c.parentNode = this;
      const i = ref ? this.children.indexOf(ref) : -1;
      if (i === -1) this.children.push(c); else this.children.splice(i, 0, c);
      return c;
    },
    get nextSibling() {
      const p = this.parentNode;
      if (!p) return null;
      return p.children[p.children.indexOf(this) + 1] || null;
    },
    // Any selector returns a stable stub, so the overlay's wiring can be checked by value.
    querySelector(sel) { return this.q[sel] || (this.q[sel] = makeEl('x')); },
  };
  return el;
}
function findById(node, id) {
  for (const c of node.children) {
    if (c.id === id) return c;
    const hit = findById(c, id);
    if (hit) return hit;
  }
  return null;
}

const body = makeEl('body');
const head = makeEl('head');
const host = makeEl('div');
host.className = 'hrms-dash';
body.appendChild(host);

const copied = [];
const fetched = [];
const JOBS = [
  { id: 7, code: 'JOB-7', title: 'Backend Engineer', url: '/careers/JOB-7' },
  { id: 9, code: '', title: 'QA Lead', url: '/careers/9' },
];
const LINKS = {
  7: 'https://hr.example.com/careers/JOB-7?src=referral&ref=Asha',
  9: 'https://hr.example.com/careers/9?src=referral&ref=Asha',
};
function answer(url) {
  if (url === '/api/public/careers/jobs') return { status: 200, body: { ok: true, jobs: JOBS } };
  const m = /^\/api\/recruit\/jobs\/(\d+)\/referral-link$/.exec(url);
  if (m && LINKS[m[1]]) return { status: 200, body: { url: LINKS[m[1]] } };
  return { status: 404, body: { ok: false, message: 'not found' } };
}
const fetchStub = (url) => {
  fetched.push(url);
  const r = answer(url);
  return Promise.resolve({ ok: r.status < 400, status: r.status, text: () => Promise.resolve(JSON.stringify(r.body)) });
};
// Same contract as hrms-sidecar.js SC.api: JSON in/out, errors carry status and data.
const sidecarApi = (url, opts) => {
  opts = opts || {};
  return fetchStub(url, { method: opts.method || 'GET' }).then((r) => r.text().then((t) => {
    const d = t ? JSON.parse(t) : null;
    if (!r.ok) { const e = new Error((d && d.message) || 'Request failed'); e.status = r.status; e.data = d; throw e; }
    return d;
  }));
};
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const win = {
  HRMSSidecar: { esc, api: sidecarApi },
  addEventListener: noop,
};
const ctx = {
  window: win,
  document: Object.assign(makeEl('document'), {
    readyState: 'complete', body, head,
    querySelector: (s) => (s === '.hrms-dash' ? host : null),
    getElementById: (id) => findById(body, id),
    createElement: (t) => makeEl(t),
  }),
  location: { pathname: '/' },
  navigator: { clipboard: { writeText: (t) => { copied.push(t); return Promise.resolve(); } } },
  MutationObserver: class { observe() {} },
  fetch: fetchStub,
  setTimeout: () => 0, clearTimeout: noop, setInterval: () => 0, clearInterval: noop,
  console, Promise, Object, Array, String, Number, JSON, Math, Date, Error, RegExp,
  encodeURIComponent, decodeURIComponent,
};
ctx.globalThis = ctx;
vm.createContext(ctx);
const SRC = fs.readFileSync(path.join(__dirname, '..', 'dist', 'dist', 'assets', 'hrms-referrals.js'), 'utf8');
vm.runInContext(SRC, ctx, { filename: 'hrms-referrals.js' });

const flush = () => new Promise((r) => setTimeout(r, 0)).then(() => new Promise((r) => setImmediate(r)));

let pass = 0, fail = 0;
const check = (name, ok, detail) => {
  ok ? pass++ : fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : ` (${JSON.stringify(detail)})`}`);
};
const panels = () => body.children.filter((c) => c.id === 'hrms-referrals-panel');
const panelBody = () => panels()[0].querySelector('[data-hrv="body"]');
const RECRUITER = /^\/api\/recruit\/(applications|resume-bank|jobs\/\d+$)|meta/;

(async () => {
  await flush();

  // --- mount on the Dashboard ----------------------------------------------
  check('panel placed beside .hrms-dash, not inside it, once',
    panels().length === 1 && host.children.indexOf(panels()[0]) === -1, panels().length);
  check('loads open roles from the public list', fetched.indexOf('/api/public/careers/jobs') !== -1, fetched);
  check('first role link requested', fetched.indexOf('/api/recruit/jobs/7/referral-link') !== -1, fetched);
  check('link shown for the first role', panelBody().querySelector('[data-hrv="url"]').value === LINKS[7], panelBody().querySelector('[data-hrv="url"]').value);
  check('no recruiter-only endpoint called', fetched.every((u) => !RECRUITER.test(u)), fetched.filter((u) => RECRUITER.test(u)));
  check('only the two referral endpoints used', fetched.every((u) => u === '/api/public/careers/jobs' || /^\/api\/recruit\/jobs\/\d+\/referral-link$/.test(u)), fetched);

  // --- switching roles -------------------------------------------------------
  const sel = panelBody().querySelector('[data-hrv="job"]');
  check('first role preselected', sel.value === '7', sel.value);
  sel.value = '9';
  sel.listeners.change.forEach((f) => f());
  await flush();
  check('second role link requested', fetched.indexOf('/api/recruit/jobs/9/referral-link') !== -1, fetched);
  check('link updates to the second role', panelBody().querySelector('[data-hrv="url"]').value === LINKS[9], panelBody().querySelector('[data-hrv="url"]').value);

  // --- copy ------------------------------------------------------------------
  panelBody().querySelector('[data-hrv="copy"]').listeners.click.forEach((f) => f());
  await flush();
  check('copy puts the link on the clipboard', copied[copied.length - 1] === LINKS[9], copied);

  // --- idempotent sync and single mount -------------------------------------
  const before = fetched.length;
  win.HRMSReferrals.sync();
  win.HRMSReferrals.sync();
  await flush();
  check('sync does not mount a second panel', panels().length === 1, panels().length);
  check('sync does not refetch the cached roles', fetched.slice(before).indexOf('/api/public/careers/jobs') === -1, fetched.slice(before));

  // --- the guard: a second copy of the script does nothing -------------------
  const beforeReload = fetched.length;
  vm.runInContext(SRC, ctx, { filename: 'hrms-referrals.js' });
  win.HRMSReferrals.sync();
  await flush();
  check('second script load is a no-op (guard)', panels().length === 1 && fetched.length === beforeReload, { panels: panels().length, calls: fetched.length - beforeReload });

  // --- leaving the Dashboard removes only our panel ---------------------------
  ctx.location.pathname = '/employees';
  win.HRMSReferrals.sync();
  check('panel removed off the Dashboard', panels().length === 0 && host.children.length === 0, host.children.length);

  // --- back on the Dashboard it returns (cached roles, new link request) -----
  ctx.location.pathname = '/';
  win.HRMSReferrals.sync();
  await flush();
  check('panel returns on the Dashboard', panels().length === 1, panels().length);

  // --- a missing .hrms-dash is harmless --------------------------------------
  const saved = ctx.document.querySelector;
  ctx.document.querySelector = () => null;
  let threw = false;
  try { win.HRMSReferrals.sync(); } catch (_) { threw = true; }
  ctx.document.querySelector = saved;
  check('no .hrms-dash: sync does not throw', !threw);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
