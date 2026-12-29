/**
 * hrms-bench-kpi.js  v1
 * Bench Sales KPI Dashboard — a full-screen analytics overlay, the Bench Sales
 * counterpart of the Recruitment KPI Dashboard (hrms-recruit-kpi.js).
 *
 * Adds a "KPI Dashboard" button to the Bench Sales and Work Submissions
 * toolbars (/recruit/bench-sales, /recruit/bench-submissions) that opens an
 * analytics overlay wired to GET /api/recruit/bench-kpis.
 *
 * Same no-rebuild injection pattern as hrms-recruit-kpi.js. Permissions reuse
 * the Recruitment KPI grants: recruitment.kpi.view_own (My View) and
 * recruitment.kpi.view_org (Org View); the server is the real gate.
 */
(function () {
  'use strict';

  var OVERLAY_ID  = 'hrms-bkpi-overlay';
  var BTN_ID      = 'hrms-bkpi-btn';
  var DRAWER_ID   = 'bkpi-fd-overlay';
  var REFRESH_MS  = 60000;
  var HISTORY_KEY = '__hrmsBenchKpiOverlay';
  var PAGES       = /^\/recruit\/bench-(sales|submissions)\/?$/;
  var SAVE_KEY    = 'hrms_bench_kpi_view';

  var state = {
    tab: 'overview', scope: 'me', range: 'all', from: '', to: '',
    recruiter: '', status: '', client: '', tech: '',
    teamQuery: '',
    data: null, timer: null, charts: [], historyToken: null, seq: 0, cfSel: {}, cfEntries: {},
    wk: {}, wkSeq: {}          // per-chart time range of the weekly charts: { chartId: { range, from, to } }
  };
  var MONTH_ID = 'bkpi-ch-month';
  // Charts whose Filter menu is a time range (instead of a list of categories).
  var WEEKLY_IDS = ['bkpi-ch-trend', 'bkpi-ch-cum', 'bkpi-ch-rates', 'bkpi-ch-weekday', MONTH_ID];
  var FILTER_KEYS = ['scope', 'range', 'from', 'to', 'recruiter', 'status', 'client', 'tech'];
  var RANGE_LABELS = { all: 'All Time', day: 'Today', week: 'Last 7 Days', month: 'Last 30 Days', quarter: 'Last 90 Days', custom: 'Custom' };
  var RANGE_OPTS = [['all', 'All Time'], ['day', 'Today'], ['week', 'Last 7 Days'], ['month', 'Last 30 Days'], ['quarter', 'Last 90 Days'], ['custom', 'Custom range…']];

  /* ── helpers ──────────────────────────────────────────────────────────── */
  function session() {
    try { return JSON.parse(localStorage.getItem('hrms_session') || '{}'); } catch (_) { return {}; }
  }
  function can(code) { return window.__hrmsCan ? window.__hrmsCan(code) : true; }
  function canOrg() { return can('recruitment.kpi.view_org'); }
  function canOwn() { return can('recruitment.kpi.view_own') || canOrg(); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function pct(v) { return (typeof v === 'number' && isFinite(v)) ? v.toFixed(1) + '%' : '—'; }
  function num(v) { return (v == null ? '—' : v); }
  /* Remember that the dashboard is open — and on which tab, with which filters — so a page
     refresh brings back the same screen. sessionStorage: per browser tab, gone when it closes. */
  function saveView() {
    try {
      sessionStorage.setItem(SAVE_KEY, JSON.stringify({
        path: window.location.pathname, tab: state.tab, scope: state.scope, range: state.range, from: state.from,
        to: state.to, recruiter: state.recruiter, status: state.status, client: state.client, tech: state.tech
      }));
    } catch (_) {}
  }
  function clearView() { try { sessionStorage.removeItem(SAVE_KEY); } catch (_) {} }
  function restoreView() {
    try {
      var v = JSON.parse(sessionStorage.getItem(SAVE_KEY) || 'null');
      if (!v || v.path !== window.location.pathname) { if (v) clearView(); return false; }
      ['tab', 'scope', 'range', 'from', 'to', 'recruiter', 'status', 'client', 'tech'].forEach(function (k) {
        if (typeof v[k] === 'string') state[k] = v[k];
      });
      return true;
    } catch (_) { return false; }
  }

  function onPage() { return PAGES.test(window.location.pathname); }
  function effScope() { return canOrg() ? state.scope : 'me'; }

  function api(path) {
    var hdrs = { 'Content-Type': 'application/json' };
    var em = (session().email || '').trim();
    if (em) hdrs['X-User-Email'] = em;
    return fetch('/api' + path, { headers: hdrs })
      .then(function (r) {
        return r.json().catch(function () { return null; }).then(function (d) { return { ok: r.ok, status: r.status, data: d }; });
      })
      .catch(function () { return { ok: false, status: 0, data: null }; });
  }

  /* Responses are kept (memory + sessionStorage) so the dashboard paints instantly from the last
     numbers and refreshes them quietly, instead of waiting on the server every time. */
  var CACHE_KEY = 'hrms_bench_kpi_cache';
  var cache = (function () {
    try {
      var c = JSON.parse(sessionStorage.getItem(CACHE_KEY) || 'null');
      return (c && c.email === (session().email || '') && c.map) ? c.map : {};
    } catch (_) { return {}; }
  })();
  function persistCache() {
    try {
      var keys = Object.keys(cache);
      while (keys.length > 6) delete cache[keys.shift()];
      sessionStorage.setItem(CACHE_KEY, JSON.stringify({ email: session().email || '', map: cache }));
    } catch (_) {}
  }

  // `over` = a weekly chart's own time range ({range, from, to}); it replaces the dashboard's range.
  function kpiUrl(over) {
    var scope = effScope();
    var rg = over ? ((over.mn != null && over.range !== 'custom') ? 'all' : over.range) : state.range;
    var from = over ? (over.range === 'custom' ? over.from : '') : state.from;
    var to = over ? (over.range === 'custom' ? over.to : '') : state.to;
    var url = '/recruit/bench-kpis?scope=' + scope + '&range=' + encodeURIComponent(rg);
    if (scope === 'all' && state.recruiter) url += '&recruiter=' + encodeURIComponent(state.recruiter);
    ['status', 'client', 'tech'].forEach(function (k) { if (state[k]) url += '&' + k + '=' + encodeURIComponent(state[k]); });
    if (over && over.mn != null) url += '&monthly_n=' + over.mn;          // Monthly Volume: how many months
    if (rg === 'custom' || from || to) {
      if (from) url += '&from=' + encodeURIComponent(from);
      if (to) url += '&to=' + encodeURIComponent(to);
    }
    return url;
  }

  function fetchKpis(url) {
    return api(url).then(function (r) {
      if (r.ok && r.data) { cache[url] = r.data; persistCache(); }
      return r;
    });
  }

  // Warm the server and the cache before the dashboard is even opened.
  var prefetched = {};
  function prefetch() {
    var url = kpiUrl();
    if (cache[url] || prefetched[url]) return;
    prefetched[url] = true;
    fetchKpis(url);
  }

  function kpiCard(label, val, sub, color) {
    return '<div class="kpi-card c-' + color + '">' +
      '<div class="kpi-card-lbl">' + esc(label) + '</div>' +
      '<div class="kpi-card-val">' + esc(String(val == null ? '—' : val)) + '</div>' +
      (sub ? '<div class="kpi-card-sub">' + esc(sub) + '</div>' : '') +
    '</div>';
  }

  function loadChartJs(cb) {
    if (window.Chart) { cb(); return; }
    var existing = document.querySelector('script[src*="chart.js"]');
    if (existing) {
      var t = setInterval(function () { if (window.Chart) { clearInterval(t); cb(); } }, 50);
      return;
    }
    var s = document.createElement('script');
    s.src = 'https://cdn.jsdelivr.net/npm/chart.js';
    s.onload = cb;
    document.head.appendChild(s);
  }

  function themeColors() {
    var cs = getComputedStyle(document.documentElement);
    function v(n, d) { return (cs.getPropertyValue(n) || '').trim() || d; }
    var dark = document.documentElement.getAttribute('data-theme') === 'dark';
    return {
      // Same chart colours, grid and text tones as the Recruitment KPI dashboard.
      text: dark ? 'rgba(255, 255, 255, 0.7)' : 'rgba(0, 0, 0, 0.6)',
      grid: dark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.06)',
      card: dark ? '#1e293b' : '#ffffff',
      accent: '#6366f1',
      success: '#10b981', danger: '#ef4444', warning: '#f59e0b', info: '#06b6d4', neutral: dark ? '#475569' : '#94a3b8', purple: '#a855f7'
    };
  }
  var STATUS_COLORS = { 'Submitted': '#6366f1', 'Interview Scheduled': '#06b6d4', 'Offered': '#a855f7', 'Placed': '#10b981', 'Rejected': '#ef4444', 'On Hold': '#f59e0b' };
  // Solid chart fills, exactly like the Recruitment KPI dashboard.
  var FILL_ALPHA = 1;
  function fade(hex, a) {
    var m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex || ''));
    if (!m) return hex;
    return 'rgba(' + parseInt(m[1], 16) + ',' + parseInt(m[2], 16) + ',' + parseInt(m[3], 16) + ',' + (a == null ? FILL_ALPHA : a) + ')';
  }
  var FONT = "'DM Sans', sans-serif";
  var PALETTE = ['#6366f1', '#06b6d4', '#10b981', '#f59e0b', '#a855f7', '#ec4899', '#ef4444', '#64748b'];

  /* ── styles ───────────────────────────────────────────────────────────── */
  function injectStyle() {
    if (document.getElementById('hrms-bkpi-style')) return;
    var s = document.createElement('style');
    s.id = 'hrms-bkpi-style';
    s.textContent = [
      '#hrms-bkpi-overlay{position:fixed;inset:0;background:rgba(10,14,26,.6);z-index:9900;display:flex;backdrop-filter:blur(4px);--card:var(--bg2,#fff);--text1:var(--text,#111);--hover:var(--bg3,#f3f4f6)}',
      '#hrms-bkpi-overlay .kpi-modal{background:var(--card,#fff);width:100%;height:100%;display:flex;flex-direction:column;overflow:hidden}',
      '#hrms-bkpi-overlay .kpi-head{display:flex;align-items:center;justify-content:space-between;padding:20px 24px 0;flex-shrink:0}',
      '#hrms-bkpi-overlay .kpi-title{font-size:18px;font-weight:700;color:var(--text1,#111)}',
      '#hrms-bkpi-overlay .kpi-sub{font-size:12px;color:var(--text3,#888);margin-top:2px}',
      '#hrms-bkpi-overlay .kpi-x{background:none;border:none;font-size:24px;cursor:pointer;color:var(--text3,#888);line-height:1;padding:4px 8px;border-radius:6px;transition:.15s}',
      '#hrms-bkpi-overlay .kpi-x:hover{background:var(--hover,#f3f4f6);color:var(--text1,#111)}',
      '#hrms-bkpi-overlay .kpi-toolbar{display:flex;align-items:center;gap:12px;padding:14px 24px 10px;flex-wrap:wrap;flex-shrink:0;border-bottom:1px solid var(--border,#e5e7eb)}',
      '#hrms-bkpi-overlay .kpi-editfilters{display:inline-flex;align-items:center;gap:7px;background:var(--bg3,#f3f4f6);border:1px solid var(--border,#e5e7eb);border-radius:9px;padding:8px 14px;font-size:12.5px;font-weight:600;color:var(--text1,#111);cursor:pointer}',
      '#hrms-bkpi-overlay .kpi-editfilters:hover{border-color:var(--accent,#6366f1);color:var(--accent,#6366f1)}',
      '#hrms-bkpi-overlay .kpi-filter-summary{font-size:12px;color:var(--text3,#888);font-weight:500}',
      '#hrms-bkpi-overlay .kpi-refresh{margin-left:auto;font-size:11px;color:var(--text3,#888);font-weight:500;display:inline-flex;align-items:center;gap:6px}',
      '#hrms-bkpi-overlay .kpi-spinner{display:inline-block;width:12px;height:12px;border:2px solid rgba(0,0,0,.1);border-radius:50%;border-top-color:var(--accent,#6366f1);animation:bkpi-spin .8s linear infinite}',
      '@keyframes bkpi-spin{to{transform:rotate(360deg)}}',
      '#hrms-bkpi-overlay .kpi-tabs{display:flex;gap:6px;padding:10px 24px 0;background:var(--bg2,#f8fafc);border-bottom:1.5px solid var(--border,#e5e7eb);flex-shrink:0;overflow-x:auto}',
      '#hrms-bkpi-overlay .kpi-tab{padding:8px 16px;border-radius:8px 8px 0 0;border:none;background:transparent;font-size:12.5px;cursor:pointer;color:var(--text2,#666);font-weight:600;border-bottom:2.5px solid transparent;white-space:nowrap;transition:.15s}',
      '#hrms-bkpi-overlay .kpi-tab.active{color:var(--accent,#6366f1);border-bottom-color:var(--accent,#6366f1);background:var(--card,#fff);border:1px solid var(--border,#e5e7eb);border-bottom-color:transparent;margin-bottom:-1.5px}',
      '#hrms-bkpi-overlay .kpi-body{flex:1;overflow-y:auto;padding:24px;background:var(--card,#fff);transition:opacity .25s ease}',
      '#hrms-bkpi-overlay .kpi-cards{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:16px;margin-bottom:20px}',
      '#hrms-bkpi-overlay .kpi-card{min-width:0;background:var(--bg2,#f8fafc);border:1.5px solid var(--border,#e5e7eb);border-radius:12px;padding:14px 16px;position:relative;overflow:hidden;box-sizing:border-box;transition:transform .2s,box-shadow .2s,border-color .2s}',
      '#hrms-bkpi-overlay .kpi-card:hover{transform:none;border-color:var(--accent,#4f8ef7);background:var(--bg,#f8fafc);box-shadow:0 0 0 2px color-mix(in srgb,var(--accent) 30%,transparent),0 10px 26px color-mix(in srgb,var(--accent) 28%,transparent)}',
      '#hrms-bkpi-overlay .kpi-card::before{content:"";position:absolute;top:0;left:0;right:0;height:4px}',
      '#hrms-bkpi-overlay .c-green::before{background:linear-gradient(90deg,#10b981,#34d399)}',
      '#hrms-bkpi-overlay .c-blue::before{background:linear-gradient(90deg,#6366f1,#818cf8)}',
      '#hrms-bkpi-overlay .c-amber::before{background:linear-gradient(90deg,#f59e0b,#fbbf24)}',
      '#hrms-bkpi-overlay .c-red::before{background:linear-gradient(90deg,#ef4444,#f87171)}',
      '#hrms-bkpi-overlay .c-purple::before{background:linear-gradient(90deg,#a855f7,#c084fc)}',
      '#hrms-bkpi-overlay .c-cyan::before{background:linear-gradient(90deg,#06b6d4,#22d3ee)}',
      '#hrms-bkpi-overlay .c-indigo::before{background:linear-gradient(90deg,#4f46e5,#6366f1)}',
      '#hrms-bkpi-overlay .c-pink::before{background:linear-gradient(90deg,#ec4899,#f472b6)}',
      '#hrms-bkpi-overlay .kpi-card-val{font-size:26px;font-weight:700;color:var(--text1,#111);line-height:1.1;margin-top:6px;font-family:var(--font-d,"DM Sans",sans-serif)}',
      '#hrms-bkpi-overlay .kpi-card-lbl{font-size:12px;font-weight:700;color:var(--text3,#888)}',
      '#hrms-bkpi-overlay .kpi-card-sub{font-size:11px;color:var(--text3,#888);margin-top:4px}',
      '#hrms-bkpi-overlay .kpi-two{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px;margin-bottom:16px}',
      '#hrms-bkpi-overlay .chart-wrapper{background:var(--bg2,#f8fafc);border:1px solid var(--border,#e5e7eb);border-radius:12px;padding:16px;box-sizing:border-box;position:relative;min-width:0}',
      '#hrms-bkpi-overlay .chart-wrapper:hover{border-color:var(--accent,#6366f1);box-shadow:0 0 0 2px color-mix(in srgb,var(--accent) 30%,transparent),0 10px 26px color-mix(in srgb,var(--accent) 28%,transparent)}',
      '#hrms-bkpi-overlay .kpi-section-title{font-size:14px;font-weight:700;color:var(--text1,#111);margin-bottom:16px;display:flex;align-items:center;gap:10px}',
      '#hrms-bkpi-overlay .kpi-section-title::after{content:"";flex:1;height:1px;background:var(--border,#e5e7eb)}',
      '#hrms-bkpi-overlay .bkpi-chart{position:relative;height:240px}',
      '#hrms-bkpi-overlay .bkpi-cf-btn{position:absolute;top:12px;right:12px;display:inline-flex;align-items:center;gap:5px;background:var(--bg3,#f3f4f6);border:1px solid var(--border,#e5e7eb);border-radius:8px;padding:4px 9px;font-size:11px;font-weight:600;color:var(--text2,#666);cursor:pointer;z-index:2}',
      '#hrms-bkpi-overlay .bkpi-cf-btn:hover{border-color:var(--accent,#6366f1);color:var(--text1,#111)}',
      '#hrms-bkpi-overlay .bkpi-cf-btn.on{color:var(--accent,#6366f1);border-color:var(--accent,#6366f1)}',
      '.bkpi-cf-pop{position:fixed;z-index:9950;background:var(--bg2,#fff);border:1px solid var(--border2,var(--border,#e5e7eb));border-radius:10px;box-shadow:0 14px 38px rgba(0,0,0,.35);padding:6px;min-width:170px;max-height:380px;overflow-y:auto}',
      '.bkpi-cf-pop .bkpi-cf-sec{font-size:10.5px;font-weight:700;letter-spacing:.4px;text-transform:uppercase;color:var(--text3,#888);padding:6px 8px 3px}',
      '.bkpi-cf-pop .bkpi-cf-dates{gap:6px;padding:2px 8px 6px}',
      '.bkpi-cf-pop .bkpi-cf-dates input{flex:1;min-width:0;width:118px;background:var(--bg3,#f3f4f6);border:1px solid var(--border,#e5e7eb);border-radius:6px;padding:4px 6px;font:inherit;font-size:11.5px;color:var(--text,#111)}',
      '.bkpi-cf-pop label{display:flex;align-items:center;gap:8px;padding:6px 8px;font-size:12.5px;color:var(--text,#111);cursor:pointer;border-radius:6px}',
      '.bkpi-cf-pop label:hover{background:var(--bg3,#f3f4f6)}',
      '.bkpi-cf-pop input{accent-color:var(--accent,#6366f1)}',
      '#hrms-bkpi-overlay .bkpi-nodata{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:13px;font-weight:600;color:var(--text3,#888);pointer-events:none}',
      '#hrms-bkpi-overlay .kpi-tbl{width:100%;border-collapse:collapse;font-size:12.5px}',
      '#hrms-bkpi-overlay .kpi-tbl th{text-align:left;padding:10px 12px;font-weight:700;color:var(--text3,#888);font-size:11px;text-transform:uppercase;border-bottom:1.5px solid var(--border,#e5e7eb);white-space:nowrap}',
      '#hrms-bkpi-overlay .kpi-tbl td{padding:10px 12px;border-bottom:1px solid var(--border,#e5e7eb);color:var(--text1,#111)}',
      '#hrms-bkpi-overlay .kpi-tbl .n{text-align:right;font-variant-numeric:tabular-nums}',
      '#hrms-bkpi-overlay .kpi-tbl tr:last-child td{border-bottom:none}',
      '#hrms-bkpi-overlay .kpi-tbl tr.bkpi-row{cursor:pointer}',
      '#hrms-bkpi-overlay .kpi-tbl tr.bkpi-row:hover td{background:var(--hover,#f8fafc)}',
      '#hrms-bkpi-overlay .kpi-hint{font-size:11.5px;color:var(--text2,#64748b);margin:-6px 0 12px}',
      '#hrms-bkpi-overlay .kpi-search{flex:0 1 320px;padding:7px 11px;border-radius:8px;font-size:12.5px;font-family:inherit;border:1.5px solid var(--border,#e5e7eb);background:var(--bg3,#fff);color:var(--text1,#111);margin-bottom:12px}',
      '#hrms-bkpi-overlay .kpi-search:focus{outline:none;border-color:var(--accent,#6366f1)}',
      '#hrms-bkpi-overlay .kpi-empty{text-align:center;color:var(--text3,#888);font-size:14px;padding:48px 0}',
      '#hrms-bkpi-overlay .kpi-frows{display:flex;flex-direction:column;gap:10px}',
      '#hrms-bkpi-overlay .kpi-frow{display:grid;grid-template-columns:150px 1fr 60px 70px;align-items:center;gap:10px;font-size:12.5px}',
      '#hrms-bkpi-overlay .kpi-flabel{color:var(--text2,#555)}',
      '#hrms-bkpi-overlay .kpi-fval{font-weight:700;text-align:right;color:var(--text1,#111)}',
      '#hrms-bkpi-overlay .kpi-fsub{font-size:11px;color:var(--text3,#888);text-align:right}',
      '#hrms-bkpi-overlay .kpi-fbar{height:10px;border-radius:5px;background:var(--border,#e5e7eb);overflow:hidden}',
      '#hrms-bkpi-overlay .kpi-fbar-fill{height:100%;border-radius:5px}',
      '@media(max-width:1100px){#hrms-bkpi-overlay .kpi-cards{grid-template-columns:repeat(3,minmax(0,1fr))}}',
      '@media(max-width:768px){#hrms-bkpi-overlay .kpi-two{grid-template-columns:minmax(0,1fr)}#hrms-bkpi-overlay .kpi-cards{grid-template-columns:repeat(2,minmax(0,1fr))}}',
      /* filter drawer */
      '.bkpi-fd-overlay{position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:9960;display:flex;justify-content:flex-end;--card:var(--bg2,#fff);--text1:var(--text,#111)}',
      '.bkpi-fd{width:380px;max-width:94vw;height:100vh;background:var(--card,#fff);border-left:1px solid var(--border,#e5e7eb);box-shadow:-24px 0 70px rgba(0,0,0,.5);display:flex;flex-direction:column}',
      '.bkpi-fd-h{display:flex;align-items:center;justify-content:space-between;padding:18px 22px;border-bottom:1px solid var(--border,#e5e7eb)}',
      '.bkpi-fd-h h3{margin:0;font-size:17px;font-weight:700;color:var(--text1,#111)}',
      '.bkpi-fd-x{width:30px;height:30px;border:none;border-radius:50%;background:var(--bg3,#f3f4f6);color:var(--text3,#888);font-size:17px;cursor:pointer}',
      '.bkpi-fd-body{flex:1;overflow-y:auto;padding:14px 22px 16px}',
      '.bkpi-fd-sec{font-size:11px;font-weight:700;letter-spacing:.5px;text-transform:uppercase;color:var(--text3,#888);margin:16px 0 8px}',
      '.bkpi-fd-pd{display:grid;gap:8px}',
      '.bkpi-fd-pd label{display:flex;align-items:center;gap:10px;background:var(--bg2,#f8fafc);border:1px solid var(--border,#e5e7eb);border-radius:8px;padding:9px 12px;font-size:13px;color:var(--text1,#111);cursor:pointer}',
      '.bkpi-fd-pd label:hover{border-color:var(--accent,#6366f1)}',
      '.bkpi-fd-pd input{accent-color:var(--accent,#6366f1);width:15px;height:15px}',
      '.bkpi-fd-dates{gap:8px;margin-top:8px;font-size:12px;color:var(--text2,#666)}',
      '.bkpi-fd-dates label{flex:1;flex-direction:column;align-items:stretch;gap:4px}',
      '.bkpi-fd-fl{font-size:12px;font-weight:600;color:var(--text2,#666);margin:10px 0 5px}',
      '.bkpi-fd-sel{width:100%;background:var(--bg2,#f8fafc);border:1px solid var(--border,#e5e7eb);border-radius:8px;color:var(--text1,#111);font:inherit;font-size:13px;padding:9px 11px;box-sizing:border-box}',
      '.bkpi-fd-f{display:flex;gap:10px;padding:16px 22px;border-top:1px solid var(--border,#e5e7eb)}',
      '.bkpi-fd-btn{flex:1;text-align:center;border-radius:9px;padding:11px;font-size:13px;font-weight:700;cursor:pointer;border:1px solid var(--border,#e5e7eb);background:var(--bg2,#f8fafc);color:var(--text1,#111)}',
      '.bkpi-fd-btn.primary{background:var(--accent,#6366f1);color:#fff;border-color:var(--accent,#6366f1)}',
      '.bkpi-fd-btn.ghost{background:transparent;color:var(--text2,#666)}',
      '.bkpi-fd-btn.reset{background:var(--bg3,#1e293b);border-color:var(--danger,#f75f4f);color:var(--danger,#f75f4f)}',
      /* trigger button */
      '#hrms-bkpi-btn{display:inline-flex;align-items:center;justify-content:center;text-align:center;gap:6px;white-space:nowrap}'
    ].join('\n');
    document.head.appendChild(s);
  }

  /* ── open / close ─────────────────────────────────────────────────────── */
  function open(restoring) {
    if (document.getElementById(OVERLAY_ID)) return;
    // A fresh open starts on Overview in Org View (My View when the person has no org access);
    // a refresh (restoring) keeps whatever tab and filters were on screen.
    if (restoring !== true) { state.tab = 'overview'; state.scope = canOrg() ? 'all' : 'me'; if (state.scope === 'me') state.recruiter = ''; }
    saveView();
    var hs = history.state;
    if (hs && typeof hs[HISTORY_KEY] === 'string') {
      state.historyToken = hs[HISTORY_KEY];
    } else {
      state.historyToken = String(Date.now()) + '-' + Math.random().toString(36).slice(2);
      var ns = (hs && typeof hs === 'object') ? Object.assign({}, hs) : {};
      ns[HISTORY_KEY] = state.historyToken;
      history.pushState(ns, '', location.href);
    }
    injectStyle();
    var o = document.createElement('div');
    o.id = OVERLAY_ID;
    o.addEventListener('click', function (e) { if (e.target === o) dismiss(); });
    document.body.appendChild(o);
    document.addEventListener('keydown', onKey);
    window.addEventListener('popstate', onPopState);
    buildShell();
    startLoad();
    state.timer = setInterval(function () {
      if (document.getElementById(OVERLAY_ID)) loadAndRender(true); else clearInterval(state.timer);
    }, REFRESH_MS);
  }

  function destroyCharts() {
    state.charts.forEach(function (c) { try { c.destroy(); } catch (_) {} });
    state.charts = [];
    state.cfEntries = {};
  }

  function close() {
    var hs = history.state;
    if (state.historyToken && hs && hs[HISTORY_KEY] === state.historyToken) {
      var cleaned = Object.assign({}, hs);
      delete cleaned[HISTORY_KEY];
      history.replaceState(cleaned, '', location.href);
    }
    clearInterval(state.timer);
    clearView();
    closeFilters();
    closeChartFilter();
    state.cfSel = {};
    destroyCharts();
    var o = document.getElementById(OVERLAY_ID);
    if (o && o.parentNode) o.parentNode.removeChild(o);
    document.removeEventListener('keydown', onKey);
    window.removeEventListener('popstate', onPopState);
    state.historyToken = null;
    state.data = null;
  }

  function dismiss() {
    var hs = history.state;
    if (state.historyToken && hs && hs[HISTORY_KEY] === state.historyToken) { history.back(); return; }
    close();
  }
  function onPopState() {
    if (!document.getElementById(OVERLAY_ID)) return;
    state.historyToken = null;
    close();
  }
  function onKey(e) {
    if (e.key !== 'Escape') return;
    if (document.getElementById(DRAWER_ID)) closeFilters(); else dismiss();
  }

  /* ── tabs ─────────────────────────────────────────────────────────────── */
  function tabs() {
    var t = [['overview', '📊 Overview'], ['submissions', '📨 Submissions'], ['roster', '🧑‍💼 Bench Roster'], ['trends', '📈 Trends']];
    if (canOrg() && state.scope === 'all') t.push(['team', '👥 Team Performance']);
    return t;
  }
  function tabsHtml() {
    return tabs().map(function (t) {
      return '<button class="kpi-tab' + (state.tab === t[0] ? ' active' : '') + '" data-bact="tab" data-tab="' + t[0] + '">' + t[1] + '</button>';
    }).join('');
  }

  /* ── filters ──────────────────────────────────────────────────────────── */
  function periodLabel() {
    var p = state.data && state.data.period;
    return (p && p.label) || RANGE_LABELS[state.range] || 'All Time';
  }
  function filterSummary() {
    var parts = [];
    if (canOrg()) parts.push(state.scope === 'all' ? 'Org View' : 'My View');
    parts.push(periodLabel());
    var viewing = state.recruiter && state.data && state.data.viewing;
    if (viewing) parts.push(viewing.name || state.recruiter);
    var extra = ['status', 'client', 'tech'].filter(function (k) { return state[k]; }).length;
    if (extra) parts.push(extra + ' filter' + (extra > 1 ? 's' : ''));
    return parts.join('  ·  ');
  }
  function closeFilters() { var o = document.getElementById(DRAWER_ID); if (o) o.remove(); }

  function openFilters() {
    closeFilters();
    var work = {}; FILTER_KEYS.forEach(function (k) { work[k] = state[k] || ''; });
    var f = (state.data && state.data.filters) || {};
    var defs = [];
    if (canOrg() && state.scope === 'all') defs.push({ key: 'recruiter', label: 'Recruiter', all: 'All Recruiters', opts: f.recruiters || [] });
    defs.push({ key: 'status', label: 'Submission Status', all: 'All Statuses', opts: f.statuses || [] });
    defs.push({ key: 'client', label: 'Client', all: 'All Clients', opts: f.clients || [] });
    defs.push({ key: 'tech', label: 'Technology', all: 'All Technologies', opts: f.techs || [] });
    function ov(o) { return (o && typeof o === 'object') ? (o.value || '') : (o || ''); }
    function ol(o) { return (o && typeof o === 'object') ? (o.label || o.value || '') : (o || ''); }

    var scopeSec = canOrg()
      ? '<div class="bkpi-fd-sec" style="margin-top:0">View</div><div class="bkpi-fd-pd">' +
          '<label><input type="radio" name="bkpi-scope" value="me"' + (work.scope === 'me' ? ' checked' : '') + '>My View</label>' +
          '<label><input type="radio" name="bkpi-scope" value="all"' + (work.scope === 'all' ? ' checked' : '') + '>Org View</label></div>'
      : '';
    var rangeSec = '<div class="bkpi-fd-sec"' + (canOrg() ? '' : ' style="margin-top:0"') + '>Time Range</div><div class="bkpi-fd-pd">' +
      RANGE_OPTS.map(function (r) {
        return '<label><input type="radio" name="bkpi-range" value="' + r[0] + '"' + (work.range === r[0] ? ' checked' : '') + '>' + r[1] + '</label>';
      }).join('') +
      '<div class="bkpi-fd-dates" id="bkpi-fd-dates" style="display:' + (work.range === 'custom' ? 'flex' : 'none') + '">' +
        '<label>From<input type="date" class="bkpi-fd-sel" data-fk="from" value="' + esc(work.from) + '"></label>' +
        '<label>To<input type="date" class="bkpi-fd-sel" data-fk="to" value="' + esc(work.to) + '"></label>' +
      '</div></div>';
    var filtSec = '<div class="bkpi-fd-sec">Filters</div>' + defs.map(function (d) {
      return '<div class="bkpi-fd-fl">' + d.label + '</div><select class="bkpi-fd-sel" data-fk="' + d.key + '"><option value="">' + d.all + '</option>' +
        d.opts.map(function (o) {
          return '<option value="' + esc(ov(o)) + '"' + (work[d.key] === ov(o) ? ' selected' : '') + '>' + esc(ol(o)) + '</option>';
        }).join('') + '</select>';
    }).join('');

    var wrap = document.createElement('div'); wrap.id = DRAWER_ID; wrap.className = 'bkpi-fd-overlay';
    var dr = document.createElement('div'); dr.className = 'bkpi-fd';
    dr.innerHTML =
      '<div class="bkpi-fd-h"><h3>Edit Filters</h3><button class="bkpi-fd-x" id="bkpi-fd-x">&times;</button></div>' +
      '<div class="bkpi-fd-body">' + scopeSec + rangeSec + filtSec + '</div>' +
      '<div class="bkpi-fd-f"><button class="bkpi-fd-btn reset" id="bkpi-fd-reset">Reset</button>' +
      '<button class="bkpi-fd-btn ghost" id="bkpi-fd-cancel">Cancel</button>' +
      '<button class="bkpi-fd-btn primary" id="bkpi-fd-apply">Apply Filter</button></div>';
    wrap.appendChild(dr); document.body.appendChild(wrap);

    dr.querySelectorAll('input[name="bkpi-scope"]').forEach(function (r) { r.addEventListener('change', function () { work.scope = r.value; }); });
    dr.querySelectorAll('input[name="bkpi-range"]').forEach(function (r) {
      r.addEventListener('change', function () {
        work.range = r.value;
        dr.querySelector('#bkpi-fd-dates').style.display = (r.value === 'custom') ? 'flex' : 'none';
      });
    });
    dr.querySelectorAll('[data-fk]').forEach(function (el) {
      el.addEventListener('change', function () { work[el.getAttribute('data-fk')] = el.value; });
    });
    dr.querySelector('#bkpi-fd-reset').addEventListener('click', function () {
      FILTER_KEYS.forEach(function (k) { work[k] = ''; });
      work.scope = 'me'; work.range = 'all';
      dr.querySelectorAll('input[name="bkpi-scope"]').forEach(function (r) { r.checked = r.value === 'me'; });
      dr.querySelectorAll('input[name="bkpi-range"]').forEach(function (r) { r.checked = r.value === 'all'; });
      dr.querySelectorAll('[data-fk]').forEach(function (el) { el.value = ''; });
      dr.querySelector('#bkpi-fd-dates').style.display = 'none';
    });
    wrap.addEventListener('click', function (e) { if (e.target === wrap) closeFilters(); });
    dr.querySelector('#bkpi-fd-x').addEventListener('click', closeFilters);
    dr.querySelector('#bkpi-fd-cancel').addEventListener('click', closeFilters);
    dr.querySelector('#bkpi-fd-apply').addEventListener('click', function () {
      FILTER_KEYS.forEach(function (k) { state[k] = work[k]; });
      if (state.range !== 'custom') { state.from = ''; state.to = ''; }
      if (state.scope !== 'all') state.recruiter = '';
      if (state.scope !== 'all' && state.tab === 'team') state.tab = 'overview';
      saveView();
      closeFilters(); buildShell(); refresh();
    });
  }

  /* ── shell ────────────────────────────────────────────────────────────── */
  var ICON_SLIDERS = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" style="vertical-align:-3px"><line x1="4" y1="7" x2="20" y2="7"/><circle cx="9" cy="7" r="2.4"/><line x1="4" y1="17" x2="20" y2="17"/><circle cx="15" cy="17" r="2.4"/></svg>';

  function buildShell() {
    var o = document.getElementById(OVERLAY_ID);
    if (!o) return;
    var keepBody = document.getElementById('bkpi-body');
    var bodyHtml = keepBody ? keepBody.innerHTML : '';
    o.innerHTML =
      '<div class="kpi-modal">' +
        '<div class="kpi-head"><div>' +
          '<div class="kpi-title">📊 Bench Sales KPI Dashboard</div>' +
          '<div class="kpi-sub">Analytics across the bench roster, submissions, interviews and placements</div>' +
        '</div><button class="kpi-x" data-bact="close" title="Close">&times;</button></div>' +
        '<div class="kpi-toolbar">' +
          '<button class="kpi-editfilters" data-bact="filters">' + ICON_SLIDERS + ' Edit Filters</button>' +
          '<span class="kpi-filter-summary" id="bkpi-summary">' + esc(filterSummary()) + '</span>' +
          '<span class="kpi-refresh" id="bkpi-refresh"></span>' +
        '</div>' +
        '<div class="kpi-tabs" id="bkpi-tabs">' + tabsHtml() + '</div>' +
        '<div class="kpi-body" id="bkpi-body">' + bodyHtml + '</div>' +
      '</div>';
    o.onclick = function (e) {
      if (e.target === o) { dismiss(); return; }
      var el = e.target.closest('[data-bact]');
      if (!el) return;
      var act = el.getAttribute('data-bact');
      if (act === 'close') dismiss();
      else if (act === 'filters') openFilters();
      else if (act === 'tab') {
        state.tab = el.getAttribute('data-tab');
        state.teamQuery = '';
        saveView();
        document.getElementById('bkpi-tabs').innerHTML = tabsHtml();
        if (state.data) renderBody();
      } else if (act === 'person') {
        state.scope = 'all'; state.recruiter = el.getAttribute('data-key') || '';
        state.tab = 'overview';
        saveView();
        buildShell(); refresh();
      }
    };
  }

  function setBody(html) {
    destroyCharts();
    var b = document.getElementById('bkpi-body');
    if (b) b.innerHTML = html;
  }

  function refresh() { startLoad(); }

  function draw() { renderBody(); }

  // Show the last known numbers at once when there are any, then refresh them in the background;
  // otherwise show the loader until the first response lands.
  function startLoad() {
    state.seq++;                                  // anything still in flight belongs to the old view
    var hit = cache[kpiUrl()];
    if (hit) {
      state.data = hit;
      state.sig = JSON.stringify(hit);
      var sum = document.getElementById('bkpi-summary');
      if (sum) sum.textContent = filterSummary();
      draw();
      loadAndRender(true);
    } else {
      setBody('<div class="kpi-empty"><span class="kpi-spinner"></span> Loading…</div>');
      loadAndRender(false);
    }
  }

  // `silent` = the background refresh: no spinner, and the screen is only redrawn when the
  // numbers actually changed, so the dashboard never flashes or reloads by itself.
  function loadAndRender(silent) {
    var ticket = silent ? state.seq : ++state.seq;
    var lbl = document.getElementById('bkpi-refresh');
    if (lbl && !silent) lbl.innerHTML = '<span class="kpi-spinner"></span> Updating…';
    fetchKpis(kpiUrl()).then(function (r) {
      if (ticket !== state.seq || !document.getElementById(OVERLAY_ID)) return;   // a newer request owns the screen
      if (silent) {
        if (!r.ok || !r.data) return;                                              // keep what is on screen
        var sig = JSON.stringify(r.data);
        if (sig === state.sig) return;
        state.sig = sig;
        state.data = r.data;
        var s2 = document.getElementById('bkpi-summary');
        if (s2) s2.textContent = filterSummary();
        if (lbl) lbl.textContent = 'Updated ' + new Date().toLocaleTimeString('en-US');
        draw();
        return;
      }
      if (!r.ok || !r.data) {
        var msg = (r.data && r.data.message) || 'Failed to load KPIs. Check the server is running.';
        setBody('<div class="kpi-empty">' + esc(msg) + '</div>');
        if (lbl) lbl.textContent = '';
        return;
      }
      state.data = r.data;
      state.sig = JSON.stringify(r.data);
      var sum = document.getElementById('bkpi-summary');
      if (sum) sum.textContent = filterSummary();
      if (lbl) lbl.textContent = 'Updated ' + new Date().toLocaleTimeString('en-US');
      draw();
    });
  }

  /* ── chart helpers ────────────────────────────────────────────────────── */
  function axisOpts(c, horizontal, legend) {
    var tick = { color: c.text, font: { family: FONT, size: 10 } };
    return {
      indexAxis: horizontal ? 'y' : 'x', responsive: true, maintainAspectRatio: false,
      plugins: {
        legend: { display: !!legend, labels: { color: c.text, font: { family: FONT, size: 11, weight: '500' } } },
        tooltip: { backgroundColor: c.card, titleColor: c.text, bodyColor: c.text, borderColor: c.grid, borderWidth: 1 }
      },
      scales: {
        x: { grid: { color: c.grid }, ticks: Object.assign({}, tick), beginAtZero: true },
        y: { grid: { color: c.grid }, ticks: Object.assign({}, tick), beginAtZero: true }
      }
    };
  }

  function chartBox(id, title, hint) {
    return '<div class="chart-wrapper"><div class="kpi-section-title">' + esc(title) + '</div>' +
      (hint ? '<div class="kpi-hint">' + esc(hint) + '</div>' : '') +
      '<div class="bkpi-chart"><canvas id="' + id + '"></canvas></div></div>';
  }

  function mount(id, cfg, hasData) {
    var cv = document.getElementById(id);
    if (!cv) return;
    var parent = cv.parentElement;
    // A weekly chart can be redrawn with another time range: clear any earlier "No Data"/loader.
    Array.prototype.slice.call(parent.querySelectorAll('.bkpi-nodata')).forEach(function (n) { parent.removeChild(n); });
    cv.style.display = '';
    if (!hasData) {
      var n = document.createElement('div'); n.className = 'bkpi-nodata'; n.textContent = 'No Data';
      parent.appendChild(n);
      cv.style.display = 'none';
      return;
    }
    if (!window.Chart) return;
    // Keep the untouched data beside the config so a chart can always be rebuilt from scratch
    // (this is how the per-chart Filter works: it never patches a live chart).
    state.cfEntries[id] = { cfg: cfg, orig: (cfg.data.datasets || []).map(function (d) { return (d.data || []).slice(); }) };
    buildChart(id);
  }

  // Build (or rebuild) one chart, showing only the category picked in its Filter, if any.
  // Plain objects and arrays are copied; functions and everything else are shared.
  function cloneCfg(o) {
    if (Array.isArray(o)) return o.map(cloneCfg);
    if (o && typeof o === 'object' && Object.getPrototypeOf(o) === Object.prototype) {
      var c = {};
      Object.keys(o).forEach(function (k) { c[k] = cloneCfg(o[k]); });
      return c;
    }
    return o;
  }
  function buildChart(id, retry, instant) {
    var en = state.cfEntries[id], cv = document.getElementById(id);
    if (!en || !cv || !window.Chart) return;
    var old = Chart.getChart(cv);
    if (old) {
      state.charts = state.charts.filter(function (c) { return c !== old; });
      try { old.destroy(); } catch (_) {}
      // Draw on a brand-new <canvas>: re-using the destroyed chart's canvas can leave the
      // new chart blank (its first frame never paints).
      var fresh = document.createElement('canvas');
      fresh.id = id;
      cv.parentNode.replaceChild(fresh, cv);
      cv = fresh;
    }
    var labels = en.cfg.data.labels || [], sel = state.cfSel[id];
    var idx = sel == null ? -1 : labels.indexOf(sel);
    if (sel != null && idx === -1) delete state.cfSel[id];          // that category is no longer in the data
    var cfg = cloneCfg(en.cfg);
    // A filter change redraws at once (no animation): the shared animation loop can be slow to
    // paint a freshly built chart, which is what left some charts looking empty.
    // Never overwrite Chart.defaults.animation: replacing that object breaks Chart.js's tooltip
    // animation ("this._fn is not a function"), which freezes every tooltip on the page.
    cfg.options = cfg.options || {};
    cfg.options.animation = (instant || retry) ? false : { duration: 300 };
    cfg.data.datasets.forEach(function (d, di) {
      d.data = en.orig[di].map(function (v, i) { return (idx === -1 || i === idx) ? v : null; });
    });
    var ch;
    try { ch = new Chart(cv, cfg); }
    catch (e) {
      if (window.console) console.error('Bench KPI chart failed to draw', id, e);
      if (!retry) setTimeout(function () { buildChart(id, true); }, 60);
      return;
    }
    state.charts.push(ch);
  }

  function barChart(id, rows, opts) {
    opts = opts || {};
    var c = themeColors();
    var o = axisOpts(c, !!opts.horizontal, false);
    o.scales[opts.horizontal ? 'x' : 'y'].ticks.precision = 0;
    mount(id, {
      type: 'bar',
      data: {
        labels: rows.map(function (r) { return r.name; }),
        datasets: [{
          label: opts.label || 'Count', data: rows.map(function (r) { return r.count; }),
          backgroundColor: rows.map(function (r, i) { return fade((opts.colorOf && opts.colorOf(r.name)) || PALETTE[i % PALETTE.length]); }),
          borderWidth: 0, borderRadius: 6
        }]
      },
      options: o
    }, rows.some(function (r) { return r.count > 0; }));
  }

  function doughnut(id, rows, colorOf) {
    var c = themeColors();
    mount(id, {
      type: 'doughnut',
      data: {
        labels: rows.map(function (r) { return r.name; }),
        datasets: [{
          data: rows.map(function (r) { return r.count; }),
          backgroundColor: rows.map(function (r, i) { return fade((colorOf && colorOf(r.name)) || PALETTE[i % PALETTE.length]); }),
          borderWidth: 1, borderColor: c.card
        }]
      },
      options: {
        responsive: true, maintainAspectRatio: false,
        plugins: {
          legend: { position: 'right', labels: { color: c.text, font: { family: FONT, size: 11, weight: '500' } } },
          tooltip: { backgroundColor: c.card, titleColor: c.text, bodyColor: c.text, borderColor: c.grid, borderWidth: 1 }
        }
      }
    }, rows.some(function (r) { return r.count > 0; }));
  }

  function weekLabel(iso) {
    var d = new Date(iso + 'T00:00:00');
    return isNaN(d) ? iso : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  }

  function trendChart(id, trend) {
    var c = themeColors();
    var o = axisOpts(c, false, true);
    o.scales.y.ticks.precision = 0;
    function ds(label, key, color) {
      return { label: label, data: trend.map(function (t) { return t[key]; }), borderColor: color, backgroundColor: fade(color, 0.1), pointBackgroundColor: color,
               tension: .3, borderWidth: 2, fill: key === 'submissions' };
    }
    mount(id, {
      type: 'line',
      data: {
        labels: trend.map(function (t) { return weekLabel(t.week); }),
        datasets: [ds('Submissions', 'submissions', '#6366f1'), ds('Interviews', 'interviews', '#06b6d4'), ds('Placed', 'placed', '#10b981')]
      },
      options: o
    }, trend.length > 0);
  }

  /* ── more chart helpers ───────────────────────────────────────────────── */
  function lineSet(label, data, color, fillIt) {
    return { label: label, data: data, borderColor: color, backgroundColor: fade(color, 0.1), pointBackgroundColor: color,
             tension: .3, borderWidth: 2, fill: !!fillIt };
  }
  function lineChart(id, labels, sets, o) {
    var c = themeColors();
    var opt = axisOpts(c, false, true);
    if (o && o.percent) {
      opt.scales.y.ticks.callback = function (v) { return v + '%'; };
      opt.plugins.tooltip.callbacks = { label: function (i) { return i.dataset.label + ': ' + i.parsed.y + '%'; } };
    } else opt.scales.y.ticks.precision = 0;
    mount(id, { type: 'line', data: { labels: labels, datasets: sets }, options: opt },
      labels.length > 0 && sets.some(function (s) { return s.data.some(function (v) { return v > 0; }); }));
  }
  // stacked or grouped bars: sets = [{label, data, color}]
  function multiBar(id, labels, sets, o) {
    o = o || {};
    var c = themeColors();
    var opt = axisOpts(c, !!o.horizontal, true);
    var val = o.horizontal ? 'x' : 'y', cat = o.horizontal ? 'y' : 'x';
    if (o.stacked) { opt.scales.x.stacked = true; opt.scales.y.stacked = true; }
    opt.scales[val].ticks.precision = 0;
    mount(id, {
      type: 'bar',
      data: { labels: labels, datasets: sets.map(function (s) {
        return { label: s.label, data: s.data, backgroundColor: fade(s.color), borderWidth: 0, borderRadius: o.stacked ? 0 : 5 };
      }) },
      options: opt
    }, labels.length > 0 && sets.some(function (s) { return s.data.some(function (v) { return v > 0; }); }));
  }
  // bars of a percentage; the tooltip also shows "placed of submitted"
  function rateBar(id, rows, color) {
    var c = themeColors();
    var o = axisOpts(c, true, false);
    o.scales.x.max = 100;
    o.scales.x.ticks.callback = function (v) { return v + '%'; };
    o.plugins.tooltip.callbacks = { label: function (i) {
      var r = rows[i.dataIndex]; return r.rate + '%  (' + r.placed + ' placed of ' + r.submitted + ' submitted)';
    } };
    mount(id, { type: 'bar', data: {
      labels: rows.map(function (r) { return r.name; }),
      datasets: [{ label: 'Placement rate', data: rows.map(function (r) { return r.rate; }), backgroundColor: fade(color), borderWidth: 0, borderRadius: 6 }]
    }, options: o }, rows.length > 0);
  }
  function monthLabel(m) {
    var d = new Date(m + '-01T00:00:00');
    return isNaN(d) ? m : d.toLocaleDateString('en-US', { month: 'short', year: '2-digit' });
  }

  /* ── tabs: bodies ─────────────────────────────────────────────────────── */
  // Charts need Chart.js (CDN). If it has not arrived yet, show the cards straight away with a
  // loader in each chart box and draw the charts the moment the library is ready, instead of
  // leaving empty boxes.
  var waitingForChart = false;
  function renderBody() {
    if (window.Chart || !state.data) { renderBodyNow(); return; }
    renderBodyNow();
    document.querySelectorAll('#hrms-bkpi-overlay canvas').forEach(function (cv) {
      var l = document.createElement('div'); l.className = 'bkpi-nodata';
      l.innerHTML = '<span class="kpi-spinner"></span>&nbsp;Loading chart…';
      cv.parentElement.appendChild(l);
    });
    if (waitingForChart) return;
    waitingForChart = true;
    loadChartJs(function () { waitingForChart = false; if (document.getElementById(OVERLAY_ID)) renderBodyNow(); });
  }

  function renderBodyNow() {
    var d = state.data;
    if (!d) return;
    closeChartFilter();
    var html = '';
    if (state.tab === 'submissions') html = renderSubmissions(d);
    else if (state.tab === 'roster') html = renderRoster(d);
    else if (state.tab === 'trends') html = renderTrends(d);
    else if (state.tab === 'team' && canOrg() && state.scope === 'all') html = renderTeam(d);
    else { state.tab = 'overview'; html = renderOverview(d); }
    setBody(html);
    var ch = d.charts || {}, trend = d.trend || [], monthly = d.monthly || [];
    var S = STATUS_COLORS;
    if (state.tab === 'overview') {
      doughnut('bkpi-ch-status', ch.status || [], function (n) { return S[n]; });
      applyWeekly('bkpi-ch-trend');
      applyWeekly(MONTH_ID);
      barChart('bkpi-ch-openage', ch.openAge || [], { label: 'Open submissions', colorOf: function () { return '#f59e0b'; } });
    } else if (state.tab === 'submissions') {
      var cs = ch.clientStatus || [];
      multiBar('bkpi-ch-clientstatus', cs.map(function (c) { return c.name; }),
        Object.keys(S).map(function (st) { return { label: st, color: S[st], data: cs.map(function (c) { return c.counts[st] || 0; }) }; }),
        { horizontal: true, stacked: true });
      rateBar('bkpi-ch-clientwin', ch.clientWinRate || [], '#10b981');
      barChart('bkpi-ch-vendors', ch.vendors || [], { horizontal: true, label: 'Submissions' });
      barChart('bkpi-ch-tech', ch.technologies || [], { horizontal: true, label: 'Submissions' });
      rateBar('bkpi-ch-techwin', ch.techWinRate || [], '#a855f7');
      barChart('bkpi-ch-rate', ch.rateBuckets || [], { label: 'Submissions', colorOf: function () { return '#06b6d4'; } });
      doughnut('bkpi-ch-work', ch.workTypes || []);
      barChart('bkpi-ch-avgrate', (ch.avgRateByWork || []).map(function (r) { return { name: r.name, count: r.avg }; }),
        { label: 'Avg $/hr', colorOf: function () { return '#ec4899'; } });
    } else if (state.tab === 'roster') {
      var P = { High: '#ef4444', Medium: '#f59e0b', Low: '#94a3b8' };
      doughnut('bkpi-ch-prio', ch.priority || [], function (n) { return P[n]; });
      doughnut('bkpi-ch-region', ch.regions || []);
      barChart('bkpi-ch-auth', ch.workAuth || [], { label: 'Consultants' });
      barChart('bkpi-ch-exp', ch.experience || [], { label: 'Consultants', colorOf: function () { return '#6366f1'; } });
      barChart('bkpi-ch-stacks', ch.benchStacks || [], { horizontal: true, label: 'Consultants' });
      barChart('bkpi-ch-loc', ch.locations || [], { horizontal: true, label: 'Consultants' });
      barChart('bkpi-ch-benchage', ch.benchAge || [], { label: 'Consultants', colorOf: function (n) { return /^(91|180)/.test(n) ? '#ef4444' : '#06b6d4'; } });
    } else if (state.tab === 'trends') {
      applyWeekly('bkpi-ch-cum');
      applyWeekly('bkpi-ch-rates');
      applyWeekly('bkpi-ch-weekday');
    } else if (state.tab === 'team') {
      var tm = d.team || [];
      multiBar('bkpi-ch-teamstack', tm.map(function (t) { return t.name || '—'; }),
        Object.keys(S).map(function (st) {
          return { label: st, color: S[st], data: tm.map(function (t) {
            if (st === 'Interview Scheduled') return t.interviews;
            if (st === 'Offered') return t.offers;
            if (st === 'Placed') return t.placed;
            if (st === 'Rejected') return t.rejected;
            if (st === 'On Hold') return t.onHold;
            return Math.max(0, t.submissions - t.interviews - t.offers - t.placed - t.rejected - t.onHold);
          }) };
        }), { horizontal: true, stacked: true });
    }
    var inp = document.getElementById('bkpi-team-q');
    if (inp) inp.addEventListener('input', function () { state.teamQuery = inp.value; filterTeamRows(); });
    addChartFilters();
  }

  /* ── weekly charts: each has its own time range (Last 7 / 30 / 90 days / Custom range), picked in
     the chart's Filter menu. Without a pick a chart follows the dashboard's range. A pick re-reads the data for just that
     chart's range (same filters otherwise) and redraws only that chart. */
  function drawWeekly(id, d) {
    var trend = (d && d.trend) || [];
    if (id === MONTH_ID) {
      var monthly = (d && d.monthly) || [];
      multiBar(id, monthly.map(function (m) { return monthLabel(m.month); }), [
        { label: 'Submissions', data: monthly.map(function (m) { return m.submissions; }), color: '#6366f1' },
        { label: 'Placed', data: monthly.map(function (m) { return m.placed; }), color: '#10b981' }]);
      return;
    }
    if (id === 'bkpi-ch-trend') { trendChart(id, trend); return; }
    if (id === 'bkpi-ch-weekday') {
      barChart(id, (d && d.charts && d.charts.weekday) || [], { label: 'Submissions', colorOf: function () { return '#a855f7'; } });
      return;
    }
    var labels = trend.map(function (t) { return weekLabel(t.week); });
    if (id === 'bkpi-ch-cum') {
      var cumS = 0, cumP = 0;
      lineChart(id, labels, [
        lineSet('Cumulative submissions', trend.map(function (t) { cumS += t.submissions; return cumS; }), '#6366f1', true),
        lineSet('Cumulative placements', trend.map(function (t) { cumP += t.placed; return cumP; }), '#10b981', false)]);
    } else if (id === 'bkpi-ch-rates') {
      var rate = function (n, t) { return t.submissions ? Math.round(n / t.submissions * 1000) / 10 : 0; };
      lineChart(id, labels, [
        lineSet('Reached interview %', trend.map(function (t) { return rate(t.reached, t); }), '#06b6d4', false),
        lineSet('Placement %', trend.map(function (t) { return rate(t.placed, t); }), '#10b981', false)], { percent: true });
    }
    addChartFilters();       // a chart that had no data before may now need its Filter button
  }

  // Monthly Volume sends how many months to show; the weekly charts send none.
  function mnOf(id, v) {
    if (/^m\d+$/.test(v)) return +v.slice(1);
    return (id === MONTH_ID && v === 'custom') ? 0 : null;
  }

  function wkReady(ov) { return ov && (ov.range !== 'custom' || ov.from || ov.to); }

  function applyWeekly(id) {
    var ov = state.wk[id];
    if (!wkReady(ov)) { drawWeekly(id, state.data); return; }
    var url = kpiUrl(ov), hit = cache[url], mine = state.wkSeq[id] = (state.wkSeq[id] || 0) + 1;
    if (hit) drawWeekly(id, hit);
    else {
      var cv = document.getElementById(id);
      if (cv) {
        Array.prototype.slice.call(cv.parentElement.querySelectorAll('.bkpi-nodata')).forEach(function (n) { n.parentNode.removeChild(n); });
        cv.style.display = 'none';
        var l = document.createElement('div'); l.className = 'bkpi-nodata';
        l.innerHTML = '<span class="kpi-spinner"></span>&nbsp;Loading…';
        cv.parentElement.appendChild(l);
      }
    }
    var before = hit ? JSON.stringify(hit) : null;
    fetchKpis(url).then(function (r) {
      if (state.wkSeq[id] !== mine || !document.getElementById(id) || !r.ok || !r.data) return;
      if (before !== null && JSON.stringify(r.data) === before) return;        // nothing new: leave the chart alone
      drawWeekly(id, r.data);
    });
  }

  /* ── per-chart Filter: pick one category to show on a chart ────────────────
     The choice is remembered by name per chart (state.cfSel) and put back after every redraw,
     so the background refresh, a tab switch or a scope change never brings the other bars back. */
  var cfOff = null, cfCloseTimer = null;
  function closeChartFilter() {
    var p = document.getElementById('bkpi-cf-pop');
    if (p && p.parentNode) p.parentNode.removeChild(p);
    if (cfOff) { cfOff(); cfOff = null; }
  }
  function addChartFilters() {
    var wraps = document.querySelectorAll('#hrms-bkpi-overlay .chart-wrapper');
    for (var w = 0; w < wraps.length; w++) {
      (function (wrap) {
        var canvas = wrap.querySelector('canvas');
        if (!canvas || wrap.querySelector('.bkpi-cf-btn')) return;
        var en = state.cfEntries[canvas.id];
        if (WEEKLY_IDS.indexOf(canvas.id) === -1 && (!en || !(en.cfg.data.labels || []).length)) return;
        var btn = document.createElement('button');
        btn.type = 'button'; btn.className = 'bkpi-cf-btn' + ((state.cfSel[canvas.id] != null || state.wk[canvas.id]) ? ' on' : '');
        btn.innerHTML = '&#9662; Filter';
        wrap.appendChild(btn);
        btn.addEventListener('click', function (e) { e.stopPropagation(); openChartFilter(btn, canvas.id); });
      })(wraps[w]);
    }
  }
  function openChartFilter(btn, id) {
    clearTimeout(cfCloseTimer);                    // a pending auto-close must not shut this new menu
    var openPop = document.getElementById('bkpi-cf-pop');
    if (openPop) {                                 // clicking the same Filter closes it; another chart's opens its own
      var same = openPop.getAttribute('data-owner') === id;
      closeChartFilter();
      if (same) return;
    }
    var en = state.cfEntries[id], weekly = WEEKLY_IDS.indexOf(id) !== -1;
    if (!en && !weekly) return;
    // Weekly charts offer only the time range; every other chart lists its categories.
    var labels = (en && !weekly) ? (en.cfg.data.labels || []) : [];
    var cur = state.cfSel[id];
    var pop = document.createElement('div'); pop.id = 'bkpi-cf-pop'; pop.className = 'bkpi-cf-pop'; pop.setAttribute('data-owner', id);
    var rangeHtml = '';
    if (weekly) {
      var ov = state.wk[id], rcur = ov ? ov.range : (id === MONTH_ID ? 'm6' : state.range);
      var ropts = id === MONTH_ID
        ? [['m3', 'Last 3 months'], ['m6', 'Last 6 months'], ['m12', 'Last 12 months'], ['m0', 'All time'], ['custom', 'Custom range']]
        : [['all', 'All time'], ['week', 'Last 7 days'], ['month', 'Last 30 days'], ['quarter', 'Last 90 days'], ['custom', 'Custom range']];
      rangeHtml = '<div class="bkpi-cf-sec">Time range</div>' +
        ropts.map(function (o) {
          return '<label><input type="radio" name="bkpi-cf-rng" value="' + o[0] + '"' + (rcur === o[0] ? ' checked' : '') + '> ' + o[1] + '</label>';
        }).join('') +
        '<div class="bkpi-cf-dates" style="display:' + (rcur === 'custom' && ov ? 'flex' : 'none') + '">' +
          '<input type="date" data-k="from" value="' + esc((ov && ov.from) || '') + '" title="From">' +
          '<input type="date" data-k="to" value="' + esc((ov && ov.to) || '') + '" title="To"></div>' +
        (labels.length ? '<div class="bkpi-cf-sec">Show</div>' : '');
    }
    pop.innerHTML = rangeHtml + (labels.length ? '<label><input type="radio" name="bkpi-cf" data-i="-1"' + (cur == null ? ' checked' : '') + '> All</label>' +
      labels.map(function (lb, i) {
        return '<label><input type="radio" name="bkpi-cf" data-i="' + i + '"' + (cur === lb ? ' checked' : '') + '> ' + esc(String(lb)) + '</label>';
      }).join('') : '');
    document.body.appendChild(pop);
    var r = btn.getBoundingClientRect();
    pop.style.top = Math.max(8, Math.min(r.bottom + 4, window.innerHeight - (weekly ? 390 : 270))) + 'px';
    pop.style.left = Math.max(8, Math.min(r.left, window.innerWidth - (weekly ? 290 : 190))) + 'px';
    var dates = pop.querySelector('.bkpi-cf-dates');
    pop.querySelectorAll('input[name="bkpi-cf-rng"]').forEach(function (rb) {
      rb.addEventListener('change', function () {
        if (!rb.checked) return;
        var v = rb.value, prev = state.wk[id] || {};
        state.wk[id] = { range: v, from: v === 'custom' ? (prev.from || '') : '', to: v === 'custom' ? (prev.to || '') : '', mn: mnOf(id, v) };
        btn.classList.add('on');
        if (dates) dates.style.display = v === 'custom' ? 'flex' : 'none';
        applyWeekly(id);
        if (v !== 'custom') cfCloseTimer = setTimeout(closeChartFilter, 160);
      });
    });
    if (dates) dates.querySelectorAll('input').forEach(function (inp) {
      inp.addEventListener('change', function () {
        var c = state.wk[id] || { range: 'custom', from: '', to: '', mn: mnOf(id, 'custom') };
        c[inp.getAttribute('data-k')] = inp.value;
        state.wk[id] = c;
        applyWeekly(id);
      });
    });
    pop.querySelectorAll('input[name="bkpi-cf"]').forEach(function (rb) {
      rb.addEventListener('change', function () {
        if (!rb.checked) return;
        var k = +rb.getAttribute('data-i');
        if (k === -1) delete state.cfSel[id]; else state.cfSel[id] = labels[k];
        buildChart(id, false, true);
        btn.classList.toggle('on', k !== -1 || !!state.wk[id]);
        cfCloseTimer = setTimeout(closeChartFilter, 160);
      });
    });
    var outside = function (e) {
      var p = document.getElementById('bkpi-cf-pop');
      if (!p || p.contains(e.target) || e.target === btn || btn.contains(e.target)) return;
      closeChartFilter();
    };
    var onScroll = function (e) {
      var p = document.getElementById('bkpi-cf-pop');
      if (p && e.target && e.target.nodeType === 1 && p.contains(e.target)) return;
      closeChartFilter();
    };
    var onKeyCf = function (e) {
      if (e.key !== 'Escape' || !document.getElementById('bkpi-cf-pop')) return;
      e.stopImmediatePropagation(); e.preventDefault();
      closeChartFilter();
    };
    var armed = false;
    var arm = setTimeout(function () {
      armed = true;
      document.addEventListener('mousedown', outside, true);
      document.addEventListener('touchstart', outside, { capture: true, passive: true });
      window.addEventListener('scroll', onScroll, true);
      window.addEventListener('resize', closeChartFilter);
      document.addEventListener('keydown', onKeyCf, true);
    }, 0);
    cfOff = function () {
      clearTimeout(arm);
      if (!armed) return;
      document.removeEventListener('mousedown', outside, true);
      document.removeEventListener('touchstart', outside, { capture: true });
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', closeChartFilter);
      document.removeEventListener('keydown', onKeyCf, true);
    };
  }

  function renderOverview(d) {
    var o = d.overview || {};
    return '<div class="kpi-cards">' +
      kpiCard('Bench Consultants', num(o.consultants), num(o.highPriority) + ' high priority', 'blue') +
      kpiCard('Submissions', num(o.submissions), num(o.clients) + ' clients · ' + num(o.vendors) + ' vendors', 'indigo') +
      kpiCard('Interviews', num(o.interviews), pct(o.interviewRate) + ' reached interview', 'cyan') +
      kpiCard('Offers', num(o.offers), pct(o.offerRate) + ' offer rate', 'purple') +
      kpiCard('Placed', num(o.placed), pct(o.placementRate) + ' placement rate', 'green') +
      kpiCard('Rejected', num(o.rejected), pct(o.rejectionRate) + ' rejection rate', 'red') +
      kpiCard('On Hold', num(o.onHold), '', 'amber') +
      kpiCard('Submissions / Consultant', o.consultants ? (o.submissions / o.consultants).toFixed(2) : '—', 'submissions per bench consultant', 'pink') +
    '</div>' +
    '<div class="kpi-two">' +
      chartBox('bkpi-ch-status', 'Submission Status') +
      chartBox('bkpi-ch-trend', 'Weekly Activity', 'Submissions, interviews and placements by week') +
    '</div><div class="kpi-two">' +
      chartBox('bkpi-ch-month', 'Monthly Volume', 'Submissions vs placements by month') +
      chartBox('bkpi-ch-openage', 'Open Submission Age', 'Days since submitted, for submissions still waiting (Submitted, Interview, On Hold) — older ones need a follow-up') +
    '</div>';
  }

  function funnelRows(o) {
    var total = o.submissions || 0;
    var reach = (o.interviews || 0) + (o.offers || 0) + (o.placed || 0);
    var offerReach = (o.offers || 0) + (o.placed || 0);
    var steps = [
      ['Submitted', total, '#6366f1'],
      ['Reached Interview', reach, '#06b6d4'],
      ['Offered', offerReach, '#a855f7'],
      ['Placed', o.placed || 0, '#10b981']
    ];
    return '<div class="kpi-frows">' + steps.map(function (s) {
      var w = total ? Math.max(0, Math.min(100, s[1] / total * 100)) : 0;
      return '<div class="kpi-frow"><span class="kpi-flabel">' + s[0] + '</span>' +
        '<div class="kpi-fbar"><div class="kpi-fbar-fill" style="width:' + w.toFixed(1) + '%;background:' + s[2] + '"></div></div>' +
        '<span class="kpi-fval">' + esc(s[1]) + '</span><span class="kpi-fsub">' + pct(total ? w : null) + '</span></div>';
    }).join('') + '</div>';
  }

  function renderSubmissions(d) {
    var o = d.overview || {};
    return '<div class="chart-wrapper" style="margin-bottom:16px"><div class="kpi-section-title">Submission Funnel</div>' + funnelRows(o) + '</div>' +
      '<div class="kpi-two">' +
        chartBox('bkpi-ch-clientstatus', 'Status by Client', 'Where each top client\'s submissions currently stand') +
        chartBox('bkpi-ch-clientwin', 'Placement Rate by Client', 'Placed ÷ submitted — which clients actually convert') +
      '</div><div class="kpi-two">' +
        chartBox('bkpi-ch-vendors', 'Top Vendors') +
        chartBox('bkpi-ch-tech', 'Top Technologies Submitted') +
      '</div><div class="kpi-two">' +
        chartBox('bkpi-ch-techwin', 'Placement Rate by Technology', 'Which skills get placed, not just submitted') +
        chartBox('bkpi-ch-work', 'Work Type') +
      '</div>' +
      '<div class="kpi-two">' +
        chartBox('bkpi-ch-rate', 'Hourly Rate Distribution', 'Submissions by quoted $/hr') +
        chartBox('bkpi-ch-avgrate', 'Average Rate by Work Type', 'Average quoted $/hr') +
      '</div>';
  }

  function renderRoster(d) {
    var o = d.overview || {};
    var prio = (d.charts && d.charts.priority) || [];
    function pc(n) { var r = prio.filter(function (p) { return p.name === n; })[0]; return r ? r.count : 0; }
    return '<div class="kpi-cards">' +
      kpiCard('Bench Consultants', num(o.consultants), '', 'blue') +
      kpiCard('High Priority', pc('High'), 'marketed first', 'red') +
      kpiCard('Medium Priority', pc('Medium'), '', 'amber') +
      kpiCard('Low Priority', pc('Low'), '', 'cyan') +
    '</div>' +
    '<div class="kpi-two">' +
      chartBox('bkpi-ch-prio', 'Priority Mix') +
      chartBox('bkpi-ch-region', 'Bench by Region', 'USA vs India roster') +
    '</div><div class="kpi-two">' +
      chartBox('bkpi-ch-auth', 'Work Authorization') +
      chartBox('bkpi-ch-exp', 'Experience Levels', 'Years of experience on the bench') +
    '</div><div class="kpi-two">' +
      chartBox('bkpi-ch-stacks', 'Top Tech Stacks on the Bench') +
      chartBox('bkpi-ch-loc', 'Preferred Locations') +
    '</div><div class="chart-wrapper">' +
      '<div class="kpi-section-title">Days on Bench</div>' +
      '<div class="kpi-hint">Time since each consultant was added to the roster — long stays (red) are the ones to push first</div>' +
      '<div class="bkpi-chart"><canvas id="bkpi-ch-benchage"></canvas></div></div>';
  }

  function renderTrends(d) {
    var t = d.trend || [];
    if (!t.length) return '<div class="kpi-empty">No submissions in this period.</div>';
    return '<div class="kpi-two">' +
        chartBox('bkpi-ch-cum', 'Cumulative Growth', 'Running total of submissions and placements, by week') +
        chartBox('bkpi-ch-rates', 'Conversion Rate by Week', 'Share of each week\'s submissions that reached interview / were placed') +
      '</div><div class="chart-wrapper" style="margin-bottom:16px">' +
        '<div class="kpi-section-title">Submissions by Weekday</div><div class="bkpi-chart"><canvas id="bkpi-ch-weekday"></canvas></div></div>';

  }


  function teamRowHtml(r) {
    return '<tr class="bkpi-row" data-bact="person" data-key="' + esc(r.key) + '" data-name="' + esc((r.name || '').toLowerCase()) + '">' +
      '<td>' + esc(r.name || '—') + (r.attributed ? '' : ' <span style="opacity:.6;font-style:italic">(unattributed)</span>') + '</td>' +
      '<td class="n">' + r.consultants + '</td><td class="n">' + r.submissions + '</td><td class="n">' + r.interviews + '</td>' +
      '<td class="n">' + r.offers + '</td><td class="n">' + r.placed + '</td><td class="n">' + r.rejected + '</td><td class="n">' + r.onHold + '</td>' +
      '<td class="n">' + pct(r.interviewRate) + '</td><td class="n">' + pct(r.placementRate) + '</td></tr>';
  }

  function renderTeam(d) {
    var rows = d.team || [];
    if (!rows.length) return '<div class="kpi-empty">No recruiter activity in this period.</div>';
    return '<div class="chart-wrapper" style="margin-bottom:16px"><div class="kpi-section-title">Submission Status by Recruiter</div>' +
      '<div class="bkpi-chart" style="height:' + Math.max(200, rows.length * 44 + 70) + 'px"><canvas id="bkpi-ch-teamstack"></canvas></div></div>' +
      '<div class="chart-wrapper"><div class="kpi-section-title">Recruiter Leaderboard</div>' +
      '<div class="kpi-hint">Ranked by placements, then submissions. Click a recruiter to see only their numbers.</div>' +
      '<input class="kpi-search" id="bkpi-team-q" placeholder="Search recruiter…" value="' + esc(state.teamQuery) + '">' +
      '<div style="overflow-x:auto"><table class="kpi-tbl"><thead><tr><th>Recruiter</th><th class="n">Consultants</th><th class="n">Submissions</th>' +
      '<th class="n">Interviews</th><th class="n">Offers</th><th class="n">Placed</th><th class="n">Rejected</th><th class="n">On Hold</th>' +
      '<th class="n">Interview %</th><th class="n">Placement %</th></tr></thead><tbody id="bkpi-team-body">' +
      rows.map(teamRowHtml).join('') + '</tbody></table></div></div>';
  }

  function filterTeamRows() {
    var q = (state.teamQuery || '').trim().toLowerCase();
    document.querySelectorAll('#bkpi-team-body tr').forEach(function (tr) {
      tr.style.display = (!q || (tr.getAttribute('data-name') || '').indexOf(q) !== -1) ? '' : 'none';
    });
  }

  /* ── trigger button ───────────────────────────────────────────────────── */
  function injectButton() {
    var existing = document.getElementById(BTN_ID);
    if (!canOwn()) {
      if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
      if (document.getElementById(OVERLAY_ID)) close();
      return;
    }
    var bar = document.querySelector('.bss-toolbar');
    if (!bar) return;
    if (existing && existing.parentNode === bar) return;
    if (existing && existing.parentNode) existing.parentNode.removeChild(existing);

    injectStyle();
    var btn = document.createElement('button');
    btn.id = BTN_ID;
    btn.className = 'bss-btn';
    btn.type = 'button';
    btn.title = 'Bench Sales KPI Dashboard';
    btn.innerHTML = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" style="flex-shrink:0"><rect x="1" y="3" width="14" height="10" rx="1.5"/><path d="M5 10V8M8 10V6M11 10V7" stroke-linecap="round"/></svg>KPI Dashboard';
    btn.addEventListener('click', function (e) {
      e.stopPropagation();
      if (document.getElementById(OVERLAY_ID)) dismiss(); else open();
    });
    btn.addEventListener('mouseenter', prefetch);
    prefetch();
    // Sits with the other toolbar actions, ahead of the "+ New …" button and the row count.
    var anchor = bar.querySelector('.bss-btn.primary') || bar.querySelector('.bss-count');
    if (anchor) bar.insertBefore(btn, anchor); else bar.appendChild(btn);
  }

  function tryMount() {
    if (onPage()) {
      injectButton();
    } else {
      var btn = document.getElementById(BTN_ID);
      if (btn && btn.parentNode) btn.parentNode.removeChild(btn);
      if (document.getElementById(OVERLAY_ID)) close();
    }
  }

  window.__hrmsOpenBenchKPI = open;

  function boot() {
    tryMount();
    // After a refresh, reopen the dashboard exactly where it was (same page, tab and filters).
    if (onPage() && restoreView()) open(true);
    // __hrmsCan fails open until /api/me/permissions answers.
    window.addEventListener('hrmsPermsLoaded', function () {
      tryMount();
      if (!document.getElementById(OVERLAY_ID)) return;
      // Only redraw when the real permissions took Org View away; otherwise leave the screen alone.
      if (!canOrg() && state.scope === 'all') {
        state.scope = 'me'; state.recruiter = '';
        if (state.tab === 'team') state.tab = 'overview';
        buildShell();
        refresh();
      }
    });
    var lastPath = window.location.pathname;
    setInterval(function () {
      if (window.location.pathname !== lastPath) { lastPath = window.location.pathname; setTimeout(tryMount, 300); }
    }, 500);
    // The Bench Sales page re-renders its toolbar (root.innerHTML = ...) on every
    // search / filter / save, which drops the button; put it back, once per frame.
    var pending = false;
    new MutationObserver(function () {
      if (pending || !onPage()) return;
      var b = document.getElementById(BTN_ID);
      var bar = document.querySelector('.bss-toolbar');
      if (b && bar && b.parentNode === bar) return;
      pending = true;
      requestAnimationFrame(function () { pending = false; tryMount(); });
    }).observe(document.body, { childList: true, subtree: true });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
