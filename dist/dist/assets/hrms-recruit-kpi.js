/**
 * hrms-recruit-kpi.js  v3
 * Recruitment KPI Dashboard — a full-screen analytics overlay.
 *
 * Injects a "📊 KPI Dashboard" button into the Recruitment page and opens a
 * rich analytics modal wired to GET /api/recruitment/kpis.
 *
 * Same no-rebuild injection pattern as hrms-rbac.js / hrms-attendance.js.
 */
(function () {
  'use strict';

  var OVERLAY_ID  = 'hrms-kpi-overlay';
  var BTN_ID      = 'hrms-kpi-btn';
  var REFRESH_MS  = 60000;
  var HISTORY_KEY = '__hrmsRecruitKpiOverlay';
  var OPEN_KEY    = 'hrms_recruit_kpi_open_path';

  var state = {
    tab:             'overview',
    scope:           'me',
    range:           'all',
    role:            '',
    interviewer:     '',
    teamQuery:       '',   // Team Performance search box (client-side, not a filter)
    teamSearchTimer: null,
    from:            '',   // custom window, inclusive, YYYY-MM-DD
    to:              '',
    teamActiveOnly:  false,
    teamAttr:        '',   // '' | credited | uncredited
    teamMetric:      'all', // 'all' | 'rate' | 'scores' | 'outcomes'
    teamChartMode:   'bar', // 'bar' | 'horizontal'
    dept:            '',
    
    // Tab-specific interactive filters
    interview_type:  '',
    status:          '',
    outcome:         '',
    source:          '',
    verdict:         '',
    job_type:        '',

    data:            null,
    loading:         false,
    timer:           null,
    historyToken:    null,
    openPath:        null,
    charts:          [], // Keep track of active Chart.js instances
    lastRenderedTab: null // Tracks the active tab to prevent unnecessary HTML rebuilds
  };

  /* ── session helpers ──────────────────────────────────────────────────── */
  function session() {
    try { return JSON.parse(localStorage.getItem('hrms_session') || '{}'); }
    catch (_) { return {}; }
  }
  function actorEmail() { return (session().email || '').trim(); }

  /* Scope access is permission-driven, not role-name-driven. __hrmsCan (from
     hrms-perms.js) fails OPEN until /api/me/permissions has answered, so the
     toggle never flickers off for someone who does have the grant; the server
     is the real gate either way. */
  function can(code) {
    return window.__hrmsCan ? window.__hrmsCan(code) : true;
  }
  function canOrg() { return can('recruitment.kpi.view_org'); }
  function canOwn() { return can('recruitment.kpi.view_own') || canOrg(); }

  /* Filter options arrive in two shapes: plain strings (role, department,
     status...) and {value,label} objects (the recruiter list, whose value is
     the creator's email and whose label is their name). One accessor pair so
     every <select> renders either, and so a bundle cached from before the
     server started sending objects still works. */
  function optVal(o) { return (o && typeof o === 'object') ? (o.value || '') : (o || ''); }
  function optLabel(o) { return (o && typeof o === 'object') ? (o.label || o.value || '') : (o || ''); }

  /* A leaderboard row's display name. `name` is the account's full name;
     legacy rows have only the free text that was typed into the interviewer
     box, and `interviewer` is all there is. */
  function personName(r) {
    return r.name || String(r.interviewer || '').split('@')[0] || '—';
  }

  /* ── API helper ───────────────────────────────────────────────────────── */
  function api(path, opts) {
    opts = opts || {};
    var hdrs = { 'Content-Type': 'application/json' };
    var em = actorEmail();
    if (em) hdrs['X-User-Email'] = em;
    opts.headers = Object.assign(hdrs, opts.headers || {});
    return fetch('/api' + path, opts)
      .then(function (r) {
        return r.json().catch(function () { return null; }).then(function (d) {
          return { ok: r.ok, status: r.status, data: d };
        });
      })
      .catch(function () { return { ok: false, status: 0, data: null }; });
  }

  function fetchKpis() {
    var scope = canOrg() ? state.scope : 'me';
    var url = '/recruitment/kpis?scope=' + scope + '&range=' + state.range;
    if (state.role) url += '&role=' + encodeURIComponent(state.role);
    if (scope === 'all') {
      if (state.interviewer) url += '&interviewer=' + encodeURIComponent(state.interviewer);
      if (state.dept) url += '&dept=' + encodeURIComponent(state.dept);
    }
    
    // Pass dynamic tab filters if set
    if (state.interview_type) url += '&interview_type=' + encodeURIComponent(state.interview_type);
    if (state.status) url += '&status=' + encodeURIComponent(state.status);
    if (state.outcome) url += '&outcome=' + encodeURIComponent(state.outcome);
    if (state.source) url += '&source=' + encodeURIComponent(state.source);
    if (state.verdict) url += '&verdict=' + encodeURIComponent(state.verdict);
    if (state.job_type) url += '&job_type=' + encodeURIComponent(state.job_type);
    // Sent whenever set so the server stays the single authority on what the window means.
    if (state.range === 'custom' || state.from || state.to) {
      if (state.from) url += '&from=' + encodeURIComponent(state.from);
      if (state.to) url += '&to=' + encodeURIComponent(state.to);
    }

    return api(url);
  }

  /* ── escape ───────────────────────────────────────────────────────────── */
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  /* ── number helpers ───────────────────────────────────────────────────── */
  function pct(v) { return (v == null ? '—' : v.toFixed(1) + '%'); }
  function num(v) { return (v == null ? '—' : v); }
  function score(v) { return (v == null || v === 0 ? '—' : v.toFixed(1)); }

  /* `go` makes the card a link (spec "HRMS card redirects"):
       tab:<name>      another tab of this dashboard
       team:<sort>     Team Performance, Per-person report (optionally sorted)
       f2f:/cc:/jobs:  another page, opened already filtered via window.__hrmsGo */
  function kpiCard(label, val, sub, color, id, go) {
    var idAttr = id ? ' id="' + id + '-val"' : '';
    var subIdAttr = id ? ' id="' + id + '-sub"' : '';
    var link = go ? ' data-kact="card" data-kgo="' + esc(go) + '" role="link" tabindex="0" title="Open ' + esc(label) + ' details"' : '';
    return '<div class="kpi-card c-' + color + (go ? ' kpi-card-link' : '') + '"' + link + '>' +
      '<div class="kpi-card-lbl">' + esc(label) + '</div>' +
      '<div class="kpi-card-val"' + idAttr + '>' + esc(String(val == null ? '—' : val)) + '</div>' +
      (sub ? '<div class="kpi-card-sub"' + subIdAttr + '>' + esc(sub) + '</div>' : '<div class="kpi-card-sub"' + subIdAttr + ' style="display:none"></div>') +
    '</div>';
  }

  /* ── Chart.js Loader ───────────────────────────────────────────────────── */
  function loadChartJs(callback) {
    if (window.Chart) {
      callback();
      return;
    }
    var existing = document.querySelector('script[src*="chart.js"]');
    if (existing) {
      var interval = setInterval(function () {
        if (window.Chart) {
          clearInterval(interval);
          callback();
        }
      }, 50);
      return;
    }
    var s = document.createElement('script');
    s.src = 'https://cdn.jsdelivr.net/npm/chart.js';
    s.onload = callback;
    document.head.appendChild(s);
  }

  /* ── inject styles ────────────────────────────────────────────────────── */
  function injectStyle() {
    if (document.getElementById('hrms-kpi-style')) return;
    var s = document.createElement('style');
    s.id = 'hrms-kpi-style';
    s.textContent = [
      /* overlay backdrop */
      /* overlay backdrop + full-page. Map the app's theme vars onto the ones this
         dashboard uses (--card/--text1/--hover were undefined → light-mode fallbacks,
         which made the panel white in dark mode). */
      '#hrms-kpi-overlay{position:fixed;inset:0;background:rgba(10,14,26,0.6);z-index:9900;display:flex;align-items:stretch;justify-content:stretch;padding:0;backdrop-filter:blur(4px);--card:var(--bg2,#fff);--text1:var(--text,#111);--hover:var(--bg3,#f3f4f6)}',
      /* modal — full page */
      '.kpi-modal{background:var(--card,#fff);border-radius:0;width:100%;height:100%;max-width:none;max-height:none;display:flex;flex-direction:column;overflow:hidden;box-shadow:none;border:none}',
      '#hrms-kpi-overlay .kpi-card{}',
      /* per-chart filter */
      '#hrms-kpi-overlay .chart-wrapper{position:relative}',
      '.kpi-cf-btn{position:absolute;top:12px;right:12px;display:inline-flex;align-items:center;gap:5px;background:var(--bg3,#f3f4f6);border:1px solid var(--border,#e5e7eb);border-radius:8px;padding:4px 9px;font-size:11px;font-weight:600;color:var(--text2,#666);cursor:pointer;z-index:2}',
      '.kpi-cf-btn:hover{border-color:var(--accent,#6366f1);color:var(--text1,#111)}',
      '.kpi-cf-btn.on{color:var(--accent,#6366f1);border-color:var(--accent,#6366f1)}',
      /* Theme tokens first: --card and --hover are not theme tokens, so the popover fell back to a
         white panel while its labels kept the theme's light --text in dark mode (unreadable). */
      '.kpi-cf-pop{position:fixed;z-index:9950;background:var(--bg2,var(--card,#fff));border:1px solid var(--border2,var(--border,#e5e7eb));border-radius:10px;box-shadow:0 14px 38px rgba(0,0,0,.35);padding:6px;min-width:170px;max-height:260px;overflow-y:auto}',
      '.kpi-cf-pop label{display:flex;align-items:center;gap:8px;padding:6px 8px;font-size:12.5px;color:var(--text,var(--text1,#111));cursor:pointer;border-radius:6px}',
      '.kpi-cf-pop label:hover{background:var(--bg3,var(--hover,#f3f4f6))}',
      '.kpi-cf-pop input{accent-color:var(--accent,#6366f1)}',
      /* Overall "Edit Filters" — Job Board–style right drawer */
      '.kpi-editfilters{display:inline-flex;align-items:center;gap:7px;background:var(--bg3,#f3f4f6);border:1px solid var(--border,#e5e7eb);border-radius:9px;padding:8px 14px;font-size:12.5px;font-weight:600;color:var(--text1,#111);cursor:pointer}',
      '.kpi-editfilters:hover{border-color:var(--accent,#6366f1);color:var(--accent,#6366f1)}',
      '.kpi-filter-summary{font-size:12px;color:var(--text3,#888);font-weight:500}',
      '.kpi-fd-overlay{position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:9960;display:flex;justify-content:flex-end;animation:kpi-fd-fade .15s ease;--card:var(--bg2,#fff);--text1:var(--text,#111);--hover:var(--bg3,#f3f4f6)}',
      '.kpi-fd{width:380px;max-width:94vw;height:100vh;background:var(--card,#fff);border-left:1px solid var(--border,#e5e7eb);box-shadow:-24px 0 70px rgba(0,0,0,.5);display:flex;flex-direction:column;animation:kpi-fd-slide .28s cubic-bezier(.2,.9,.3,1)}',
      '.kpi-fd-h{display:flex;align-items:center;justify-content:space-between;padding:18px 22px;border-bottom:1px solid var(--border,#e5e7eb)}',
      '.kpi-fd-h h3{margin:0;font-size:17px;font-weight:700;color:var(--text1,#111)}',
      '.kpi-fd-x{width:30px;height:30px;border:none;border-radius:50%;background:var(--bg3,#f3f4f6);color:var(--text3,#888);font-size:17px;cursor:pointer}',
      '.kpi-fd-body{flex:1;overflow-y:auto;padding:14px 22px 16px}',
      '.kpi-fd-sec{font-size:11px;font-weight:700;letter-spacing:.5px;text-transform:uppercase;color:var(--text3,#888);margin:16px 0 8px}',
      '.kpi-fd-pd{display:grid;gap:8px}',
      '.kpi-fd-pd label{display:flex;align-items:center;gap:10px;background:var(--bg2,#f8fafc);border:1px solid var(--border,#e5e7eb);border-radius:8px;padding:9px 12px;font-size:13px;color:var(--text1,#111);cursor:pointer}',
      '.kpi-fd-pd label:hover{border-color:var(--accent,#6366f1)}',
      '.kpi-fd-pd input{accent-color:var(--accent,#6366f1);width:15px;height:15px}',
      '.kpi-fd-fl{font-size:12px;font-weight:600;color:var(--text2,#666);margin:10px 0 5px}',
      '.kpi-fd-sel{width:100%;background:var(--bg2,#f8fafc);border:1px solid var(--border,#e5e7eb);border-radius:8px;color:var(--text1,#111);font:inherit;font-size:13px;padding:9px 11px}',
      '.kpi-fd-sel,.kpi-fd-btn:not(.primary){transition:border-color .15s ease,box-shadow .15s ease}',
      '@media(hover:hover){.kpi-fd-sel:hover,.kpi-fd-btn:not(.primary):hover{border-color:color-mix(in srgb,var(--accent) 55%,var(--border2,#c1c3c5)) !important;box-shadow:0 0 0 2px color-mix(in srgb,var(--accent) 30%,transparent),0 10px 26px color-mix(in srgb,var(--accent) 28%,transparent) !important}}',
      '.kpi-fd-f{display:flex;gap:10px;padding:16px 22px;border-top:1px solid var(--border,#e5e7eb)}',
      '.kpi-fd-btn{flex:1;text-align:center;border-radius:9px;padding:11px;font-size:13px;font-weight:700;cursor:pointer;border:1px solid var(--border,#e5e7eb);background:var(--bg2,#f8fafc);color:var(--text1,#111)}',
      '.kpi-fd-btn.primary{background:var(--accent,#6366f1);color:#fff;border-color:var(--accent,#6366f1)}',
      '.kpi-fd-btn.ghost{background:transparent;color:var(--text2,#666)}',
      '#kpi-fd-reset{background:var(--bg3,#1e293b);border-color:var(--danger,#f75f4f);color:var(--danger,#f75f4f)}',
      '#kpi-fd-reset:hover{background:var(--bg3,#1e293b);border-color:var(--danger,#f75f4f);color:var(--danger,#f75f4f)}',
      '@keyframes kpi-fd-fade{from{opacity:0}to{opacity:1}}',
      '@keyframes kpi-fd-slide{from{transform:translateX(100%)}to{transform:translateX(0)}}',
      /* header */
      '.kpi-head{display:flex;align-items:center;justify-content:space-between;padding:20px 24px 0;flex-shrink:0}',
      '.kpi-title{font-size:18px;font-weight:700;color:var(--text1,#111)}',
      '.kpi-sub{font-size:12px;color:var(--text3,#888);margin-top:2px}',
      '.kpi-x{background:none;border:none;font-size:24px;cursor:pointer;color:var(--text3,#888);line-height:1;padding:4px 8px;border-radius:6px;transition:.15s}',
      '.kpi-x:hover{background:var(--hover,#f3f4f6);color:var(--text1,#111)}',
      /* toolbar */
      '.kpi-toolbar{display:flex;align-items:center;gap:12px;padding:14px 24px 10px;flex-wrap:wrap;flex-shrink:0;border-bottom:1px solid var(--border,#e5e7eb)}',
      '.kpi-scope-btn{padding:6px 14px;border-radius:20px;border:1.5px solid var(--border,#e5e7eb);font-size:12px;cursor:pointer;background:transparent;color:var(--text2,#555);font-weight:600;transition:.15s}',
      '.kpi-scope-btn.active{background:var(--accent,#6366f1);color:#fff;border-color:var(--accent,#6366f1)}',
      '.kpi-filter-select{border:1.5px solid var(--border,#e5e7eb);border-radius:8px;padding:6px 12px;font-size:12px;background:var(--card,#fff);color:var(--text1,#111);cursor:pointer;outline:none;font-weight:500;transition:.15s}',
      '.kpi-filter-select:hover{border-color:var(--accent,#6366f1)}',
      '.kpi-filter-select:focus{border-color:var(--accent,#6366f1);box-shadow:0 0 0 3px rgba(99,102,241,0.15)}',
      '.kpi-refresh{margin-left:auto;font-size:11px;color:var(--text3,#888);font-weight:500;display:inline-flex;align-items:center;gap:6px}',
      /* loading spinner */
      '.kpi-spinner{display:inline-block;width:12px;height:12px;border:2px solid rgba(0,0,0,0.1);border-radius:50%;border-top-color:var(--accent,#6366f1);animation:kpi-spin 0.8s linear infinite;vertical-align:middle}',
      '@keyframes kpi-spin{to{transform:rotate(360deg)}}',
      /* tabs */
      '.kpi-tabs{display:flex;gap:6px;padding:10px 24px 0;background:var(--bg2,#f8fafc);border-bottom:1.5px solid var(--border,#e5e7eb);flex-shrink:0;overflow-x:auto}',
      '.kpi-tab{padding:8px 16px;border-radius:8px 8px 0 0;border:none;background:transparent;font-size:12.5px;cursor:pointer;color:var(--text2,#666);font-weight:600;border-bottom:2.5px solid transparent;white-space:nowrap;transition:.15s}',
      '.kpi-tab.active{color:var(--accent,#6366f1);border-bottom-color:var(--accent,#6366f1);background:var(--card,#fff);border:1px solid var(--border,#e5e7eb);border-bottom-color:transparent;margin-bottom:-1.5px}',
      /* body */
      '.kpi-body{flex:1;overflow-y:auto;padding:24px;background:var(--card,#fff);transition:opacity 0.25s ease}',
      /* cards grid */
      '.kpi-cards{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));column-gap:16px;row-gap:16px;margin-bottom:20px}',
      '.kpi-card{min-width:0;background:var(--bg2,#f8fafc);border:1.5px solid var(--border,#e5e7eb);border-radius:12px;padding:14px 16px;position:relative;overflow:hidden;transition:transform .2s, box-shadow .2s, border-color .2s;box-sizing:border-box}',
      '.kpi-card.kpi-card-link{cursor:pointer}',
      '.kpi-card.kpi-card-link:focus-visible{outline:2px solid var(--accent,#4f8ef7);outline-offset:2px}',
      '@keyframes kpi-focus{0%,60%{box-shadow:0 0 0 3px var(--accent,#4f8ef7)}100%{box-shadow:0 0 0 0 transparent}}',
      '.kpi-focus{animation:kpi-focus 2.4s ease-out 1;border-radius:10px}',
      '.kpi-card:hover{transform:none!important;border-color:var(--accent,#4f8ef7)!important;box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 30%, transparent), 0 10px 26px color-mix(in srgb, var(--accent) 28%, transparent) !important;}',
      '#hrms-kpi-overlay .kpi-card:hover{background:var(--bg,#f8fafc)!important}',
      '.kpi-card::before{content:"";position:absolute;top:0;left:0;right:0;height:4px}',
      '.kpi-card.c-green::before{background:linear-gradient(90deg,#10b981,#34d399)}',
      '.kpi-card.c-blue::before{background:linear-gradient(90deg,#6366f1,#818cf8)}',
      '.kpi-card.c-amber::before{background:linear-gradient(90deg,#f59e0b,#fbbf24)}',
      '.kpi-card.c-red::before{background:linear-gradient(90deg,#ef4444,#f87171)}',
      '.kpi-card.c-purple::before{background:linear-gradient(90deg,#a855f7,#c084fc)}',
      '.kpi-card.c-cyan::before{background:linear-gradient(90deg,#06b6d4,#22d3ee)}',
      '.kpi-card.c-indigo::before{background:linear-gradient(90deg,#4f46e5,#6366f1)}',
      '.kpi-card.c-pink::before{background:linear-gradient(90deg,#ec4899,#f472b6)}',
      /* Recruitment pipeline board: highlight the entire stage column and
         candidate card on hover, not only the card border. */
      '.kanban-col{border:1px solid transparent;transition:border-color .15s ease;}',
      '.kanban-col:hover{transform:none!important;border-color:var(--accent,#4f8ef7)!important;box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 30%, transparent), 0 10px 26px color-mix(in srgb, var(--accent) 28%, transparent) !important;}',
      '.kanban-card{transition:border-color .15s ease;}',
      '.kanban-card:hover{transform:none!important;border-color:var(--accent,#4f8ef7)!important;box-shadow:none!important;background:var(--bg2,#141b26)!important;}',
      'body:has(.sidebar a.nav-item.active[href^="/recruit"]) #root .kanban-card:hover{transform:none!important;border-color:var(--accent,#4f8ef7)!important;box-shadow:none!important;background:var(--bg2,#141b26)!important}',
      '.kpi-card-val{font-size:26px;font-weight:700;color:var(--text1,#111);line-height:1.1;margin-top:6px;font-family:var(--font-d, "DM Sans", sans-serif)}',
      '.kpi-card-lbl{font-size:11px;font-weight:700;color:var(--text3,#888);text-transform:uppercase;letter-spacing:.5px}',
      '.kpi-card-sub{font-size:11px;color:var(--text3,#888);margin-top:4px}',
      /* section */
      '.kpi-section{margin-bottom:24px}',
      '.kpi-section-title{font-size:14px;font-weight:700;color:var(--text1,#111);margin-bottom:16px;display:flex;align-items:center;gap:10px}',
      '.kpi-section-title::after{content:"";flex:1;height:1px;background:var(--border,#e5e7eb)}',
      /* table */
      '.kpi-tbl{width:100%;border-collapse:collapse;font-size:12.5px}',
      '.kpi-tbl th{text-align:left;padding:10px 12px;font-weight:700;color:var(--text3,#888);font-size:11px;text-transform:uppercase;border-bottom:1.5px solid var(--border,#e5e7eb)}',
      '.kpi-tbl td{padding:10px 12px;border-bottom:1px solid var(--border,#e5e7eb);color:var(--text1,#111)}',
      '.kpi-tbl tr:last-child td{border-bottom:none}',
      '.kpi-tbl tr:hover td{background:var(--hover,#f8fafc)}',
      '.kpi-hint{font-size:11.5px;color:var(--text2,#64748b);margin:-6px 0 12px}',
      '.kpi-person-row{cursor:pointer}',
      '.kpi-person-sub{font-size:11px;color:var(--text2,#64748b);margin-top:2px}',
      '.kpi-unattributed{font-style:italic;opacity:.75}',
      '.kpi-team-bar{display:flex;align-items:center;gap:12px;margin:0 0 12px}',
      '.kpi-search{flex:0 1 320px;padding:7px 11px;border-radius:8px;font-size:12.5px;',
      'font-family:inherit;border:1.5px solid var(--border,#e5e7eb);',
      'background:var(--bg3,#fff);color:var(--text1,#111)}',
      '.kpi-search::placeholder{color:var(--text3,#94a3b8)}',
      '.kpi-search:focus{outline:none;border-color:var(--accent,#6366f1)}',
      '.kpi-toggle{display:inline-flex;align-items:center;gap:6px;font-size:12px;',
      'color:var(--text2,#64748b);cursor:pointer;white-space:nowrap}',
      '.kpi-dl{display:inline-flex;align-items:center;gap:6px;padding:7px 13px;border-radius:8px;',
      'border:1.5px solid var(--border,#e5e7eb);background:var(--bg3,#fff);color:var(--text1,#111);',
      'font-size:12.5px;font-weight:600;font-family:inherit;cursor:pointer;white-space:nowrap;transition:.15s}',
      '.kpi-dl:hover{border-color:var(--accent,#6366f1);color:var(--accent,#6366f1)}',
      '.kpi-apply-btn{background:var(--accent,#6366f1)!important;color:#fff!important;border-color:var(--accent,#6366f1)!important;font-weight:700}',
      '.kpi-apply-btn:hover{opacity:0.9;transform:translateY(-1px);color:#fff!important}',
      '.kpi-date-presets{display:inline-flex;align-items:center;gap:4px;background:var(--bg3,#f3f4f6);padding:3px;border-radius:8px;border:1px solid var(--border,#e5e7eb)}',
      '.kpi-date-btn{background:transparent;border:none;padding:4px 9px;border-radius:6px;font-size:11.5px;font-weight:600;color:var(--text2,#64748b);cursor:pointer;transition:.15s}',
      '.kpi-date-btn:hover{color:var(--text1,#111)}',
      '.kpi-date-btn.active{background:var(--accent,#6366f1);color:#fff}',
      '.kpi-chart-controls{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '.kpi-chart-btn{display:inline-flex;align-items:center;gap:5px;background:var(--bg3,#f3f4f6);border:1px solid var(--border,#e5e7eb);border-radius:8px;padding:5px 11px;font-size:11.5px;font-weight:600;color:var(--text2,#64748b);cursor:pointer;transition:.15s}',
      '.kpi-chart-btn:hover{border-color:var(--accent,#6366f1);color:var(--text1,#111)}',
      '.kpi-chart-btn.active{background:var(--accent,#6366f1);color:#fff;border-color:var(--accent,#6366f1)}',
      '.kpi-dl-lbl{font-size:12px;color:var(--text2,#64748b);white-space:nowrap}',
      '.kpi-date{padding:6px 10px;border-radius:8px;font-size:12.5px;font-family:inherit;',
      'border:1.5px solid var(--border,#e5e7eb);background:var(--bg3,#fff);color:var(--text1,#111)}',
      '.kpi-date:focus{outline:none;border-color:var(--accent,#6366f1)}',
      '.kpi-period{font-size:11.5px;font-weight:600;color:var(--text2,#64748b);',
      'border:1px solid var(--border,#e5e7eb);border-radius:999px;padding:2px 10px;margin-left:8px}',
      /* loading */
      '.kpi-loading{display:flex;align-items:center;justify-content:center;height:240px;color:var(--text3,#888);font-size:14px;font-weight:500}',
      /* empty */
      '.kpi-empty{text-align:center;color:var(--text3,#888);font-size:14px;padding:48px 0}',
      '.kpi-funnel{display:flex;flex-direction:column;gap:14px}',
      '.kpi-fnote{font-size:12px;color:var(--text3,#888)}',
      '.kpi-fsec{border:1px solid var(--border,#e5e7eb);border-radius:10px;padding:12px 14px;background:var(--card,#fff)}',
      '.kpi-fsec-h{font-weight:700;font-size:13px;margin-bottom:10px;display:flex;align-items:center;gap:10px;flex-wrap:wrap}',
      '.kpi-fhint{font-weight:400;font-size:11px;color:var(--text3,#888)}',
      '.kpi-frows{display:flex;flex-direction:column;gap:8px}',
      '.kpi-frow{display:grid;grid-template-columns:170px 1fr 70px 110px;align-items:center;gap:10px;font-size:12.5px}',
      '.kpi-fmuted{opacity:.7}',
      '.kpi-flabel{color:var(--text2,#555)}',
      '.kpi-fval{font-weight:700;text-align:right}',
      '.kpi-fsub{font-size:11px;color:var(--text3,#888)}',
      '.kpi-fbar{height:8px;border-radius:4px;background:var(--border,#e5e7eb);overflow:hidden}',
      '.kpi-fbar-fill{height:100%;background:var(--accent,#6366f1);border-radius:4px}',
      '.kpi-fbar-conv,.kpi-fbar-hire{background:#10b981}',
      '.kpi-fbar-sm{width:120px;display:inline-block;vertical-align:middle}',
      '.kpi-fbadge{font-size:11px;font-weight:700;padding:2px 8px;border-radius:999px;background:var(--border,#e5e7eb);color:var(--text2,#555)}',
      '.kpi-fbadge-warn{background:#fee2e2;color:#b91c1c}',
      '.kpi-fchips{display:flex;gap:6px;margin-bottom:8px}',
      '.kpi-fchip{font-size:11px;padding:3px 9px;border-radius:6px;border:1px solid var(--border,#e5e7eb);background:transparent;cursor:pointer;color:var(--text2,#555)}',
      '.kpi-fchip.active{border-color:var(--accent,#6366f1);color:var(--accent,#6366f1);font-weight:700}',
      '.kpi-ftable{width:100%;border-collapse:collapse;font-size:12.5px}',
      '.kpi-ftable th,.kpi-ftable td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--border,#e5e7eb)}',
      '.kpi-ftable th{font-size:11px;color:var(--text3,#888);font-weight:600}',
      '.kpi-fnum{text-align:right;font-variant-numeric:tabular-nums}',
      /* layout and grid wrappers */
      '.kpi-two{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}',
      '@media(max-width:1100px){.kpi-cards{grid-template-columns:repeat(3,minmax(0,1fr))}}',
      '@media(max-width:768px){.kpi-two{grid-template-columns:minmax(0,1fr)}.kpi-cards{grid-template-columns:repeat(2,minmax(0,1fr))}}',
      '@media(max-width:480px){.kpi-cards{grid-template-columns:minmax(0,1fr)}}',
      '.chart-wrapper{background:var(--bg2,#f8fafc);border:1px solid var(--border,#e5e7eb);border-radius:12px;padding:16px;box-sizing:border-box}',
      /* hover state for the chart wrapper */
      '.chart-wrapper:hover{border-color:var(--accent,#6366f1);box-shadow:0 0 0 2px color-mix(in srgb, var(--accent) 30%, transparent), 0 10px 26px color-mix(in srgb, var(--accent) 28%, transparent)}',
      /* trigger button */
      /* --card and --text1 are names this app's palette never defined, so the pill
         always fell through to the #fff/#111 fallbacks and rendered light on the
         dark pages it mounts on. Use the tokens that do exist. */
      '#hrms-kpi-btn{display:inline-flex;align-items:center;gap:6px;padding:8px 16px;border-radius:8px;border:1px solid var(--border2,#e5e7eb);background:var(--bg3,#fff);color:var(--text,#111);font-size:13px;font-weight:600;cursor:pointer;transition:.15s;white-space:nowrap}',
      '#hrms-kpi-btn:hover{background:var(--accent,#6366f1);color:#fff;border-color:var(--accent,#6366f1)}',
    ].join('\n');
    document.head.appendChild(s);
  }

  /* ── open / close ─────────────────────────────────────────────────────── */
  /* The open dashboard's view (tab + filters) is kept for this browser tab, so a page
     refresh brings back exactly what was on screen. A fresh open instead starts on
     Org View (My View when the person has no org access) and the Overview tab. */
  var VIEW_KEY = 'hrms_recruit_kpi_view';
  var VIEW_FIELDS = ['tab', 'scope', 'range', 'from', 'to', 'role', 'dept', 'interviewer', 'interview_type', 'status', 'outcome', 'source', 'verdict', 'job_type'];
  function saveView() {
    try {
      var v = { path: window.location.pathname + window.location.hash };
      VIEW_FIELDS.forEach(function (k) { v[k] = state[k] || ''; });
      sessionStorage.setItem(VIEW_KEY, JSON.stringify(v));
    } catch (_) {}
  }
  function restoreView() {
    try {
      var v = JSON.parse(sessionStorage.getItem(VIEW_KEY) || 'null');
      if (!v || v.path !== window.location.pathname + window.location.hash) return false;
      VIEW_FIELDS.forEach(function (k) { if (typeof v[k] === 'string') state[k] = v[k]; });
      return true;
    } catch (_) { return false; }
  }

  function open(restoring) {
    if (document.getElementById(OVERLAY_ID)) return;
    // Fresh open: Overview tab on Org View. `state` outlives the overlay, so without this
    // the tab or scope chosen last time came back.
    if (restoring !== true) {
      state.tab = 'overview';
      state.scope = canOrg() ? 'all' : 'me';
      if (state.scope === 'me') { state.interviewer = ''; state.dept = ''; }
    }
    state.lastRenderedTab = null;
    state.openPath = window.location.pathname + window.location.hash;
    var currentHistoryState = history.state;
    if (currentHistoryState && typeof currentHistoryState[HISTORY_KEY] === 'string') {
      state.historyToken = currentHistoryState[HISTORY_KEY];
    } else {
      state.historyToken = String(Date.now()) + '-' + Math.random().toString(36).slice(2);
      var overlayHistoryState = currentHistoryState && typeof currentHistoryState === 'object'
        ? Object.assign({}, currentHistoryState)
        : {};
      overlayHistoryState[HISTORY_KEY] = state.historyToken;
      history.pushState(overlayHistoryState, '', location.href);
    }
    try {
      sessionStorage.setItem(OPEN_KEY, state.openPath);
    } catch (error) {
      console.warn('[Recruit KPI] Could not save dashboard state for refresh:', error);
    }

    injectStyle();
    var o = document.createElement('div');
    o.id = OVERLAY_ID;
    o.addEventListener('click', function (e) { if (e.target === o) dismiss(); });
    document.body.appendChild(o);
    document.addEventListener('keydown', onKey);
    window.addEventListener('popstate', onPopState);
    buildShell();
    
    loadChartJs(function () {
      loadAndRender();
    });

    state.timer = setInterval(function () {
      if (document.getElementById(OVERLAY_ID)) loadAndRender();
      else clearInterval(state.timer);
    }, REFRESH_MS);
  }

  function close() {
    var currentHistoryState = history.state;
    if (state.historyToken && currentHistoryState &&
        currentHistoryState[HISTORY_KEY] === state.historyToken) {
      var cleanedHistoryState = Object.assign({}, currentHistoryState);
      delete cleanedHistoryState[HISTORY_KEY];
      history.replaceState(cleanedHistoryState, '', location.href);
    }

    clearInterval(state.timer);
    try {
      sessionStorage.removeItem(OPEN_KEY);
      sessionStorage.removeItem(VIEW_KEY);
    } catch (error) {
      console.warn('[Recruit KPI] Could not clear saved dashboard state:', error);
    }
    closeKpiFilters();
    closeChartFilter();
    if (state.charts && state.charts.length) {
      state.charts.forEach(function (c) {
        try { c.destroy(); } catch (_) {}
      });
      state.charts = [];
    }
    var o = document.getElementById(OVERLAY_ID);
    if (o) o.parentNode.removeChild(o);
    document.removeEventListener('keydown', onKey);
    window.removeEventListener('popstate', onPopState);
    state.historyToken = null;
    state.openPath = null;
    state.data = null;
    state.cfSel = {};                 // chart Filter choices start over next time it is opened
    state.lastRenderedTab = null;
  }

  function dismiss() {
    var currentHistoryState = history.state;
    if (state.historyToken && currentHistoryState &&
        currentHistoryState[HISTORY_KEY] === state.historyToken) {
      history.back();
      return;
    }
    close();
  }

  function onPopState() {
    if (!document.getElementById(OVERLAY_ID)) return;
    state.historyToken = null;
    close();
  }

  function onKey(e) { if (e.key === 'Escape') dismiss(); }

  /* ── tabs definition ──────────────────────────────────────────────────── */
  function tabs() {
    var t = [
      ['overview',  '📊 Overview'],
      ['pipeline',  '🔄 Pipeline'],
      ['funnel',    '🧭 Funnel & Sources'],
      ['resumes',   '📄 Resume Scoring'],
      ['recordings','🎥 Recordings'],
      ['trends',    '📈 Trends'],
    ];
    if (canOrg() && state.scope === 'all') {
      t.push(['jobs',    '💼 Jobs']);
      t.push(['team',    '👥 Team Performance']);
    }
    return t;
  }

  /* ── overall "Edit Filters" drawer (matches the Job Board's) ──────────── */
  var RANGE_LABELS = { all: 'All Time', day: 'Today', week: 'This Week',
                       month: 'This Month', quarter: 'Last 90 Days', custom: 'Custom' };
  var RANGE_OPTS = [['all', 'All Time'], ['day', 'Today'], ['week', 'This Week'],
                    ['month', 'This Month'], ['quarter', 'Last 90 Days'], ['custom', 'Custom range…']];

  /* What the loaded report actually covers. The server decides this — it
     parses the dates and corrects a back-to-front pair — so the label is
     read back rather than recomputed here, or an export could be stamped
     with a period the figures do not come from. */
  function periodLabel() {
    var p = state.data && state.data.period;
    if (p && p.label) return p.label;
    return RANGE_LABELS[state.range] || 'All Time';
  }
  var FILTER_KEYS = ['scope', 'range', 'from', 'to', 'role', 'dept', 'interviewer', 'interview_type', 'status', 'outcome', 'source', 'verdict', 'job_type'];
  function filterSummary() {
    var parts = [];
    if (canOrg()) parts.push(state.scope === 'all' ? 'Org View' : 'My View');
    parts.push(periodLabel());
    // Naming the person beats "1 filter": scoped-to-one-recruiter numbers read
    // as org-wide totals otherwise.
    var viewing = state.interviewer && state.data && state.data.viewing;
    if (viewing) parts.push(viewing.name || state.interviewer);
    var skip = viewing ? ['role', 'dept', 'interview_type', 'status', 'outcome', 'source', 'verdict', 'job_type']
                       : ['role', 'dept', 'interviewer', 'interview_type', 'status', 'outcome', 'source', 'verdict', 'job_type'];
    // `from`/`to` are the period, already spelled out above — counting them as
    // filters would read "Custom · 2 filters" for one choice.
    var extra = skip.filter(function (k) { return state[k]; }).length;
    if (extra) parts.push(extra + ' filter' + (extra > 1 ? 's' : ''));
    return parts.join('  ·  ');
  }
  function activeFilterDefs() {
    var f = (state.data && state.data.filters) || {};
    var defs = [];
    if (state.tab !== 'jobs') defs.push({ key: 'role', label: 'Role', all: 'All Roles', opts: f.roles || [] });
    if (canOrg() && state.scope === 'all') {
      defs.push({ key: 'dept', label: 'Department', all: 'All Departments', opts: f.departments || [] });
      if (state.tab !== 'jobs') defs.push({ key: 'interviewer', label: 'Recruiter', all: 'All Recruiters', opts: f.interviewers || [] });
    }
    if (state.tab === 'pipeline') {
      defs.push({ key: 'interview_type', label: 'Interview Type', all: 'All Interview Types', opts: f.interview_types || [] });
      defs.push({ key: 'status', label: 'Status', all: 'All Statuses', opts: f.statuses || [] });
      defs.push({ key: 'outcome', label: 'Outcome', all: 'All Outcomes', opts: f.outcomes || [] });
    } else if (state.tab === 'resumes') defs.push({ key: 'source', label: 'Source', all: 'All Sources', opts: f.sources || [] });
    else if (state.tab === 'recordings') defs.push({ key: 'verdict', label: 'Verdict', all: 'All Verdicts', opts: f.verdicts || [] });
    else if (state.tab === 'jobs') defs.push({ key: 'job_type', label: 'Job Type', all: 'All Job Types', opts: f.job_types || [] });
    return defs;
  }
  function closeKpiFilters() { var o = document.getElementById('kpi-fd-overlay'); if (o) o.remove(); }
  function openKpiFilters() {
    closeKpiFilters();
    var work = {}; FILTER_KEYS.forEach(function (k) { work[k] = state[k] || ''; });
    var ranges = RANGE_OPTS;
    var scopeSec = canOrg()
      ? '<div class="kpi-fd-sec" style="margin-top:0">View</div><div class="kpi-fd-pd">' +
          '<label><input type="radio" name="kpi-fd-scope" value="me"' + (work.scope === 'me' ? ' checked' : '') + '>My View</label>' +
          '<label><input type="radio" name="kpi-fd-scope" value="all"' + (work.scope === 'all' ? ' checked' : '') + '>Org View</label></div>'
      : '';
    var rangeSec = '<div class="kpi-fd-sec"' + (canOrg() ? '' : ' style="margin-top:0"') + '>Time Range</div><div class="kpi-fd-pd">' +
      ranges.map(function (r) { return '<label><input type="radio" name="kpi-fd-range" value="' + r[0] + '"' + (work.range === r[0] ? ' checked' : '') + '>' + r[1] + '</label>'; }).join('') +
      '<div id="kpi-fd-dates" style="display:' + (work.range === 'custom' ? 'flex' : 'none') + ';gap:8px;margin-top:8px">' +
        '<label style="flex:1">From<input type="date" class="kpi-fd-date" data-fk="from" value="' + esc(work.from || '') + '"></label>' +
        '<label style="flex:1">To<input type="date" class="kpi-fd-date" data-fk="to" value="' + esc(work.to || '') + '"></label>' +
      '</div></div>';
    var defs = activeFilterDefs();
    var filtSec = defs.length ? ('<div class="kpi-fd-sec">Filters</div>' + defs.map(function (d) {
      return '<div class="kpi-fd-fl">' + d.label + '</div><select class="kpi-fd-sel" data-fk="' + d.key + '"><option value="">' + d.all + '</option>' +
        d.opts.map(function (o) {
          var v = optVal(o);
          return '<option value="' + esc(v) + '"' + (work[d.key] === v ? ' selected' : '') + '>' + esc(optLabel(o)) + '</option>';
        }).join('') + '</select>';
    }).join('')) : '';
    var ov = document.createElement('div'); ov.id = 'kpi-fd-overlay'; ov.className = 'kpi-fd-overlay';
    var dr = document.createElement('div'); dr.className = 'kpi-fd';
    dr.innerHTML =
      '<div class="kpi-fd-h"><h3>Edit Filters</h3><button class="kpi-fd-x" id="kpi-fd-x">&times;</button></div>' +
      '<div class="kpi-fd-body">' + scopeSec + rangeSec + filtSec + '</div>' +
      '<div class="kpi-fd-f"><button class="kpi-fd-btn" id="kpi-fd-reset">Reset</button><button class="kpi-fd-btn ghost" id="kpi-fd-cancel">Cancel</button><button class="kpi-fd-btn primary" id="kpi-fd-apply">Apply Filter</button></div>';
    ov.appendChild(dr); document.body.appendChild(ov);
    dr.querySelector('#kpi-fd-reset').addEventListener('click', function () {
      FILTER_KEYS.forEach(function (key) { work[key] = ''; });
      work.scope = 'me';
      work.range = 'all';
      dr.querySelectorAll('input[name="kpi-fd-scope"]').forEach(function (radio) {
        radio.checked = radio.value === work.scope;
      });
      dr.querySelectorAll('input[name="kpi-fd-range"]').forEach(function (radio) {
        radio.checked = radio.value === work.range;
      });
      dr.querySelectorAll('.kpi-fd-date').forEach(function (input) { input.value = ''; });
      dr.querySelectorAll('select[data-fk]').forEach(function (select) { select.value = ''; });
      var dates = dr.querySelector('#kpi-fd-dates');
      if (dates) dates.style.display = 'none';
    });
    dr.querySelectorAll('input[name="kpi-fd-scope"]').forEach(function (r) { r.addEventListener('change', function () { work.scope = r.value; }); });
    dr.querySelectorAll('input[name="kpi-fd-range"]').forEach(function (r) {
      r.addEventListener('change', function () {
        work.range = r.value;
        var box = dr.querySelector('#kpi-fd-dates');
        if (box) box.style.display = (r.value === 'custom') ? 'flex' : 'none';
      });
    });
    dr.querySelectorAll('.kpi-fd-date').forEach(function (i) {
      i.addEventListener('change', function () { work[i.getAttribute('data-fk')] = i.value; });
    });
    dr.querySelectorAll('select[data-fk]').forEach(function (s) { s.addEventListener('change', function () { work[s.getAttribute('data-fk')] = s.value; }); });
    ov.addEventListener('click', function (e) { if (e.target === ov) closeKpiFilters(); });
    dr.querySelector('#kpi-fd-x').addEventListener('click', closeKpiFilters);
    dr.querySelector('#kpi-fd-cancel').addEventListener('click', closeKpiFilters);
    dr.querySelector('#kpi-fd-apply').addEventListener('click', function () {
      FILTER_KEYS.forEach(function (k) { state[k] = work[k]; });
      if (state.scope === 'me') { state.interviewer = ''; state.dept = ''; }
      if (state.scope === 'me' && (state.tab === 'jobs' || state.tab === 'team')) state.tab = 'overview';
      closeKpiFilters(); buildShell(); loadAndRender();
    });
  }

  /* ── shell ────────────────────────────────────────────────────────────── */
  function updateToolbarUI() {
    updateTabs();
    var sum = document.getElementById("kpi-filter-summary");
    if (sum) sum.textContent = filterSummary();
  }

  function buildShell() {
    var o = document.getElementById(OVERLAY_ID);
    if (!o) return;
    if (document.getElementById('kpi-modal-root')) {
      updateToolbarUI();
      return;
    }
    var ICON_SLIDERS = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" style="vertical-align:-3px"><line x1="4" y1="7" x2="20" y2="7"/><circle cx="9" cy="7" r="2.4" fill="var(--card,#fff)"/><line x1="4" y1="17" x2="20" y2="17"/><circle cx="15" cy="17" r="2.4" fill="var(--card,#fff)"/></svg>';
    o.innerHTML =
      '<div class="kpi-modal" id="kpi-modal-root">' +
        '<div class="kpi-head">' +
          '<div>' +
            '<div class="kpi-title">📊 Recruitment KPI Dashboard</div>' +
            '<div class="kpi-sub">Analytics across interviews, resumes & recordings</div>' +
          '</div>' +
          '<button class="kpi-x" data-kact="close">&times;</button>' +
        '</div>' +
        '<div class="kpi-toolbar">' +
          '<button class="kpi-editfilters" data-kact="editfilters">' + ICON_SLIDERS + ' Edit Filters</button>' +
          '<span class="kpi-filter-summary" id="kpi-filter-summary">' + esc(filterSummary()) + '</span>' +
          '<span class="kpi-refresh" id="kpi-refresh-lbl"></span>' +
        '</div>' +
        '<div class="kpi-tabs" id="kpi-tabs-bar">' +
          tabs().map(function (t) {
            return '<button class="kpi-tab' + (state.tab === t[0] ? ' active' : '') + '" data-kact="tab" data-tab="' + t[0] + '">' + t[1] + '</button>';
          }).join('') +
        '</div>' +
        '<div class="kpi-body" id="kpi-body"></div>' +
      '</div>';
    wire();
  }

  function switchTab(name) {
    state.tab = name;
    state.teamQuery = '';

    // Reset tab-specific filters to keep switching clean
    state.interview_type = '';
    state.status = '';
    state.outcome = '';
    state.source = '';
    state.verdict = '';
    state.job_type = '';

    updateToolbarUI();
    loadAndRender();
  }

  /* A KPI card was activated: go to the tab / page its data-kgo names. */
  function openCardLink(go) {
    if (!go) return;
    if (go.indexOf('tab:') === 0) {
      state.teamSort = '';
      switchTab(go.slice(4));
      var b = document.getElementById('kpi-body'); if (b) b.scrollTop = 0;
      return;
    }
    if (go.indexOf('team:') === 0) {
      // Per-person report, optionally sorted by Selected / Scheduled (high to low).
      switchTab('team');
      state.teamSort = go.slice(5);
      state.pendingScroll = 'team';
      if (state.data) renderBody();
      return;
    }
    // Another page: drop the overlay (without a history.back() race), then go.
    close();
    if (typeof window.__hrmsGo === 'function') window.__hrmsGo(go);
  }

  function wire() {
    var o = document.getElementById(OVERLAY_ID);
    if (!o) return;
    o.onkeydown = function (e) {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      var el = e.target && e.target.closest ? e.target.closest('[data-kact="card"]') : null;
      if (!el || e.target !== el) return;
      e.preventDefault();
      openCardLink(el.getAttribute('data-kgo') || '');
    };

    o.onclick = function (e) {
      var el = e.target.closest('[data-kact]');
      if (!el) return;
      var act = el.getAttribute('data-kact');
      if (act === 'close') { dismiss(); return; }
      if (act === 'editfilters') { openKpiFilters(); return; }
      if (act === 'tab') {
        state.teamSort = '';
        switchTab(el.getAttribute('data-tab'));
        return;
      }
      if (act === 'card') { openCardLink(el.getAttribute('data-kgo') || ''); return; }
      if (act === 'funnel-sla') {
        funnelSla = parseInt(el.getAttribute('data-days'), 10) || 5;
        loadFunnel();
        return;
      }
      if (act === 'team-download') { downloadTeamCsv(); return; }
      if (act === 'team-clear-dates') {
        state.from = ''; state.to = ''; state.range = 'all';
        updateToolbarUI();
        loadAndRender();
        return;
      }
      if (act === 'team-apply-dates') {
        var fromEl = o.querySelector('input[data-kact="team-from"]');
        var toEl = o.querySelector('input[data-kact="team-to"]');
        if (fromEl) state.from = fromEl.value;
        if (toEl) state.to = toEl.value;
        state.range = (state.from || state.to) ? 'custom' : 'all';
        updateToolbarUI();
        loadAndRender();
        return;
      }
      if (act === 'team-preset') {
        var p = el.getAttribute('data-preset');
        state.range = p;
        state.from = '';
        state.to = '';
        updateToolbarUI();
        loadAndRender();
        return;
      }
      if (act === 'team-metric-tab') {
        state.teamMetric = el.getAttribute('data-metric');
        var btns = o.querySelectorAll('[data-kact="team-metric-tab"]');
        for (var b = 0; b < btns.length; b++) {
          btns[b].classList.toggle('active', btns[b].getAttribute('data-metric') === state.teamMetric);
        }
        if (state.data) initTeamCharts(state.data);
        return;
      }
      if (act === 'team-chart-mode') {
        state.teamChartMode = (state.teamChartMode === 'horizontal' ? 'bar' : 'horizontal');
        el.textContent = state.teamChartMode === 'horizontal' ? '↕️ Vertical Bars' : '↔️ Horizontal Bars';
        if (state.data) initTeamCharts(state.data);
        return;
      }
      if (act === 'drill-recruiter') {
        // Same path the Recruiter filter takes, so the drill-down and the
        // dropdown can never show different numbers for the same person.
        state.interviewer = el.getAttribute('data-val') || '';
        state.tab = 'overview';
        updateToolbarUI();
        loadAndRender();
        return;
      }
      if (act === 'scope') {
        state.scope = el.getAttribute('data-val');
        if (state.scope === 'me') {
          state.interviewer = '';
          state.dept = '';
        }
        if (state.scope === 'me' && (state.tab === 'jobs' || state.tab === 'team')) state.tab = 'overview';
        updateToolbarUI();
        loadAndRender();
        return;
      }
    };

    o.oninput = function (e) {
      if (e.target.getAttribute('data-kact') !== 'team-search') return;
      state.teamQuery = e.target.value;
      if (!state.data) return;
      var rows = teamRows(state.data);
      var results = document.getElementById('kpi-team-results');
      if (results) results.innerHTML = renderTeamResults(rows, state.teamQuery);
      var count = document.getElementById('kpi-team-count');
      var query = state.teamQuery.trim();
      if (count) {
        count.textContent = query ? 'Showing ' + rows.length + ' of ' +
          ((state.data.recruiterStats || []).length) : '';
        count.style.display = query ? '' : 'none';
      }

      if (state.teamSearchTimer) clearTimeout(state.teamSearchTimer);
      state.teamSearchTimer = setTimeout(function () {
        state.teamSearchTimer = null;
        if (state.tab !== 'team' || !state.data) return;
        var canvas = document.getElementById('chart-team-activity');
        var wrapper = canvas && canvas.closest('.chart-wrapper');
        var filterButton = wrapper && wrapper.querySelector('.kpi-cf-btn');
        if (filterButton) filterButton.remove();
        initTeamCharts(state.data);
        addChartFilters();
      }, 400);
    };

    o.onchange = function (e) {
      var act = e.target.getAttribute('data-kact');
      if (!act) return;
      if (act === 'range') {
        state.range = e.target.value;
      } else if (act === 'filter-role') {
        state.role = e.target.value;
      } else if (act === 'filter-dept') {
        state.dept = e.target.value;
      } else if (act === 'team-from' || act === 'team-to') {
        state[act === 'team-from' ? 'from' : 'to'] = e.target.value;
        state.range = (state.from || state.to) ? 'custom' : 'all';
        updateToolbarUI();
        loadAndRender();
        return;
      } else if (act === 'team-attr') {
        state.teamAttr = e.target.value;
        if (state.data) { setBody(renderTeam(state.data)); initTeamCharts(state.data); addChartFilters(); }
        return;
      } else if (act === 'team-active') {
        // A local view switch over rows already loaded, like the search box.
        state.teamActiveOnly = !!e.target.checked;
        if (state.data) { setBody(renderTeam(state.data)); initTeamCharts(state.data); addChartFilters(); }
        return;
      } else if (act === 'filter-interviewer') {
        state.interviewer = e.target.value;
      } else if (act === 'filter-type') {
        state.interview_type = e.target.value;
      } else if (act === 'filter-status') {
        state.status = e.target.value;
      } else if (act === 'filter-outcome') {
        state.outcome = e.target.value;
      } else if (act === 'filter-source') {
        state.source = e.target.value;
      } else if (act === 'filter-verdict') {
        state.verdict = e.target.value;
      } else if (act === 'filter-jobtype') {
        state.job_type = e.target.value;
      }
      loadAndRender();
    };
  }

  function updateTabs() {
    var bar = document.getElementById('kpi-tabs-bar');
    if (!bar) return;
    bar.innerHTML = tabs().map(function (t) {
      return '<button class="kpi-tab' + (state.tab === t[0] ? ' active' : '') + '" data-kact="tab" data-tab="' + t[0] + '">' + t[1] + '</button>';
    }).join('');
  }

  function setBody(html) {
    if (state.charts && state.charts.length) {
      state.charts.forEach(function (c) {
        try { c.destroy(); } catch (_) {}
      });
      state.charts = [];
    }
    var b = document.getElementById('kpi-body');
    if (b) b.innerHTML = html;
  }

  function populateFilters() {
    var container = document.getElementById('kpi-dynamic-filters');
    if (!container || !state.data || !state.data.filters) return;
    
    var filters = state.data.filters;
    var html = '';
    
    // 1. Role filter (Show on all tabs except Jobs)
    if (state.tab !== 'jobs') {
      html += '<select class="kpi-filter-select" data-kact="filter-role" id="kpi-role-sel">';
      html += '<option value="">All Roles</option>';
      (filters.roles || []).forEach(function (role) {
        html += '<option value="' + esc(role) + '"' + (state.role === role ? ' selected' : '') + '>' + esc(role) + '</option>';
      });
      html += '</select>';
    }

    // 2. Department & Recruiter filters
    if (canOrg() && state.scope === 'all') {
      html += '<select class="kpi-filter-select" data-kact="filter-dept" id="kpi-dept-sel">';
      html += '<option value="">All Departments</option>';
      (filters.departments || []).forEach(function (dept) {
        html += '<option value="' + esc(dept) + '"' + (state.dept === dept ? ' selected' : '') + '>' + esc(dept) + '</option>';
      });
      html += '</select>';
      
      if (state.tab !== 'jobs') {
        html += '<select class="kpi-filter-select" data-kact="filter-interviewer" id="kpi-interviewer-sel">';
        html += '<option value="">All Recruiters</option>';
        (filters.interviewers || []).forEach(function (intv) {
          var v = optVal(intv);
          html += '<option value="' + esc(v) + '"' + (state.interviewer === v ? ' selected' : '') + '>' + esc(optLabel(intv)) + '</option>';
        });
        html += '</select>';
      }
    }

    // 3. Tab-Specific Filters
    if (state.tab === 'pipeline') {
      html += '<select class="kpi-filter-select" data-kact="filter-type" id="kpi-type-sel">';
      html += '<option value="">All Interview Types</option>';
      (filters.interview_types || []).forEach(function (t) {
        html += '<option value="' + esc(t) + '"' + (state.interview_type === t ? ' selected' : '') + '>' + esc(t) + '</option>';
      });
      html += '</select>';

      html += '<select class="kpi-filter-select" data-kact="filter-status" id="kpi-status-sel">';
      html += '<option value="">All Statuses</option>';
      (filters.statuses || []).forEach(function (s) {
        html += '<option value="' + esc(s) + '"' + (state.status === s ? ' selected' : '') + '>' + esc(s) + '</option>';
      });
      html += '</select>';

      html += '<select class="kpi-filter-select" data-kact="filter-outcome" id="kpi-outcome-sel">';
      html += '<option value="">All Outcomes</option>';
      (filters.outcomes || []).forEach(function (o) {
        html += '<option value="' + esc(o) + '"' + (state.outcome === o ? ' selected' : '') + '>' + esc(o) + '</option>';
      });
      html += '</select>';
    } else if (state.tab === 'resumes') {
      html += '<select class="kpi-filter-select" data-kact="filter-source" id="kpi-source-sel">';
      html += '<option value="">All Sources</option>';
      (filters.sources || []).forEach(function (src) {
        html += '<option value="' + esc(src) + '"' + (state.source === src ? ' selected' : '') + '>' + esc(src) + '</option>';
      });
      html += '</select>';
    } else if (state.tab === 'recordings') {
      html += '<select class="kpi-filter-select" data-kact="filter-verdict" id="kpi-verdict-sel">';
      html += '<option value="">All Verdicts</option>';
      (filters.verdicts || []).forEach(function (v) {
        html += '<option value="' + esc(v) + '"' + (state.verdict === v ? ' selected' : '') + '>' + esc(v) + '</option>';
      });
      html += '</select>';
    } else if (state.tab === 'jobs') {
      html += '<select class="kpi-filter-select" data-kact="filter-jobtype" id="kpi-jobtype-sel">';
      html += '<option value="">All Job Types</option>';
      (filters.job_types || []).forEach(function (jt) {
        html += '<option value="' + esc(jt) + '"' + (state.job_type === jt ? ' selected' : '') + '>' + esc(jt) + '</option>';
      });
      html += '</select>';
    }
    
    container.innerHTML = html;
  }

  function loadAndRender() {
    saveView();
    if (state.tab === 'funnel') { loadFunnel(); return; }
    var refreshLbl = document.getElementById('kpi-refresh-lbl');
    if (refreshLbl) {
      refreshLbl.innerHTML = '<span class="kpi-spinner"></span> Updating…';
    }

    fetchKpis().then(function (r) {
      if (!r.ok || !r.data) {
        setBody('<div class="kpi-empty">Failed to load KPIs. Check the server is running.</div>');
        return;
      }
      state.data = r.data;
      populateFilters();
      // The toolbar summary is built before the fetch, so it cannot know who
      // is being viewed until the response names them. Re-render it here or a
      // drill-down keeps reading "1 filter" over one person's numbers.
      var sum = document.getElementById("kpi-filter-summary");
      if (sum) sum.textContent = filterSummary();
      var lbl = document.getElementById('kpi-refresh-lbl');
      if (lbl) lbl.textContent = 'Updated ' + new Date().toLocaleTimeString('en-US');
      renderBody();
    });
  }

  /* ── Recruitment funnel tab (GET /api/recruit/analytics/funnel) ─────── */
  var FUNNEL_LABELS = { new: 'New', screening: 'Screening', interview: 'Interview', offer: 'Offer',
                        hired: 'Hired', rejected: 'Rejected', withdrawn: 'Withdrawn' };
  var FUNNEL_STAGES = ['new', 'screening', 'interview', 'offer', 'hired'];
  var funnelSla = 5;   // days an application may sit in New / Screening before it is a bottleneck

  function funnelMessage(text) {
    return '<div class="kpi-empty">' + esc(text) + '</div>';
  }

  function barWidth(v) {
    var n = (typeof v === 'number' && isFinite(v)) ? v : 0;
    return Math.max(0, Math.min(100, n));
  }

  function fmtRate(v) {
    return (typeof v === 'number' && isFinite(v)) ? v.toFixed(1) + '%' : '—';
  }

  /* The funnel honours the custom window (from / to). The relative ranges
     (Today, This Week, ...) are not translated here, so the note says so. */
  function funnelWindowLabel() {
    if (state.from || state.to) return (state.from || 'start') + ' to ' + (state.to || 'today');
    return 'all time';
  }

  function funnelQuery() {
    var q = '/recruit/analytics/funnel?slaDays=' + encodeURIComponent(funnelSla);
    if (state.from) q += '&from=' + encodeURIComponent(state.from);
    if (state.to) q += '&to=' + encodeURIComponent(state.to);
    return q;
  }

  function renderFunnel(d) {
    var stages = d.stages || {};
    var maxStage = 1;
    FUNNEL_STAGES.forEach(function (k) { maxStage = Math.max(maxStage, Number(stages[k]) || 0); });
    var method = d.method === 'history'
      ? 'Conversion uses each application\'s status-change history.'
      : 'Conversion is estimated from current status (no status history recorded yet).';
    var windowNote = 'Window: ' + funnelWindowLabel() + '.';
    if (state.range !== 'all' && state.range !== 'custom' && !state.from && !state.to) {
      windowNote += ' Relative ranges are not applied here; use Custom range to narrow it.';
    }
    var html = '<div class="kpi-funnel">' +
      '<div class="kpi-fnote">' + esc(method) + ' ' + esc(windowNote) + '</div>';

    /* stage counts: where applications sit now */
    html += '<div class="kpi-fsec"><div class="kpi-fsec-h">Stages <span class="kpi-fhint">current status</span></div><div class="kpi-frows">';
    FUNNEL_STAGES.forEach(function (k) {
      var n = Number(stages[k]) || 0;
      html += '<div class="kpi-frow"><span class="kpi-flabel">' + esc(FUNNEL_LABELS[k]) + '</span>' +
        '<div class="kpi-fbar"><div class="kpi-fbar-fill" style="width:' + (n / maxStage * 100).toFixed(1) + '%"></div></div>' +
        '<span class="kpi-fval">' + esc(n) + '</span></div>';
    });
    ['rejected', 'withdrawn'].forEach(function (k) {
      html += '<div class="kpi-frow kpi-fmuted"><span class="kpi-flabel">' + esc(FUNNEL_LABELS[k]) + '</span>' +
        '<span></span><span class="kpi-fval">' + esc(Number(stages[k]) || 0) + '</span></div>';
    });
    html += '</div></div>';

    /* stage-to-stage conversion */
    html += '<div class="kpi-fsec"><div class="kpi-fsec-h">Conversion <span class="kpi-fhint">reached next stage of those who reached this one</span></div><div class="kpi-frows">';
    (d.conversion || []).forEach(function (c) {
      html += '<div class="kpi-frow"><span class="kpi-flabel">' + esc(FUNNEL_LABELS[c.from]) + ' → ' + esc(FUNNEL_LABELS[c.to]) + '</span>' +
        '<div class="kpi-fbar"><div class="kpi-fbar-fill kpi-fbar-conv" style="width:' + barWidth(c.rate).toFixed(1) + '%"></div></div>' +
        '<span class="kpi-fval">' + esc(fmtRate(c.rate)) + '</span>' +
        '<span class="kpi-fsub">' + esc(c.toCount) + ' of ' + esc(c.fromCount) + '</span></div>';
    });
    html += '</div></div>';

    /* SLA bottlenecks */
    var sla = d.sla || { days: funnelSla, bottlenecks: 0, items: [] };
    var items = sla.items || [];
    html += '<div class="kpi-fsec"><div class="kpi-fsec-h">SLA bottlenecks ' +
      '<span class="kpi-fbadge' + (sla.bottlenecks ? ' kpi-fbadge-warn' : '') + '">' +
      esc(sla.bottlenecks) + ' over ' + esc(sla.days) + ' days</span></div>' +
      '<div class="kpi-fchips">' + [3, 5, 7, 14].map(function (n) {
        return '<button class="kpi-fchip' + (funnelSla === n ? ' active' : '') + '" data-kact="funnel-sla" data-days="' + n + '">' + n + ' days</button>';
      }).join('') + '</div>';
    if (items.length) {
      html += '<table class="kpi-ftable"><thead><tr><th>Reference</th><th>Job</th><th>Status</th><th class="kpi-fnum">Days in stage</th></tr></thead><tbody>' +
        items.map(function (i) {
          return '<tr><td>' + esc(i.reference) + '</td><td>' + esc(i.jobTitle || '—') + '</td><td>' +
            esc(FUNNEL_LABELS[i.status] || i.status) + '</td><td class="kpi-fnum">' + esc(i.daysInStage) + '</td></tr>';
        }).join('') + '</tbody></table>';
    } else {
      html += '<div class="kpi-fnote">Nothing has waited longer than ' + esc(sla.days) + ' days in New or Screening.</div>';
    }
    html += '</div>';

    /* source effectiveness */
    html += '<div class="kpi-fsec"><div class="kpi-fsec-h">Source effectiveness</div>' +
      '<table class="kpi-ftable"><thead><tr><th>Source</th><th class="kpi-fnum">Applications</th><th class="kpi-fnum">Interviewed</th>' +
      '<th class="kpi-fnum">Offered</th><th class="kpi-fnum">Hired</th><th>Hire rate</th></tr></thead><tbody>' +
      (d.sources || []).map(function (s) {
        return '<tr><td>' + esc(s.source) + '</td><td class="kpi-fnum">' + esc(s.applications) +
          '</td><td class="kpi-fnum">' + esc(s.interviewed) + '</td><td class="kpi-fnum">' + esc(s.offered) +
          '</td><td class="kpi-fnum">' + esc(s.hired) + '</td><td>' +
          '<div class="kpi-fbar kpi-fbar-sm"><div class="kpi-fbar-fill kpi-fbar-hire" style="width:' + barWidth(s.hireRate).toFixed(1) + '%"></div></div> ' +
          '<span class="kpi-fnum">' + esc(fmtRate(s.hireRate)) + '</span></td></tr>';
      }).join('') + '</tbody></table></div>';

    html += '</div>';
    return html;
  }

  function loadFunnel() {
    state.lastRenderedTab = 'funnel';   // so returning to a KPI tab rebuilds its body
    var lbl = document.getElementById('kpi-refresh-lbl');
    if (lbl) lbl.innerHTML = '<span class="kpi-spinner"></span> Updating…';
    var failed = 'Could not load the funnel. Check your connection and try again.';
    try {
      api(funnelQuery()).then(function (r) {
        if (state.tab !== 'funnel') return;   // the user switched tabs while this was loading
        var html;
        try {
          if (r.status === 403) html = funnelMessage('You do not have access to recruitment analytics.');
          else if (!r.ok || !r.data) html = funnelMessage(failed);
          else html = renderFunnel(r.data);
        } catch (_) {
          html = funnelMessage('The funnel could not be displayed.');
        }
        setBody(html);
        if (lbl) lbl.textContent = 'Updated ' + new Date().toLocaleTimeString('en-US');
      });
    } catch (_) {
      setBody(funnelMessage(failed));
    }
  }

  function renderBody() {
    var d = state.data;
    if (!d) { setBody('<div class="kpi-loading">Loading…</div>'); return; }
    
    var b = document.getElementById('kpi-body');
    var tabChanged = state.lastRenderedTab !== state.tab;
    var needsRebuild = !b || b.innerHTML === '' || tabChanged;
    state.lastRenderedTab = state.tab;

    if (state.tab === 'overview') {
      if (needsRebuild) setBody(renderOverview(d));
      else updateOverviewCards(d);
      initOverviewCharts(d);
    } else if (state.tab === 'pipeline') {
      if (needsRebuild) setBody(renderPipeline(d));
      else updatePipelineCards(d);
      initPipelineCharts(d);
    } else if (state.tab === 'resumes') {
      if (needsRebuild) setBody(renderResumes(d));
      else updateResumesCards(d);
      initResumesCharts(d);
    } else if (state.tab === 'recordings') {
      if (needsRebuild) setBody(renderRecordings(d));
      else updateRecordingsCards(d);
      initRecordingsCharts(d);
    } else if (state.tab === 'trends') {
      if (needsRebuild) setBody(renderTrends(d));
      initTrendsCharts(d);
    } else if (state.tab === 'jobs') {
      if (needsRebuild) setBody(renderJobs(d));
      else updateJobsCards(d);
      initJobsCharts(d);
    } else if (state.tab === 'team') {
      setBody(renderTeam(d));
      initTeamCharts(d);
    }
    addChartFilters();
    if (state.pendingScroll === 'team' && state.tab === 'team') {
      // card link -> bring the Per-person report into view and flash it
      state.pendingScroll = '';
      var titles = document.querySelectorAll('#kpi-body .kpi-section-title');
      for (var ti = 0; ti < titles.length; ti++) {
        if ((titles[ti].textContent || '').indexOf('Per-person report') === 0) {
          var sec = titles[ti].closest('.kpi-section') || titles[ti];
          sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
          sec.classList.remove('kpi-focus'); void sec.offsetWidth; sec.classList.add('kpi-focus');
          break;
        }
      }
    }
  }

  /* ── per-chart filters: each chart gets its own show/hide-categories control ── */
  function addChartFilters() {
    var wraps = document.querySelectorAll('#hrms-kpi-overlay .chart-wrapper');
    for (var w = 0; w < wraps.length; w++) {
      (function (wrap) {
        var canvas = wrap.querySelector('canvas');
        var title = wrap.querySelector('.kpi-section-title');
        if (!canvas || !title) return;
        var chart = state.charts.find(function (c) { return c.canvas && c.canvas.id === canvas.id; });
        if (!chart || !chart.data || !(chart.data.labels || []).length) return;
        // Every refresh hands the chart fresh data: put the person's choice back on it.
        reapplyChartFilter(chart);
        if (wrap.querySelector('.kpi-cf-btn')) return;
        var btn = document.createElement('button');
        btn.type = 'button'; btn.className = 'kpi-cf-btn'; btn.innerHTML = '&#9662; Filter';
        if (state.cfSel && state.cfSel[canvas.id] != null) btn.classList.add('on');
        wrap.appendChild(btn);
        btn.addEventListener('click', function (e) { e.stopPropagation(); openChartFilter(btn, chart); });
      })(wraps[w]);
    }
  }
  /* The chart filter is a small floating menu. It must go away as soon as the
     person does anything else: it used to listen only for a mouse press, so on
     a phone (where a swipe or tap is not a mouse press) it stayed floating over
     the dashboard while the page scrolled underneath it. */
  var chartFilterOff = null;   // removes the listeners of the open menu
  var chartFilterTimer = null; // pending auto-close after a choice
  function closeChartFilter() {
    var p = document.getElementById('kpi-cf-pop');
    if (p) p.remove();
    if (chartFilterOff) { chartFilterOff(); chartFilterOff = null; }
  }
  // Show only label k (-1 = every label) in ONE redraw. The chart is told to finish any animation
  // that is still running first, then repainted at once: an animated redraw on top of a running
  // animation could leave a chart half drawn or empty.
  function applyChartSelection(chart, k) {
    var ds = chart.data.datasets;
    var labels = (chart.data && chart.data.labels) || [];
    var replaced = !chart._origData || !chart._cfData || ds.some(function (d, di) { return d.data !== chart._cfData[di]; });
    if (replaced) chart._origData = ds.map(function (d) { return d.data.slice(); });
    chart._hidden = {};
    labels.forEach(function (lb, i) { chart._hidden[i] = k !== -1 && i !== k; });
    ds.forEach(function (d, di) { d.data = chart._origData[di].map(function (v, i) { return chart._hidden[i] ? null : v; }); });
    chart._cfData = ds.map(function (d) { return d.data; });
    chart.stop();
    chart.update('none');
  }
  /* The chosen category is remembered by name per chart (state.cfSel). The 60-second refresh,
     a scope change or a tab switch all replace the chart's data or the chart itself, which used
     to bring every hidden bar back; this puts the choice back on whatever the chart now holds. */
  function reapplyChartFilter(chart) {
    var sel = state.cfSel && state.cfSel[chart.canvas.id];
    if (sel == null) return;
    var idx = ((chart.data && chart.data.labels) || []).indexOf(sel);
    if (idx < 0) return;                                   // that category is gone from the data
    applyChartSelection(chart, idx);
  }
  function openChartFilter(btn, chart) {
    clearTimeout(chartFilterTimer);                // a pending auto-close must not shut this new menu
    var openPop = document.getElementById('kpi-cf-pop');
    if (openPop) {                                 // same Filter again closes it; another chart's opens its own
      var same = openPop.getAttribute('data-owner') === chart.canvas.id;
      closeChartFilter();
      if (same) return;
    }
    var labels = (chart.data && chart.data.labels) || [];
    var pop = document.createElement('div'); pop.id = 'kpi-cf-pop'; pop.className = 'kpi-cf-pop'; pop.setAttribute('data-owner', chart.canvas.id);
    // Single-select: one radio per label plus "All". Picking a label shows only
    // that bar; "All" (the default) shows every bar again.
    var selected = -1;
    if (chart._hidden && Object.keys(chart._hidden).some(function (k) { return chart._hidden[k]; })) {
      labels.some(function (lb, i) { if (!chart._hidden[i]) { selected = i; return true; } return false; });
    }
    pop.innerHTML = '<label><input type="radio" name="kpi-cf" data-i="-1"' + (selected === -1 ? ' checked' : '') + '> All</label>' +
      labels.map(function (lb, i) {
        return '<label><input type="radio" name="kpi-cf" data-i="' + i + '"' + (selected === i ? ' checked' : '') + '> ' + esc(String(lb)) + '</label>';
      }).join('');
    document.body.appendChild(pop);
    var r = btn.getBoundingClientRect();
    pop.style.top = Math.min(r.bottom + 4, window.innerHeight - 270) + 'px';
    pop.style.left = Math.min(r.left, window.innerWidth - 190) + 'px';
    pop.querySelectorAll('input').forEach(function (rb) {
      rb.addEventListener('change', function () {
        if (!rb.checked) return;
        var k = +rb.getAttribute('data-i');
        applyChartSelection(chart, k);
        if (!state.cfSel) state.cfSel = {};
        if (k === -1) delete state.cfSel[chart.canvas.id]; else state.cfSel[chart.canvas.id] = labels[k];
        btn.classList.toggle('on', k !== -1);
        // a choice was made: put the menu away (a beat later, so the tick shows)
        chartFilterTimer = setTimeout(closeChartFilter, 160);
      });
    });
    // Close on a press / tap anywhere else, on any scroll, on a resize or
    // rotation, and on Escape. The Filter button itself is left to its own
    // click, which toggles the menu.
    var outside = function (e) {
      var p = document.getElementById('kpi-cf-pop');
      if (!p) return;
      if (p.contains(e.target) || e.target === btn || (btn.contains && btn.contains(e.target))) return;
      closeChartFilter();
    };
    var onScroll = function (e) {
      var p = document.getElementById('kpi-cf-pop');
      if (p && e.target && e.target.nodeType === 1 && p.contains(e.target)) return;   // scrolling inside the menu
      closeChartFilter();
    };
    // Escape puts away only this menu; it must not also close the dashboard behind it.
    var onKey = function (e) {
      if (e.key !== 'Escape' || !document.getElementById('kpi-cf-pop')) return;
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
      document.addEventListener('keydown', onKey, true);
    }, 0);
    chartFilterOff = function () {
      clearTimeout(arm);
      if (!armed) return;
      document.removeEventListener('mousedown', outside, true);
      document.removeEventListener('touchstart', outside, { capture: true });
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', closeChartFilter);
      document.removeEventListener('keydown', onKey, true);
    };
  }

  /* ── helper: update values without destroying canvas elements ───────── */
  function updateVal(id, val, sub) {
    var valEl = document.getElementById(id + '-val');
    if (valEl) valEl.textContent = val;
    var subEl = document.getElementById(id + '-sub');
    if (subEl) {
      if (sub) {
        subEl.textContent = sub;
        subEl.style.display = '';
      } else {
        subEl.style.display = 'none';
      }
    }
  }

  /* ── Chart configuration helpers ───────────────────────────────────────── */
  function getThemeColors() {
    var isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    return {
      gridColor: isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.06)',
      textColor: isDark ? 'rgba(255, 255, 255, 0.7)' : 'rgba(0, 0, 0, 0.6)',
      accent: '#6366f1',
      success: '#10b981',
      warning: '#f59e0b',
      danger: '#ef4444',
      info: '#06b6d4',
      neutral: isDark ? '#475569' : '#94a3b8',
      cardBg: isDark ? '#1e293b' : '#ffffff'
    };
  }

  function doughnutOptions(colors) {
    return {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: {
          position: 'right',
          labels: {
            color: colors.textColor,
            font: { family: "'DM Sans', sans-serif", size: 11, weight: '500' }
          }
        },
        tooltip: {
          backgroundColor: colors.cardBg,
          titleColor: colors.textColor,
          bodyColor: colors.textColor,
          borderColor: colors.gridColor,
          borderWidth: 1
        }
      }
    };
  }

  function barOptions(colors, displayLegend, horizontal) {
    return {
      indexAxis: horizontal ? 'y' : 'x',
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: {
          display: !!displayLegend,
          labels: {
            color: colors.textColor,
            font: { family: "'DM Sans', sans-serif", size: 11, weight: '500' }
          }
        },
        tooltip: {
          backgroundColor: colors.cardBg,
          titleColor: colors.textColor,
          bodyColor: colors.textColor,
          borderColor: colors.gridColor,
          borderWidth: 1
        }
      },
      scales: {
        x: {
          grid: { color: colors.gridColor },
          ticks: { color: colors.textColor, font: { family: "'DM Sans', sans-serif", size: 10 } }
        },
        y: {
          grid: { color: colors.gridColor },
          ticks: { color: colors.textColor, font: { family: "'DM Sans', sans-serif", size: 10 } }
        }
      }
    };
  }

  /* ── Overview ─────────────────────────────────────────────────────────── */
  function renderOverview(d) {
    var p = d.pipeline || {};
    var rs = d.resumeScoring || {};
    var rc = d.recordings || {};

    var cards = [
      { id: 'kpi-ov-total', label: 'Total Interviews', val: num(p.total), sub: '', color: 'blue', go: 'tab:pipeline' },
      { id: 'kpi-ov-shortlist', label: 'Shortlist Rate',   val: pct(p.shortlistRate), sub: num(p.byOutcome && p.byOutcome.find && (p.byOutcome.find(function(x){return x.outcome==='Selected';}) || {}).count || 0) + ' selected', color: 'green', go: 'tab:pipeline' },
      { id: 'kpi-ov-rejection', label: 'Rejection Rate',   val: pct(p.rejectionRate), sub: num((p.byOutcome && p.byOutcome.find && (p.byOutcome.find(function(x){return x.outcome==='Rejected';}) || {}).count) || 0) + ' rejected', color: 'red', go: 'tab:pipeline' },
      { id: 'kpi-ov-avg-score', label: 'Avg Candidate Score', val: score(p.avgCandidateScore), sub: 'out of 100', color: 'indigo', go: 'tab:pipeline' },
      { id: 'kpi-ov-resumes', label: 'Resumes Screened',  val: num(rs.total), sub: '', color: 'cyan', go: 'tab:resumes' },
      { id: 'kpi-ov-high-match', label: 'High-Match Resumes', val: num(rs.highMatch), sub: 'score ≥ 75', color: 'green', go: 'tab:resumes' },
      { id: 'kpi-ov-avg-resume', label: 'Avg Resume Score',   val: score(rs.avgScore), sub: 'out of 100', color: 'purple', go: 'tab:resumes' },
      { id: 'kpi-ov-recordings', label: 'Recorded Interviews',val: num(rc.total), sub: '', color: 'amber', go: 'tab:recordings' },
    ];
    if (d.jobs) {
      cards.push({ id: 'kpi-ov-jobs', label: 'Open Positions', val: num(d.jobs.totalOpenings), sub: num(d.jobs.totalJobs) + ' job posts', color: 'pink', go: 'tab:jobs' });
    }

    var html = '<div class="kpi-cards">' +
      cards.map(function (c) {
        return kpiCard(c.label, c.val, c.sub, c.color, c.id, c.go);
      }).join('') +
    '</div>';

    html += '<div class="kpi-two">' +
      '<div class="chart-wrapper">' +
        '<div class="kpi-section-title">Outcome Distribution</div>' +
        '<div style="position:relative;height:220px;"><canvas id="chart-overview-outcome"></canvas></div>' +
      '</div>' +
      '<div class="chart-wrapper">' +
        '<div class="kpi-section-title">Email Delivery Status</div>' +
        '<div style="position:relative;height:220px;"><canvas id="chart-overview-emails"></canvas></div>' +
      '</div>' +
    '</div>';

    return html;
  }

  function updateOverviewCards(d) {
    var p = d.pipeline || {};
    var rs = d.resumeScoring || {};
    var rc = d.recordings || {};

    updateVal('kpi-ov-total', num(p.total));
    updateVal('kpi-ov-shortlist', pct(p.shortlistRate), num(p.byOutcome && p.byOutcome.find && (p.byOutcome.find(function(x){return x.outcome==='Selected';}) || {}).count || 0) + ' selected');
    updateVal('kpi-ov-rejection', pct(p.rejectionRate), num((p.byOutcome && p.byOutcome.find && (p.byOutcome.find(function(x){return x.outcome==='Rejected';}) || {}).count) || 0) + ' rejected');
    updateVal('kpi-ov-avg-score', score(p.avgCandidateScore));
    updateVal('kpi-ov-resumes', num(rs.total));
    updateVal('kpi-ov-high-match', num(rs.highMatch));
    updateVal('kpi-ov-avg-resume', score(rs.avgScore));
    updateVal('kpi-ov-recordings', num(rc.total));
    if (d.jobs) {
      updateVal('kpi-ov-jobs', num(d.jobs.totalOpenings), num(d.jobs.totalJobs) + ' job posts');
    }
  }

  function initOverviewCharts(d) {
    if (!window.Chart) return;
    var colors = getThemeColors();
    var p = d.pipeline || {};

    var outcomes = p.byOutcome || [];
    var labels = outcomes.map(function(x) { return x.outcome; });
    var data = outcomes.map(function(x) { return x.count; });
    var bg = outcomes.map(function(x) {
      if (x.outcome === 'Selected') return colors.success;
      if (x.outcome === 'Rejected') return colors.danger;
      if (x.outcome === 'Waitlisted') return colors.warning;
      return colors.neutral;
    });

    var c1 = state.charts.find(function(c) { return c.canvas.id === 'chart-overview-outcome'; });
    var hasOutcomeData = labels.length > 0 && data.some(function(v) { return v > 0; });
    var outcomeEmptyOverlay = document.getElementById('chart-overview-outcome-empty');
    if (!outcomeEmptyOverlay) {
      var ctxParent = document.getElementById('chart-overview-outcome') ? document.getElementById('chart-overview-outcome').parentElement : null;
      if (ctxParent) {
        outcomeEmptyOverlay = document.createElement('div');
        outcomeEmptyOverlay.id = 'chart-overview-outcome-empty';
        outcomeEmptyOverlay.style.cssText = 'position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:13px;font-weight:600;color:var(--text3,#888);pointer-events:none;';
        outcomeEmptyOverlay.textContent = 'No Data';
        ctxParent.appendChild(outcomeEmptyOverlay);
      }
    }
    if (outcomeEmptyOverlay) {
      outcomeEmptyOverlay.style.display = hasOutcomeData ? 'none' : 'flex';
    }

    if (c1) {
      c1.data.labels = hasOutcomeData ? labels : [];
      c1.data.datasets[0].data = hasOutcomeData ? data : [];
      c1.data.datasets[0].backgroundColor = hasOutcomeData ? bg : [];
      c1.options.plugins.legend.display = hasOutcomeData;
      c1.update();
    } else {
      var ctx1 = document.getElementById('chart-overview-outcome');
      if (ctx1) {
        var opts = doughnutOptions(colors);
        opts.plugins.legend.display = hasOutcomeData;
        var chart1 = new Chart(ctx1, {
          type: 'doughnut',
          data: {
            labels: hasOutcomeData ? labels : [],
            datasets: [{
              data: hasOutcomeData ? data : [],
              backgroundColor: hasOutcomeData ? bg : [],
              borderWidth: 1,
              borderColor: colors.cardBg
            }]
          },
          options: opts
        });
        state.charts.push(chart1);
      }
    }

    var c2 = state.charts.find(function(c) { return c.canvas.id === 'chart-overview-emails'; });
    if (c2) {
      c2.data.datasets[0].data = [p.emailsSent || 0, p.emailsPending || 0, p.pendingOutcome || 0];
      c2.update();
    } else {
      var ctx2 = document.getElementById('chart-overview-emails');
      if (ctx2) {
        var chart2 = new Chart(ctx2, {
          type: 'bar',
          data: {
            labels: ['Sent', 'Pending', 'Awaiting Decision'],
            datasets: [{
              label: 'Emails',
              data: [p.emailsSent || 0, p.emailsPending || 0, p.pendingOutcome || 0],
              backgroundColor: [colors.success, colors.warning, colors.danger],
              borderWidth: 0,
              borderRadius: 6
            }]
          },
          options: barOptions(colors, false, false)
        });
        state.charts.push(chart2);
      }
    }
  }

  /* ── Pipeline ─────────────────────────────────────────────────────────── */
  function renderPipeline(d) {
    var p = d.pipeline || {};
    var html = '';

    html += '<div class="kpi-cards">' +
      kpiCard('Total Interviews', p.total, '', 'blue', 'kpi-pl-total', 'f2f:schedule') +
      kpiCard('Shortlist Rate', pct(p.shortlistRate), '', 'green', 'kpi-pl-shortlist', 'f2f:followup:outcome=Selected') +
      kpiCard('Rejection Rate', pct(p.rejectionRate), '', 'red', 'kpi-pl-rejection', 'f2f:followup:outcome=Rejected') +
      kpiCard('Waitlist Rate', pct(p.waitlistRate), '', 'amber', 'kpi-pl-waitlist', 'f2f:followup:outcome=Waitlisted') +
      kpiCard('Avg Score', score(p.avgCandidateScore), 'out of 100', 'indigo', 'kpi-pl-avg-score', 'f2f:recordings') +
      kpiCard('Emails Sent', p.emailsSent, '', 'green', 'kpi-pl-emails', 'f2f:followup:email=sent') +
      kpiCard('Pending', p.emailsPending, 'not sent', 'amber', 'kpi-pl-pending', 'f2f:followup:email=unsent') +
      kpiCard('Awaiting Outcome', p.pendingOutcome, 'no decision', 'red', 'kpi-pl-awaiting', 'f2f:followup:outcome=Pending') +
    '</div>';

    html += '<div class="kpi-two">' +
      '<div class="chart-wrapper">' +
        '<div class="kpi-section-title">Interview Status Breakdown</div>' +
        '<div style="position:relative;height:240px;"><canvas id="chart-pipeline-status"></canvas></div>' +
      '</div>' +
      '<div class="chart-wrapper">' +
        '<div class="kpi-section-title">Interview Outcomes</div>' +
        '<div style="position:relative;height:240px;"><canvas id="chart-pipeline-outcome"></canvas></div>' +
      '</div>' +
    '</div>';

    html += '<div class="kpi-section" style="margin-top:20px;">' +
      '<div class="chart-wrapper">' +
        '<div class="kpi-section-title">By Interview Type</div>' +
        '<div style="position:relative;height:200px;"><canvas id="chart-pipeline-type"></canvas></div>' +
      '</div>' +
    '</div>';

    return html;
  }

  function updatePipelineCards(d) {
    var p = d.pipeline || {};
    updateVal('kpi-pl-total', num(p.total));
    updateVal('kpi-pl-shortlist', pct(p.shortlistRate));
    updateVal('kpi-pl-rejection', pct(p.rejectionRate));
    updateVal('kpi-pl-waitlist', pct(p.waitlistRate));
    updateVal('kpi-pl-avg-score', score(p.avgCandidateScore));
    updateVal('kpi-pl-emails', num(p.emailsSent));
    updateVal('kpi-pl-pending', num(p.emailsPending));
    updateVal('kpi-pl-awaiting', num(p.pendingOutcome));
  }

  function initPipelineCharts(d) {
    if (!window.Chart) return;
    var colors = getThemeColors();
    var p = d.pipeline || {};
    var byStatus = p.byStatus || [];
    var outcomes = p.byOutcome || [];
    var byType = p.byInterviewType || [];

    var c1 = state.charts.find(function(c) { return c.canvas.id === 'chart-pipeline-status'; });
    if (c1) {
      c1.data.labels = byStatus.map(function(x){return x.status || 'Unknown';});
      c1.data.datasets[0].data = byStatus.map(function(x){return x.count;});
      c1.update();
    } else {
      var ctx1 = document.getElementById('chart-pipeline-status');
      if (ctx1) {
        var chart1 = new Chart(ctx1, {
          type: 'bar',
          data: {
            labels: byStatus.map(function(x){return x.status || 'Unknown';}),
            datasets: [{
              label: 'Interviews',
              data: byStatus.map(function(x){return x.count;}),
              backgroundColor: colors.accent,
              borderRadius: 4
            }]
          },
          options: barOptions(colors, false, true)
        });
        state.charts.push(chart1);
      }
    }

    var c2 = state.charts.find(function(c) { return c.canvas.id === 'chart-pipeline-outcome'; });
    if (c2) {
      var bg = outcomes.map(function(x) {
        if (x.outcome === 'Selected') return colors.success;
        if (x.outcome === 'Rejected') return colors.danger;
        if (x.outcome === 'Waitlisted') return colors.warning;
        return colors.neutral;
      });
      c2.data.labels = outcomes.map(function(x){return x.outcome;});
      c2.data.datasets[0].data = outcomes.map(function(x){return x.count;});
      c2.data.datasets[0].backgroundColor = bg;
      c2.update();
    } else {
      var ctx2 = document.getElementById('chart-pipeline-outcome');
      if (ctx2) {
        var bg = outcomes.map(function(x) {
          if (x.outcome === 'Selected') return colors.success;
          if (x.outcome === 'Rejected') return colors.danger;
          if (x.outcome === 'Waitlisted') return colors.warning;
          return colors.neutral;
        });
        var chart2 = new Chart(ctx2, {
          type: 'doughnut',
          data: {
            labels: outcomes.map(function(x){return x.outcome;}),
            datasets: [{
              data: outcomes.map(function(x){return x.count;}),
              backgroundColor: bg,
              borderWidth: 1,
              borderColor: colors.cardBg
            }]
          },
          options: doughnutOptions(colors)
        });
        state.charts.push(chart2);
      }
    }

    var c3 = state.charts.find(function(c) { return c.canvas.id === 'chart-pipeline-type'; });
    if (c3) {
      c3.data.labels = byType.map(function(x){return x.type;});
      c3.data.datasets[0].data = byType.map(function(x){return x.count;});
      c3.update();
    } else {
      var ctx3 = document.getElementById('chart-pipeline-type');
      if (ctx3) {
        var chart3 = new Chart(ctx3, {
          type: 'bar',
          data: {
            labels: byType.map(function(x){return x.type;}),
            datasets: [{
              label: 'Interviews',
              data: byType.map(function(x){return x.count;}),
              backgroundColor: colors.info,
              borderRadius: 6
            }]
          },
          options: barOptions(colors, false, false)
        });
        state.charts.push(chart3);
      }
    }
  }

  /* ── Resume Scoring ───────────────────────────────────────────────────── */
  function renderResumes(d) {
    var rs = d.resumeScoring || {};
    var html = '';

    html += '<div class="kpi-cards">' +
      kpiCard('Total Screened', rs.total, '', 'blue', 'kpi-res-total', 'cc:all') +
      kpiCard('High-Match ≥75', rs.highMatch, '', 'green', 'kpi-res-high', 'cc:min75') +
      kpiCard('High-Match Rate', pct(rs.highMatchRate), '', 'green', 'kpi-res-rate', 'cc:min75') +
      kpiCard('Avg Overall Score', score(rs.avgScore), 'out of 100', 'indigo', 'kpi-res-avg', 'cc:sort-score') +
    '</div>';

    html += '<div class="kpi-two">' +
      '<div class="chart-wrapper">' +
        '<div class="kpi-section-title">Average Resume Scores</div>' +
        '<div style="position:relative;height:240px;"><canvas id="chart-resumes-scores"></canvas></div>' +
      '</div>' +
      '<div class="chart-wrapper">' +
        '<div class="kpi-section-title">Resumes by Source</div>' +
        '<div style="position:relative;height:240px;"><canvas id="chart-resumes-sources"></canvas></div>' +
      '</div>' +
    '</div>';

    return html;
  }

  function updateResumesCards(d) {
    var rs = d.resumeScoring || {};
    updateVal('kpi-res-total', num(rs.total));
    updateVal('kpi-res-high', num(rs.highMatch));
    updateVal('kpi-res-rate', pct(rs.highMatchRate));
    updateVal('kpi-res-avg', score(rs.avgScore));
  }

  function initResumesCharts(d) {
    if (!window.Chart) return;
    var colors = getThemeColors();
    var rs = d.resumeScoring || {};

    var c1 = state.charts.find(function(c) { return c.canvas.id === 'chart-resumes-scores'; });
    if (c1) {
      c1.data.datasets[0].data = [rs.avgScore || 0, rs.avgTechnical || 0, rs.avgExperience || 0, rs.avgDomain || 0];
      c1.update();
    } else {
      var ctx1 = document.getElementById('chart-resumes-scores');
      if (ctx1) {
        var chart1 = new Chart(ctx1, {
          type: 'radar',
          data: {
            labels: ['Overall', 'Technical', 'Experience', 'Domain'],
            datasets: [{
              label: 'Average Score',
              data: [rs.avgScore || 0, rs.avgTechnical || 0, rs.avgExperience || 0, rs.avgDomain || 0],
              backgroundColor: 'rgba(99, 102, 241, 0.2)',
              borderColor: colors.accent,
              pointBackgroundColor: colors.accent,
              pointBorderColor: '#fff',
              pointHoverBackgroundColor: '#fff',
              pointHoverBorderColor: colors.accent,
              borderWidth: 2
            }]
          },
          options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
              legend: { display: false },
              tooltip: { backgroundColor: colors.cardBg, titleColor: colors.textColor, bodyColor: colors.textColor }
            },
            scales: {
              r: {
                angleLines: { color: colors.gridColor },
                grid: { color: colors.gridColor },
                pointLabels: { color: colors.textColor, font: { family: "'DM Sans', sans-serif", size: 10 } },
                ticks: { backdropColor: 'transparent', color: colors.textColor, min: 0, max: 100, stepSize: 20 }
              }
            }
          }
        });
        state.charts.push(chart1);
      }
    }

    var c2 = state.charts.find(function(c) { return c.canvas.id === 'chart-resumes-sources'; });
    if (c2) {
      var sources = rs.bySource || [];
      var bgColors = [colors.accent, colors.success, colors.warning, colors.info, colors.danger];
      c2.data.labels = sources.map(function(x){return x.source;});
      c2.data.datasets[0].data = sources.map(function(x){return x.count;});
      c2.data.datasets[0].backgroundColor = bgColors.slice(0, sources.length);
      c2.update();
    } else {
      var ctx2 = document.getElementById('chart-resumes-sources');
      if (ctx2) {
        var sources = rs.bySource || [];
        var bgColors = [colors.accent, colors.success, colors.warning, colors.info, colors.danger];
        var chart2 = new Chart(ctx2, {
          type: 'pie',
          data: {
            labels: sources.map(function(x){return x.source;}),
            datasets: [{
              data: sources.map(function(x){return x.count;}),
              backgroundColor: bgColors.slice(0, sources.length),
              borderWidth: 1,
              borderColor: colors.cardBg
            }]
          },
          options: doughnutOptions(colors)
        });
        state.charts.push(chart2);
      }
    }
  }

  /* ── Recordings ───────────────────────────────────────────────────────── */
  function renderRecordings(d) {
    var rc = d.recordings || {};
    var html = '';

    html += '<div class="kpi-cards">' +
      kpiCard('Total Recordings', rc.total, '', 'blue', 'kpi-rec-total', 'f2f:recordings') +
      kpiCard('Avg Total Score', score(rc.avgTotalScore), 'out of 100', 'indigo', 'kpi-rec-avg-total', 'f2f:recordings:sort=desc') +
      kpiCard('Avg Tech Score', score(rc.avgTechScore), 'out of 100', 'cyan', 'kpi-rec-avg-tech', 'f2f:recordings:sort=tech') +
      kpiCard('Avg Comm Score', score(rc.avgCommScore), 'out of 100', 'green', 'kpi-rec-avg-comm', 'f2f:recordings:sort=comm') +
      kpiCard('Avg Integrity', score(rc.avgIntegrityScore), 'out of 100', 'purple', 'kpi-rec-avg-integ', 'f2f:recordings:sort=integ') +
      kpiCard('Avg Duration', rc.avgDuration || '—', '', 'amber', 'kpi-rec-avg-dur', 'f2f:recordings:sort=dur') +
    '</div>';

    html += '<div class="kpi-two">' +
      '<div class="chart-wrapper">' +
        '<div class="kpi-section-title">A.I. Verdict Distribution</div>' +
        '<div style="position:relative;height:240px;"><canvas id="chart-recordings-verdict"></canvas></div>' +
      '</div>' +
      '<div class="chart-wrapper">' +
        '<div class="kpi-section-title">A.I. Performance Breakdown</div>' +
        '<div style="position:relative;height:240px;"><canvas id="chart-recordings-scores"></canvas></div>' +
      '</div>' +
    '</div>';

    return html;
  }

  function updateRecordingsCards(d) {
    var rc = d.recordings || {};
    updateVal('kpi-rec-total', num(rc.total));
    updateVal('kpi-rec-avg-total', score(rc.avgTotalScore));
    updateVal('kpi-rec-avg-tech', score(rc.avgTechScore));
    updateVal('kpi-rec-avg-comm', score(rc.avgCommScore));
    updateVal('kpi-rec-avg-integ', score(rc.avgIntegrityScore));
    updateVal('kpi-rec-avg-dur', rc.avgDuration || '—');
  }

  function initRecordingsCharts(d) {
    if (!window.Chart) return;
    var colors = getThemeColors();
    var rc = d.recordings || {};
    var verdicts = rc.byVerdict || [];

    var c1 = state.charts.find(function(c) { return c.canvas.id === 'chart-recordings-verdict'; });
    if (c1) {
      var bg = verdicts.map(function(x) {
        if (x.verdict === 'PASS') return colors.success;
        if (x.verdict === 'FAIL') return colors.danger;
        return colors.warning;
      });
      c1.data.labels = verdicts.map(function(x){return x.verdict;});
      c1.data.datasets[0].data = verdicts.map(function(x){return x.count;});
      c1.data.datasets[0].backgroundColor = bg;
      c1.update();
    } else {
      var ctx1 = document.getElementById('chart-recordings-verdict');
      if (ctx1) {
        var bg = verdicts.map(function(x) {
          if (x.verdict === 'PASS') return colors.success;
          if (x.verdict === 'FAIL') return colors.danger;
          return colors.warning;
        });
        var chart1 = new Chart(ctx1, {
          type: 'doughnut',
          data: {
            labels: verdicts.map(function(x){return x.verdict;}),
            datasets: [{
              data: verdicts.map(function(x){return x.count;}),
              backgroundColor: bg,
              borderWidth: 1,
              borderColor: colors.cardBg
            }]
          },
          options: doughnutOptions(colors)
        });
        state.charts.push(chart1);
      }
    }

    var c2 = state.charts.find(function(c) { return c.canvas.id === 'chart-recordings-scores'; });
    if (c2) {
      c2.data.datasets[0].data = [rc.avgTechScore || 0, rc.avgCommScore || 0, rc.avgIntegrityScore || 0, rc.avgTotalScore || 0];
      c2.update();
    } else {
      var ctx2 = document.getElementById('chart-recordings-scores');
      if (ctx2) {
        var chart2 = new Chart(ctx2, {
          type: 'bar',
          data: {
            labels: ['Technical', 'Communication', 'Integrity', 'Total Score'],
            datasets: [{
              label: 'Average Score',
              data: [rc.avgTechScore || 0, rc.avgCommScore || 0, rc.avgIntegrityScore || 0, rc.avgTotalScore || 0],
              backgroundColor: [colors.info, colors.success, colors.purple, colors.accent],
              borderRadius: 6
            }]
          },
          options: barOptions(colors, false, false)
        });
        state.charts.push(chart2);
      }
    }
  }

  /* ── Trends ───────────────────────────────────────────────────────────── */
  function renderTrends(d) {
    var tr = d.trends || {};
    var monthly = tr.monthly || [];
    var weekly  = tr.weekly  || [];
    var html = '';

    html += '<div class="kpi-section">' +
      '<div class="chart-wrapper">' +
        '<div class="kpi-section-title">Monthly Recruitment Activity (Last 12 Months)</div>' +
        '<div style="position:relative;height:260px;"><canvas id="chart-trends-monthly"></canvas></div>' +
      '</div>' +
    '</div>';

    if (weekly.length > 0) {
      html += '<div class="kpi-section" style="margin-top:20px;">' +
        '<div class="chart-wrapper">' +
          '<div class="kpi-section-title">Weekly Activity (Last 12 Weeks)</div>' +
          '<div style="position:relative;height:240px;"><canvas id="chart-trends-weekly"></canvas></div>' +
        '</div>' +
      '</div>';
    }

    if (monthly.length > 0) {
      html += '<div class="kpi-section" style="margin-top:20px;"><div class="kpi-section-title">Monthly Breakdown</div>' +
        '<div style="overflow-x:auto"><table class="kpi-tbl">' +
        '<thead><tr><th>Month</th><th>Total</th><th>Selected</th><th>Shortlist Rate</th></tr></thead><tbody>';
      monthly.slice().reverse().forEach(function (m) {
        html += '<tr><td>' + esc(m.month || '—') + '</td><td>' + m.total + '</td><td>' + (m.selected || 0) + '</td>' +
          '<td><span style="color:#10b981;font-weight:700">' + pct(m.shortlistRate) + '</span></td></tr>';
      });
      html += '</tbody></table></div></div>';
    }

    return html;
  }

  function initTrendsCharts(d) {
    if (!window.Chart) return;
    var colors = getThemeColors();
    var tr = d.trends || {};
    var monthly = tr.monthly || [];
    var weekly = tr.weekly || [];

    var c1 = state.charts.find(function(c) { return c.canvas.id === 'chart-trends-monthly'; });
    if (c1 && monthly.length > 0) {
      c1.data.labels = monthly.map(function(m){ return m.month ? m.month.replace(/^\d{4}-/, '') : ''; });
      c1.data.datasets[0].data = monthly.map(function(m){return m.selected || 0;});
      c1.data.datasets[1].data = monthly.map(function(m){return m.total || 0;});
      c1.update();
    } else {
      var ctx1 = document.getElementById('chart-trends-monthly');
      if (ctx1 && monthly.length > 0) {
        var chart1 = new Chart(ctx1, {
          type: 'bar',
          data: {
            labels: monthly.map(function(m){
              return m.month ? m.month.replace(/^\d{4}-/, '') : '';
            }),
            datasets: [
              {
                type: 'line',
                label: 'Selected Candidates',
                data: monthly.map(function(m){return m.selected || 0;}),
                borderColor: colors.success,
                borderWidth: 2,
                tension: 0.3,
                fill: false,
                pointBackgroundColor: colors.success
              },
              {
                type: 'bar',
                label: 'Total Interviews',
                data: monthly.map(function(m){return m.total || 0;}),
                backgroundColor: 'rgba(99, 102, 241, 0.4)',
                borderColor: colors.accent,
                borderWidth: 1,
                borderRadius: 4
              }
            ]
          },
          options: barOptions(colors, true, false)
        });
        state.charts.push(chart1);
      }
    }

    var c2 = state.charts.find(function(c) { return c.canvas.id === 'chart-trends-weekly'; });
    if (c2 && weekly.length > 0) {
      c2.data.labels = weekly.map(function(w){return w.week || '';});
      c2.data.datasets[0].data = weekly.map(function(w){return w.total || 0;});
      c2.data.datasets[1].data = weekly.map(function(w){return w.selected || 0;});
      c2.update();
    } else {
      var ctx2 = document.getElementById('chart-trends-weekly');
      if (ctx2 && weekly.length > 0) {
        var chart2 = new Chart(ctx2, {
          type: 'line',
          data: {
            labels: weekly.map(function(w){return w.week || '';}),
            datasets: [
              {
                label: 'Total Interviews',
                data: weekly.map(function(w){return w.total || 0;}),
                borderColor: colors.accent,
                backgroundColor: 'rgba(99, 102, 241, 0.1)',
                fill: true,
                tension: 0.3
              },
              {
                label: 'Selected',
                data: weekly.map(function(w){return w.selected || 0;}),
                borderColor: colors.success,
                fill: false,
                tension: 0.3
              }
            ]
          },
          options: barOptions(colors, true, false)
        });
        state.charts.push(chart2);
      }
    }
  }

  /* ── Jobs ─────────────────────────────────────────────────────────────── */
  function renderJobs(d) {
    var j = d.jobs;
    if (!j) return '<div class="kpi-empty">Jobs data not available. Switch to Org View.</div>';
    var html = '';

    html += '<div class="kpi-cards">' +
      kpiCard('Total Job Posts', j.totalJobs, '', 'blue', 'kpi-jb-total', 'jobs:all') +
      kpiCard('Total Openings', j.totalOpenings, 'positions', 'green', 'kpi-jb-openings', 'jobs:open') +
      kpiCard('Remote', j.remote, 'jobs', 'cyan', 'kpi-jb-remote', 'jobs:remote') +
      kpiCard('On-Site', j.onsite, 'jobs', 'amber', 'kpi-jb-onsite', 'jobs:onsite') +
    '</div>';

    html += '<div class="kpi-two">' +
      '<div class="chart-wrapper">' +
        '<div class="kpi-section-title">Jobs by Department</div>' +
        '<div style="position:relative;height:240px;"><canvas id="chart-jobs-dept"></canvas></div>' +
      '</div>' +
      '<div class="chart-wrapper">' +
        '<div class="kpi-section-title">Jobs by Type</div>' +
        '<div style="position:relative;height:240px;"><canvas id="chart-jobs-type"></canvas></div>' +
      '</div>' +
    '</div>';

    return html;
  }

  function updateJobsCards(d) {
    var j = d.jobs || {};
    updateVal('kpi-jb-total', num(j.totalJobs));
    updateVal('kpi-jb-openings', num(j.totalOpenings));
    updateVal('kpi-jb-remote', num(j.remote));
    updateVal('kpi-jb-onsite', num(j.onsite));
  }

  function initJobsCharts(d) {
    if (!window.Chart) return;
    var colors = getThemeColors();
    var j = d.jobs || {};
    var depts = j.byDepartment || [];
    var types = j.byType || [];

    var c1 = state.charts.find(function(c) { return c.canvas.id === 'chart-jobs-dept'; });
    if (c1) {
      var bgColors = [colors.accent, colors.success, colors.warning, colors.info, colors.danger, colors.neutral, '#ec4899', '#a855f7'];
      c1.data.labels = depts.map(function(x){return x.dept;});
      c1.data.datasets[0].data = depts.map(function(x){return x.count;});
      c1.data.datasets[0].backgroundColor = bgColors.slice(0, depts.length);
      c1.update();
    } else {
      var ctx1 = document.getElementById('chart-jobs-dept');
      if (ctx1 && j.byDepartment) {
        var bgColors = [colors.accent, colors.success, colors.warning, colors.info, colors.danger, colors.neutral, '#ec4899', '#a855f7'];
        var chart1 = new Chart(ctx1, {
          type: 'doughnut',
          data: {
            labels: depts.map(function(x){return x.dept;}),
            datasets: [{
              data: depts.map(function(x){return x.count;}),
              backgroundColor: bgColors.slice(0, depts.length),
              borderWidth: 1,
              borderColor: colors.cardBg
            }]
          },
          options: doughnutOptions(colors)
        });
        state.charts.push(chart1);
      }
    }

    var c2 = state.charts.find(function(c) { return c.canvas.id === 'chart-jobs-type'; });
    if (c2) {
      c2.data.labels = types.map(function(x){return x.type;});
      c2.data.datasets[0].data = types.map(function(x){return x.count;});
      c2.update();
    } else {
      var ctx2 = document.getElementById('chart-jobs-type');
      if (ctx2 && j.byType) {
        var chart2 = new Chart(ctx2, {
          type: 'bar',
          data: {
            labels: types.map(function(x){return x.type;}),
            datasets: [{
              label: 'Jobs',
              data: types.map(function(x){return x.count;}),
              backgroundColor: colors.info,
              borderRadius: 6
            }]
          },
          options: barOptions(colors, false, false)
        });
        state.charts.push(chart2);
      }
    }
  }

  /* ── Team Performance ─────────────────────────────────────────────────── */

  /* Rows matching the tab's search box. Name and email both count, because an
     admin looking for a colleague may know either. */
  var ATTR_OPTS = [['', 'Everyone'], ['credited', 'Credited only'], ['uncredited', 'Not credited']];

  function fuzzyContains(text, term) {
    var matchAt = 0;
    text = String(text || '').toLowerCase();
    term = String(term || '').toLowerCase();
    for (var i = 0; i < text.length && matchAt < term.length; i++) {
      if (text.charAt(i) === term.charAt(matchAt)) matchAt++;
    }
    return matchAt === term.length;
  }

  function teamRows(d) {
    var stats = (d && d.recruiterStats) || [];
    var terms = (state.teamQuery || '').trim().toLowerCase().split(/\s+/).filter(function (term) {
      return !!term;
    });
    return stats.filter(function (r) {
      if (state.teamActiveOnly && !r.total) return false;
      if (state.teamAttr === 'credited' && !r.attributed) return false;
      if (state.teamAttr === 'uncredited' && r.attributed) return false;
      if (!terms.length) return true;
      var nameWords = String(personName(r) || '').toLowerCase().split(/\s+/);
      var email = String(r.email || '').toLowerCase();
      var emailWords = email.split(/[\s@._+-]+/).filter(function (word) { return !!word; });
      return terms.every(function (term) {
        if (email.indexOf(term) !== -1) return true;
        return nameWords.concat(emailWords).some(function (word) {
          return fuzzyContains(word, term);
        });
      });
    });
  }

  function renderTeamResults(rows, query) {
    if (!rows.length) {
      return '<div class="kpi-empty">Nobody matches “' + esc((query || '').trim()) + '”.</div>';
    }

    var html = '<div style="overflow-x:auto;margin-top:14px"><table class="kpi-tbl">' +
      '<thead><tr><th>#</th><th>Person</th><th>Scheduled</th><th>Invited</th><th>Completed</th>' +
      '<th>Selected</th><th>Rejected</th><th>Awaiting outcome</th><th>Shortlist Rate</th>' +
      '<th>Avg Score</th><th>Last scheduled</th></tr></thead><tbody>';

    rows.forEach(function (r, i) {
      var rate = r.shortlistRate || 0;
      var barColor = rate >= 50 ? '#10b981' : rate >= 25 ? '#f59e0b' : '#ef4444';
      // Three different rows can appear here, and conflating them would let a
      // typed string pass for a colleague: a real account, a legacy free-text
      // interviewer, and the bucket for interviews credited to nobody.
      var sub = r.attributed
        ? '<div class="kpi-person-sub">' + esc(r.email || '') + '</div>'
        : (r.drillable === false
            ? '<div class="kpi-person-sub kpi-unattributed">no creator recorded</div>'
            : '<div class="kpi-person-sub kpi-unattributed">unattributed — typed interviewer</div>');
      var drill = (r.drillable === false)
        ? ''
        : ' class="kpi-person-row" data-kact="drill-recruiter" data-val="' + esc(r.interviewer) + '"';
      html += '<tr' + drill + '>' +
        '<td style="color:var(--text3,#888);font-weight:700">' + (i+1) + '</td>' +
        '<td><div style="font-weight:600">' + esc(personName(r)) + '</div>' + sub + '</td>' +
        '<td style="font-weight:700">' + r.total + '</td>' +
        '<td>' + (r.invited == null ? '—' : r.invited) + '</td>' +
        '<td>' + (r.completed == null ? '—' : r.completed) + '</td>' +
        '<td><span style="color:#10b981;font-weight:700">' + r.selected + '</span></td>' +
        '<td><span style="color:#ef4444">' + r.rejected + '</span></td>' +
        '<td>' + (r.pending == null ? '—' : r.pending) + '</td>' +
        '<td>' +
          '<div style="display:flex;align-items:center;gap:8px">' +
            '<div style="width:60px;background:var(--border,#e5e7eb);border-radius:4px;height:5px"><div style="width:' + Math.min(100, rate) + '%;background:' + barColor + ';border-radius:4px;height:5px"></div></div>' +
            '<span style="font-weight:700;color:' + barColor + '">' + pct(rate) + '</span>' +
          '</div>' +
        '</td>' +
        '<td>' + score(r.avgScore) + '</td>' +
        '<td style="color:var(--text2,#64748b)">' + esc(r.lastAt || '—') + '</td>' +
      '</tr>';
    });
    return html + '</tbody></table></div>';
  }

  /* CSV of exactly what the table is showing.

     Built from rows already in hand rather than a second request, so the file
     cannot disagree with the screen it was downloaded from — and it carries
     the period and the filters in its first lines, because a spreadsheet that
     does not say what it covers is not evidence of anything. */
  function teamCsv() {
    var d = state.data || {};
    var rows = teamRows(d);
    var cell = function (v) {
      v = (v == null) ? '' : String(v);
      // A leading =, +, - or @ is executed as a formula by Excel and Sheets.
      if (/^[=+\-@]/.test(v)) v = "'" + v;
      return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
    };
    var line = function (cells) { return cells.map(cell).join(','); };

    var meta = [
      line(['Recruitment per-person report']),
      line(['Period', periodLabel()]),
      line(['View', state.scope === 'all' ? 'Org' : 'My view']),
    ];
    if (state.teamQuery) meta.push(line(['Search', state.teamQuery]));
    if (state.teamActiveOnly) meta.push(line(['Showing', 'people with activity only']));
    if (state.teamAttr) meta.push(line(['Attribution', state.teamAttr === 'credited'
      ? 'credited interviews only' : 'uncredited interviews only']));
    if (state.role) meta.push(line(['Role', state.role]));
    if (state.dept) meta.push(line(['Department', state.dept]));
    meta.push(line(['People', rows.length]));
    meta.push('');

    var head = ['Person', 'Email', 'Scheduled', 'Invited', 'Completed', 'Selected',
                'Rejected', 'Awaiting outcome', 'Shortlist rate %', 'Avg score',
                'Last scheduled', 'Attribution'];
    var body = rows.map(function (r) {
      return line([
        personName(r), r.email || '', r.total, r.invited, r.completed, r.selected,
        r.rejected, r.pending, r.shortlistRate, r.avgScore, r.lastAt || '',
        r.attributed ? 'credited' : 'not credited',
      ]);
    });
    return meta.concat([line(head)]).concat(body).join('\r\n');
  }

  function downloadTeamCsv() {
    var stamp = periodLabel().replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase();
    var name = 'recruiter-report-' + (stamp || 'all-time') + '.csv';
    // A BOM so Excel opens UTF-8 names correctly instead of mojibake.
    var blob = new Blob(['\ufeff' + teamCsv()], { type: 'text/csv;charset=utf-8;' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    // Revoking immediately can cancel the download in some browsers.
    setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
  }

  function renderTeam(d) {
    var stats = d.recruiterStats;
    if (!stats) return '<div class="kpi-empty">Team data not available. Switch to Org View.</div>';

    var rows = teamRows(d);
    // Credited means credited WITH something. Every account is listed now, so
    // counting rows that merely have an owner would report a fully credited
    // team while every figure on the row is zero.
    var attributed = stats.filter(function (r) { return r.attributed && r.total > 0; }).length;

    // An empty tab has two very different causes, and saying "no data" for both
    // sends an admin looking for a bug that is not there.
    if (stats.length === 0) {
      return '<div class="kpi-empty">No interviews in this time range.</div>';
    }
    if (attributed === 0) {
      var unattributed = stats.reduce(function (n, r) { return n + (r.attributed ? 0 : r.total); }, 0);
      var head = '<div class="kpi-section"><div class="kpi-section-title">Nobody is credited yet</div>' +
        '<div class="kpi-hint">' + unattributed + ' interview' + (unattributed === 1 ? '' : 's') +
        ' in this range were scheduled before the creator was recorded, so there is ' +
        'nobody to attribute them to. Interviews scheduled from now on are credited to ' +
        'whoever schedules them and appear here.</div></div>';
      return teamTotals(stats) + head + teamTable(rows, stats);
    }

    return teamTotals(stats) +
      teamTable(rows, stats) +
      '<div class="kpi-section" style="margin-top:28px;">' +
        '<div class="chart-wrapper">' +
          '<div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px;margin-bottom:14px">' +
            '<div class="kpi-section-title" style="margin-bottom:0">Employee Performance & Comparison Graphs</div>' +
            '<div class="kpi-chart-controls">' +
              '<button type="button" class="kpi-chart-btn' + ((state.teamMetric || 'all') === 'all' ? ' active' : '') + '" data-kact="team-metric-tab" data-metric="all">📊 All Funnel Metrics</button>' +
              '<button type="button" class="kpi-chart-btn' + (state.teamMetric === 'rate' ? ' active' : '') + '" data-kact="team-metric-tab" data-metric="rate">🎯 Shortlist Rate %</button>' +
              '<button type="button" class="kpi-chart-btn' + (state.teamMetric === 'scores' ? ' active' : '') + '" data-kact="team-metric-tab" data-metric="scores">⭐️ Avg Score</button>' +
              '<button type="button" class="kpi-chart-btn' + (state.teamMetric === 'outcomes' ? ' active' : '') + '" data-kact="team-metric-tab" data-metric="outcomes">🔄 Outcomes</button>' +
              '<button type="button" class="kpi-chart-btn" data-kact="team-chart-mode" title="Toggle horizontal/vertical view">' + (state.teamChartMode === 'horizontal' ? '↕️ Vertical Bars' : '↔️ Horizontal Bars') + '</button>' +
            '</div>' +
          '</div>' +
          '<div style="position:relative;height:320px;"><canvas id="chart-team-activity"></canvas></div>' +
        '</div>' +
      '</div>';
  }

  function teamTable(rows, stats) {
    var q = (state.teamQuery || '').trim();
    var counted = '<span class="kpi-hint" id="kpi-team-count" style="margin:0' +
      (q ? '' : ';display:none') + '">' +
      (q ? 'Showing ' + rows.length + ' of ' + stats.length : '') + '</span>';

    var activePreset = state.range || 'all';
    var presets = [
      ['all', 'All time'],
      ['day', 'Today'],
      ['week', 'This Week'],
      ['month', 'This Month'],
      ['quarter', 'Last 90 Days']
    ];

    var presetHtml = '<div class="kpi-date-presets">' +
      presets.map(function (p) {
        var isAct = (activePreset === p[0] && !state.from && !state.to);
        return '<button type="button" class="kpi-date-btn' + (isAct ? ' active' : '') + '" data-kact="team-preset" data-preset="' + p[0] + '">' + p[1] + '</button>';
      }).join('') +
    '</div>';

    var html = '<div class="kpi-section" style="margin-top:16px;">' +
      '<div class="kpi-section-title">Per-person report <span class="kpi-period">' +
      esc(periodLabel()) + '</span></div>' +
      '<div class="kpi-hint">Credited to whoever scheduled the interview. Select a row to scope ' +
      'the whole dashboard to that person. Filter data by date range below or click a quick preset to view reports for any period.</div>' +
      '<div class="kpi-team-bar" style="flex-wrap:wrap;gap:10px">' +
        '<input class="kpi-search" id="kpi-team-q" data-kact="team-search" type="search" ' +
        'placeholder="Search a person by name or email…" value="' + esc(q) + '">' +
        '<select class="kpi-filter-select" data-kact="team-attr" title="Attribution">' +
          ATTR_OPTS.map(function (o) {
            return '<option value="' + o[0] + '"' + (state.teamAttr === o[0] ? ' selected' : '') +
              '>' + o[1] + '</option>';
          }).join('') +
        '</select>' +
        '<label class="kpi-toggle"><input type="checkbox" data-kact="team-active"' +
        (state.teamActiveOnly ? ' checked' : '') + '>With activity only</label>' +
        counted +
        presetHtml +
      '</div>' +
      // The period lives in Edit Filters too, but an export and table view are asked for by
      // date far more often than the whole dashboard is re-scoped — so the
      // dates sit on the report itself with quick view & download actions.
      '<div class="kpi-team-bar" style="flex-wrap:wrap;gap:10px;background:var(--bg2,#f8fafc);border:1px solid var(--border,#e5e7eb);padding:10px 14px;border-radius:10px;">' +
        '<span class="kpi-dl-lbl" style="font-weight:600;color:var(--text1,#111)">📅 Date Filter:</span>' +
        '<span class="kpi-dl-lbl">From</span>' +
        '<input type="date" class="kpi-date" data-kact="team-from" title="From" value="' +
        esc(state.from || '') + '">' +
        '<span class="kpi-dl-lbl">to</span>' +
        '<input type="date" class="kpi-date" data-kact="team-to" title="To" value="' +
        esc(state.to || '') + '">' +
        '<button class="kpi-dl kpi-apply-btn" data-kact="team-apply-dates" type="button" title="View report data for this date range">🔍 View Report</button>' +
        ((state.from || state.to || (state.range && state.range !== 'all'))
          ? '<button class="kpi-dl" data-kact="team-clear-dates" type="button" title="Reset date filters">✕ Reset</button>'
          : '') +
        '<button class="kpi-dl" style="margin-left:auto" data-kact="team-download" type="button" ' +
        'title="Download this report as CSV">⭳ Download CSV</button>' +
      '</div>';

    return html + '<div id="kpi-team-results">' + renderTeamResults(rows, q) + '</div></div>';
  }

  function teamTotals(stats) {
    var totalInterviews = stats.reduce(function (s, r) { return s + r.total; }, 0);
    var totalSelected   = stats.reduce(function (s, r) { return s + r.selected; }, 0);
    var people = stats.filter(function (r) { return r.attributed && r.total > 0; }).length;
    var orgRate = totalInterviews > 0 ? (totalSelected / totalInterviews * 100).toFixed(1) : '0.0';
    return '<div class="kpi-cards" style="margin-bottom:20px">' +
      kpiCard('People Credited', people, '', 'blue', null, 'team:') +
      kpiCard('Org Shortlist Rate', orgRate + '%', '', 'green', null, 'team:selected') +
      kpiCard('Total Scheduled', totalInterviews, '', 'indigo', null, 'team:scheduled') +
      kpiCard('Total Selected', totalSelected, 'across team', 'green', null, 'team:selected') +
    '</div>';
  }

  function initTeamCharts(d) {
    if (!window.Chart) return;
    var colors = getThemeColors();
    var stats = teamRows(d).filter(function (r) { return r.attributed || r.total > 0; });
    if (!stats.length) stats = (d && d.recruiterStats) || [];

    var ctx = document.getElementById('chart-team-activity');
    if (!ctx) return;

    var existing = state.charts.find(function(c) { return c.canvas && c.canvas.id === 'chart-team-activity'; });
    if (existing) {
      try { existing.destroy(); } catch (_) {}
      state.charts = state.charts.filter(function(c) { return !c.canvas || c.canvas.id !== 'chart-team-activity'; });
    }

    if (!stats.length) return;

    var metricMode = state.teamMetric || 'all';
    var isHorizontal = state.teamChartMode === 'horizontal';
    var labels = stats.map(personName);
    var datasets = [];

    if (metricMode === 'rate') {
      var rateData = stats.map(function(x) { return x.shortlistRate || 0; });
      var rateColors = rateData.map(function(v) {
        return v >= 40 ? colors.success : (v >= 20 ? colors.warning : colors.danger);
      });
      datasets = [{
        label: 'Shortlist Rate (%)',
        data: rateData,
        backgroundColor: rateColors,
        borderRadius: 5,
        borderWidth: 1,
        borderColor: colors.cardBg
      }];
    } else if (metricMode === 'scores') {
      datasets = [{
        label: 'Avg Candidate Score (out of 100)',
        data: stats.map(function(x) { return x.avgScore || 0; }),
        backgroundColor: colors.accent,
        borderRadius: 5,
        borderWidth: 1,
        borderColor: colors.cardBg
      }];
    } else if (metricMode === 'outcomes') {
      datasets = [
        {
          label: 'Selected',
          data: stats.map(function(x) { return x.selected || 0; }),
          backgroundColor: colors.success,
          borderRadius: 4
        },
        {
          label: 'Rejected',
          data: stats.map(function(x) { return x.rejected || 0; }),
          backgroundColor: colors.danger,
          borderRadius: 4
        },
        {
          label: 'Awaiting Outcome',
          data: stats.map(function(x) { return x.pending || 0; }),
          backgroundColor: colors.warning,
          borderRadius: 4
        }
      ];
    } else {
      // 'all' — Full Funnel Metrics Breakdown
      datasets = [
        {
          label: 'Scheduled',
          data: stats.map(function(x) { return x.total || 0; }),
          backgroundColor: 'rgba(99, 102, 241, 0.75)',
          borderRadius: 4
        },
        {
          label: 'Invited',
          data: stats.map(function(x) { return x.invited || 0; }),
          backgroundColor: 'rgba(6, 182, 212, 0.75)',
          borderRadius: 4
        },
        {
          label: 'Completed',
          data: stats.map(function(x) { return x.completed || 0; }),
          backgroundColor: 'rgba(168, 85, 247, 0.75)',
          borderRadius: 4
        },
        {
          label: 'Selected',
          data: stats.map(function(x) { return x.selected || 0; }),
          backgroundColor: colors.success,
          borderRadius: 4
        },
        {
          label: 'Rejected',
          data: stats.map(function(x) { return x.rejected || 0; }),
          backgroundColor: colors.danger,
          borderRadius: 4
        },
        {
          label: 'Awaiting Outcome',
          data: stats.map(function(x) { return x.pending || 0; }),
          backgroundColor: colors.warning,
          borderRadius: 4
        }
      ];
    }

    var chart = new Chart(ctx, {
      type: 'bar',
      data: {
        labels: labels,
        datasets: datasets
      },
      options: barOptions(colors, true, isHorizontal)
    });
    state.charts.push(chart);
  }

  /* ── inject trigger button ─────────────────────────────────────────────── */
  function injectButton() {
    var existing = document.getElementById(BTN_ID);
    // Neither KPI scope granted → no dashboard at all. Re-checked on every pass
    // because permissions arrive asynchronously (and can change on re-login).
    if (!canOwn()) {
      if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
      if (document.getElementById(OVERLAY_ID)) close();
      return;
    }
    if (existing) {
      // React mounts the Filters toolbar after our first pass, so a button that
      // landed in the fallback spot has to be moved once its real home appears.
      // isHomed() is O(1) — findFiltersButton() walks every button on the page
      // and this runs on DOM mutations.
      if (isHomed(existing)) return;
      var home = findFiltersButton();
      if (home && home.parentNode) home.parentNode.insertBefore(existing, home.nextSibling);
      return;
    }

    injectStyle();
    var btn = document.createElement('button');
    btn.id = BTN_ID;
    btn.innerHTML = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" style="flex-shrink:0"><rect x="1" y="3" width="14" height="10" rx="1.5"/><path d="M5 10V8M8 10V6M11 10V7" stroke-linecap="round"/></svg>KPI Dashboard';
    btn.addEventListener('click', function (e) {
      e.stopPropagation();
      if (document.getElementById(OVERLAY_ID)) dismiss(); else open();
    });

    // Preferred home: immediately after the page's own "Filters" button, so the
    // dashboard opens from the toolbar it belongs to rather than the global
    // topbar (where it sat next to the avatar on every recruitment screen).
    var filters = findFiltersButton();
    if (filters && filters.parentNode) {
      filters.parentNode.insertBefore(btn, filters.nextSibling);
      return;
    }

    // Fallback for screens that render no Filters control.
    var selectors = [
      '[data-route*="recruit"] .page-header',
      '[class*="recruit"] .page-actions',
      '[class*="recruit"] .topbar-actions',
      '.page-header .page-actions',
      '.page-header',
    ];
    for (var i = 0; i < selectors.length; i++) {
      var target = document.querySelector(selectors[i]);
      if (target) { target.appendChild(btn); return; }
    }
  }

  /* The Filters control is rendered by the React bundle with no stable class or
     id, so match it on its label. The bundle prefixes the text with a
     non-breaking space ( Filters), hence the whitespace normalisation. */
  function isFiltersButton(el) {
    return !!el && el.id !== BTN_ID &&
      (el.textContent || '').replace(/\s+/g, ' ').trim() === 'Filters';
  }

  function findFiltersButton() {
    var buttons = document.querySelectorAll('button');
    for (var i = 0; i < buttons.length; i++) {
      if (isFiltersButton(buttons[i])) {
        buttons[i].classList.add('hrms-toolbar-btn');
        return buttons[i];
      }
    }
    return null;
  }

  /* Already sitting right after Filters? Determined from the actual sibling
     rather than a flag set once, so a React re-render that swaps the Filters
     node out is detected and corrected on the next pass. */
  function isHomed(btn) {
    return !!btn && isFiltersButton(btn.previousElementSibling);
  }

  window.__hrmsOpenRecruitKPI = open;

  function tryMount() {
    var path = window.location.pathname + window.location.hash;
    if (document.getElementById(OVERLAY_ID) && state.openPath !== path) close();
    // Bench Sales / Work Submissions live under /recruit/ but have their own KPI Dashboard (hrms-bench-kpi.js).
    var onRecruit = /recruit|job|interview/i.test(path) && !/\/recruit\/bench-/i.test(path);
    if (onRecruit) {
      injectButton();
    } else {
      var btn = document.getElementById(BTN_ID);
      if (btn) btn.parentNode.removeChild(btn);
    }
  }

  function boot() {
    tryMount();
    try {
      var savedOpenPath = sessionStorage.getItem(OPEN_KEY);
      var currentPath = window.location.pathname + window.location.hash;
      if (savedOpenPath && savedOpenPath === currentPath) { var back = restoreView(); open(back); }
      else if (savedOpenPath) sessionStorage.removeItem(OPEN_KEY);
    } catch (error) {
      console.warn('[Recruit KPI] Could not restore dashboard state:', error);
    }
    // __hrmsCan fails open until /api/me/permissions answers, so re-evaluate the
    // moment the real grants land — otherwise the button lingers for a user who
    // turns out to have neither KPI scope.
    window.addEventListener('hrmsPermsLoaded', function () {
      tryMount();
      if (!document.getElementById(OVERLAY_ID)) return;
      // Overlay is open: if Org View turns out not to be granted, drop back to
      // My View and redraw rather than leaving a scope the server will 403.
      if (!canOrg() && state.scope === 'all') {
        state.scope = 'me';
        state.interviewer = '';
        state.dept = '';
        if (state.tab === 'jobs' || state.tab === 'team') state.tab = 'overview';
      }
      buildShell();
      loadAndRender();
    });
    var lastPath = window.location.pathname + window.location.hash;
    setInterval(function () {
      var current = window.location.pathname + window.location.hash;
      if (current !== lastPath) {
        lastPath = current;
        setTimeout(tryMount, 300);
      }
    }, 500);
    // Re-run while the button is missing OR still parked in the fallback spot —
    // the Filters toolbar mounts after we do, and only a later pass can move the
    // button next to it. Trailing-debounced so a React render storm costs one
    // pass per frame, and injectButton() early-returns once it is settled.
    var pending = false;
    var obs = new MutationObserver(function () {
      if (isHomed(document.getElementById(BTN_ID))) return;
      if (pending) return;
      pending = true;
      requestAnimationFrame(function () { pending = false; tryMount(); });
    });
    obs.observe(document.body, { childList: true, subtree: true });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

})();
