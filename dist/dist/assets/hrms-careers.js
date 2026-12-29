/**
 * hrms-careers.js  v1
 * Job Applications inbox — /recruit/applications (list) and /recruit/applications/<id> (detail drawer).
 * Applications arrive from the public careers page (/careers) and the embeddable widget.
 *
 * Mounted through HRMSSidecar (hrms-sidecar.js); React-owned DOM is never touched.
 *
 * Backend: hrms_plus/careers.py
 *   GET   /api/recruit/applications?job&status&source&from&to&q&minScore&hideKnockedOut&sort&customField&customValue
 *         list (no resume body); sort = newest | oldest | score_desc | score_asc
 *   GET   /api/recruit/applications/export                         CSV of the same filters (max 5000 rows)
 *   POST  /api/recruit/applications/bulk                           {ids, action: screening|reject, note}
 *   GET   /api/recruit/applications/meta                           jobs, statuses, transitions, permissions
 *   GET/PATCH /api/recruit/applications/<id>                       detail / {status, note}
 *   GET   /api/recruit/applications/<id>/resume[?inline=1]         file (audited; PDF inline only)
 *   POST  /api/recruit/applications/<id>/score                     Resume Scoring engine
 *   GET/POST /api/recruit/applications/<id>/notes                  internal notes with @mentions
 *   POST  /api/recruit/applications/<id>/resume-bank               save the resume to the Resume Bank
 *   POST  /api/recruit/applications/<id>/onboard                   onboarding candidate (hired)
 *   GET/PUT /api/recruit/careers/settings                          careers page settings
 */
(function () {
  'use strict';
  if (window.__hrmsCareersLoaded) return;
  window.__hrmsCareersLoaded = true;

  var BASE = '/recruit/applications';
  var STYLE_ID = 'hrms-careers-style';
  var SC = null;
  var STATUS_LABEL = { 'new': 'New', screening: 'Screening', interview: 'Interview', offer: 'Offer', hired: 'Hired', rejected: 'Rejected', withdrawn: 'Withdrawn' };
  var STATUS_CLS = { 'new': 'cr-c-accent', screening: 'cr-c-warn', interview: 'cr-c-warn', offer: 'cr-c-accent', hired: 'cr-c-success', rejected: 'cr-c-danger', withdrawn: 'cr-c-muted' };
  var SOURCE_LABEL = { careers: 'Careers page', widget: 'Eversoft IT Website', referral: 'Referral', manual: 'Manual' };
  var APPLICATION_PRESETS = [
    ['all', 'All Applications'], ['open', 'Active (not Hired/Rejected/Withdrawn)'],
    ['new', 'New'], ['screening', 'Screening'], ['interview', 'Interview'], ['offer', 'Offer'],
    ['hired', 'Hired'], ['rejected', 'Rejected'], ['withdrawn', 'Withdrawn']
  ];
  var APPLICATION_CUSTOM_FIELDS = [
    ['fullName', 'Applicant name'], ['email', 'Email'], ['phone', 'Phone'],
    ['jobTitle', 'Job title'], ['sourceDetail', 'Source details'],
    ['status', 'Status'], ['location', 'Location']
  ];
  var ICON_FILTERS = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
    'stroke-width="2" stroke-linecap="round" style="vertical-align:-2px;margin-right:6px"><line x1="4" y1="7" x2="20" y2="7"/>' +
    '<circle cx="9" cy="7" r="2.4" fill="var(--bg2,#141b26)"/><line x1="4" y1="17" x2="20" y2="17"/>' +
    '<circle cx="15" cy="17" r="2.4" fill="var(--bg2,#141b26)"/></svg>';
  var FILTERS_LABEL = 'Filters​';
  var filterDrawerKey = null;
  var state = {
    root: null, meta: null, token: 0, searchTimer: null, list: [], detailId: null,
    filters: { status: 'open', job: '', jobs: null, source: '', sources: null, from: '', to: '', q: '', minScore: '', hideKo: false, sort: 'newest', customFilters: [] },
    selected: {},
    view: pref('view', 'list'), blind: pref('blind', '') === '1'
  };
  /* Per-viewer conveniences: list or board, blind review on/off. */
  function pref(k, d) { try { var v = localStorage.getItem('hrms-careers:' + k); return v == null ? d : v; } catch (_) { return d; } }
  function setPref(k, v) { try { localStorage.setItem('hrms-careers:' + k, v); } catch (_) {} }
  function blindQ(first) { return state.blind ? (first ? '?' : '&') + 'blind=1' : ''; }

  function esc(s) { return SC.esc(s); }
  function api(url, opts) { return SC.api(url, opts); }
  function fmtDate(v, time) {
    if (!v) return '—';
    try { if (window.HRMSCompany && window.HRMSCompany.date) return window.HRMSCompany.date(v, time ? { time: true } : undefined); } catch (_) {}
    return String(v).slice(0, time ? 16 : 10).replace('T', ' ');
  }
  function badge(text, cls) { return '<span class="cr-badge ' + (cls || 'cr-c-muted') + '">' + esc(text) + '</span>'; }
  function statusBadge(s) { return badge(STATUS_LABEL[s] || s, STATUS_CLS[s]); }

  /* ── style ─────────────────────────────────────────────────────────────── */
  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var css = [
      '.cr-page{max-width:1280px;margin:0 auto;color:var(--text)}',
      '.cr-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;margin-bottom:16px;flex-wrap:wrap}',
      '.cr-h1{font-size:20px;font-weight:700;margin:0}',
      '.cr-sub{font-size:13px;color:var(--text3);margin-top:4px}',
      '.cr-btns{display:flex;gap:8px;flex-wrap:wrap;align-items:center}',
      '.cr-link{display:inline-flex;align-items:center;gap:6px;padding:7px 12px;border:1px solid var(--border2);border-radius:8px;color:var(--text2);text-decoration:none;font-size:13px;background:var(--bg2);cursor:pointer;font-family:inherit}',
      '.cr-link:hover{border-color:var(--accent);color:var(--accent)}',
      '.cr-tabs{display:flex;gap:4px;border-bottom:1px solid var(--border2);margin-bottom:14px;overflow-x:auto}',
      '.cr-tab{background:none;border:none;border-bottom:2px solid transparent;padding:9px 12px;font-size:13px;font-weight:600;color:var(--text3);cursor:pointer;font-family:inherit;margin-bottom:-1px;white-space:nowrap}',
      '.cr-tab.on{color:var(--accent);border-bottom-color:var(--accent)}',
      '.cr-tab i{font-style:normal;font-weight:600;font-size:11px;margin-left:5px;padding:1px 7px;border-radius:999px;background:var(--bg3);color:var(--text2)}',
      '.cr-filter-btn.active{border-color:var(--accent);color:var(--accent)}',
      '.cr-filter-count{display:inline-flex;align-items:center;justify-content:center;min-width:17px;height:17px;padding:0 4px;border-radius:999px;background:var(--accent);color:#fff;font-size:10px;font-weight:700}',
      '.cr-filters{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:14px}',
      '.cr-filters .input-field{width:auto;min-width:140px;padding:7px 10px}',
      '.cr-filters .cr-search{flex:1;min-width:200px}',
      '.cr-filter-bg{position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:1010;display:flex;justify-content:flex-end}',
      '.cr-filter-drawer{display:flex;flex-direction:column;background:var(--bg2);border-left:1px solid var(--border2);width:min(500px,100%);height:100%;color:var(--text);box-shadow:-8px 0 24px rgba(0,0,0,.18)}',
      '.cr-filter-h{display:flex;flex:0 0 auto;justify-content:space-between;align-items:center;gap:12px;padding:18px 22px;border-bottom:1px solid var(--border2)}',
      '.cr-filter-h h2{font-size:18px;margin:0}',
      '.cr-filter-h .cr-x{display:inline-flex;align-items:center;justify-content:center;flex:none;border:0;background:none;color:var(--text2);font-size:24px;line-height:1;cursor:pointer;padding:0 4px}',
      '.cr-filter-body{flex:1 1 auto;min-height:0;overflow-y:auto;padding:6px 22px 16px}',
      '.cr-filter-sec{font-size:11px;font-weight:700;letter-spacing:.6px;text-transform:uppercase;color:var(--text3);margin:16px 0 8px}',
      '.cr-filter-list{background:var(--bg2);border:1px solid var(--border2);border-radius:9px;padding:6px 10px;max-height:190px;overflow-y:auto}',
      '.cr-filter-list label{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--text);padding:5px 2px;cursor:pointer}',
      '.cr-filter-list input,.cr-filter-presets input{width:15px;height:15px;accent-color:var(--accent);cursor:pointer;flex-shrink:0}',
      '.cr-filter-empty{padding:7px 2px;color:var(--text3);font-size:12px}',
      '.cr-filter-presets{display:grid;gap:8px}',
      '.cr-filter-presets label{display:flex;align-items:center;gap:10px;background:var(--bg2);border:1px solid var(--border2);border-radius:8px;padding:9px 12px;font-size:13px;color:var(--text);cursor:pointer}',
      '.cr-filter-presets label:hover{border-color:var(--accent)}',
      '.cr-filter-row{display:flex;gap:6px;margin-bottom:6px}',
      '.cr-filter-row select,.cr-filter-row input{flex:1;min-width:0;background:var(--bg2);border:1px solid var(--border2);border-radius:7px;color:var(--text);font:inherit;font-size:12px;padding:7px 8px}',
      '.cr-filter-remove{flex:0 0 auto;width:30px;background:var(--bg2);border:1px solid var(--border2);border-radius:7px;color:var(--danger);cursor:pointer}',
      '.cr-filter-add{color:var(--accent);font-size:12.5px;font-weight:700;cursor:pointer;background:none;border:none;padding:12px 0 4px}',
      '.cr-filter-footer{display:flex;flex:0 0 auto;gap:8px;padding:14px 22px;border-top:1px solid var(--border2);background:var(--bg2)}',
      '.cr-filter-footer button{display:flex;align-items:center;justify-content:center;flex:1;min-width:0}',
      '.cr-filter-reset{border-color:var(--danger);color:var(--danger)}',
      '.cr-filter-reset:hover{border-color:var(--danger);color:var(--danger)}',
      '@media (max-width:640px){.cr-filter-h,.cr-filter-body,.cr-filter-footer{padding-left:16px;padding-right:16px}.cr-filter-row{gap:4px}}',
      '.cr-table-wrap{overflow-x:auto}',
      '.cr-table{width:100%;border-collapse:collapse;font-size:13px}',
      '.cr-table th{text-align:left;font-size:10px;font-weight:700;color:var(--text3);text-transform:uppercase;letter-spacing:.8px;padding:8px 10px;border-bottom:1px solid var(--border2);white-space:nowrap}',
      '.cr-table td{padding:10px;border-bottom:1px solid var(--border);vertical-align:middle}',
      '.cr-phone-col{width:150px;white-space:nowrap}',
      '.cr-table tbody tr{cursor:pointer}',
      '.cr-table tbody tr:hover td,.cr-table tbody tr:focus td{background:var(--bg3)}',
      '.cr-name{font-weight:600}',
      '.cr-muted{color:var(--text3)}',
      '.cr-nowrap{white-space:nowrap}',
      '.cr-badge{display:inline-block;padding:2px 9px;border-radius:999px;font-size:11px;font-weight:600;white-space:nowrap;border:1px solid transparent}',
      '.cr-c-accent{color:var(--accent);background:color-mix(in srgb,var(--accent) 13%,transparent)}',
      '.cr-c-success{color:var(--success);background:color-mix(in srgb,var(--success) 13%,transparent)}',
      '.cr-c-warn{color:var(--warn);background:color-mix(in srgb,var(--warn) 15%,transparent)}',
      '.cr-c-danger{color:var(--danger);background:color-mix(in srgb,var(--danger) 13%,transparent)}',
      '.cr-c-muted{color:var(--text2);background:var(--bg3);border-color:var(--border2)}',
      '.cr-empty{padding:40px 10px;text-align:center;color:var(--text3);font-size:13px}',
      '.cr-err{padding:10px 12px;border-radius:8px;color:var(--danger);background:color-mix(in srgb,var(--danger) 10%,transparent);font-size:13px;margin-bottom:12px}',
      '.cr-warn{padding:10px 12px;border-radius:8px;font-size:13px;line-height:1.5;margin-bottom:12px;color:var(--text);background:color-mix(in srgb,var(--warn) 14%,transparent);border:1px solid color-mix(in srgb,var(--warn) 45%,transparent)}',
      '.cr-warn ul{margin:6px 0 6px 18px;padding:0}',
      '.cr-ok{padding:10px 12px;border-radius:8px;color:var(--success);background:color-mix(in srgb,var(--success) 12%,transparent);font-size:13px;margin-bottom:12px}',
      '.cr-drawer-bg{position:fixed;inset:0;background:rgba(0,0,0,.4);z-index:1000;display:flex;justify-content:flex-end}',
      '.cr-drawer{background:var(--bg2);border-left:1px solid var(--border2);width:560px;max-width:100%;height:100%;overflow-y:auto;padding:20px 22px;color:var(--text);box-shadow:-8px 0 24px rgba(0,0,0,.18)}',
      '.cr-dh{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:12px}',
      '.cr-dh h2{font-size:18px;margin:0}',
      '.cr-x{background:none;border:none;color:var(--text2);font-size:22px;line-height:1;cursor:pointer;padding:2px 6px}',
      '.cr-sec{border-top:1px solid var(--border);padding-top:14px;margin-top:14px}',
      '.cr-sec h3{font-size:11px;font-weight:700;color:var(--text3);text-transform:uppercase;letter-spacing:.8px;margin:0 0 10px}',
      '.cr-kv{display:flex;justify-content:space-between;gap:10px;font-size:13px;padding:5px 0}',
      '.cr-kv span:first-child{color:var(--text3);flex:none}',
      '.cr-kv span:last-child{text-align:right;word-break:break-word}',
      '.cr-kv a{color:var(--accent)}',
      '.cr-pre{white-space:pre-wrap;font-size:13px;line-height:1.55;word-break:break-word}',
      '.cr-pipe{display:flex;gap:4px;flex-wrap:wrap;margin-bottom:10px}',
      '.cr-step{font-size:11px;padding:3px 9px;border-radius:999px;border:1px solid var(--border2);color:var(--text3)}',
      '.cr-step.on{border-color:var(--accent);color:var(--accent);font-weight:700}',
      '.cr-step.done{color:var(--success);border-color:color-mix(in srgb,var(--success) 50%,transparent)}',
      '.cr-score{display:flex;gap:14px;align-items:center}',
      '.cr-score b{font-size:28px}',
      '.cr-hist{font-size:12px;color:var(--text3);padding:4px 0;border-bottom:1px dashed var(--border)}',
      '.cr-hist:last-child{border-bottom:none}',
      '.cr-modal{background:var(--bg2);border:1px solid var(--border2);border-radius:12px;width:100%;max-width:760px;padding:22px;color:var(--text);max-height:92vh;overflow:auto;margin:auto}',
      '.cr-modal-bg{position:fixed;inset:0;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;z-index:1001;padding:16px}',
      '.cr-modal h3{margin:0 0 14px;font-size:16px}',
      '.cr-field{margin-bottom:12px}',
      '.cr-field label{display:block;font-size:11px;font-weight:600;color:var(--text3);margin-bottom:5px;text-transform:uppercase;letter-spacing:.6px}',
      '.cr-check{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--text);margin-bottom:8px;cursor:pointer}',
      '.cr-row2{display:grid;grid-template-columns:1fr 1fr;gap:12px}',
      '.cr-hint{font-size:11.5px;color:var(--text3);margin-top:4px}',
      '.cr-code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12px;min-height:84px;resize:vertical}',
      '.cr-q{display:grid;grid-template-columns:2fr 1fr auto auto;gap:8px;align-items:center;margin-bottom:8px}',
      '.cr-q .cr-qopts{grid-column:1/-1}',
      '.cr-busy{opacity:.6;pointer-events:none}',
      '.cr-seg{display:inline-flex;border:1px solid var(--border2);border-radius:8px;overflow:hidden}',
      '.cr-seg button{background:var(--bg2);border:none;padding:7px 12px;font:inherit;font-size:13px;color:var(--text2);cursor:pointer}',
      '.cr-seg button[aria-pressed="true"]{background:var(--accent);color:#fff}',
      '.cr-board{display:grid;grid-template-columns:repeat(5,minmax(200px,1fr));gap:10px;overflow-x:auto;padding:12px}',
      '.cr-col{background:var(--bg3);border-radius:10px;padding:8px;min-height:180px;display:flex;flex-direction:column;gap:8px;border:2px dashed transparent}',
      '.cr-col.over{border-color:var(--accent)}',
      '.cr-col.nodrop{opacity:.55}',
      '.cr-col h4{margin:2px 4px 2px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.6px;color:var(--text3);display:flex;justify-content:space-between}',
      '.cr-cardk{background:var(--bg2);border:1px solid var(--border2);border-radius:9px;padding:9px 10px;cursor:grab;font-size:12.5px;display:grid;gap:4px}',
      '.cr-cardk:hover,.cr-cardk:focus{border-color:var(--accent);outline:none}',
      '.cr-cardk.drag{opacity:.4}',
      '.cr-flags{display:flex;gap:4px;flex-wrap:wrap}',
      '.cr-closed{padding:0 12px 12px;font-size:12px;color:var(--text3)}',
      '.cr-ko{display:grid;grid-template-columns:auto 1fr 1fr;gap:8px;align-items:center;grid-column:1/-1;font-size:12px;color:var(--text3)}',
      '.cr-pager{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;padding:12px 4px;font-size:12px;color:var(--text2)}',
      '.cr-pager-nav{display:flex;gap:5px;flex-wrap:wrap}',
      '.cr-pager-nav button{background:var(--bg3);border:1px solid var(--border2);color:var(--text);padding:4px 10px;border-radius:5px;cursor:pointer;font:inherit;font-size:12px}',
      '.cr-pager-nav button.on{background:var(--accent);border-color:var(--accent);color:#fff}',
      '.cr-pager-nav button:disabled{opacity:.4;cursor:not-allowed}',
      '.cr-mention{background:color-mix(in srgb,var(--accent) 18%,transparent);color:var(--accent);border-radius:4px;padding:0 3px;font-weight:600}',
      '.cr-bulk{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:10px 4px}',
      '.cr-chk{width:auto;margin:0}',
      '@media (max-width:640px){.cr-row2{grid-template-columns:1fr}.cr-drawer{padding:16px}.cr-filters .input-field{flex:1 1 140px}.cr-q{grid-template-columns:1fr 1fr}}'
    ].join('\n');
    var st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = css;
    document.head.appendChild(st);
  }

  /* ── list ───────────────────────────────────────────────────────────────── */
  function shell(root) {
    var f = state.filters;
    root.innerHTML =
      '<div class="cr-page">' +
        '<div class="cr-head"><div><h1 class="cr-h1">Job Applications</h1>' +
        '<div class="cr-sub">Applications from your careers page and website widget.</div></div>' +
        '<div class="cr-btns">' +
        '<button type="button" class="btn-primary btn-sm" data-cr="add" style="display:none">+ Add application</button>' +
        '<button type="button" class="cr-link" data-cr="referral">Referral link</button>' +
        '<button type="button" class="cr-link cr-filter-btn" data-cr="filters" title="Edit Filters" aria-label="Edit filters">' + ICON_FILTERS + FILTERS_LABEL + '</button>' +
        '<a class="cr-link" href="/careers" target="_blank" rel="noopener">View careers page ↗</a>' +
        '<a class="cr-link" href="/my-interviews" data-cr="myiv">My interviews</a>' +
        '<button type="button" class="cr-link" data-cr="export" title="Download the applications matching these filters">Export CSV</button>' +
        '<button type="button" class="cr-link" data-cr="setup">Hiring setup</button>' +
        '<button type="button" class="cr-link" data-cr="settings">Careers settings &amp; embed code</button></div></div>' +
        '<div class="cr-tabs" role="tablist" data-cr="tabs"></div>' +
        '<div class="cr-filters">' +
          '<input class="input-field cr-search" type="search" placeholder="Search name, email or phone" aria-label="Search applications" data-cr="q" value="' + esc(f.q) + '">' +
          '<select class="input-field" data-cr="job" aria-label="Job"><option value="">All jobs</option></select>' +
          '<select class="input-field" data-cr="source" aria-label="Source"><option value="">All sources</option>' +
            Object.keys(SOURCE_LABEL).map(function (k) { return '<option value="' + k + '"' + (f.source === k ? ' selected' : '') + '>' + SOURCE_LABEL[k] + '</option>'; }).join('') +
          '</select>' +
          '<input class="input-field" type="date" data-cr="from" aria-label="Applied from" value="' + esc(f.from) + '">' +
          '<input class="input-field" type="date" data-cr="to" aria-label="Applied to" value="' + esc(f.to) + '">' +
          '<input class="input-field" type="number" min="0" max="100" placeholder="Min score" aria-label="Minimum resume score" data-cr="minScore" value="' + esc(f.minScore) + '" style="width:120px">' +
          '<select class="input-field" data-cr="sort" aria-label="Sort">' + [['newest', 'Newest first'], ['oldest', 'Oldest first'], ['score_desc', 'Score: high to low'], ['score_asc', 'Score: low to high']].map(function (o) { return '<option value="' + o[0] + '"' + (f.sort === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select>' +
          '<label class="cr-check" style="margin:0"><input type="checkbox" data-cr="hideKo"' + (f.hideKo ? ' checked' : '') + '> Hide knocked-out</label>' +
          '<div class="cr-seg" role="group" aria-label="Layout"><button type="button" data-view="list" aria-pressed="' + (state.view !== 'board') + '">List</button><button type="button" data-view="board" aria-pressed="' + (state.view === 'board') + '">Board</button></div>' +
          '<label class="cr-check" style="margin:0" title="Hide names, contact details and the resume file while screening"><input type="checkbox" data-cr="blind"' + (state.blind ? ' checked' : '') + '> Blind review</label>' +
        '</div>' +
        '<div data-cr="msg"></div>' +
        '<div class="card cr-table-wrap" data-cr="list"><div class="cr-empty">Loading…</div></div>' +
      '</div>';
    fillJobs();
    fillSources();
    updateFilterButton();
    var q = root.querySelector('[data-cr="q"]');
    q.addEventListener('input', function () {
      clearTimeout(state.searchTimer);
      state.searchTimer = setTimeout(function () { f.q = q.value.trim(); load(); }, 300);
    });
    ['job', 'source', 'from', 'to'].forEach(function (k) {
      root.querySelector('[data-cr="' + k + '"]').addEventListener('change', function (e) {
        if (k === 'job') {
          if (e.target.value === '__multiple' || e.target.value === '__none') return;
          f.jobs = null;
        } else if (k === 'source') {
          if (e.target.value === '__multiple' || e.target.value === '__none') return;
          f.sources = null;
        }
        f[k] = e.target.value;
        updateFilterButton();
        load();
      });
    });
    root.querySelector('[data-cr="add"]').addEventListener('click', openAddModal);
    root.querySelector('[data-cr="referral"]').addEventListener('click', openReferralModal);
    root.querySelector('[data-cr="filters"]').addEventListener('click', openFiltersDrawer);
    var ms = root.querySelector('[data-cr="minScore"]');
    ms.addEventListener('input', function () {
      clearTimeout(state.searchTimer);
      state.searchTimer = setTimeout(function () {
        f.minScore = ms.value === '' ? '' : String(Math.min(100, Math.max(0, parseInt(ms.value, 10) || 0)));
        updateFilterButton();
        load();
      }, 400);
    });
    root.querySelector('[data-cr="sort"]').addEventListener('change', function (e) { f.sort = e.target.value; load(); });
    root.querySelector('[data-cr="hideKo"]').addEventListener('change', function (e) { f.hideKo = e.target.checked; updateFilterButton(); load(); });
    root.querySelector('[data-cr="export"]').addEventListener('click', exportCsv);
    root.querySelector('[data-cr="settings"]').addEventListener('click', openSettings);
    root.querySelector('[data-cr="setup"]').addEventListener('click', function () { if (window.HRMSAts) window.HRMSAts.setup(state.meta); });
    root.querySelector('[data-cr="myiv"]').addEventListener('click', function (e) { e.preventDefault(); SC.go('/my-interviews'); });
    root.querySelectorAll('[data-view]').forEach(function (b) {
      b.addEventListener('click', function () {
        state.view = b.getAttribute('data-view'); setPref('view', state.view);
        root.querySelectorAll('[data-view]').forEach(function (x) { x.setAttribute('aria-pressed', String(x === b)); });
        load();
      });
    });
    root.querySelector('[data-cr="blind"]').addEventListener('change', function (e) {
      state.blind = e.target.checked; setPref('blind', state.blind ? '1' : '0'); load();
      if (state.detailId) openDrawer(state.detailId);
    });
  }

  function renderTabs(counts) {
    var el = state.root && state.root.querySelector('[data-cr="tabs"]');
    if (!el) return;
    counts = counts || {};
    var open = (counts['new'] || 0) + (counts.screening || 0) + (counts.interview || 0) + (counts.offer || 0);
    var all = 0; Object.keys(counts).forEach(function (k) { all += counts[k] || 0; });
    var tabs = [['open', 'Open', open]].concat(['new', 'screening', 'interview', 'offer', 'hired', 'rejected', 'withdrawn'].map(function (s) { return [s, STATUS_LABEL[s], counts[s] || 0]; })).concat([['', 'All', all]]);
    el.innerHTML = tabs.map(function (t) {
      var on = state.filters.status === t[0];
      return '<button type="button" role="tab" aria-selected="' + on + '" class="cr-tab' + (on ? ' on' : '') + '" data-st="' + t[0] + '">' + esc(t[1]) + '<i>' + t[2] + '</i></button>';
    }).join('');
    el.querySelectorAll('[data-st]').forEach(function (b) {
      b.addEventListener('click', function () { state.filters.status = b.getAttribute('data-st'); updateFilterButton(); load(); });
    });
  }

  function fillJobs() {
    if (!state.meta) return;
    var f = state.filters;
    var options = '<option value="">All jobs</option>' + (state.meta.jobs || []).map(function (j) {
      return '<option value="' + j.id + '"' + (String(f.job) === String(j.id) ? ' selected' : '') + '>' +
        esc(j.title + (j.code ? ' (' + j.code + ')' : '') + (/^active$/i.test(j.status || '') ? '' : ' · ' + j.status)) + '</option>';
    }).join('');
    var inlineSel = state.root && state.root.querySelector('[data-cr="job"]');
    if (f.jobs !== null) {
      if (!f.jobs.length) options = '<option value="__none" selected>No jobs selected</option>' + options;
      else if (f.jobs.length > 1) options = '<option value="__multiple" selected>' + f.jobs.length + ' jobs selected</option>' + options;
      else {
        options = '<option value="">All jobs</option>' + (state.meta.jobs || []).map(function (j) {
          return '<option value="' + j.id + '"' + (String(f.jobs[0]) === String(j.id) ? ' selected' : '') + '>' +
            esc(j.title + (j.code ? ' (' + j.code + ')' : '') + (/^active$/i.test(j.status || '') ? '' : ' · ' + j.status)) + '</option>';
        }).join('');
      }
    }
    if (inlineSel) inlineSel.innerHTML = options;
  }
  function fillSources() {
    var f = state.filters;
    var sel = state.root && state.root.querySelector('[data-cr="source"]');
    if (!sel) return;
    var options = '<option value="">All sources</option>' + Object.keys(SOURCE_LABEL).map(function (k) {
      return '<option value="' + k + '"' + (f.source === k ? ' selected' : '') + '>' + SOURCE_LABEL[k] + '</option>';
    }).join('');
    if (f.sources !== null) {
      if (!f.sources.length) options = '<option value="__none" selected>No sources selected</option>' + options;
      else if (f.sources.length > 1) options = '<option value="__multiple" selected>' + f.sources.length + ' sources selected</option>' + options;
      else {
        options = '<option value="">All sources</option>' + Object.keys(SOURCE_LABEL).map(function (k) {
          return '<option value="' + k + '"' + (f.sources[0] === k ? ' selected' : '') + '>' + SOURCE_LABEL[k] + '</option>';
        }).join('');
      }
    }
    sel.innerHTML = options;
  }

  function activeFilterCount() {
    var f = state.filters;
    return (f.job || f.jobs !== null ? 1 : 0) + (f.source || f.sources !== null ? 1 : 0) +
      (f.status && f.status !== 'open' ? 1 : 0) + [f.from, f.to, f.minScore].filter(Boolean).length +
      (f.hideKo ? 1 : 0) + (f.customFilters || []).filter(function (c) { return c.val; }).length;
  }
  function updateFilterButton() {
    var btn = state.root && state.root.querySelector('[data-cr="filters"]');
    if (!btn) return;
    var count = activeFilterCount(), badgeEl = btn.querySelector('.cr-filter-count');
    btn.classList.toggle('active', count > 0);
    if (count && badgeEl) badgeEl.textContent = count;
    else if (count) btn.insertAdjacentHTML('beforeend', '<span class="cr-filter-count">' + count + '</span>');
    else if (badgeEl) badgeEl.remove();
  }
  function syncInlineFilters() {
    if (!state.root) return;
    fillJobs();
    fillSources();
    ['from', 'to', 'minScore'].forEach(function (k) {
      var el = state.root.querySelector('[data-cr="' + k + '"]');
      if (el) el.value = state.filters[k];
    });
    var hideKo = state.root.querySelector('[data-cr="hideKo"]');
    if (hideKo) hideKo.checked = state.filters.hideKo;
  }
  function closeFiltersDrawer() {
    var bg = document.querySelector('.cr-filter-bg');
    if (bg && bg.parentNode) bg.parentNode.removeChild(bg);
    if (filterDrawerKey) {
      document.removeEventListener('keydown', filterDrawerKey, true);
      filterDrawerKey = null;
    }
  }
  function openFiltersDrawer() {
    closeFiltersDrawer();
    var f = state.filters;
    var jobs = (state.meta && state.meta.jobs || []).map(function (j) {
      return { id: String(j.id), label: j.title + (j.code ? ' (' + j.code + ')' : '') + (/^active$/i.test(j.status || '') ? '' : ' · ' + j.status) };
    });
    var sources = Object.keys(SOURCE_LABEL).map(function (key) { return { id: key, label: SOURCE_LABEL[key] }; });
    var selectedJobs = f.jobs !== null ? f.jobs.slice() : (f.job ? [String(f.job)] : jobs.map(function (j) { return j.id; }));
    var selectedSources = f.sources !== null ? f.sources.slice() : (f.source ? [f.source] : sources.map(function (s) { return s.id; }));
    var predef = f.status;
    var customs = (f.customFilters || []).map(function (c) { return { key: c.key, val: c.val }; });
    var bg = document.createElement('div');
    bg.className = 'cr-filter-bg';
    bg.innerHTML =
      '<aside class="cr-filter-drawer" role="dialog" aria-modal="true" aria-labelledby="cr-filter-title">' +
        '<div class="cr-filter-h"><h2 id="cr-filter-title">Edit Filters</h2>' +
          '<button type="button" class="cr-x" data-filter-close aria-label="Close filters">×</button></div>' +
        '<div class="cr-filter-body">' +
          '<div class="cr-filter-sec" style="margin-top:0">Job</div><div class="cr-filter-list" data-filter-jobs></div>' +
          '<div class="cr-filter-sec">Application Source</div><div class="cr-filter-list" data-filter-sources></div>' +
          '<div class="cr-filter-sec">Pre-Defined Filters</div>' +
          '<div class="cr-filter-presets">' + APPLICATION_PRESETS.map(function (p) {
            var value = p[0] === 'all' ? '' : p[0];
            return '<label><input type="radio" name="cr-filter-predef" value="' + value + '"' + (value === predef ? ' checked' : '') + '>' + esc(p[1]) + '</label>';
          }).join('') + '</div>' +
          '<div class="cr-filter-sec">Custom Filters</div><div data-filter-custom></div>' +
          '<button type="button" class="cr-filter-add" data-filter-add>+ Add Filter</button>' +
        '</div>' +
        '<div class="cr-filter-footer">' +
          '<button type="button" class="cr-link cr-filter-reset" data-filter-reset>Reset</button>' +
          '<button type="button" class="cr-link" data-filter-close>Cancel</button>' +
          '<button type="button" class="btn-primary" data-filter-apply>Apply Filter</button>' +
        '</div>' +
      '</aside>';
    document.body.appendChild(bg);
    function drawChoices(box, choices, selected, type, label) {
      if (!choices.length) {
        box.innerHTML = '<div class="cr-filter-empty">No ' + label.toLowerCase() + ' available.</div>';
        return;
      }
      box.innerHTML = '<label><input type="checkbox" data-filter-all' + (selected.length === choices.length ? ' checked' : '') + '> <b>(All selected)</b></label>' +
        choices.map(function (choice) {
          return '<label><input type="checkbox" data-filter-' + type + ' value="' + esc(choice.id) + '"' +
            (selected.indexOf(choice.id) !== -1 ? ' checked' : '') + '> ' + esc(choice.label) + '</label>';
        }).join('');
      box.querySelector('[data-filter-all]').addEventListener('change', function (e) {
        selected.splice(0, selected.length);
        if (e.target.checked) choices.forEach(function (choice) { selected.push(choice.id); });
        drawChoices(box, choices, selected, type, label);
      });
      box.querySelectorAll('[data-filter-' + type + ']').forEach(function (cb) {
        cb.addEventListener('change', function () {
          var value = cb.value, index = selected.indexOf(value);
          if (cb.checked && index === -1) selected.push(value);
          else if (!cb.checked && index !== -1) selected.splice(index, 1);
          var all = box.querySelector('[data-filter-all]');
          if (all) all.checked = selected.length === choices.length;
        });
      });
    }
    function drawCustomFilters() {
      var box = bg.querySelector('[data-filter-custom]');
      box.innerHTML = customs.map(function (c, i) {
        return '<div class="cr-filter-row"><select data-cf-key="' + i + '" aria-label="Custom filter field">' +
          APPLICATION_CUSTOM_FIELDS.map(function (field) {
            return '<option value="' + field[0] + '"' + (field[0] === c.key ? ' selected' : '') + '>' + esc(field[1]) + '</option>';
          }).join('') + '</select>' +
          '<input data-cf-value="' + i + '" aria-label="Filter value" placeholder="contains…" value="' + esc(c.val) + '">' +
          '<button type="button" class="cr-filter-remove" data-cf-remove="' + i + '" aria-label="Remove filter">×</button></div>';
      }).join('');
      box.querySelectorAll('[data-cf-key]').forEach(function (sel) {
        sel.addEventListener('change', function () { customs[+sel.getAttribute('data-cf-key')].key = sel.value; });
      });
      box.querySelectorAll('[data-cf-value]').forEach(function (input) {
        input.addEventListener('input', function () { customs[+input.getAttribute('data-cf-value')].val = input.value; });
      });
      box.querySelectorAll('[data-cf-remove]').forEach(function (button) {
        button.addEventListener('click', function () { customs.splice(+button.getAttribute('data-cf-remove'), 1); drawCustomFilters(); });
      });
    }
    drawChoices(bg.querySelector('[data-filter-jobs]'), jobs, selectedJobs, 'job', 'jobs');
    drawChoices(bg.querySelector('[data-filter-sources]'), sources, selectedSources, 'source', 'sources');
    drawCustomFilters();
    bg.querySelectorAll('input[name="cr-filter-predef"]').forEach(function (radio) {
      radio.addEventListener('change', function () { predef = radio.value; });
    });
    bg.querySelector('[data-filter-add]').addEventListener('click', function () {
      customs.push({ key: 'fullName', val: '' });
      drawCustomFilters();
    });
    bg.addEventListener('click', function (e) { if (e.target === bg) closeFiltersDrawer(); });
    bg.querySelectorAll('[data-filter-close]').forEach(function (b) { b.addEventListener('click', closeFiltersDrawer); });
    bg.querySelector('[data-filter-reset]').addEventListener('click', function () {
      selectedJobs = jobs.map(function (j) { return j.id; });
      selectedSources = sources.map(function (s) { return s.id; });
      predef = '';
      customs = [];
      drawChoices(bg.querySelector('[data-filter-jobs]'), jobs, selectedJobs, 'job', 'jobs');
      drawChoices(bg.querySelector('[data-filter-sources]'), sources, selectedSources, 'source', 'sources');
      drawCustomFilters();
      bg.querySelectorAll('input[name="cr-filter-predef"]').forEach(function (radio) { radio.checked = radio.value === ''; });
    });
    bg.querySelector('[data-filter-apply]').addEventListener('click', function () {
      f.jobs = selectedJobs.length === jobs.length ? null : selectedJobs.slice();
      f.job = f.jobs && f.jobs.length === 1 ? f.jobs[0] : '';
      f.sources = selectedSources.length === sources.length ? null : selectedSources.slice();
      f.source = f.sources && f.sources.length === 1 ? f.sources[0] : '';
      f.status = predef;
      f.customFilters = customs.filter(function (c) { return c.val.trim(); });
      closeFiltersDrawer();
      syncInlineFilters();
      updateFilterButton();
      load();
    });
    filterDrawerKey = function (e) { if (e.key === 'Escape') closeFiltersDrawer(); };
    document.addEventListener('keydown', filterDrawerKey, true);
  }

  var PAGE_SIZES = [10, 25, 50];
  var PAGE_SIZE = 10;   // chosen with the "N / page" select
  function pageOf() {
    var total = state.list.length, pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    var page = Math.min(Math.max(1, state.page || 1), pages);
    state.page = page;
    var from = (page - 1) * PAGE_SIZE, to = Math.min(total, from + PAGE_SIZE);
    return { items: state.list.slice(from, to), total: total, pages: pages, page: page, from: from, to: to };
  }
  function pagerHtml() {
    var pg = pageOf();
    if (pg.total <= PAGE_SIZES[0]) return '';
    // The site's one pager (hrms-pager.css, same as the Dashboard directory).
    return '<div class="hrms-dir-pagination hrms-pg-split"><div class="hrms-pg-count">Showing <b>' + (pg.from + 1) + '–' + pg.to + '</b> of <b>' + pg.total + '</b> applications</div>' +
      '<div class="hrms-dir-pagination-controls"><label class="hrms-dir-page-size"><select data-cr-size aria-label="Rows per page">' + PAGE_SIZES.map(function (n) { return '<option value="' + n + '"' + (n === PAGE_SIZE ? ' selected' : '') + '>' + n + ' / page</option>'; }).join('') + '</select></label>' +
      '<button type="button" class="hrms-dir-page-btn" aria-label="Previous page" data-cr-page="' + (pg.page - 1) + '"' + (pg.page <= 1 ? ' disabled' : '') + '>Prev</button>' +
      '<span class="hrms-dir-page-current" aria-current="page">' + pg.page + '</span>' +
      '<button type="button" class="hrms-dir-page-btn" aria-label="Next page" data-cr-page="' + (pg.page + 1) + '"' + (pg.page >= pg.pages ? ' disabled' : '') + '>Next</button></div></div>';
  }
  /* Score pill: colour by band (>=75 green, >=50 amber, else grey). */
  function scorePill(a) {
    if (a.score == null) return a.resumeScoreId ? '<span class="cr-muted">Scored</span>' : '<span class="cr-muted">—</span>';
    var s = Number(a.score);
    return badge('Score: ' + s, s >= 75 ? 'cr-c-success' : s >= 50 ? 'cr-c-warn' : 'cr-c-muted');
  }
  function canBulk() { return !!(state.meta && state.meta.canEdit); }
  function selectedIds() { return Object.keys(state.selected).map(function (k) { return parseInt(k, 10); }).filter(Boolean); }
  function bulkBarHtml() {
    var n = selectedIds().length;
    return '<div class="cr-bulk" data-cr="bulk"><span class="cr-muted">' + n + ' selected</span>' +
      '<button type="button" class="btn-primary btn-sm" data-bulk="screening"' + (n ? '' : ' disabled') + '>Move to screening</button>' +
      '<button type="button" class="cr-link" data-bulk="reject" style="color:var(--danger)"' + (n ? '' : ' disabled') + '>Reject (shared note)…</button>' +
      '<span class="cr-hint" style="margin:0">Select rows, then act on all of them at once.</span></div>';
  }
  function bulkAction(action) {
    var ids = selectedIds(), msgEl = state.root && state.root.querySelector('[data-cr="msg"]');
    var say = function (html) { if (msgEl) msgEl.innerHTML = html; };
    if (!ids.length) return;
    var note = '';
    if (action === 'reject') {
      note = window.prompt('Reason for rejecting ' + ids.length + ' application' + (ids.length === 1 ? '' : 's') + ' (shared by all of them, at least 3 characters):', '');
      if (note == null) return;
      note = note.trim();
      if (note.length < 3) { say('<div class="cr-err">Add a short note explaining the rejection.</div>'); return; }
    }
    api('/api/recruit/applications/bulk', { method: 'POST', body: { ids: ids, action: action, note: note } }).then(function (r) {
      var bad = (r.results || []).filter(function (x) { return !x.ok; });
      say('<div class="' + (bad.length ? 'cr-err' : 'cr-ok') + '">' + r.updated + ' of ' + ids.length + ' updated.' +
        (bad.length ? ' Not changed: ' + bad.slice(0, 3).map(function (x) { return '#' + x.id + ' (' + esc(x.error) + ')'; }).join('; ') + (bad.length > 3 ? '…' : '') : '') + '</div>');
      state.selected = {};
      load();
    }).catch(function (e) { say('<div class="cr-err">' + esc(e.message) + '</div>'); });
  }

  function draw(box, d) {
      var bulk = canBulk(), items = pageOf().items;
      box.innerHTML = (bulk ? bulkBarHtml() : '') + '<table class="cr-table"><thead><tr>' +
        (bulk ? '<th style="width:28px"><input type="checkbox" class="cr-chk" data-cr="selall" aria-label="Select all on this page"></th>' : '') +
        '<th>Applicant</th><th class="cr-phone-col">Phone</th><th>Job</th><th>Source</th><th>Status</th><th>Score</th><th>Applied</th></tr></thead><tbody>' +
        items.map(function (a) {
          return '<tr tabindex="0" data-id="' + a.id + '">' +
            (bulk ? '<td style="width:28px"><input type="checkbox" class="cr-chk" data-sel="' + a.id + '" aria-label="Select application"' + (state.selected[a.id] ? ' checked' : '') + '></td>' : '') +
            '<td data-label="Applicant"><div class="cr-name">' + esc(a.fullName) + '</div><div class="cr-muted">' + esc(a.email) + '</div>' + flags(a) + '</td>' +
            '<td class="cr-phone-col" data-label="Phone">' + esc(a.phone || '—') + '</td>' +
            '<td data-label="Job">' + esc(a.jobTitle) + '<div class="cr-muted">' + esc(a.jobCode || '') + '</div></td>' +
            '<td class="cr-nowrap" data-label="Source">' + esc(SOURCE_LABEL[a.source] || a.source) + (a.sourceDetail ? '<div class="cr-muted">' + esc(a.sourceDetail) + '</div>' : '') + '</td>' +
            '<td data-label="Status">' + statusBadge(a.status) + '</td>' +
            '<td data-label="Score">' + scorePill(a) + '</td>' +
            '<td class="cr-nowrap" data-label="Applied">' + esc(fmtDate(a.createdAt)) + '</td></tr>';
        }).join('') + '</tbody></table>' +
        (d.total > state.list.length ? '<div class="cr-empty">Showing the latest ' + state.list.length + ' of ' + d.total + '. Narrow the filters to see more.</div>' : '') + pagerHtml();
      box.querySelectorAll('tr[data-id]').forEach(function (tr) {
        var open = function () { SC.go(BASE + '/' + tr.getAttribute('data-id')); };
        tr.addEventListener('click', function (e) { if (!e.target.closest || !e.target.closest('input')) open(); });
        tr.addEventListener('keydown', function (e) { if ((e.key === 'Enter' || e.key === ' ') && e.target === tr) { e.preventDefault(); open(); } });
      });
      box.querySelectorAll('[data-cr-size]').forEach(function (sel) {
        sel.addEventListener('change', function () {
          var n = parseInt(sel.value, 10);
          if (PAGE_SIZES.indexOf(n) === -1) return;
          PAGE_SIZE = n; state.page = 1; draw(box, d);
        });
      });
      if (bulk) {
        box.querySelectorAll('[data-sel]').forEach(function (cb) {
          cb.addEventListener('change', function () {
            var id = cb.getAttribute('data-sel');
            if (cb.checked) state.selected[id] = true; else delete state.selected[id];
            draw(box, d);
          });
        });
        var all = box.querySelector('[data-cr="selall"]');
        if (all) {
          all.checked = items.length > 0 && items.every(function (a) { return state.selected[a.id]; });
          all.addEventListener('change', function () {
            items.forEach(function (a) { if (all.checked) state.selected[a.id] = true; else delete state.selected[a.id]; });
            draw(box, d);
          });
        }
        box.querySelectorAll('[data-bulk]').forEach(function (b) {
          b.addEventListener('click', function () { bulkAction(b.getAttribute('data-bulk')); });
        });
      }
      box.querySelectorAll('[data-cr-page]').forEach(function (b) {
        b.addEventListener('click', function () {
          var n = parseInt(b.getAttribute('data-cr-page'), 10);
          if (n > 0) { state.page = n; draw(box, d); box.scrollIntoView({ block: 'start' }); }
        });
      });
  }

  /* Query string for the list and the CSV export: the same filters both ways.
     withStatus is false on the board, whose columns are the stages. */
  function filterQs(withStatus) {
    var f = state.filters, parts = [];
    var keys = withStatus ? ['status', 'from', 'to', 'q'] : ['from', 'to', 'q'];
    keys.forEach(function (k) { if (f[k]) parts.push(k + '=' + encodeURIComponent(f[k])); });
    [['job', f.jobs, f.job], ['source', f.sources, f.source]].forEach(function (filter) {
      var key = filter[0], selected = filter[1], single = filter[2];
      if (selected !== null) {
        if (!selected.length) parts.push(key + '=none');
        else selected.forEach(function (value) { parts.push(key + '=' + encodeURIComponent(value)); });
      } else if (single) parts.push(key + '=' + encodeURIComponent(single));
    });
    (f.customFilters || []).forEach(function (custom) {
      if (custom.val && custom.val.trim()) {
        parts.push('customField=' + encodeURIComponent(custom.key));
        parts.push('customValue=' + encodeURIComponent(custom.val.trim()));
      }
    });
    if (f.minScore !== '' && f.minScore != null) parts.push('minScore=' + encodeURIComponent(f.minScore));
    if (f.hideKo) parts.push('hideKnockedOut=1');
    if (f.sort && f.sort !== 'newest') parts.push('sort=' + encodeURIComponent(f.sort));
    if (state.blind) parts.push('blind=1');
    return parts.join('&');
  }

  function saveBlob(blob, name) {
    var url = URL.createObjectURL(blob), link = document.createElement('a');
    link.href = url; link.download = name;
    document.body.appendChild(link); link.click(); link.parentNode.removeChild(link);
    setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
  }

  function exportCsv() {
    var msgEl = state.root && state.root.querySelector('[data-cr="msg"]');
    fetch('/api/recruit/applications/export?' + filterQs(true)).then(function (r) {
      if (!r.ok) throw new Error('Export failed (' + r.status + ')');
      var m = /filename="([^"]+)"/.exec(r.headers.get('Content-Disposition') || '');
      return r.blob().then(function (b) { return { blob: b, name: m ? m[1] : 'applications.csv' }; });
    }).then(function (x) { saveBlob(x.blob, x.name); })
      .catch(function (e) { if (msgEl) msgEl.innerHTML = '<div class="cr-err">' + esc(e.message) + '</div>'; });
  }

  function load() {
    var tk = ++state.token;
    var qs = filterQs(state.view !== 'board');
    var box = state.root.querySelector('[data-cr="list"]');
    box.classList.add('cr-busy');
    api('/api/recruit/applications?pageSize=200' + (qs ? '&' + qs : '')).then(function (d) {
      if (tk !== state.token || !state.root) return;
      box.classList.remove('cr-busy');
      state.list = d.items || [];
      renderTabs(d.counts);
      var tabs = state.root.querySelector('[data-cr="tabs"]');
      if (tabs) tabs.style.display = state.view === 'board' ? 'none' : '';
      if (state.view === 'board') { renderBoard(box, d); return; }
      if (!state.list.length) {
        box.innerHTML = '<div class="cr-empty">No applications here yet. Share your <a href="/careers" target="_blank" rel="noopener">careers page</a> or add the job widget to your website.</div>';
        return;
      }
      state.page = 1;
      draw(box, d);
    }).catch(function (e) {
      if (tk !== state.token || !state.root) return;
      box.classList.remove('cr-busy');
      box.innerHTML = '<div class="cr-err">' + esc(e.status === 403 ? 'You do not have access to job applications (recruitment.view).' : e.message) + '</div>';
    });
  }

  function flags(a) {
    var out = [];
    if (a.knockedOut) out.push(badge('Knocked out', 'cr-c-danger'));
    if (a.duplicateSameJob || a.duplicateOtherJobs) {
      if (a.duplicateSameJob) out.push(badge(a.duplicateSameJob === 1 ? 'Duplicate for this job' : a.duplicateSameJob + ' duplicates for this job', 'cr-c-warn'));
      if (a.duplicateOtherJobs) out.push(badge('Also applied to ' + a.duplicateOtherJobs + ' other job' + (a.duplicateOtherJobs === 1 ? '' : 's'), 'cr-c-accent'));
    } else if (a.duplicates) {
      out.push(badge(a.duplicates === 1 ? 'Possible duplicate' : a.duplicates + ' possible duplicates', 'cr-c-warn'));
    }
    return out.length ? '<div class="cr-flags" style="margin-top:4px;display:flex;gap:4px;flex-wrap:wrap">' + out.join('') + '</div>' : '';
  }

  /* Board: one column per open stage; drag a card to move it. Moves follow the
     same transitions as the drawer buttons; rejecting needs a note, so it is
     done from the drawer. */
  function renderBoard(box, d) {
    var cols = ['new', 'screening', 'interview', 'offer', 'hired'];
    var by = {}; cols.forEach(function (c) { by[c] = []; });
    var closed = { rejected: 0, withdrawn: 0 };
    state.list.forEach(function (a) { if (by[a.status]) by[a.status].push(a); else if (a.status in closed) closed[a.status]++; });
    var canEdit = state.meta && state.meta.canEdit;
    box.innerHTML = '<div class="cr-board">' + cols.map(function (c) {
      return '<section class="cr-col" data-col="' + c + '" aria-label="' + esc(STATUS_LABEL[c]) + '"><h4><span>' + esc(STATUS_LABEL[c]) + '</span><span>' + by[c].length + '</span></h4>' +
        by[c].map(function (a) {
          return '<div class="cr-cardk" tabindex="0" role="button" draggable="' + (canEdit ? 'true' : 'false') + '" data-id="' + a.id + '" data-st="' + a.status + '">' +
            '<b>' + esc(a.fullName) + '</b><span class="cr-muted">' + esc(a.jobTitle) + '</span>' +
            '<span class="cr-muted">' + esc(fmtDate(a.createdAt)) + '</span>' + (a.score != null ? scorePill(a) : (a.resumeScoreId ? '<span class="cr-muted">Scored</span>' : '')) + flags(a) + '</div>';
        }).join('') + '</section>';
    }).join('') + '</div>' +
      '<div class="cr-closed">Closed: ' + closed.rejected + ' rejected, ' + closed.withdrawn + ' withdrawn (see the list view).' +
      (d.total > state.list.length ? ' Showing the latest ' + state.list.length + ' of ' + d.total + '.' : '') + (canEdit ? ' Drag a card to the next stage, or open it for more actions.' : '') + '</div>';
    var dragging = null;
    box.querySelectorAll('.cr-cardk').forEach(function (el) {
      var open = function () { SC.go(BASE + '/' + el.getAttribute('data-id')); };
      el.addEventListener('click', open);
      el.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
      el.addEventListener('dragstart', function (e) {
        dragging = el; el.classList.add('drag');
        try { e.dataTransfer.setData('text/plain', el.getAttribute('data-id')); e.dataTransfer.effectAllowed = 'move'; } catch (_) {}
        var allowed = ((state.meta && state.meta.transitions) || {})[el.getAttribute('data-st')] || [];
        box.querySelectorAll('.cr-col').forEach(function (c) { if (allowed.indexOf(c.getAttribute('data-col')) < 0 && c.getAttribute('data-col') !== el.getAttribute('data-st')) c.classList.add('nodrop'); });
      });
      el.addEventListener('dragend', function () { el.classList.remove('drag'); dragging = null; box.querySelectorAll('.cr-col').forEach(function (c) { c.classList.remove('over', 'nodrop'); }); });
    });
    box.querySelectorAll('.cr-col').forEach(function (col) {
      col.addEventListener('dragover', function (e) { if (dragging && !col.classList.contains('nodrop')) { e.preventDefault(); col.classList.add('over'); } });
      col.addEventListener('dragleave', function () { col.classList.remove('over'); });
      col.addEventListener('drop', function (e) {
        e.preventDefault(); col.classList.remove('over');
        if (!dragging) return;
        var id = dragging.getAttribute('data-id'), to = col.getAttribute('data-col');
        if (to === dragging.getAttribute('data-st') || col.classList.contains('nodrop')) return;
        col.appendChild(dragging);
        api('/api/recruit/applications/' + id, { method: 'PATCH', body: { status: to, note: '' } }).then(function () { load(); })
          .catch(function (er) { load(); var m = state.root.querySelector('[data-cr="msg"]'); if (m) m.innerHTML = '<div class="cr-err">' + esc(er.message) + '</div>'; });
      });
    });
  }

  /* ── detail drawer ─────────────────────────────────────────────────────── */
  function closeDrawer(nav) {
    var bg = document.querySelector('.cr-drawer-bg');
    if (bg && bg.parentNode) bg.parentNode.removeChild(bg);
    document.removeEventListener('keydown', drawerKey, true);
    state.detailId = null;
    if (nav !== false && location.pathname !== BASE) SC.go(BASE);
  }
  function drawerKey(e) { if (e.key === 'Escape') closeDrawer(); }

  function openDrawer(id) {
    state.detailId = id;
    var bg = document.querySelector('.cr-drawer-bg');
    if (!bg) {
      bg = document.createElement('div');
      bg.className = 'cr-drawer-bg';
      bg.innerHTML = '<aside class="cr-drawer" role="dialog" aria-modal="true" aria-label="Application"><div class="cr-empty">Loading…</div></aside>';
      bg.addEventListener('click', function (e) { if (e.target === bg) closeDrawer(); });
      state.root.appendChild(bg);
      document.addEventListener('keydown', drawerKey, true);
    }
    api('/api/recruit/applications/' + id + blindQ(true)).then(function (a) {
      if (state.detailId !== id) return;
      renderDrawer(a);
    }).catch(function (e) {
      var d = document.querySelector('.cr-drawer');
      if (d) d.innerHTML = '<div class="cr-dh"><h2>Application</h2><button class="cr-x" type="button" aria-label="Close">×</button></div><div class="cr-err">' + esc(e.message) + '</div>';
      var x = d && d.querySelector('.cr-x'); if (x) x.addEventListener('click', function () { closeDrawer(); });
    });
  }

  function kv(label, value, html) { return value ? '<div class="cr-kv"><span>' + esc(label) + '</span><span>' + (html ? value : esc(value)) + '</span></div>' : ''; }

  /* Applicant confirmation email: sent / failed (with the provider's reason) /
     not recorded, plus a resend for recruiters who can edit. */
  function confirmationHtml(a, canEdit) {
    var c = a.confirmation || { status: 'unknown' };
    var label = c.status === 'sent' ? '<span style="color:var(--success)">Sent</span>' + (c.at ? ' · ' + esc(fmtDate(c.at, true)) : '')
      : c.status === 'failed' ? '<span style="color:var(--danger)">Not delivered</span>' + (c.at ? ' · ' + esc(fmtDate(c.at, true)) : '')
      : '<span class="cr-muted">Not recorded</span>';
    var err = c.status === 'failed' && c.error ? '<div class="cr-muted" style="margin-top:4px">Reason: ' + esc(c.error) + '</div>' : '';
    var btn = canEdit ? ' <button type="button" class="cr-link" data-resend="1">' + (c.status === 'sent' ? 'Send again' : 'Resend confirmation') + '</button>' : '';
    return kv('Confirmation email', label + btn, true) + err;
  }

  /* Notes: body text is escaped first, then @mentions are highlighted. */
  function mentionHtml(text) {
    return esc(text).replace(/(^|[^\w@.])@([A-Za-z0-9._+\-]+(?:@[A-Za-z0-9\-]+(?:\.[A-Za-z0-9\-]+)+)?)/g, function (m, pre, tok) {
      return pre + '<mark class="cr-mention">@' + tok + '</mark>';
    });
  }
  function notesHtml(notes) {
    if (!notes || !notes.length) return '<div class="cr-muted">No notes yet.</div>';
    return notes.map(function (n) {
      return '<div class="cr-hist"><div><b>' + esc(n.author || 'Recruiter') + '</b> · ' + esc(fmtDate(n.createdAt, true)) + '</div>' +
        '<div class="cr-pre">' + mentionHtml(n.body) + '</div></div>';
    }).join('');
  }

  /* The resume PDF is fetched with the signed-in headers and shown from a blob URL
     (an iframe request cannot carry the X-User-Email header). */
  function openPreview(a, url) {
    var bg = document.createElement('div');
    bg.className = 'cr-modal-bg';
    bg.innerHTML = '<div class="cr-modal" role="dialog" aria-modal="true" aria-label="Resume preview" style="max-width:900px;height:88vh;display:flex;flex-direction:column">' +
      '<div class="cr-dh"><h3 style="margin:0">' + esc(a.resumeName || 'Resume') + '</h3><button type="button" class="cr-x" aria-label="Close">×</button></div>' +
      '<iframe title="Resume preview" style="flex:1;width:100%;min-height:60vh;border:1px solid var(--border2);border-radius:8px"></iframe></div>';
    bg.querySelector('iframe').src = url;
    var onKey = function (e) { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
    var close = function () {
      if (bg.parentNode) bg.parentNode.removeChild(bg);
      URL.revokeObjectURL(url);
      document.removeEventListener('keydown', onKey, true);
    };
    document.addEventListener('keydown', onKey, true);
    bg.addEventListener('click', function (e) { if (e.target === bg) close(); });
    bg.querySelector('.cr-x').addEventListener('click', close);
    state.root.appendChild(bg);
  }

  function copyText(text, btn, label) {
    var done = function () { btn.textContent = 'Copied'; setTimeout(function () { btn.textContent = label; }, 1500); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () { window.prompt('Copy this link', text); });
    } else {
      window.prompt('Copy this link', text);
    }
  }

  function renderDrawer(a) {
    var d = document.querySelector('.cr-drawer');
    if (!d) return;
    var meta = state.meta || {};
    var canEdit = !!meta.canEdit;
    var stages = ['new', 'screening', 'interview', 'offer', 'hired'];
    var idx = stages.indexOf(a.status);
    var pipe = stages.map(function (s, i) {
      var cls = s === a.status ? ' on' : (idx > i ? ' done' : '');
      return '<span class="cr-step' + cls + '">' + STATUS_LABEL[s] + '</span>';
    }).join('') + (idx < 0 ? '<span class="cr-step on">' + esc(STATUS_LABEL[a.status] || a.status) + '</span>' : '');
    var next = (a.next || []).filter(function (s) { return s !== 'rejected'; });
    var actions = '';
    if (canEdit) {
      actions = next.map(function (s) {
        var label = s === 'withdrawn' ? 'Mark withdrawn' : (a.status === 'rejected' || a.status === 'withdrawn') ? 'Re-open' : 'Move to ' + STATUS_LABEL[s];
        return '<button type="button" class="' + (s === 'withdrawn' ? 'cr-link' : 'btn-primary btn-sm') + '" data-move="' + s + '">' + esc(label) + '</button>';
      }).join(' ') + ((a.next || []).indexOf('rejected') >= 0 ? ' <button type="button" class="cr-link" data-reject="1" style="color:var(--danger)">Reject…</button>' : '');
    }
    var score = a.score ? '<div class="cr-score"><b>' + esc(a.score.score) + '</b><div><div class="cr-muted">Technical ' + esc(a.score.technical) + ' · Experience ' + esc(a.score.experience) + ' · Domain ' + esc(a.score.domain) + '</div>' +
      (a.score.aiEvaluated ? '' : '<div class="cr-muted">Keyword estimate (AI was unavailable)</div>') + '</div></div>' +
      (a.score.gap ? '<p class="cr-pre cr-muted">' + esc(a.score.gap) + '</p>' : '') +
      ((a.score.skills || []).length ? '<div class="cr-muted">Matched: ' + esc(a.score.skills.join(', ')) + '</div>' : '') +
      ((a.score.missing || []).length ? '<div class="cr-muted">Missing: ' + esc(a.score.missing.join(', ')) + '</div>' : '')
      : '<div class="cr-muted">Not scored yet.</div>';
    var extraBtns = '<div class="cr-btns" style="margin-top:10px">' +
      (a.statusPath ? '<button type="button" class="cr-link" data-copystatus="1">Copy status link</button>' : '') +
      (a.hasResume && a.resumeMime === 'application/pdf' && !a.resumeHidden ? '<button type="button" class="cr-link" data-preview="1">Preview resume</button>' : '') +
      (canEdit ? '<button type="button" class="' + (a.status === 'rejected' ? 'btn-primary btn-sm' : 'cr-link') + '" data-bank="1">Save to Resume Bank</button>' : '') +
      '</div>';
    var notesSec = '<div class="cr-sec"><h3>Internal notes</h3><div data-cr="notes">' + notesHtml(a.notes) + '</div>' +
      '<div class="cr-field" style="margin-top:10px"><label for="cr-note-in">Add a note (type @name to tell a recruiter)</label>' +
      '<textarea id="cr-note-in" class="input-field" rows="3" maxlength="2000"></textarea></div>' +
      '<div class="cr-btns"><button type="button" class="btn-primary btn-sm" data-note="1">Add note</button></div></div>';
    var answers = Object.keys(a.answers || {}).map(function (k) { var x = a.answers[k] || {}; return kv(x.label || k, x.value || ''); }).join('');
    var onboarding = '';
    if (a.onboarding) onboarding = '<div class="cr-ok">In onboarding as ' + esc(a.onboarding.code) + ' (' + esc(a.onboarding.status) + '). <a href="/onboarding">Open onboarding</a></div>';
    else if (a.status === 'hired' && meta.canOnboard) onboarding = '<button type="button" class="btn-primary btn-sm" data-onboard="1">Create onboarding candidate</button>';
    else if (a.status === 'hired') onboarding = '<div class="cr-muted">Creating an onboarding candidate needs onboarding.create.</div>';
    var hist = (a.history || []).map(function (h) {
      var c = h.changes || {};
      var what = h.action === 'careers.status' ? 'Moved ' + (STATUS_LABEL[c.from] || c.from) + ' → ' + (STATUS_LABEL[c.to] || c.to)
        : h.action === 'careers.resume_download' ? 'Downloaded the resume'
        : h.action === 'careers.score' ? 'Scored the resume (' + c.score + ')'
        : h.action === 'careers.onboard' ? 'Created onboarding candidate ' + (c.candidateCode || '') : h.action;
      return '<div class="cr-hist">' + esc(fmtDate(h.at, true)) + ' · ' + esc(h.by) + ' — ' + esc(what) + (h.note ? '<div class="cr-pre">' + esc(h.note) + '</div>' : '') + '</div>';
    }).join('');
    var dups = (!a.blind && a.duplicateMatches && a.duplicateMatches.length) ? a.duplicateMatches.map(function (m) {
      return '<div class="cr-hist" style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:6px 0">' +
        '<div>' +
          '<button type="button" class="cr-link" data-dup-id="' + m.id + '" style="padding:3px 9px;font-size:12px">' +
            esc(m.jobTitle || 'Role') + (m.jobCode ? ' (' + esc(m.jobCode) + ')' : '') +
          '</button>' +
          (m.fullName && m.fullName !== a.fullName ? ' <span class="cr-muted" style="font-size:12px">as ' + esc(m.fullName) + '</span>' : '') +
          (m.sameJob ? ' ' + badge('Same job', 'cr-c-warn') : '') +
        '</div>' +
        '<div style="display:flex;align-items:center;gap:6px;flex:none">' + statusBadge(m.status) + '<span class="cr-muted">' + esc(fmtDate(m.createdAt)) + '</span></div>' +
      '</div>';
    }).join('') : '';
    d.innerHTML =
      '<div class="cr-dh"><div><h2>' + esc(a.fullName) + '</h2><div class="cr-muted">' + esc(a.reference) + ' · ' + esc(a.jobTitle) + (a.jobCode ? ' (' + esc(a.jobCode) + ')' : '') + '</div></div>' +
      '<button class="cr-x" type="button" aria-label="Close">×</button></div>' +
      '<div data-cr="dmsg"></div>' +
      '<div class="cr-pipe">' + pipe + '</div>' +
      (actions ? '<div class="cr-btns">' + actions + '</div>' : '') +
      '<div data-cr="reject"></div>' +
      (a.stageNote ? '<div class="cr-sec"><h3>Latest note</h3><div class="cr-pre">' + esc(a.stageNote) + '</div></div>' : '') +
      (onboarding ? '<div class="cr-sec"><h3>Onboarding</h3>' + onboarding + '</div>' : '') +
      (dups ? '<div class="cr-sec"><h3>Other applications from this candidate (' + a.duplicateMatches.length + ')</h3>' + dups + '</div>' : '') +
      (a.blind ? '<div class="cr-sec"><div class="cr-ok" style="margin:0">Blind review is on: name, contact details and the resume file are hidden. Turn it off in the toolbar to see them.</div></div>' : '') +
      '<div data-cr="ats"></div>' +
      '<div class="cr-sec"><h3>Contact</h3>' +
        (a.email ? kv('Email', '<a href="mailto:' + esc(a.email) + '">' + esc(a.email) + '</a>', true) : '') +
        kv('Phone', a.phone) + kv('Location', a.location) +
        (a.linkedinUrl && /^https?:\/\//i.test(a.linkedinUrl) ? kv('LinkedIn', '<a href="' + esc(a.linkedinUrl) + '" target="_blank" rel="noopener noreferrer">Profile ↗</a>', true) : '') +
        kv('Source', (SOURCE_LABEL[a.source] || a.source) + (a.sourceDetail ? ' · ' + a.sourceDetail : '') + (a.referrerName ? ' · referred by ' + a.referrerName : '')) +
        kv('Applied', fmtDate(a.createdAt, true)) + kv('Consent', a.consent ? 'Given' : 'Not given') +
        confirmationHtml(a, canEdit) +
      '</div>' +
      '<div class="cr-sec"><h3>Resume</h3>' +
        (a.resumeHidden ? '<div class="cr-muted">The resume file is hidden during blind review.' + (canEdit ? ' You can still score it.' : '') + '</div>' + (canEdit ? '<div class="cr-btns" style="margin-top:8px"><button type="button" class="btn-primary btn-sm" data-score="1">' + (a.score ? 'Re-score resume' : 'Score resume') + '</button></div>' : '') : '') +
        (a.hasResume ? '<div class="cr-btns"><button type="button" class="cr-link" data-dl="1">Download ' + esc(a.resumeName || 'resume') + ' (' + Math.max(1, Math.round((a.resumeSize || 0) / 1024)) + ' KB)</button>' +
          (canEdit ? '<button type="button" class="btn-primary btn-sm" data-score="1">' + (a.score ? 'Re-score resume' : 'Score resume') + '</button>' : '') + '</div>' : (a.resumeHidden ? '' : '<div class="cr-muted">No resume attached.</div>')) +
        extraBtns +
        '<div style="margin-top:12px">' + score + '</div>' +
      '</div>' +
      (canEdit ? notesSec : '') +
      (answers ? '<div class="cr-sec"><h3>Answers</h3>' + answers + '</div>' : '') +
      (a.coverLetter ? '<div class="cr-sec"><h3>Cover letter</h3><div class="cr-pre">' + esc(a.coverLetter) + '</div></div>' : '') +
      '<div class="cr-sec"><h3>History</h3>' + (hist || '<div class="cr-muted">No activity yet.</div>') + '</div>';

    var msg = function (text, ok) { var m = d.querySelector('[data-cr="dmsg"]'); if (m) m.innerHTML = text ? '<div class="' + (ok ? 'cr-ok' : 'cr-err') + '">' + esc(text) + '</div>' : ''; };
    var atsBox = d.querySelector('[data-cr="ats"]');
    if (atsBox && window.HRMSAts) window.HRMSAts.drawer(atsBox, a, { blind: !!a.blind, onChange: function () { load(); api('/api/recruit/applications/' + a.id + blindQ(true)).then(function (na) { if (state.detailId === a.id) renderDrawer(na); }).catch(function () {}); } });
    d.querySelector('.cr-x').addEventListener('click', function () { closeDrawer(); });
    d.querySelector('.cr-x').focus();
    d.querySelectorAll('[data-dup-id]').forEach(function (b) {
      b.addEventListener('click', function () { SC.go(BASE + '/' + b.getAttribute('data-dup-id')); });
    });
    var move = function (status, note, btn) {
      if (btn) btn.disabled = true;
      api('/api/recruit/applications/' + a.id, { method: 'PATCH', body: { status: status, note: note || '' } }).then(function () {
        openDrawer(a.id); load();
      }).catch(function (e) { if (btn) btn.disabled = false; msg(e.message); });
    };
    d.querySelectorAll('[data-move]').forEach(function (b) { b.addEventListener('click', function () { move(b.getAttribute('data-move'), '', b); }); });
    var rj = d.querySelector('[data-reject]');
    if (rj) rj.addEventListener('click', function () {
      var box = d.querySelector('[data-cr="reject"]');
      box.innerHTML = '<div class="cr-field" style="margin-top:12px"><label for="cr-rnote">Reason for rejection</label>' +
        '<textarea id="cr-rnote" class="input-field" rows="3" maxlength="2000" placeholder="Visible to recruiters only"></textarea></div>' +
        '<div class="cr-btns"><button type="button" class="btn-primary btn-sm" data-rgo="1">Reject application</button><button type="button" class="cr-link" data-rno="1">Cancel</button></div>';
      var ta = box.querySelector('textarea'); ta.focus();
      box.querySelector('[data-rno]').addEventListener('click', function () { box.innerHTML = ''; });
      box.querySelector('[data-rgo]').addEventListener('click', function (e) {
        if (ta.value.trim().length < 3) { msg('Add a short note explaining the rejection.'); ta.focus(); return; }
        move('rejected', ta.value.trim(), e.target);
      });
    });
    var dl = d.querySelector('[data-dl]');
    if (dl) dl.addEventListener('click', function () {
      dl.disabled = true;
      fetch('/api/recruit/applications/' + a.id + '/resume').then(function (r) {
        if (!r.ok) throw new Error('Download failed (' + r.status + ')');
        return r.blob();
      }).then(function (blob) {
        var url = URL.createObjectURL(blob), link = document.createElement('a');
        link.href = url; link.download = a.resumeName || 'resume';
        document.body.appendChild(link); link.click(); link.parentNode.removeChild(link);
        setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
        dl.disabled = false;
      }).catch(function (e) { dl.disabled = false; msg(e.message); });
    });
    var sc = d.querySelector('[data-score]');
    if (sc) sc.addEventListener('click', function () {
      sc.disabled = true; sc.textContent = 'Scoring… (can take ~20 s)';
      api('/api/recruit/applications/' + a.id + '/score', { method: 'POST', body: {} }).then(function (na) {
        renderDrawer(state.blind ? Object.assign(na, { blind: true, fullName: a.fullName, email: '', phone: '', location: '', linkedinUrl: '', coverLetter: '', hasResume: false, resumeHidden: true }) : na); load();
      }).catch(function (e) { sc.disabled = false; sc.textContent = 'Score resume'; msg(e.message); });
    });
    var rs = d.querySelector('[data-resend]');
    if (rs) rs.addEventListener('click', function () {
      rs.disabled = true; rs.textContent = 'Sending…';
      api('/api/recruit/applications/' + a.id + '/resend-confirmation', { method: 'POST', body: {} }).then(function (r) {
        a.confirmation = r.confirmation; renderDrawer(a);
        var m = d.querySelector('[data-cr="dmsg"]');
        if (m) m.innerHTML = '<div class="cr-ok">Confirmation email sent to ' + esc(a.email) + '.</div>';
      }).catch(function (e) {
        if (e.data && e.data.confirmation) { a.confirmation = e.data.confirmation; renderDrawer(a); }
        msg(e.message);
      });
    });
    var pv = d.querySelector('[data-preview]');
    if (pv) pv.addEventListener('click', function () {
      pv.disabled = true;
      fetch('/api/recruit/applications/' + a.id + '/resume?inline=1').then(function (r) {
        if (!r.ok) throw new Error('Preview failed (' + r.status + ')');
        return r.blob();
      }).then(function (blob) {
        pv.disabled = false;
        openPreview(a, URL.createObjectURL(new Blob([blob], { type: 'application/pdf' })));
      }).catch(function (e) { pv.disabled = false; msg(e.message); });
    });
    var cs = d.querySelector('[data-copystatus]');
    if (cs) cs.addEventListener('click', function () {
      var base = (state.meta && state.meta.publicBase) || location.origin;
      copyText(base + a.statusPath, cs, 'Copy status link');
    });
    var bk = d.querySelector('[data-bank]');
    if (bk) bk.addEventListener('click', function () {
      bk.disabled = true;
      api('/api/recruit/applications/' + a.id + '/resume-bank', { method: 'POST', body: {} }).then(function (r) {
        bk.disabled = false;
        msg(r.created ? 'Saved to the Resume Bank (entry #' + r.entryId + ').' : 'Already in the Resume Bank (entry #' + r.entryId + ').', true);
      }).catch(function (e) { bk.disabled = false; msg(e.message); });
    });
    var nb = d.querySelector('[data-note]');
    if (nb) nb.addEventListener('click', function () {
      var ta = d.querySelector('#cr-note-in'), text = ((ta && ta.value) || '').trim();
      if (!text) { msg('Write a note first.'); if (ta) ta.focus(); return; }
      nb.disabled = true;
      api('/api/recruit/applications/' + a.id + '/notes', { method: 'POST', body: { body: text } }).then(function (r) {
        a.notes = r.notes || [];
        nb.disabled = false;
        ta.value = '';
        var box = d.querySelector('[data-cr="notes"]');
        if (box) box.innerHTML = notesHtml(a.notes);
        msg('Note added.', true);
      }).catch(function (e) { nb.disabled = false; msg(e.message); });
    });
    var ob = d.querySelector('[data-onboard]');
    if (ob) ob.addEventListener('click', function () {
      ob.disabled = true;
      api('/api/recruit/applications/' + a.id + '/onboard', { method: 'POST', body: {} }).then(function (r) {
        renderDrawer(r.application);
        var m = d.querySelector('[data-cr="dmsg"]');
        if (m) m.innerHTML = '<div class="cr-ok">Onboarding candidate ' + esc(r.candidateCode) + ' created. <a href="/onboarding">Open onboarding</a></div>';
      }).catch(function (e) { ob.disabled = false; msg(e.message); });
    });
  }

  /* ── manual add & referral link modals ─────────────────────────────────── */
  function openModalShell(title, html) {
    var bg = document.createElement('div');
    bg.className = 'cr-modal-bg';
    bg.innerHTML = '<div class="cr-modal" role="dialog" aria-modal="true"><h3>' + esc(title) + '</h3>' + html + '</div>';
    state.root.appendChild(bg);
    var close = function () { if (bg.parentNode) bg.parentNode.removeChild(bg); document.removeEventListener('keydown', onKey, true); };
    var onKey = function (e) { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey, true);
    bg.addEventListener('click', function (e) { if (e.target === bg) close(); });
    return { bg: bg, modal: bg.querySelector('.cr-modal'), close: close };
  }

  /* ── intake helpers: channel presets, duplicate warning, resume autofill ── */
  /* [key, option text, text put in the source detail; '' = type it yourself] */
  var PRESETS = [
    ['linkedin', 'LinkedIn DM', 'LinkedIn DM'],
    ['naukri', 'Naukri / Indeed', 'Naukri / Indeed'],
    ['walkin', 'Walk-in / Campus', 'Walk-in / Campus'],
    ['agency', 'Agency', 'Agency'],
    ['bank', 'Resume Bank', 'Resume Bank'],
    ['other', 'Other (type it)', '']
  ];
  var AUTOFILL_KEYS = ['fullName', 'email', 'phone', 'location', 'linkedinUrl'];

  function presetFill(key) {
    for (var i = 0; i < PRESETS.length; i++) if (PRESETS[i][0] === key) return PRESETS[i][2];
    return '';
  }
  function presetFills() {
    return PRESETS.map(function (p) { return p[2]; }).filter(Boolean);
  }
  /* Same job plus the same email or phone is a duplicate. '' = nothing to check yet. */
  function duplicateKey(jobId, email, phone) {
    var e = String(email || '').trim().toLowerCase(), p = String(phone || '').replace(/\D/g, '');
    if (!(Number(jobId) > 0) || (!e && !p)) return '';
    return Number(jobId) + '|' + e + '|' + p;
  }
  function dupWarningHtml(matches) {
    if (!matches || !matches.length) return '';
    return '<div class="cr-warn" role="alert"><b>Possible duplicate.</b> This email or phone already has an open application for this job:' +
      '<ul>' + matches.map(function (m) {
        return '<li>' + esc(m.reference || ('Application #' + m.id)) + ' · ' + esc(STATUS_LABEL[m.status] || m.status || '') +
          ' · ' + esc(SOURCE_LABEL[m.source] || m.source || '') + (m.fullName ? ' · ' + esc(m.fullName) : '') + '</li>';
      }).join('') + '</ul>' +
      'Check that application first. Use "Create anyway" only for a different candidate or a deliberate second application.</div>';
  }
  /* Parsed resume fields may fill only the inputs that are still empty. */
  function autofillPlan(current, fields) {
    var out = {};
    AUTOFILL_KEYS.forEach(function (k) {
      var v = String((fields && fields[k]) || '').trim();
      if (v && !String((current && current[k]) || '').trim()) out[k] = v;
    });
    return out;
  }
  function parseErrorText(e) {
    var data = (e && e.data) || {};
    if (data.code === 'BAD_RESUME' || data.code === 'TOO_LARGE') return data.message || 'This file cannot be read. Attach a PDF or DOCX under 5 MB.';
    if (e && e.status === 429) return 'Too many resumes were read from this network. Fill the details in by hand.';
    return "We couldn't read details from this resume. Fill the form in by hand.";
  }

  function openAddModal() {
    var jobs = ((state.meta && state.meta.jobs) || []).filter(function (j) { return /^active$/i.test(j.status || ''); });
    if (!jobs.length) jobs = (state.meta && state.meta.jobs) || [];
    var dlg = openModalShell('Add manual / referral application',
      '<div data-ma="msg"></div>' +
      '<div class="cr-row2">' +
        '<div class="cr-field"><label for="ma-job">Job *</label><select id="ma-job" class="input-field" data-ma="job">' +
          (jobs.length ? jobs.map(function (j) { return '<option value="' + j.id + '">' + esc(j.title + (j.code ? ' (' + j.code + ')' : '')) + '</option>'; }).join('') : '<option value="">No jobs available</option>') +
        '</select></div>' +
        '<div class="cr-field"><label for="ma-src">Source</label><select id="ma-src" class="input-field" data-ma="source">' +
          '<option value="manual">Manual (recruiter entered)</option><option value="referral">Referral</option>' +
        '</select></div>' +
      '</div>' +
      '<div class="cr-field"><label for="ma-preset">Channel</label><select id="ma-preset" class="input-field" data-ma="preset"><option value="">Choose a channel (optional)</option>' +
        PRESETS.map(function (p) { return '<option value="' + p[0] + '">' + esc(p[1]) + '</option>'; }).join('') +
      '</select></div>' +
      '<div class="cr-field"><label for="ma-det">Source detail / Referred by</label><input id="ma-det" class="input-field" data-ma="sourceDetail" placeholder="e.g. LinkedIn DM, Walk-in, or employee@company.com"></div>' +
      '<div class="cr-row2">' +
        '<div class="cr-field"><label for="ma-name">Full name *</label><input id="ma-name" class="input-field" data-ma="fullName" placeholder="Candidate full name"></div>' +
        '<div class="cr-field"><label for="ma-email">Email *</label><input id="ma-email" type="email" class="input-field" data-ma="email" placeholder="candidate@email.com"></div>' +
      '</div>' +
      '<div class="cr-row2">' +
        '<div class="cr-field"><label for="ma-phone">Phone</label><input id="ma-phone" class="input-field" data-ma="phone" placeholder="+91 98765 43210"></div>' +
        '<div class="cr-field"><label for="ma-loc">Location</label><input id="ma-loc" class="input-field" data-ma="location" placeholder="City / Country"></div>' +
      '</div>' +
      '<div data-ma="dup"></div>' +
      '<div class="cr-row2">' +
        '<div class="cr-field"><label for="ma-li">LinkedIn URL</label><input id="ma-li" class="input-field" data-ma="linkedinUrl" placeholder="https://www.linkedin.com/in/…"></div>' +
        '<div class="cr-field"><label for="ma-res">Resume (PDF / DOCX, optional)</label><input id="ma-res" type="file" accept=".pdf,.docx" class="input-field" data-ma="resume">' +
          '<div class="cr-hint" data-ma="fillnote"></div></div>' +
      '</div>' +
      '<div class="cr-row2">' +
        '<div class="cr-field"><label for="ma-stage">Starting stage</label><select id="ma-stage" class="input-field" data-ma="status"><option value="new">New</option><option value="screening">Screening</option></select></div>' +
        '<label class="cr-check" style="margin-top:22px"><input type="checkbox" data-ma="sendAck"> Send acknowledgement email to candidate</label>' +
      '</div>' +
      '<div class="cr-field"><label for="ma-cov">Notes / Cover letter</label><textarea id="ma-cov" rows="3" class="input-field" data-ma="coverLetter"></textarea></div>' +
      '<div class="cr-btns">' +
        '<button type="button" class="btn-primary" data-ma="save">Create application</button>' +
        '<button type="button" class="cr-link" data-ma="close">Cancel</button>' +
      '</div>');
    var m = dlg.modal, resumeObj = null, parseSeq = 0, dupTimer = null, dupShown = [], dupKeyShown = '';
    function $(k) { return m.querySelector('[data-ma="' + k + '"]'); }
    function val(k) { return ($(k).value || '').trim(); }
    function currentKey() { return duplicateKey(Number(val('job')), val('email'), val('phone')); }
    function closeDlg() { clearTimeout(dupTimer); dlg.close(); }
    function setSaveLabel() { $('save').textContent = dupShown.length && dupKeyShown === currentKey() ? 'Create anyway' : 'Create application'; }
    function showDup(matches, key) {
      dupShown = matches || []; dupKeyShown = key || '';
      $('dup').innerHTML = dupWarningHtml(dupShown);
      setSaveLabel();
    }
    function clearDup() { showDup([], ''); }
    /* Resolves with the matches for the current details (never rejects: the server checks again on save). */
    function checkDup() {
      var key = currentKey();
      if (!key) { clearDup(); return Promise.resolve([]); }
      return api('/api/recruit/applications/duplicate-check' + blindQ(true), { method: 'POST', body: { jobId: Number(val('job')), email: val('email'), phone: val('phone') } })
        .then(function (d) { var list = (d && d.matches) || []; if (key === currentKey()) showDup(list, key); return list; })
        .catch(function () { return []; });
    }
    function scheduleDupCheck() {
      clearTimeout(dupTimer);
      dupTimer = setTimeout(function () { if (currentKey() !== dupKeyShown) checkDup(); }, 350);
    }
    function setFillNote(text, bad) { var n = $('fillnote'); n.textContent = text || ''; n.style.color = bad ? 'var(--danger)' : ''; }

    $('close').addEventListener('click', closeDlg);
    $('preset').addEventListener('change', function () {
      var fill = presetFill($('preset').value);
      if (fill) $('sourceDetail').value = fill;
      else if (presetFills().indexOf($('sourceDetail').value) !== -1) $('sourceDetail').value = '';   // "Other": free text again
    });
    ['email', 'phone'].forEach(function (k) {
      $(k).addEventListener('input', function () { if (currentKey() !== dupKeyShown) clearDup(); });
      $(k).addEventListener('blur', scheduleDupCheck);
    });
    $('job').addEventListener('change', function () { clearDup(); scheduleDupCheck(); });

    /* Resume: read it once; the same object is sent on save and used for autofill. */
    function autofillFrom(seq, file) {
      setFillNote('Reading resume…', false);
      api('/api/public/careers/parse-resume', { method: 'POST', body: { resume: file } }).then(function (d) {
        if (seq !== parseSeq) return;
        if (!d || d.readable === false) { setFillNote((d && d.message) || "We couldn't read text from this file. Fill the details in by hand.", true); return; }
        var current = {};
        AUTOFILL_KEYS.forEach(function (k) { current[k] = val(k); });
        var plan = autofillPlan(current, d.fields || {}), keys = Object.keys(plan);
        keys.forEach(function (k) { $(k).value = plan[k]; });
        setFillNote(keys.length ? 'Filled from resume; check before saving.' : 'Resume read. Nothing new to fill in.', false);
        if (keys.indexOf('email') !== -1 || keys.indexOf('phone') !== -1) scheduleDupCheck();
      }).catch(function (e) { if (seq === parseSeq) setFillNote(parseErrorText(e), true); });
    }
    $('resume').addEventListener('change', function (e) {
      var f = e.target.files && e.target.files[0], seq = ++parseSeq;
      resumeObj = null; setFillNote('', false);
      if (!f) return;
      var rd = new FileReader();
      rd.onload = function () {
        if (seq !== parseSeq) return;                      // another file was picked meanwhile
        resumeObj = { name: f.name, mime: f.type || '', data: String(rd.result || '').split(',').pop() || '' };
        autofillFrom(seq, resumeObj);
      };
      rd.readAsDataURL(f);
    });

    function submit(createAnyway) {
      var btn = $('save'), key = currentKey();
      var body = {
        jobId: Number(val('job')) || 0,
        source: val('source'),
        sourceDetail: val('sourceDetail'),
        fullName: val('fullName'),
        email: val('email'),
        phone: val('phone'),
        location: val('location'),
        linkedinUrl: val('linkedinUrl'),
        coverLetter: $('coverLetter').value || '',
        resume: resumeObj,
        status: val('status') === 'screening' ? 'screening' : 'new',
        sendAck: !!$('sendAck').checked,
        createAnyway: !!createAnyway
      };
      btn.disabled = true; btn.textContent = 'Saving…';
      api('/api/recruit/applications', { method: 'POST', body: body }).then(function (created) {
        closeDlg();
        load();
        if (created && created.id) SC.go(BASE + '/' + created.id);
      }).catch(function (er) {
        btn.disabled = false;
        if (er.status === 409 && er.data && er.data.code === 'DUPLICATE_APPLICATION') {
          showDup(er.data.matches || [], key);
          $('msg').innerHTML = '';
          return;
        }
        setSaveLabel();
        $('msg').innerHTML = '<div class="cr-err">' + esc(er.message) + '</div>';
      });
    }
    $('save').addEventListener('click', function () {
      var key = currentKey();
      if (key && key !== dupKeyShown) {
        // Not checked for these details yet: look first, so the warning comes before any create.
        clearTimeout(dupTimer);
        $('save').disabled = true; $('save').textContent = 'Checking…';
        checkDup().then(function (list) {
          $('save').disabled = false; setSaveLabel();
          if (!list.length) submit(false);
        });
        return;
      }
      submit(!!dupShown.length && dupKeyShown === key);   // "Create anyway" after the warning
    });
  }

  function openReferralModal() {
    var jobs = ((state.meta && state.meta.jobs) || []).filter(function (j) { return /^active$/i.test(j.status || ''); });
    var me = (SC && SC.me && SC.me().email) || '';
    var base = (state.meta && state.meta.publicBase) || location.origin;
    var dlg = openModalShell('Share a referral link',
      '<div class="cr-sub" style="margin-bottom:12px">Anyone who applies using this link is automatically tagged under <b>Referral</b> with your name/email.</div>' +
      '<div class="cr-row2">' +
        '<div class="cr-field"><label for="rf-job">Open job</label><select id="rf-job" class="input-field" data-rf="job">' +
          '<option value="">All active careers</option>' +
          jobs.map(function (j) { return '<option value="' + esc(j.code || j.id) + '">' + esc(j.title + (j.code ? ' (' + j.code + ')' : '')) + '</option>'; }).join('') +
        '</select></div>' +
        '<div class="cr-field"><label for="rf-who">Referred by (email or name)</label><input id="rf-who" class="input-field" data-rf="who" value="' + esc(me) + '" placeholder="employee@company.com"></div>' +
      '</div>' +
      '<div class="cr-field"><label for="rf-url">Referral link</label><input id="rf-url" class="input-field cr-code" readonly data-rf="url"></div>' +
      '<div class="cr-btns">' +
        '<button type="button" class="btn-primary" data-rf="copy">Copy link</button>' +
        '<button type="button" class="cr-link" data-rf="close">Close</button>' +
      '</div>');
    var m = dlg.modal;
    function updateUrl() {
      var ident = m.querySelector('[data-rf="job"]').value;
      var who = m.querySelector('[data-rf="who"]').value.trim();
      var path = ident ? '/careers/' + encodeURIComponent(ident) : '/careers/';
      var qs = 'src=referral' + (who ? '&ref=' + encodeURIComponent(who) : '');
      m.querySelector('[data-rf="url"]').value = base.replace(/\/+$/, '') + path + '?' + qs;
    }
    updateUrl();
    m.querySelector('[data-rf="job"]').addEventListener('change', updateUrl);
    m.querySelector('[data-rf="who"]').addEventListener('input', updateUrl);
    m.querySelector('[data-rf="close"]').addEventListener('click', dlg.close);
    m.querySelector('[data-rf="copy"]').addEventListener('click', function () {
      var inp = m.querySelector('[data-rf="url"]'), btn = m.querySelector('[data-rf="copy"]');
      inp.select();
      try { navigator.clipboard.writeText(inp.value); } catch (_) { try { document.execCommand('copy'); } catch (__) {} }
      btn.textContent = 'Copied!';
      setTimeout(function () { btn.textContent = 'Copy link'; }, 1500);
    });
  }

  /* ── settings + embed code ─────────────────────────────────────────────── */
  function openSettings() {
    var bg = document.createElement('div');
    bg.className = 'cr-modal-bg';
    bg.innerHTML = '<div class="cr-modal" role="dialog" aria-modal="true" aria-labelledby="cr-set-h"><h3 id="cr-set-h">Careers settings</h3><div class="cr-empty">Loading…</div></div>';
    state.root.appendChild(bg);
    var close = function () { if (bg.parentNode) bg.parentNode.removeChild(bg); document.removeEventListener('keydown', onKey, true); };
    var onKey = function (e) { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey, true);
    bg.addEventListener('click', function (e) { if (e.target === bg) close(); });
    api('/api/recruit/careers/settings').then(function (d) { renderSettings(bg.querySelector('.cr-modal'), d, close); })
      .catch(function (e) { bg.querySelector('.cr-modal').innerHTML = '<div class="cr-err">' + esc(e.message) + '</div>'; });
  }

  function renderSettings(m, d, close) {
    var s = d.settings || {}, can = !!d.canEdit;
    var base = (d.urls && d.urls.base) || location.origin;
    var dis = can ? '' : ' disabled';
    var questions = (s.questions || []).slice();
    m.innerHTML =
      '<h3 id="cr-set-h">Careers settings</h3>' + (can ? '' : '<div class="cr-err">You can view these settings; changing them needs recruitment.edit.</div>') +
      '<div data-cr="smsg"></div>' +
      '<label class="cr-check"><input type="checkbox" data-s="enabled"' + (s.enabled ? ' checked' : '') + dis + '> Careers page and widget are live</label>' +
      '<label class="cr-check"><input type="checkbox" data-s="showSalary"' + (s.showSalary ? ' checked' : '') + dis + '> Show salary ranges publicly</label>' +
      '<label class="cr-check"><input type="checkbox" data-s="showApplicants"' + (s.showApplicants ? ' checked' : '') + dis + '> Show the number of applicants</label>' +
      '<div class="cr-row2">' +
        '<div class="cr-field"><label for="cr-priv">Privacy notice URL</label><input id="cr-priv" class="input-field" data-s="privacyUrl" placeholder="https://…" value="' + esc(s.privacyUrl || '') + '"' + dis + '></div>' +
        '<div class="cr-field"><label for="cr-notify">Also email new applications to</label><input id="cr-notify" class="input-field" data-s="notifyEmails" placeholder="hr@company.com, …" value="' + esc((s.notifyEmails || []).join(', ')) + '"' + dis + '></div>' +
      '</div>' +
      '<div class="cr-field"><label for="cr-intro">Careers page intro</label><input id="cr-intro" class="input-field" maxlength="300" data-s="intro" value="' + esc(s.intro || '') + '"' + dis + '></div>' +
      '<div class="cr-field"><label for="cr-orig">Allowed websites (widget / iframe)</label><textarea id="cr-orig" class="input-field cr-code" data-s="allowedOrigins" placeholder="https://www.yourcompany.com"' + dis + '>' + esc((s.allowedOrigins || []).join('\n')) + '</textarea>' +
        '<div class="cr-hint">One origin per line (scheme + host, no path). Only these sites can show the job widget or frame the careers page.</div></div>' +
      ((d.customFields || []).length ? '<div class="cr-field"><label>Job fields shown publicly</label>' + d.customFields.map(function (f) {
        var on = f.public || (s.publicFields || []).indexOf(f.key) >= 0;
        return '<label class="cr-check"><input type="checkbox" data-pf="' + esc(f.key) + '"' + (on ? ' checked' : '') + (f.public || !can ? ' disabled' : '') + '> ' + esc(f.label) + '</label>';
      }).join('') + '<div class="cr-hint">Everything else on a job post stays internal.</div></div>' : '') +
      '<div class="cr-field"><label>Application questions (all jobs)</label><div data-cr="qs"></div>' +
        (can ? '<button type="button" class="cr-link" data-cr="qadd">+ Add question</button>' : '') + '</div>' +
      (can ? '<div class="cr-btns" style="margin:6px 0 18px"><button type="button" class="btn-primary btn-sm" data-cr="save">Save settings</button><button type="button" class="cr-link" data-cr="close">Close</button></div>' :
        '<div class="cr-btns" style="margin:6px 0 18px"><button type="button" class="cr-link" data-cr="close">Close</button></div>') +
      '<h3>Embed code</h3>' +
      '<div class="cr-row2">' +
        '<div class="cr-field"><label for="cr-e-dept">Department (optional)</label><input id="cr-e-dept" class="input-field" data-e="department" placeholder="e.g. Engineering"></div>' +
        '<div class="cr-field"><label for="cr-e-limit">Max jobs</label><input id="cr-e-limit" class="input-field" type="number" min="1" max="100" value="10" data-e="limit"></div>' +
      '</div>' +
      '<div class="cr-row2">' +
        '<div class="cr-field"><label for="cr-e-apply">Apply button</label><select id="cr-e-apply" class="input-field" data-e="apply"><option value="link">Opens the job on the careers page</option><option value="modal">Apply inline (pop-up form)</option></select></div>' +
        '<div class="cr-field"><label for="cr-e-theme">Theme</label><select id="cr-e-theme" class="input-field" data-e="theme"><option value="auto">Follow visitor (light/dark)</option><option value="light">Light</option><option value="dark">Dark</option></select></div>' +
      '</div>' +
      '<div class="cr-field"><label for="cr-snip">Widget snippet</label><textarea id="cr-snip" class="input-field cr-code" readonly data-cr="snip"></textarea><button type="button" class="cr-link" data-copy="cr-snip" style="margin-top:6px">Copy</button></div>' +
      '<div class="cr-field"><label for="cr-ifr">Or an iframe</label><textarea id="cr-ifr" class="input-field cr-code" readonly data-cr="ifr"></textarea><button type="button" class="cr-link" data-copy="cr-ifr" style="margin-top:6px">Copy</button>' +
        '<div class="cr-hint">The site must be in the allowed list above. The small script resizes the frame to its content.</div></div>' +
      '<div class="cr-btns"><a class="cr-link" href="/careers" target="_blank" rel="noopener">View careers page ↗</a></div>';

    function renderQs() {
      var box = m.querySelector('[data-cr="qs"]');
      if (!questions.length) { box.innerHTML = '<div class="cr-hint" style="margin-bottom:8px">No extra questions. Applicants give name, email, phone, LinkedIn, resume and a cover letter.</div>'; return; }
      box.innerHTML = questions.map(function (q, i) {
        return '<div class="cr-q" data-qi="' + i + '">' +
          '<input class="input-field" aria-label="Question" data-qf="label" maxlength="200" value="' + esc(q.label || '') + '"' + dis + '>' +
          '<select class="input-field" aria-label="Answer type" data-qf="type"' + dis + '>' + ['text', 'textarea', 'select', 'boolean', 'number', 'url', 'email'].map(function (t) { return '<option' + (q.type === t ? ' selected' : '') + '>' + t + '</option>'; }).join('') + '</select>' +
          '<label class="cr-check" style="margin:0"><input type="checkbox" data-qf="required"' + (q.required ? ' checked' : '') + dis + '> Required</label>' +
          (can ? '<button type="button" class="cr-x" aria-label="Remove question" data-qdel="' + i + '">×</button>' : '<span></span>') +
          (q.type === 'select' ? '<input class="input-field cr-qopts" aria-label="Options" data-qf="options" placeholder="Options, separated by commas" value="' + esc((q.options || []).join(', ')) + '"' + dis + '>' : '') +
          koHtml(q, i) +
          '</div>';
      }).join('');
      box.querySelectorAll('[data-qi]').forEach(function (row) {
        var i = +row.getAttribute('data-qi');
        row.querySelectorAll('[data-qf]').forEach(function (inp) {
          inp.addEventListener('change', function () {
            var k = inp.getAttribute('data-qf');
            questions[i][k] = k === 'required' ? inp.checked : k === 'options' ? inp.value.split(',').map(function (x) { return x.trim(); }).filter(Boolean) : inp.value;
            if (k === 'type') renderQs();
          });
        });
      });
      box.querySelectorAll('[data-qdel]').forEach(function (b) { b.addEventListener('click', function () { questions.splice(+b.getAttribute('data-qdel'), 1); renderQs(); }); });
      box.querySelectorAll('[data-ko]').forEach(function (inp) {
        inp.addEventListener('change', function () {
          var i = +inp.getAttribute('data-ko'), q = questions[i];
          var op = box.querySelector('[data-koop="' + i + '"]').value, val = box.querySelector('[data-koval="' + i + '"]');
          if (!op) { delete q.knockout; renderQs(); return; }
          var v = val ? val.value : (q.type === 'boolean' ? 'Yes' : '');
          q.knockout = { op: op, value: (op === 'oneOf' || op === 'notOneOf') ? v.split(',').map(function (x) { return x.trim(); }).filter(Boolean) : v };
          if (inp.getAttribute('data-koop') != null) renderQs();
        });
      });
    }
    /* Knockout: an answer that fails the rule rejects the application
       automatically (the reason is kept; recruiters can re-open it). */
    function koHtml(q, i) {
      var k = q.knockout || {}, op = k.op || '';
      var ops = q.type === 'number' ? [['', 'No knockout'], ['min', 'Reject if below'], ['max', 'Reject if above']]
        : q.type === 'boolean' ? [['', 'No knockout'], ['equals', 'Reject unless the answer is']]
        : q.type === 'select' ? [['', 'No knockout'], ['oneOf', 'Accept only'], ['notOneOf', 'Reject']]
        : [['', 'No knockout'], ['equals', 'Reject unless the answer is'], ['oneOf', 'Accept only'], ['notOneOf', 'Reject']];
      var val = Array.isArray(k.value) ? k.value.join(', ') : (k.value == null ? '' : String(k.value));
      var input = !op ? '<span></span>' : q.type === 'boolean'
        ? '<select class="input-field" data-ko="' + i + '" data-koval="' + i + '" aria-label="Required answer"' + dis + '><option' + (val !== 'No' ? ' selected' : '') + '>Yes</option><option' + (val === 'No' ? ' selected' : '') + '>No</option></select>'
        : '<input class="input-field" data-ko="' + i + '" data-koval="' + i + '" aria-label="Knockout value" value="' + esc(val) + '" placeholder="' + (op === 'min' || op === 'max' ? 'A number' : 'Answers, separated by commas') + '"' + dis + '>';
      return '<div class="cr-ko"><span>Knockout</span><select class="input-field" data-ko="' + i + '" data-koop="' + i + '" aria-label="Knockout rule"' + dis + '>' +
        ops.map(function (o) { return '<option value="' + o[0] + '"' + (o[0] === op ? ' selected' : '') + '>' + esc(o[1]) + '</option>'; }).join('') + '</select>' + input + '</div>';
    }
    renderQs();
    var add = m.querySelector('[data-cr="qadd"]');
    if (add) add.addEventListener('click', function () { questions.push({ label: '', type: 'text', required: false }); renderQs(); var ins = m.querySelectorAll('[data-qf="label"]'); if (ins.length) ins[ins.length - 1].focus(); });

    function snippet() {
      var g = function (k) { return (m.querySelector('[data-e="' + k + '"]').value || '').trim(); };
      var attrs = '';
      if (g('department')) attrs += ' data-department="' + esc(g('department')) + '"';
      attrs += ' data-limit="' + (parseInt(g('limit'), 10) || 10) + '"';
      if (g('apply') === 'modal') attrs += ' data-apply="modal"';
      if (g('theme') !== 'auto') attrs += ' data-theme="' + g('theme') + '"';
      m.querySelector('[data-cr="snip"]').value = '<div id="eversoft-jobs"></div>\n<script src="' + base + '/careers/widget.js"' + attrs + ' async></script>';
      var qp = '?embed=1' + (g('department') ? '&department=' + encodeURIComponent(g('department')) : '');
      m.querySelector('[data-cr="ifr"]').value = '<iframe id="eversoft-careers" src="' + base + '/careers' + qp + '" title="Open positions" style="width:100%;height:700px;border:0" loading="lazy"></iframe>\n' +
        '<script>addEventListener("message",function(e){if(e.origin==="' + base + '"&&e.data&&e.data.type==="eversoft-careers-height"){document.getElementById("eversoft-careers").style.height=e.data.height+"px";}});</script>';
    }
    m.querySelectorAll('[data-e]').forEach(function (i) { i.addEventListener('input', snippet); i.addEventListener('change', snippet); });
    snippet();
    m.querySelectorAll('[data-copy]').forEach(function (b) {
      b.addEventListener('click', function () {
        var ta = m.querySelector('#' + b.getAttribute('data-copy'));
        var done = function () { b.textContent = 'Copied'; setTimeout(function () { b.textContent = 'Copy'; }, 1500); };
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(ta.value).then(done, function () { ta.select(); document.execCommand('copy'); done(); });
        else { ta.select(); document.execCommand('copy'); done(); }
      });
    });
    m.querySelectorAll('[data-cr="close"]').forEach(function (b) { b.addEventListener('click', close); });
    var save = m.querySelector('[data-cr="save"]');
    if (save) save.addEventListener('click', function () {
      var v = function (k) { return m.querySelector('[data-s="' + k + '"]'); };
      var body = {
        enabled: v('enabled').checked, showSalary: v('showSalary').checked, showApplicants: v('showApplicants').checked,
        privacyUrl: v('privacyUrl').value.trim(), notifyEmails: v('notifyEmails').value, intro: v('intro').value.trim(),
        allowedOrigins: v('allowedOrigins').value.split(/[\s,]+/).filter(Boolean),
        publicFields: Array.prototype.map.call(m.querySelectorAll('[data-pf]:checked:not([disabled])'), function (i) { return i.getAttribute('data-pf'); }),
        questions: questions.filter(function (q) { return (q.label || '').trim(); })
      };
      save.disabled = true;
      api('/api/recruit/careers/settings', { method: 'PUT', body: body }).then(function (nd) {
        renderSettings(m, nd, close);
        var dropped = body.allowedOrigins.length - (nd.settings.allowedOrigins || []).length;
        m.querySelector('[data-cr="smsg"]').innerHTML = '<div class="cr-ok">Settings saved.' + (dropped > 0 ? ' ' + dropped + ' invalid website entr' + (dropped === 1 ? 'y was' : 'ies were') + ' ignored (use https://host only).' : '') + '</div>';
      }).catch(function (e) { save.disabled = false; m.querySelector('[data-cr="smsg"]').innerHTML = '<div class="cr-err">' + esc(e.message) + '</div>'; });
    });
  }

  /* ── page lifecycle ────────────────────────────────────────────────────── */
  function subId(sub) { var m = /^\/(\d+)$/.exec(sub || ''); return m ? +m[1] : null; }

  function mount(root, sub) {
    injectStyle();
    state.root = root;
    shell(root);
    renderTabs({});
    api('/api/recruit/applications/meta').then(function (meta) {
      state.meta = meta; fillJobs();
      var addBtn = state.root && state.root.querySelector('[data-cr="add"]');
      if (addBtn) addBtn.style.display = meta && meta.canEdit ? '' : 'none';
      if (meta.hiringManagerOnly && state.root) {
        /* Hiring managers see their own jobs' applications, read-only. */
        ['settings', 'setup'].forEach(function (k) { var b = state.root.querySelector('[data-cr="' + k + '"]'); if (b) b.style.display = 'none'; });
        var mm = state.root.querySelector('[data-cr="msg"]');
        if (mm) mm.innerHTML = '<div class="cr-ok">You can see the applications for jobs you are the hiring manager for. Read-only.</div>';
      }
      if (state.detailId) openDrawer(state.detailId);
      if (state.root && state.list.length) load();     /* re-draw so the checkboxes follow canEdit */
    }).catch(function () {});
    load();
    var id = subId(sub);
    if (id) openDrawer(id);
  }
  function update(root, sub) {
    var id = subId(sub);
    if (id) openDrawer(id); else closeDrawer(false);
  }
  function unmount() {
    closeDrawer(false);
    closeFiltersDrawer();
    state.root = null; state.token++;
  }

  function boot() {
    SC = window.HRMSSidecar;
    if (!SC) return false;
    SC.register({ base: BASE, title: 'Job Applications', mount: mount, update: update, unmount: unmount });
    return true;
  }
  /* Pure helpers for tests/hrms-careers-intake.test.js (no DOM needed). */
  window.__hrmsCareersIntake = { PRESETS: PRESETS, presetFill: presetFill, duplicateKey: duplicateKey, dupWarningHtml: dupWarningHtml, autofillPlan: autofillPlan, parseErrorText: parseErrorText };

  if (!boot()) {
    var tries = 0;
    var t = setInterval(function () { if (boot() || ++tries > 50) clearInterval(t); }, 100);
  }
})();
