/**
 * hrms-resume-bank.js  v1
 * Recruit > Resume Pool — a store of candidate resumes kept for future openings.
 *
 * Same no-rebuild injection pattern as hrms-bench-sales.js: the React bundle has no
 * route for /recruit/resume-bank, so this renders its own DOM into `.main`, hides
 * React's `.content`, and adds a "Resume Pool" link in the Recruit section directly
 * below Work Submissions. Backed by /api/recruit/resume-bank (resume files are stored
 * base64-in-row and sent through a multipart upload endpoint, like Bench Sales).
 *
 * Permissions: the same Recruit codes as the rest of the section —
 * recruitment.view / create / edit / delete.
 */
(function () {
  'use strict';

  var PATH = '/recruit/resume-pool';
  var OLD_PATH = '/recruit/resume-bank';   // the first name of this page - old bookmarks still land here
  var ID = { root: 'hrms-rb-root', style: 'hrms-rb-style', modal: 'hrms-rb-modal', drawer: 'hrms-rb-drawer', link: 'hrms-resume-bank-link', viewer: 'hrms-rb-viewer',
    cols: 'hrms-rb-cols', filters: 'hrms-rb-filters', menu: 'hrms-rb-menu', sendjob: 'hrms-rb-sendjob' };
  var STATUSES = ['Available', 'Submitted', 'Placed', 'Not Available'];
  var WORK_AUTH = ['', 'US Citizen', 'GC', 'GC EAD', 'H1B', 'H4 EAD', 'L2 EAD', 'OPT', 'CPT', 'TN', 'Indian Citizen', 'Other'];
  var MAX_MB = 34;
  var state = { page: false, loaded: false, loading: false, rows: [], search: '', status: '', error: '', cols: null,
    statusFilter: null, countryFilter: null, techFilter: null, pgNo: 1, pgSize: 25, predef: 'all', customs: [] };
  var LS_COLS = 'hrms_rb_columns_v1';
  var armed = false;

  /* ── helpers ──────────────────────────────────────────────────────────── */
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function sessionEmail() {
    try { return (JSON.parse(localStorage.getItem('hrms_session') || '{}').email) || ''; } catch (_) { return ''; }
  }
  function roleName() { try { return String(localStorage.getItem('hrms_role_name') || '').trim(); } catch (_) { return ''; } }
  function isUsa() { return roleName() === 'Recruiter (USA)'; }
  function isIndia() { return roleName() === 'Recruiter (India)'; }
  // Super Admin, HR and every role that is not a regional recruiter see both countries.
  function seesAll() { return !isUsa() && !isIndia(); }
  function regionLabel(v) { return v === 'usa' ? 'USA' : v === 'india' ? 'India' : 'Unassigned'; }
  function can(code) { return window.__hrmsCan ? window.__hrmsCan(code) : true; }
  function api(path, opts) {
    opts = opts || {};
    var isForm = typeof FormData !== 'undefined' && opts.body instanceof FormData;
    if (opts.body && !isForm && typeof opts.body !== 'string') opts.body = JSON.stringify(opts.body);
    var hdrs = isForm ? {} : { 'Content-Type': 'application/json' };
    var em = sessionEmail();
    if (em) hdrs['X-User-Email'] = em;
    opts.headers = Object.assign(hdrs, opts.headers || {});
    return fetch('/api' + path, opts).then(function (r) {
      return r.text().then(function (t) {
        var d = null;
        if (t) { try { d = JSON.parse(t); } catch (_) { d = t; } }
        if (!r.ok) {
          var msg = r.status === 413 ? 'The file is too large for the server to accept - try a smaller file.'
            : ((d && typeof d === 'object' && (d.message || d.error || d.detail)) || ('HTTP ' + r.status));
          var e = new Error(msg); e.status = r.status; e.data = d; throw e;
        }
        return d;
      });
    });
  }
  function toast(msg, type) {
    var el = document.getElementById('hrms-rb-toast');
    if (el) el.remove();
    el = document.createElement('div');
    el.id = 'hrms-rb-toast';
    el.className = 'rb-toast ' + (type === 'error' ? 'err' : 'ok');
    el.textContent = msg;
    document.body.appendChild(el);
    setTimeout(function () { el.style.opacity = '0'; }, 3200);
    setTimeout(function () { if (el.parentNode) el.remove(); }, 3700);
  }
  function badge(text) {
    var k = text === 'Available' ? 'ok' : text === 'Placed' ? 'info' : text === 'Not Available' ? 'err' : 'warn';
    return '<span class="rb-badge ' + k + '">' + esc(text || 'Available') + '</span>';
  }
  function fmtDate(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    return isNaN(d) ? '' : d.toLocaleDateString(undefined, { day: '2-digit', month: 'short', year: 'numeric' });
  }
  function techChips(v, max) {
    var list = String(v || '').split(',').map(function (x) { return x.trim(); }).filter(Boolean);
    if (!list.length) return '<span class="rb-mute">-</span>';
    var shown = list.slice(0, max || 3).map(function (t) { return '<span class="rb-chip">' + esc(t) + '</span>'; }).join('');
    return shown + (list.length > (max || 3) ? '<span class="rb-chip more">+' + (list.length - (max || 3)) + '</span>' : '');
  }
  function rowById(id) {
    for (var i = 0; i < state.rows.length; i++) if (state.rows[i].id === id) return state.rows[i];
    return null;
  }

  /* ── data ─────────────────────────────────────────────────────────────── */
  function load() {
    state.loading = true;
    api('/recruit/resume-bank').then(function (rows) {
      state.rows = Array.isArray(rows) ? rows : [];
      state.error = '';
    }).catch(function (e) {
      state.error = e.message || 'Could not load resumes';
    }).then(function () {
      state.loading = false; state.loaded = true;
      if (state.page) render();
    });
  }
  function expYears(r) {
    var m = String(r.experience || '').match(/\d+(\.\d+)?/);
    return m ? parseFloat(m[0]) : null;
  }
  function daysAgo(iso) {
    var d = new Date(iso);
    return isNaN(d) ? null : (Date.now() - d.getTime()) / 86400000;
  }
  var PREDEF = [
    ['all', 'All Resumes'], ['available', 'Available candidates'], ['withResume', 'With a resume file'],
    ['noResume', 'Without a resume file'], ['added7', 'Added in the last 7 days'], ['added30', 'Added in the last 30 days'],
    ['exp5', '5+ years experience'], ['exp10', '10+ years experience'],
  ];
  function predefOk(r, k) {
    if (k === 'available') return (r.status || 'Available') === 'Available';
    if (k === 'withResume') return !!r.hasResume;
    if (k === 'noResume') return !r.hasResume;
    if (k === 'added7') { var d7 = daysAgo(r.createdAt); return d7 !== null && d7 <= 7; }
    if (k === 'added30') { var d30 = daysAgo(r.createdAt); return d30 !== null && d30 <= 30; }
    if (k === 'exp5') { var e5 = expYears(r); return e5 !== null && e5 >= 5; }
    if (k === 'exp10') { var e10 = expYears(r); return e10 !== null && e10 >= 10; }
    return true;
  }
  function techList(r) {
    return String(r.technology || '').split(',').map(function (x) { return x.trim(); }).filter(Boolean);
  }
  function allTechs() {
    var seen = {}, out = [];
    state.rows.forEach(function (r) { techList(r).forEach(function (t) { if (!seen[t.toLowerCase()]) { seen[t.toLowerCase()] = 1; out.push(t); } }); });
    return out.sort(function (a, b) { return a.localeCompare(b); });
  }
  function activeFilterCount() {
    return (state.statusFilter ? 1 : 0) + (state.countryFilter ? 1 : 0) + (state.techFilter ? 1 : 0) + (state.predef !== 'all' ? 1 : 0) +
      state.customs.filter(function (c) { return c.val; }).length;
  }
  function filtered() {
    var q = state.search.trim().toLowerCase();
    var cust = state.customs.filter(function (c) { return c.val; });
    return state.rows.filter(function (r) {
      var st = r.status || 'Available';
      if (state.status && st !== state.status) return false;
      if (state.statusFilter && state.statusFilter.indexOf(st) === -1) return false;
      if (state.countryFilter && state.countryFilter.indexOf(r.region || '') === -1) return false;
      if (state.techFilter && !techList(r).some(function (t) { return state.techFilter.map(function (x) { return x.toLowerCase(); }).indexOf(t.toLowerCase()) !== -1; })) return false;
      if (!predefOk(r, state.predef)) return false;
      for (var i = 0; i < cust.length; i++) {
        var col = colByKey(cust[i].key);
        var hay = String(col ? col.raw(r) : '').toLowerCase();
        if (hay.indexOf(cust[i].val.trim().toLowerCase()) === -1) return false;
      }
      if (!q) return true;
      return [r.name, r.email, r.phone, r.technology, r.location, r.currentCompany, r.qualification, r.source]
        .join(' ').toLowerCase().indexOf(q) !== -1;
    });
  }

  /* ── resume file actions ──────────────────────────────────────────────── */
  /* View opens the resume right here in a viewer (PDFs show inline); the viewer has the Download button. */
  var viewerUrl = null, viewerKey = null;
  function closeViewer() {
    var ov = document.getElementById(ID.viewer);
    if (ov) ov.remove();
    if (viewerUrl) { URL.revokeObjectURL(viewerUrl); viewerUrl = null; }
    if (viewerKey) { document.removeEventListener('keydown', viewerKey, true); viewerKey = null; }
  }
  function downloadResume(row) {
    var h = {}; var em = sessionEmail(); if (em) h['X-User-Email'] = em;
    fetch('/api/recruit/resume-bank/' + row.id + '/file', { headers: h }).then(function (r) {
      if (!r.ok) throw new Error('No resume stored');
      return r.blob();
    }).then(function (blob) {
      var u = URL.createObjectURL(blob), a = document.createElement('a');
      a.href = u; a.download = row.resumeFileName || 'resume';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(u); }, 4000);
    }).catch(function (e) { toast(e.message || 'Could not download the resume', 'error'); });
  }
  function openResume(row) {
    closeViewer();
    var name = row.resumeFileName || 'resume';
    var ov = document.createElement('div');
    ov.id = ID.viewer; ov.className = 'rb-ov center rb-vw-ov';
    ov.innerHTML =
      '<div class="rb-vw" role="dialog" aria-label="Resume viewer">' +
        '<div class="rb-dw-h"><h3>' + esc(name) + '</h3>' +
          '<button class="rb-btn primary" id="rb-vw-dl" disabled>&#10515; Download</button>' +
          '<button class="rb-x" id="rb-vw-x" title="Close">&times;</button></div>' +
        '<div class="rb-vw-b" id="rb-vw-b"><div class="rb-vw-msg">Loading&hellip;</div></div>' +
      '</div>';
    document.body.appendChild(ov);
    ov.addEventListener('mousedown', function (e) { if (e.target === ov) closeViewer(); });
    ov.querySelector('#rb-vw-x').addEventListener('click', closeViewer);
    viewerKey = function (e) { if (e.key === 'Escape') { e.stopPropagation(); closeViewer(); } };
    document.addEventListener('keydown', viewerKey, true);
    var h = {}; var em = sessionEmail(); if (em) h['X-User-Email'] = em;
    fetch('/api/recruit/resume-bank/' + row.id + '/file', { headers: h }).then(function (r) {
      if (!r.ok) throw new Error('No resume stored');
      return r.blob();
    }).then(function (blob) {
      if (!document.getElementById(ID.viewer)) return;       // closed while loading
      viewerUrl = URL.createObjectURL(blob);
      var dl = ov.querySelector('#rb-vw-dl');
      dl.disabled = false;
      dl.addEventListener('click', function () {
        var a = document.createElement('a');
        a.href = viewerUrl; a.download = name;
        document.body.appendChild(a); a.click(); a.remove();
      });
      var body = ov.querySelector('#rb-vw-b');
      if (/pdf/i.test(blob.type) || /\.pdf$/i.test(name)) {
        body.innerHTML = '<iframe class="rb-vw-fr" title="' + esc(name) + '" src="' + viewerUrl + '"></iframe>';
      } else {
        body.innerHTML = '<div class="rb-vw-msg"><div class="big">&#128196;</div><b>' + esc(name) + '</b>' +
          '<div class="rb-mute" style="margin-top:6px">Word documents can\'t be previewed in the browser. Use Download to open it.</div></div>';
      }
    }).catch(function (e) {
      var body = ov.querySelector('#rb-vw-b');
      if (body) body.innerHTML = '<div class="rb-vw-msg">' + esc(e.message || 'Could not open the resume') + '</div>';
    });
  }

  /* ── table ────────────────────────────────────────────────────────────── */
  var DASH = '<span class="rb-mute">-</span>';
  function plain(key) { return function (r) { return r[key] ? esc(r[key]) : DASH; }; }
  function rawOf(key) { return function (r) { return r[key] || ''; }; }
  var ALL_COLS = [
    { key: 'name', label: 'Candidate', on: true, html: function (r) { return '<div class="rb-name">' + esc(r.name) + '</div>'; }, raw: rawOf('name') },
    { key: 'technology', label: 'Technology', on: true, html: function (r) { return '<div class="rb-chips">' + techChips(r.technology, 3) + '</div>'; }, raw: rawOf('technology') },
    { key: 'experience', label: 'Experience', on: true, html: function (r) { return r.experience ? esc(r.experience) + (/yr|year/i.test(r.experience) ? '' : ' yrs') : DASH; }, raw: rawOf('experience') },
    { key: 'location', label: 'Location', on: true, html: plain('location'), raw: rawOf('location') },
    { key: 'region', label: 'Country', on: true, adminOnly: true, html: function (r) { return '<span class="rb-badge info">' + esc(regionLabel(r.region)) + '</span>'; }, raw: function (r) { return regionLabel(r.region); } },
    { key: 'email', label: 'Candidate Email', on: true, html: plain('email'), raw: rawOf('email') },
    { key: 'phone', label: 'Candidate Contact', on: true, html: plain('phone'), raw: rawOf('phone') },
    { key: 'status', label: 'Status', on: true, html: function (r) { return badge(r.status); }, raw: function (r) { return r.status || 'Available'; } },
    { key: 'resume', label: 'Resume', on: true, nofilter: true,
      html: function (r) {
        return r.hasResume
          ? '<span class="rb-lks"><a href="#" class="rb-link" data-act="view" data-id="' + r.id + '">View</a> <span class="rb-mute">|</span> <a href="#" class="rb-link" data-act="download" data-id="' + r.id + '">Download</a></span>'
          : '<span class="rb-mute">No file</span>';
      }, raw: function (r) { return r.hasResume ? r.resumeFileName : ''; } },
    { key: 'createdAt', label: 'Added', on: true, nofilter: true, html: function (r) { return esc(fmtDate(r.createdAt)); }, raw: function (r) { return fmtDate(r.createdAt); } },
    { key: 'vendorPrimeVendor', label: 'Vendor / Prime Vendor', on: false, vendor: true, html: plain('vendorPrimeVendor'), raw: rawOf('vendorPrimeVendor') },
    { key: 'vendorPersonName', label: 'Vendor person Name/Client', on: false, vendor: true, html: plain('vendorPersonName'), raw: rawOf('vendorPersonName') },
    { key: 'vendorEmail', label: 'Vendor Email', on: false, vendor: true, html: plain('vendorEmail'), raw: rawOf('vendorEmail') },
    { key: 'vendorContact', label: 'Vendor Contact', on: false, vendor: true, html: plain('vendorContact'), raw: rawOf('vendorContact') },
    { key: 'currentCompany', label: 'Current Company', on: false, html: plain('currentCompany'), raw: rawOf('currentCompany') },
    { key: 'qualification', label: 'Qualification', on: false, html: plain('qualification'), raw: rawOf('qualification') },
    { key: 'workAuthorization', label: 'Work Authorization', on: false, usOnly: true, html: plain('workAuthorization'), raw: rawOf('workAuthorization') },
    { key: 'expectedRate', label: expLabel(), on: false, html: plain('expectedRate'), raw: rawOf('expectedRate') },
    { key: 'noticePeriod', label: 'Notice Period', on: false, html: plain('noticePeriod'), raw: rawOf('noticePeriod') },
    { key: 'source', label: 'Source', on: false, html: plain('source'), raw: rawOf('source') },
    { key: 'notes', label: 'Notes', on: false, html: function (r) { return r.notes ? '<span class="rb-clip">' + esc(r.notes) + '</span>' : DASH; }, raw: rawOf('notes') },
  ];
  function colByKey(k) { for (var i = 0; i < ALL_COLS.length; i++) if (ALL_COLS[i].key === k) return ALL_COLS[i]; return null; }
  // Vendor columns belong to the USA recruiter's records: on by default for them, off for admins, absent for India.
  function colHidden(c) { return ((!!c.vendor || !!c.usOnly) && isIndia()) || (!!c.adminOnly && !seesAll()); }
  function defaultColState() {
    return ALL_COLS.filter(function (c) { return !colHidden(c); }).map(function (c) { return { key: c.key, on: c.on || (!!c.vendor && isUsa()) }; });
  }
  function loadCols() {
    var saved = null;
    try { saved = JSON.parse(localStorage.getItem(LS_COLS) || 'null'); } catch (_) {}
    var out = [], seen = {};
    if (Array.isArray(saved)) {
      saved.forEach(function (c) { if (c && colByKey(c.key) && !colHidden(colByKey(c.key)) && !seen[c.key]) { seen[c.key] = 1; out.push({ key: c.key, on: !!c.on }); } });
    }
    defaultColState().forEach(function (c) { if (!seen[c.key]) out.push(c); });   // columns added later
    state.cols = out;
  }
  function saveCols() { try { localStorage.setItem(LS_COLS, JSON.stringify(state.cols)); } catch (_) {} }
  function shownCols() {
    if (!state.cols) loadCols();
    return state.cols.filter(function (c) { return c.on && !colHidden(colByKey(c.key)); }).map(function (c) { return colByKey(c.key); });
  }
  function tableHtml() {
    var rows = filtered(), cols = shownCols();
    if (state.error) return '<div class="rb-empty"><div class="big">!</div>' + esc(state.error) + '</div>';
    if (!rows.length) {
      return '<div class="rb-empty"><div class="big">&#128196;</div>' +
        (state.rows.length ? 'No resumes match your search or filters.' : 'No resumes saved yet. Use "+ Add Resume" to upload the first one.') + '</div>';
    }
    var total = rows.length, pages = Math.max(1, Math.ceil(total / state.pgSize));
    if (state.pgNo > pages) state.pgNo = pages;
    if (state.pgNo < 1) state.pgNo = 1;
    var start = (state.pgNo - 1) * state.pgSize;
    var pageRows = rows.slice(start, start + state.pgSize);
    return '<div class="rb-wrap"><table class="rb-table"><thead><tr>' +
      cols.map(function (c) { return '<th>' + esc(c.label) + '</th>'; }).join('') + '</tr></thead><tbody>' +
      pageRows.map(function (r) {
        return '<tr class="rb-tr" data-id="' + r.id + '">' + cols.map(function (c, ci) { return '<td data-l="' + esc(c.label) + '" data-k="' + c.key + '"' + (ci === 0 ? ' class="rb-c0"' : '') + '>' + c.html(r) + '</td>'; }).join('') + '</tr>';
      }).join('') + '</tbody></table></div>' + pagerHtml(total, start, pageRows.length, pages);
  }
  var PAGE_SIZES = [10, 25, 50, 100];
  function pagerHtml(total, start, shown, pages) {
    var p = state.pgNo;
    // The site's one pager (hrms-pager.css, same as the Dashboard directory).
    return '<div id="rb-pg" class="hrms-dir-pagination hrms-pg-split">' +
      '<div class="hrms-pg-count">' + (start + 1) + '&ndash;' + (start + shown) + ' of ' + total + '</div>' +
      '<div class="hrms-dir-pagination-controls">' +
        '<label class="hrms-dir-page-size"><select id="rb-psize" aria-label="Rows per page">' + PAGE_SIZES.map(function (z) { return '<option value="' + z + '"' + (z === state.pgSize ? ' selected' : '') + '>' + z + ' / page</option>'; }).join('') + '</select></label>' +
        '<button type="button" class="hrms-dir-page-btn" data-pg="prev" aria-label="Previous page"' + (p <= 1 ? ' disabled' : '') + '>Prev</button>' +
        '<span class="hrms-dir-page-current" aria-current="page">' + p + '</span>' +
        '<button type="button" class="hrms-dir-page-btn" data-pg="next" aria-label="Next page"' + (p >= pages ? ' disabled' : '') + '>Next</button>' +
      '</div></div>';
  }

  function render() {
    var root = document.getElementById(ID.root);
    if (!root) return;
    if (!state.loaded && !state.loading) { load(); }
    root.innerHTML =
      '<div class="rb-h"><h2>Resume Pool</h2></div>' +
      '<div class="rb-sub">Resumes saved for future openings - search by skill, location or name when a new requirement comes in.</div>' +
      '<div class="rb-toolbar">' +
        '<input class="rb-in rb-search" id="rb-search" placeholder="Search name, skill, location, email&hellip;" value="' + esc(state.search) + '">' +
        '<select class="rb-in rb-sel" id="rb-status"><option value="">All statuses</option>' +
          STATUSES.map(function (s) { return '<option' + (state.status === s ? ' selected' : '') + '>' + s + '</option>'; }).join('') + '</select>' +
        (seesAll() ? '<select class="rb-in rb-sel" id="rb-country" title="Country"><option value="">All countries</option>' +
          [['usa', 'USA'], ['india', 'India'], ['', 'Unassigned']].map(function (c) {
            var on = state.countryFilter && state.countryFilter.length === 1 && state.countryFilter[0] === c[0];
            return '<option value="' + (c[0] || 'none') + '"' + (on ? ' selected' : '') + '>' + c[1] + '</option>';
          }).join('') + '</select>' : '') +
        '<button class="rb-btn' + (activeFilterCount() ? ' active' : '') + '" id="rb-filters" title="Edit Filters">' + ICON_FILTERS + 'Filters​' +   /* zero-width space: keeps hrms-recruit-kpi.js from adding its KPI button here */
          (activeFilterCount() ? '<span class="rb-fbadge">' + activeFilterCount() + '</span>' : '') + '</button>' +
        '<button class="rb-btn" id="rb-columns" title="Show, hide and reorder columns">' + ICON_COLUMNS + 'Manage Columns</button>' +
        '<div style="position:relative"><button class="rb-btn" id="rb-export">&#10515; Export &#9662;</button></div>' +
        (can('recruitment.create') ? '<button class="rb-btn primary" id="rb-new">+ Add Resume</button>' : '') +
        '<span class="rb-count" id="rb-count"></span>' +
      '</div>' +
      '<div id="rb-table-wrap">' + (state.loading && !state.loaded ? '<div class="rb-empty">Loading&hellip;</div>' : tableHtml()) + '</div>';
    countText();
    var tt = document.querySelector('.topbar-title');
    if (tt) tt.textContent = 'Resume Pool';

    var tw = root.querySelector('#rb-table-wrap');
    tw.addEventListener('click', function (e) {
      var b = e.target.closest && e.target.closest('[data-pg]');
      if (!b || b.disabled) return;
      var v = b.getAttribute('data-pg'), pages = Math.max(1, Math.ceil(filtered().length / state.pgSize));
      if (v === 'first') state.pgNo = 1; else if (v === 'prev') state.pgNo = Math.max(1, state.pgNo - 1);
      else if (v === 'next') state.pgNo = Math.min(pages, state.pgNo + 1); else if (v === 'last') state.pgNo = pages;
      else state.pgNo = +v;
      refreshTable(true);
    });
    tw.addEventListener('change', function (e) {
      if (e.target && e.target.id === 'rb-psize') { state.pgSize = +e.target.value; state.pgNo = 1; refreshTable(true); }
    });
    root.querySelector('#rb-search').addEventListener('input', function (e) { state.search = e.target.value; refreshTable(); });
    root.querySelector('#rb-status').addEventListener('change', function (e) { state.status = e.target.value; refreshTable(); });
    var cs = root.querySelector('#rb-country');
    if (cs) cs.addEventListener('change', function (e) {
      var v = e.target.value;
      state.countryFilter = v ? [v === 'none' ? '' : v] : null;
      refreshTable();
    });
    root.querySelector('#rb-filters').addEventListener('click', function (e) { e.stopPropagation(); openFilters(); });
    root.querySelector('#rb-columns').addEventListener('click', function (e) { e.stopPropagation(); openColumns(); });
    root.querySelector('#rb-export').addEventListener('click', function (e) { e.stopPropagation(); toggleExport(e.currentTarget); });
    var nb = root.querySelector('#rb-new');
    if (nb) nb.addEventListener('click', function () { openForm(null); });
  }
  function countText() {
    var el = document.getElementById('rb-count');
    if (el) el.textContent = filtered().length + ' of ' + state.rows.length + ' resumes';
  }
  function refreshTable(keepPage) {
    if (keepPage !== true) state.pgNo = 1;
    var w = document.getElementById('rb-table-wrap');
    if (w) w.innerHTML = tableHtml();
    countText();
    var csel = document.getElementById('rb-country');
    if (csel) {
      var cf = state.countryFilter;
      csel.value = cf && cf.length === 1 ? (cf[0] || 'none') : '';
    }
    var fb = document.getElementById('rb-filters');
    if (fb) {
      var n = activeFilterCount(), bd = fb.querySelector('.rb-fbadge');
      fb.classList.toggle('active', !!n);
      if (n && !bd) fb.insertAdjacentHTML('beforeend', '<span class="rb-fbadge">' + n + '</span>');
      else if (n && bd) bd.textContent = n;
      else if (!n && bd) bd.remove();
    }
  }

  /* table clicks (delegated once on document so re-renders keep working) */
  function onDocClick(e) {
    var t = e.target;
    if (!state.page || !t || !t.closest) return;
    var act = t.closest('[data-act]');
    if (act && act.closest('#' + ID.root)) {
      e.preventDefault(); e.stopPropagation();
      var row = rowById(Number(act.getAttribute('data-id')));
      if (row) { if (act.getAttribute('data-act') === 'download') downloadResume(row); else openResume(row); }
      return;
    }
    var tr = t.closest('.rb-tr');
    if (tr && tr.closest('#' + ID.root)) openDrawer(Number(tr.getAttribute('data-id')));
  }

  /* ── detail drawer ────────────────────────────────────────────────────── */
  function closeOverlay() {
    closeViewer();
    closeSendToJob();
    destroyMounts();
    [ID.modal, ID.drawer, ID.cols, ID.filters, ID.menu].forEach(function (id) { var el = document.getElementById(id); if (el) el.remove(); });
  }
  function kv(k, v) {
    return '<div class="rb-row2"><span class="k">' + k + '</span><span class="v">' + (v ? v : '<span class="rb-mute">-</span>') + '</span></div>';
  }
  function openDrawer(id) {
    var r = rowById(id);
    if (!r) return;
    closeOverlay();
    var ov = document.createElement('div');
    ov.id = ID.drawer; ov.className = 'rb-ov';
    ov.innerHTML =
      '<div class="rb-dw" role="dialog" aria-label="Resume details">' +
        '<div class="rb-dw-h"><h3>' + esc(r.name) + '</h3><button class="rb-x" id="rb-dx" title="Close">&times;</button></div>' +
        '<div class="rb-dw-b">' +
          '<div class="rb-dw-top">' + badge(r.status) + (seesAll() ? ' <span class="rb-badge info">' + esc(regionLabel(r.region)) + '</span>' : '') + '</div>' +
          kv('Technology', r.technology ? '<div class="rb-chips r">' + techChips(r.technology, 50) + '</div>' : '') +
          kv('Experience', esc(r.experience)) + kv('Current Company', esc(r.currentCompany)) + kv('Qualification', esc(r.qualification)) +
          kv('Location', esc(r.location)) + kv('Candidate Email', esc(r.email)) + kv('Candidate Contact', esc(r.phone)) +
          (isIndia() ? '' : kv('Work Authorization', esc(r.workAuthorization))) + kv(expLabel(), esc(r.expectedRate)) +
          kv('Notice Period', esc(r.noticePeriod)) + kv('Source', esc(r.source)) + kv('Added', esc(fmtDate(r.createdAt))) +
          ((isUsa() || r.vendorPrimeVendor || r.vendorPersonName || r.vendorEmail || r.vendorContact) && !isIndia()
            ? '<div class="rb-dsec">Vendor</div>' + kv('Vendor / Prime Vendor', esc(r.vendorPrimeVendor)) + kv('Vendor person Name/Client', esc(r.vendorPersonName)) +
              kv('Vendor Email', esc(r.vendorEmail)) + kv('Vendor Contact', esc(r.vendorContact)) : '') +
          (r.notes ? '<div class="rb-notes"><div class="k">Notes</div>' + esc(r.notes).replace(/\n/g, '<br>') + '</div>' : '') +
          '<div class="rb-resume">' +
            (r.hasResume
              ? '<div class="rb-file">&#128196; <b>' + esc(r.resumeFileName) + '</b></div>' +
                '<button class="rb-btn primary" id="rb-view">View Resume</button> <button class="rb-btn" id="rb-dl">&#10515; Download</button>'
              : '<div class="rb-mute">No resume uploaded for this candidate.</div>') +
          '</div>' +
          '<div class="rb-act">' +
            (can('recruitment.edit') ? '<button class="rb-btn primary" id="rb-tojob">Send to job</button> ' : '') +
            (can('recruitment.edit') ? '<button class="rb-btn" id="rb-edit">Edit</button>' : '') +
            (can('recruitment.delete') ? '<button class="rb-btn danger" id="rb-del">Delete</button>' : '') +
          '</div>' +
        '</div>' +
      '</div>';
    document.body.appendChild(ov);
    function close() { ov.remove(); document.removeEventListener('keydown', key); }
    function key(e) { if (e.key === 'Escape') close(); }
    document.addEventListener('keydown', key);
    ov.addEventListener('mousedown', function (e) { if (e.target === ov) close(); });
    ov.querySelector('#rb-dx').addEventListener('click', close);
    var v = ov.querySelector('#rb-view'); if (v) v.addEventListener('click', function () { openResume(r); });
    var dlb = ov.querySelector('#rb-dl'); if (dlb) dlb.addEventListener('click', function () { downloadResume(r); });
    var tj = ov.querySelector('#rb-tojob'); if (tj) tj.addEventListener('click', function () { openSendToJob(r); });
    var ed = ov.querySelector('#rb-edit'); if (ed) ed.addEventListener('click', function () { close(); openForm(r); });
    var del = ov.querySelector('#rb-del');
    if (del) del.addEventListener('click', function () {
      if (!window.confirm('Delete ' + r.name + ' from the Resume Pool? This cannot be undone.')) return;
      api('/recruit/resume-bank/' + r.id, { method: 'DELETE' }).then(function () {
        state.rows = state.rows.filter(function (x) { return x.id !== r.id; });
        close(); refreshTable(); toast('Resume deleted');
      }).catch(function (e) { toast(e.message, 'error'); });
    });
  }


  /* ── companies, by country (the Current Company dropdown) ──────────────
     USA recruiter: US companies and MNCs. India recruiter: Indian companies and the MNCs
     with big India centres. Admin / HR: both. Anything not listed can be typed in. */
  var COMPANY_USA = [
    'Microsoft', 'Google', 'Amazon', 'Amazon Web Services (AWS)', 'Apple', 'Meta', 'IBM', 'Oracle', 'Salesforce', 'Adobe',
    'Intel', 'Cisco', 'Dell Technologies', 'HP Inc.', 'Hewlett Packard Enterprise', 'Qualcomm', 'NVIDIA', 'AMD',
    'Texas Instruments', 'Micron', 'Broadcom', 'VMware', 'ServiceNow', 'Workday', 'Snowflake', 'Databricks', 'Intuit',
    'PayPal', 'eBay', 'Netflix', 'Tesla', 'Uber', 'LinkedIn', 'Zoom', 'Motorola Solutions', 'Xerox', 'Honeywell',
    'General Electric', 'Cognizant', 'Accenture', 'Deloitte', 'PwC', 'EY (Ernst & Young)', 'KPMG', 'DXC Technology',
    'Kyndryl', 'Unisys', 'SAIC', 'Leidos', 'Booz Allen Hamilton', 'CACI', 'GDIT', 'Insight Enterprises', 'Perficient',
    'JPMorgan Chase', 'Bank of America', 'Wells Fargo', 'Citi', 'Goldman Sachs', 'Morgan Stanley', 'American Express',
    'Capital One', 'Visa', 'Mastercard', 'Fidelity Investments', 'State Street', 'BNY Mellon', 'U.S. Bancorp', 'Truist',
    'PNC', 'Charles Schwab', 'Vanguard', 'BlackRock', 'Prudential Financial', 'MetLife', 'AIG', 'Allstate', 'State Farm',
    'Travelers', 'Liberty Mutual', 'Nationwide', 'Aflac', 'Fannie Mae', 'Freddie Mac',
    'UnitedHealth Group', 'CVS Health', 'Cigna', 'Elevance Health (Anthem)', 'Humana', 'Kaiser Permanente', 'HCA Healthcare',
    'Pfizer', 'Johnson & Johnson', 'Merck', 'Abbott', 'Medtronic', 'Bristol Myers Squibb', 'Eli Lilly', 'AbbVie', 'Amgen',
    'Cerner', 'Epic Systems', 'McKesson', 'Cardinal Health',
    'Walmart', 'Target', 'Costco', 'The Home Depot', "Lowe's", 'Best Buy', 'Kroger', 'Walgreens', 'Nike', 'Procter & Gamble',
    'PepsiCo', 'The Coca-Cola Company', 'Starbucks', "McDonald's", 'Disney', 'FedEx', 'UPS',
    'Verizon', 'AT&T', 'T-Mobile', 'Comcast', 'Charter Communications',
    'Ford', 'General Motors', 'Boeing', 'Lockheed Martin', 'RTX (Raytheon)', 'Northrop Grumman', 'General Dynamics',
    'Delta Air Lines', 'American Airlines', 'United Airlines', 'ExxonMobil', 'Chevron', 'ConocoPhillips', 'Caterpillar',
    'John Deere', '3M', 'Dow', 'DuPont'
  ];
  var COMPANY_INDIA = [
    'Tata Consultancy Services (TCS)', 'Infosys', 'Wipro', 'HCLTech', 'Tech Mahindra', 'LTIMindtree', 'Mphasis', 'Hexaware',
    'Persistent Systems', 'Coforge', 'Cyient', 'Zensar', 'Birlasoft', 'Sonata Software', 'Mastek', 'Tata Elxsi', 'Infosys BPM',
    'Happiest Minds', 'KPIT Technologies', 'Newgen Software', 'Ramco Systems', 'Intellect Design Arena', 'Firstsource', 'Mindtree',
    'Accenture', 'Cognizant', 'Capgemini', 'IBM', 'Microsoft', 'Google', 'Amazon', 'Oracle', 'SAP', 'Adobe', 'Dell Technologies',
    'Cisco', 'Intel', 'Qualcomm', 'Deloitte', 'PwC', 'EY (Ernst & Young)', 'KPMG', 'Genpact', 'Concentrix', 'DXC Technology',
    'Kyndryl', 'NTT DATA', 'Fujitsu', 'Hitachi', 'Siemens', 'Bosch', 'Samsung', 'Ericsson', 'Nokia', 'Honeywell',
    'Goldman Sachs', 'JPMorgan Chase', 'Morgan Stanley', 'Wells Fargo', 'Citi', 'American Express', 'Barclays', 'HSBC',
    'Standard Chartered', 'Deutsche Bank', 'UBS',
    'HDFC Bank', 'ICICI Bank', 'Axis Bank', 'State Bank of India', 'Kotak Mahindra Bank', 'Bajaj Finserv', 'Bharti Airtel',
    'Reliance Industries', 'Reliance Jio', 'Vodafone Idea', 'Tata Motors', 'Tata Steel', 'Mahindra', 'Larsen & Toubro', 'ITC',
    'Adani Group', 'Maruti Suzuki', 'Bajaj Auto', 'Hindustan Unilever', 'Asian Paints', 'Titan',
    'Sun Pharma', "Dr. Reddy's Laboratories", 'Cipla', 'Apollo Hospitals',
    'Flipkart', 'Paytm', 'Zomato', 'Swiggy', 'Ola', 'Freshworks', 'Zoho'
  ];
  function uniq(list) {
    var seen = {}, out = [];
    list.forEach(function (x) { var k = String(x).toLowerCase(); if (!seen[k]) { seen[k] = 1; out.push(x); } });
    return out;
  }
  function companyOptions() {
    if (isUsa()) return COMPANY_USA;
    if (isIndia()) return COMPANY_INDIA;
    return uniq(COMPANY_USA.concat(COMPANY_INDIA));
  }

  /* ── country codes for Candidate Contact (searchable; +1 / +91 are the defaults) ── */
  var COUNTRIES = (function (raw) {
    return raw.split(';').map(function (x) { var a = x.split('|'); return { name: a[0], code: a[1] }; });
  })("Afghanistan|93;Albania|355;Algeria|213;American Samoa|1684;Andorra|376;Angola|244;Anguilla|1264;Antigua and Barbuda|1268;Argentina|54;Armenia|374;Aruba|297;Australia|61;Austria|43;Azerbaijan|994;Bahamas|1242;Bahrain|973;Bangladesh|880;Barbados|1246;Belarus|375;Belgium|32;Belize|501;Benin|229;Bermuda|1441;Bhutan|975;Bolivia|591;Bosnia and Herzegovina|387;Botswana|267;Brazil|55;British Virgin Islands|1284;Brunei|673;Bulgaria|359;Burkina Faso|226;Burundi|257;Cambodia|855;Cameroon|237;Canada|1;Cape Verde|238;Cayman Islands|1345;Central African Republic|236;Chad|235;Chile|56;China|86;Colombia|57;Comoros|269;Congo (DRC)|243;Congo (Republic)|242;Cook Islands|682;Costa Rica|506;Cote d'Ivoire|225;Croatia|385;Cuba|53;Curacao|599;Cyprus|357;Czech Republic|420;Denmark|45;Djibouti|253;Dominica|1767;Dominican Republic|1809;Ecuador|593;Egypt|20;El Salvador|503;Equatorial Guinea|240;Eritrea|291;Estonia|372;Eswatini|268;Ethiopia|251;Falkland Islands|500;Faroe Islands|298;Fiji|679;Finland|358;France|33;French Guiana|594;French Polynesia|689;Gabon|241;Gambia|220;Georgia|995;Germany|49;Ghana|233;Gibraltar|350;Greece|30;Greenland|299;Grenada|1473;Guadeloupe|590;Guam|1671;Guatemala|502;Guinea|224;Guinea-Bissau|245;Guyana|592;Haiti|509;Honduras|504;Hong Kong|852;Hungary|36;Iceland|354;India|91;Indonesia|62;Iran|98;Iraq|964;Ireland|353;Israel|972;Italy|39;Jamaica|1876;Japan|81;Jordan|962;Kazakhstan|7;Kenya|254;Kiribati|686;Kosovo|383;Kuwait|965;Kyrgyzstan|996;Laos|856;Latvia|371;Lebanon|961;Lesotho|266;Liberia|231;Libya|218;Liechtenstein|423;Lithuania|370;Luxembourg|352;Macau|853;Madagascar|261;Malawi|265;Malaysia|60;Maldives|960;Mali|223;Malta|356;Marshall Islands|692;Martinique|596;Mauritania|222;Mauritius|230;Mexico|52;Micronesia|691;Moldova|373;Monaco|377;Mongolia|976;Montenegro|382;Montserrat|1664;Morocco|212;Mozambique|258;Myanmar|95;Namibia|264;Nauru|674;Nepal|977;Netherlands|31;New Caledonia|687;New Zealand|64;Nicaragua|505;Niger|227;Nigeria|234;North Korea|850;North Macedonia|389;Northern Mariana Islands|1670;Norway|47;Oman|968;Pakistan|92;Palau|680;Palestine|970;Panama|507;Papua New Guinea|675;Paraguay|595;Peru|51;Philippines|63;Poland|48;Portugal|351;Puerto Rico|1787;Qatar|974;Reunion|262;Romania|40;Russia|7;Rwanda|250;Saint Kitts and Nevis|1869;Saint Lucia|1758;Saint Vincent and the Grenadines|1784;Samoa|685;San Marino|378;Sao Tome and Principe|239;Saudi Arabia|966;Senegal|221;Serbia|381;Seychelles|248;Sierra Leone|232;Singapore|65;Slovakia|421;Slovenia|386;Solomon Islands|677;Somalia|252;South Africa|27;South Korea|82;South Sudan|211;Spain|34;Sri Lanka|94;Sudan|249;Suriname|597;Sweden|46;Switzerland|41;Syria|963;Taiwan|886;Tajikistan|992;Tanzania|255;Thailand|66;Timor-Leste|670;Togo|228;Tonga|676;Trinidad and Tobago|1868;Tunisia|216;Turkey|90;Turkmenistan|993;Turks and Caicos Islands|1649;Tuvalu|688;Uganda|256;Ukraine|380;United Arab Emirates|971;United Kingdom|44;United States|1;Uruguay|598;US Virgin Islands|1340;Uzbekistan|998;Vanuatu|678;Vatican City|379;Venezuela|58;Vietnam|84;Yemen|967;Zambia|260;Zimbabwe|263");
  function codeKnown(c) { return COUNTRIES.some(function (x) { return x.code === c; }); }
  /* The numbers behind +1 (USA / Canada) and +91 (India) are always 10 digits; elsewhere 4-15 (E.164). */
  function phoneProblem(cc, digits) {
    if (cc === '1' || cc === '91') return digits.length === 10 ? '' : 'Candidate Contact must be a 10-digit number for +' + cc + '.';
    return digits.length >= 4 && digits.length <= 15 ? '' : 'Enter a valid candidate contact number (4 to 15 digits).';
  }
  function mountCountryCode(btn, hidden) {
    var panel = document.createElement('div');
    panel.className = 'rb-ccp';
    panel.innerHTML = '<input class="rb-in rb-ccs" type="text" placeholder="Search country or code&hellip;" autocomplete="off"><div class="rb-ccl"></div>';
    document.body.appendChild(panel);
    var search = panel.querySelector('.rb-ccs'), list = panel.querySelector('.rb-ccl'), open = false;
    function label() { btn.innerHTML = '+' + esc(hidden.value) + ' <span class="rb-ccc">&#9662;</span>'; }
    function draw() {
      var q = search.value.trim().toLowerCase().replace(/^\+/, '');
      var rows = COUNTRIES.filter(function (c) { return !q || c.name.toLowerCase().indexOf(q) !== -1 || c.code.indexOf(q) === 0; });
      list.innerHTML = rows.length ? rows.map(function (c) {
        return '<div class="rb-cco' + (c.code === hidden.value ? ' sel' : '') + '" data-c="' + c.code + '"><span>' + esc(c.name) + '</span><b>+' + c.code + '</b></div>';
      }).join('') : '<div class="rb-ccn">No country found</div>';
    }
    function place() {
      var r = btn.getBoundingClientRect();
      panel.style.left = Math.min(r.left, window.innerWidth - 270) + 'px';
      panel.style.top = (r.bottom + 4) + 'px';
    }
    function show() { open = true; search.value = ''; draw(); place(); panel.classList.add('on'); setTimeout(function () { search.focus(); var s = list.querySelector('.sel'); if (s) s.scrollIntoView({ block: 'center' }); }, 0); }
    function hide() { open = false; panel.classList.remove('on'); }
    btn.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); if (open) hide(); else show(); });
    search.addEventListener('input', draw);
    list.addEventListener('mousedown', function (e) { e.preventDefault(); });
    list.addEventListener('click', function (e) {
      var o = e.target.closest ? e.target.closest('.rb-cco') : null;
      if (!o) return;
      hidden.value = o.getAttribute('data-c'); label(); hide();
      hidden.dispatchEvent(new Event('change', { bubbles: true }));
    });
    function onDoc(e) { if (open && !panel.contains(e.target) && e.target !== btn && !btn.contains(e.target)) hide(); }
    function onKey(e) { if (open && e.key === 'Escape') { e.stopPropagation(); hide(); } }
    document.addEventListener('mousedown', onDoc, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', hide);
    label();
    return { destroy: function () {
      document.removeEventListener('mousedown', onDoc, true);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', hide);
      panel.remove();
    } };
  }


  /* ── Expected Rate (USA) / Expected CTC (India) ──────────────────────────
     USA recruiter: a dollar rate, per hour or per year. India recruiter: a rupee CTC, in LPA or per month.
     Admin / HR: free text. Stored as one readable string, e.g. "$60/hr" or "₹12 LPA". */
  var RUPEE = '₹';
  function expLabel() { return isUsa() ? 'Expected Rate' : isIndia() ? 'Expected CTC' : 'Expected Rate / CTC'; }
  function expUnits() {
    return isUsa() ? [['hr', 'per hour'], ['yr', 'per year']] : isIndia() ? [['lpa', 'LPA'], ['mo', 'per month']] : [];
  }
  function expParse(v) {
    v = String(v || '');
    var m = /[\d][\d,]*(\.\d+)?/.exec(v);
    var unit = /lpa/i.test(v) ? 'lpa' : /month|\/mo\b/i.test(v) ? 'mo' : /hr|hour/i.test(v) ? 'hr' : /yr|year|annum/i.test(v) ? 'yr' : '';
    return { num: m ? m[0].replace(/,/g, '') : '', unit: unit };
  }
  function expFormat(num, unit) {
    if (!num) return '';
    if (isUsa()) return '$' + num + (unit === 'yr' ? '/yr' : '/hr');
    return RUPEE + num + (unit === 'mo' ? '/month' : ' LPA');
  }


  /* ── Source: platform dropdown by country; "Referral" asks who referred ──── */
  var SRC_USA = ['LinkedIn', 'Dice', 'Indeed', 'Monster', 'CareerBuilder', 'ZipRecruiter', 'Glassdoor', 'Company Website', 'Vendor / Agency', 'Social Media'];
  var SRC_INDIA = ['LinkedIn', 'Naukri', 'Foundit', 'Shine', 'Instahyre', 'Indeed', 'Apna', 'Hirist', 'Company Website', 'Placement Agency', 'Social Media'];
  function sourcePlatforms() {
    var base = isUsa() ? SRC_USA : isIndia() ? SRC_INDIA : uniq(SRC_USA.concat(SRC_INDIA));
    return base.concat(['Referral', 'Other']);
  }
  function parseSource(v) {
    v = String(v || '').trim();
    var m = /^Referral(?:\s*-\s*(.*))?$/i.exec(v);
    if (m) return { platform: 'Referral', ref: (m[1] || '').trim(), other: '' };
    if (!v) return { platform: '', ref: '', other: '' };
    var hit = sourcePlatforms().filter(function (x) { return x.toLowerCase() === v.toLowerCase(); })[0];
    if (hit && hit !== 'Other') return { platform: hit, ref: '', other: '' };
    return { platform: 'Other', ref: '', other: v };
  }
  var employeeNames = null;                    // names offered under "Referred By"
  function loadEmployeeNames(done) {
    if (employeeNames) { done(); return; }
    api('/employees').then(function (list) {
      var seen = {}, out = [];
      (Array.isArray(list) ? list : (list && list.employees) || []).forEach(function (e) {
        var n = (e.name || [e.firstName, e.lastName].filter(Boolean).join(' ')).trim();
        if (n && !seen[n.toLowerCase()]) { seen[n.toLowerCase()] = 1; out.push(n); }
      });
      out.sort(function (a, b) { return a.localeCompare(b); });
      employeeNames = out;
    }).catch(function () { employeeNames = []; }).then(done);
  }

  var mounts = [];                       // dropdown widgets of the open form (their lists live on <body>)
  function destroyMounts() {
    mounts.forEach(function (m) { try { m.destroy(); } catch (_) {} });
    mounts = [];
  }

  /* ── add / edit pop-up ────────────────────────────────────────────────── */
  function openForm(row) {
    closeOverlay();
    var edit = !!row; row = row || {};
    // Candidate Contact carries a country code (any country). It starts at +1 for the USA recruiter and
    // +91 for the India recruiter; a saved number keeps its own code.
    var defCc = isIndia() ? '91' : '1';
    var ph = (function (v) {
      var m = /^\+(\d{1,4}) (.*)$/.exec(String(v || '').trim());
      if (m && codeKnown(m[1])) return { cc: m[1], num: m[2].replace(/\D/g, '').slice(0, 15) };
      return { cc: defCc, num: String(v || '').replace(/\D/g, '').slice(-10) };
    })(row.phone);
    var COMPANY_HTML = '<div><label class="rb-lb">Current Company</label><div id="rb-co-host"></div><input type="hidden" id="rb-co" value="' + esc(row.currentCompany) + '"></div>';
    var WA_HTML = isIndia() ? '' : '<div><label class="rb-lb" for="rb-wa">Work Authorization' + (isUsa() ? ' <span class="req">*</span>' : '') + '</label><select class="rb-in rb-sel" id="rb-wa">' +
      WORK_AUTH.map(function (w) { return '<option value="' + esc(w) + '"' + (row.workAuthorization === w ? ' selected' : '') + '>' + (w || 'Select') + '</option>'; }).join('') +
      (row.workAuthorization && WORK_AUTH.indexOf(row.workAuthorization) === -1 ? '<option selected>' + esc(row.workAuthorization) + '</option>' : '') +
      '</select></div>';
    var srcInit = parseSource(row.source);
    var exp = expParse(row.expectedRate);
    if (!exp.unit) exp.unit = expUnits().length ? expUnits()[0][0] : '';
    function f(label, id, val, o) {
      o = o || {};
      return '<div class="' + (o.full ? 'full' : '') + '"><label class="rb-lb" for="' + id + '">' + label + (o.req ? ' <span class="req">*</span>' : '') + '</label>' +
        '<input class="rb-in" id="' + id + '" type="' + (o.type || 'text') + '" value="' + esc(val) + '" placeholder="' + esc(o.ph || '') + '"' + (o.max ? ' maxlength="' + o.max + '"' : '') + '></div>';
    }
    var ov = document.createElement('div');
    ov.id = ID.modal; ov.className = 'rb-ov center';
    ov.innerHTML =
      '<div class="rb-md" role="dialog" aria-label="' + (edit ? 'Edit resume' : 'Add resume') + '">' +
        '<div class="rb-dw-h"><h3>' + (edit ? 'Edit Resume' : 'Add Resume') + '</h3><button class="rb-x" id="rb-mx" title="Close">&times;</button></div>' +
        '<div class="rb-dw-b"><div class="rb-f">' +
          '<div class="rb-sec">Candidate</div>' +
          (seesAll() && !edit ? '<div class="full"><label class="rb-lb" for="rb-region">Country</label><select class="rb-in rb-sel" id="rb-region">' +
            '<option value="">Select country (optional)</option><option value="usa">USA</option><option value="india">India</option></select>' +
            '<div class="rb-mute" style="font-size:12px;margin-top:4px">Optional. Sets which recruiter team sees this resume; if left blank only admins see it.</div></div>' : '') +
          f('Candidate Name', 'rb-name', row.name, { req: true, ph: 'Full name', max: 255 }) +
          f('Candidate Email', 'rb-email', row.email, { req: true, type: 'email', ph: 'name@example.com', max: 255 }) +
          '<div><label class="rb-lb" for="rb-phone">Candidate Contact <span class="req">*</span></label><div class="rb-ph">' +
            '<button type="button" class="rb-in rb-ccb" id="rb-ccb" title="Country code"></button><input type="hidden" id="rb-cc" value="' + ph.cc + '">' +
            '<input class="rb-in" id="rb-phone" type="tel" inputmode="numeric" maxlength="15" value="' + esc(ph.num) + '" placeholder="Phone number"></div></div>' +
          '<div><label class="rb-lb">Location</label><div id="rb-loc-host"></div><input type="hidden" id="rb-loc" value="' + esc(row.location) + '"></div>' +
          '<div class="rb-sec">Professional</div>' +
          f('Technology / Skills', 'rb-tech', row.technology, { full: true, req: true, ph: 'Comma separated - e.g. Java, Spring Boot, AWS', max: 1000 }) +
          f('Total Experience', 'rb-exp', row.experience, { req: true, ph: 'e.g. 6 yrs', max: 60 }) +
          (isIndia() ? COMPANY_HTML : (WA_HTML)) +
          f('Qualification', 'rb-qual', row.qualification, { ph: 'e.g. B.Tech, MCA', max: 255 }) +
          (isIndia() ? '' : COMPANY_HTML) +
          (expUnits().length
            ? '<div><label class="rb-lb" for="rb-rate">' + expLabel() + '</label><div class="rb-ph">' +
                '<span class="rb-cur">' + (isUsa() ? '$' : RUPEE) + '</span>' +
                '<input class="rb-in" id="rb-rate" type="text" inputmode="decimal" maxlength="12" value="' + esc(exp.num) + '" placeholder="' + (isUsa() ? 'e.g. 60' : 'e.g. 12') + '">' +
                '<select class="rb-in rb-sel rb-unit" id="rb-unit">' + expUnits().map(function (u) { return '<option value="' + u[0] + '"' + (u[0] === exp.unit ? ' selected' : '') + '>' + u[1] + '</option>'; }).join('') + '</select></div></div>'
            : f('Expected Rate / CTC', 'rb-rate', row.expectedRate, { ph: 'e.g. $60/hr', max: 60 })) +
          f('Notice Period', 'rb-notice', row.noticePeriod, { ph: 'e.g. Immediate, 30 days', max: 60 }) +
          '<div><label class="rb-lb" for="rb-st">Status</label><select class="rb-in rb-sel" id="rb-st">' +
            STATUSES.map(function (s) { return '<option' + ((row.status || 'Available') === s ? ' selected' : '') + '>' + s + '</option>'; }).join('') + '</select></div>' +
          '<div><label class="rb-lb" for="rb-src">Source</label><select class="rb-in rb-sel" id="rb-src">' +
            '<option value="">Select platform</option>' + sourcePlatforms().map(function (x) { return '<option' + (x === srcInit.platform ? ' selected' : '') + '>' + esc(x) + '</option>'; }).join('') + '</select></div>' +
          '<div class="full" id="rb-src-x"></div>' +
          '<div class="full"><label class="rb-lb" for="rb-notes">Notes</label><textarea class="rb-in rb-ta" id="rb-notes" rows="3" placeholder="Anything worth remembering about this candidate">' + esc(row.notes) + '</textarea></div>' +
          (isUsa() ? '<div class="rb-sec">Vendor</div>' +
            f('Vendor / Prime Vendor', 'rb-vprime', row.vendorPrimeVendor, { req: true, max: 255 }) +
            f('Vendor person Name/Client', 'rb-vperson', row.vendorPersonName, { req: true, max: 255 }) +
            f('Vendor Email', 'rb-vemail', row.vendorEmail, { req: true, type: 'email', max: 255 }) +
            f('Vendor Contact', 'rb-vphone', row.vendorContact, { req: true, max: 60 }) : '') +
          '<div class="rb-sec">Resume</div>' +
          '<div class="full"><div class="rb-drop" id="rb-drop">' +
            '<input type="file" id="rb-file" accept=".pdf,.doc,.docx,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document" hidden>' +
            '<div class="rb-drop-t" id="rb-drop-t">' + (row.hasResume ? '&#128196; ' + esc(row.resumeFileName) + ' <span class="rb-mute">(choose a file to replace it)</span>' : 'Click to upload or drop the resume here') + '</div>' +
            '<div class="rb-mute">PDF, DOC or DOCX - up to ' + MAX_MB + ' MB</div>' +
          '</div></div>' +
        '</div><div class="rb-err" id="rb-err"></div>' +
        '<div class="rb-act"><button class="rb-btn primary" id="rb-save">' + (edit ? 'Save Changes' : 'Save to Resume Pool') + '</button><button class="rb-btn" id="rb-cancel">Cancel</button></div>' +
        '</div>' +
      '</div>';
    document.body.appendChild(ov);

    var file = null;
    destroyMounts();
    mounts.push(mountCountryCode(ov.querySelector('#rb-ccb'), ov.querySelector('#rb-cc')));
    if (window.HRMSLocations) {
      var L = window.HRMSLocations;
      mounts.push(L.mount(ov.querySelector('#rb-co-host'), {
        options: companyOptions(), values: row.currentCompany || '', input: ov.querySelector('#rb-co'),
        placeholder: 'Search or add company…', single: true, allowCustom: true, noun: 'company',
      }));
      mounts.push(L.mount(ov.querySelector('#rb-loc-host'), {
        options: L.options(), values: row.location || '', input: ov.querySelector('#rb-loc'),
        placeholder: L.region() === 'usa' ? 'Search states…' : 'Search locations…',
      }));
    } else {   // picker script missing: fall back to plain text boxes
      ov.querySelector('#rb-co').type = 'text'; ov.querySelector('#rb-loc').type = 'text';
    }
    function close() { destroyMounts(); ov.remove(); document.removeEventListener('keydown', key); }
    function key(e) { if (e.key === 'Escape') close(); }
    document.addEventListener('keydown', key);
    ov.addEventListener('mousedown', function (e) { if (e.target === ov) close(); });
    ov.querySelector('#rb-mx').addEventListener('click', close);
    ov.querySelector('#rb-cancel').addEventListener('click', close);
    function $(id) { return ov.querySelector('#' + id); }
    $('rb-phone').addEventListener('input', function (e) { e.target.value = e.target.value.replace(/\D/g, '').slice(0, 15); });
    // Source: "Other" asks for the platform name; "Referral" asks who referred (employee list + "Other").
    var OTHER = '__other__';
    function drawSrcX() {
      var plat = $('rb-src').value, box = $('rb-src-x');
      if (plat === 'Other') {
        box.innerHTML = '<div class="rb-f2"><div><label class="rb-lb" for="rb-srco">Specify the platform</label><input class="rb-in" id="rb-srco" maxlength="100" value="' + esc(srcInit.other) + '" placeholder="Where did the resume come from?"></div></div>';
      } else if (plat === 'Referral') {
        var names = employeeNames || [], known = names.indexOf(srcInit.ref) !== -1;
        var selOther = !!srcInit.ref && !known;
        box.innerHTML = '<div class="rb-f2"><div><label class="rb-lb" for="rb-ref">Referred By</label><select class="rb-in rb-sel" id="rb-ref">' +
          '<option value="">Select name</option>' + names.map(function (n) { return '<option' + (n === srcInit.ref ? ' selected' : '') + '>' + esc(n) + '</option>'; }).join('') +
          '<option value="' + OTHER + '"' + (selOther ? ' selected' : '') + '>Other</option></select></div>' +
          '<div id="rb-refo-w"' + (selOther ? '' : ' style="display:none"') + '><label class="rb-lb" for="rb-refo">Referrer name</label>' +
          '<input class="rb-in" id="rb-refo" maxlength="100" value="' + esc(selOther ? srcInit.ref : '') + '" placeholder="Type the name"></div></div>';
        $('rb-ref').addEventListener('change', function () {
          $('rb-refo-w').style.display = $('rb-ref').value === OTHER ? '' : 'none';
          if ($('rb-ref').value === OTHER) $('rb-refo').focus();
        });
      } else {
        box.innerHTML = '';
      }
    }
    function currentSource() {
      var plat = $('rb-src').value;
      if (plat === 'Other') return ($('rb-srco') ? $('rb-srco').value.trim() : '');
      if (plat === 'Referral') {
        var r = $('rb-ref') ? $('rb-ref').value : '';
        var name = r === OTHER ? ($('rb-refo') ? $('rb-refo').value.trim() : '') : r;
        return name ? 'Referral - ' + name : 'Referral';
      }
      return plat;
    }
    $('rb-src').addEventListener('change', function () { srcInit = { platform: this.value, ref: '', other: '' }; drawSrcX(); });
    drawSrcX();
    loadEmployeeNames(function () { if ($('rb-src') && $('rb-src').value === 'Referral' && !$('rb-ref').value) drawSrcX(); });
    var rateEl = $('rb-rate');
    if (rateEl && expUnits().length) rateEl.addEventListener('input', function (e) { e.target.value = e.target.value.replace(/[^\d.]/g, '').replace(/(\..*)\./g, '$1'); });
    function setErr(m) { $('rb-err').textContent = m || ''; }

    var drop = $('rb-drop'), input = $('rb-file');
    function pick(fl) {
      if (!fl) return;
      if (!/\.(pdf|docx?)$/i.test(fl.name)) { setErr('Only PDF, DOC and DOCX files can be uploaded.'); return; }
      if (fl.size > MAX_MB * 1024 * 1024) { setErr(fl.name + ' is larger than ' + MAX_MB + ' MB.'); return; }
      setErr(''); file = fl;
      $('rb-drop-t').innerHTML = '&#128196; <b>' + esc(fl.name) + '</b> <span class="rb-mute">(' + Math.max(1, Math.round(fl.size / 1024)) + ' KB)</span>';
    }
    drop.addEventListener('click', function () { input.click(); });
    input.addEventListener('change', function () { pick(input.files && input.files[0]); });
    ['dragenter', 'dragover'].forEach(function (n) { drop.addEventListener(n, function (e) { e.preventDefault(); drop.classList.add('over'); }); });
    ['dragleave', 'drop'].forEach(function (n) { drop.addEventListener(n, function (e) { e.preventDefault(); drop.classList.remove('over'); }); });
    drop.addEventListener('drop', function (e) { pick(e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]); });

    $('rb-save').addEventListener('click', function () {
      var name = $('rb-name').value.trim(), email = $('rb-email').value.trim(), tech = $('rb-tech').value.trim();
      if (!name) { setErr('Candidate name is required.'); return; }
      if (!tech) { setErr('Add at least one technology / skill.'); return; }
      if (!$('rb-exp').value.trim()) { setErr('Total Experience is required.'); return; }
      if (isUsa() && !$('rb-wa').value) { setErr('Work Authorization is required.'); return; }
      if (!email) { setErr('Candidate Email is required.'); return; }
      if (!/^[^\s@]+@[^\s@]+\.[A-Za-z0-9-]{2,}$/.test(email)) { setErr('Enter a valid candidate email address.'); return; }
      var digits = $('rb-phone').value.replace(/\D/g, '');
      if (!digits) { setErr('Candidate Contact is required.'); return; }
      var pp = phoneProblem($('rb-cc').value, digits);
      if (pp) { setErr(pp); return; }
      if (isUsa()) {
        var vm = [['rb-vprime', 'Vendor / Prime Vendor'], ['rb-vperson', 'Vendor person Name/Client'], ['rb-vemail', 'Vendor Email'], ['rb-vphone', 'Vendor Contact']];
        for (var vi = 0; vi < vm.length; vi++) if (!$(vm[vi][0]).value.trim()) { setErr(vm[vi][1] + ' is required.'); return; }
        if (!/^[^\s@]+@[^\s@]+\.[A-Za-z0-9-]{2,}$/.test($('rb-vemail').value.trim())) { setErr('Enter a valid vendor email address.'); return; }
      }
      if ($('rb-src').value === 'Other' && !currentSource()) { setErr('Specify the platform for Source.'); return; }
      if ($('rb-src').value === 'Referral' && currentSource() === 'Referral') { setErr('Choose who referred this candidate (or pick Other and type the name).'); return; }
      if (!edit && !file) { setErr('Please upload the resume file.'); return; }
      var payload = {
        name: name, email: email, phone: '+' + $('rb-cc').value + ' ' + digits, location: $('rb-loc').value.trim(),
        technology: tech, experience: $('rb-exp').value.trim(), currentCompany: $('rb-co').value.trim(),
        qualification: $('rb-qual').value.trim(), workAuthorization: $('rb-wa') ? $('rb-wa').value : (row.workAuthorization || ''),
        expectedRate: expUnits().length ? expFormat($('rb-rate').value.trim(), $('rb-unit').value) : $('rb-rate').value.trim(), noticePeriod: $('rb-notice').value.trim(),
        source: currentSource(), status: $('rb-st').value, notes: $('rb-notes').value.trim(),
      };
      if (isUsa()) {
        payload.vendorPrimeVendor = $('rb-vprime').value.trim(); payload.vendorPersonName = $('rb-vperson').value.trim();
        payload.vendorEmail = $('rb-vemail').value.trim(); payload.vendorContact = $('rb-vphone').value.trim();
      }
      if ($('rb-region')) payload.region = $('rb-region').value;
      var btn = $('rb-save'); btn.disabled = true; btn.textContent = 'Saving…'; setErr('');
      var req = edit ? api('/recruit/resume-bank/' + row.id, { method: 'PUT', body: payload })
                     : api('/recruit/resume-bank', { method: 'POST', body: payload });
      req.then(function (saved) {
        if (!file) return saved;
        var fd = new FormData(); fd.append('file', file);
        return api('/recruit/resume-bank/' + saved.id + '/upload', { method: 'POST', body: fd }).catch(function (e) {
          // the entry exists; only the file failed - keep the row and say so
          saved._uploadError = e.message; return saved;
        });
      }).then(function (saved) {
        var i = -1;
        for (var k = 0; k < state.rows.length; k++) if (state.rows[k].id === saved.id) { i = k; break; }
        if (i >= 0) state.rows[i] = saved; else state.rows.unshift(saved);
        close(); refreshTable();
        if (saved._uploadError) toast('Saved, but the resume upload failed: ' + saved._uploadError, 'error');
        else toast(edit ? 'Resume updated' : 'Resume saved to the Resume Pool');
      }).catch(function (e) {
        btn.disabled = false; btn.textContent = edit ? 'Save Changes' : 'Save to Resume Pool'; setErr(e.message || 'Could not save');
      });
    });
    setTimeout(function () { var n = $('rb-name'); if (n) n.focus(); }, 30);
  }

  /* ── icons ────────────────────────────────────────────────────────────── */
  var ICON_COLUMNS = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" style="vertical-align:-2px;margin-right:6px"><rect x="3" y="4" width="5.5" height="16" rx="1"/><rect x="9.5" y="4" width="5.5" height="16" rx="1"/><rect x="16" y="4" width="5" height="16" rx="1"/></svg>';
  var ICON_FILTERS = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" style="vertical-align:-2px;margin-right:6px"><line x1="4" y1="7" x2="20" y2="7"/><circle cx="9" cy="7" r="2.4" fill="var(--bg2,#141b26)"/><line x1="4" y1="17" x2="20" y2="17"/><circle cx="15" cy="17" r="2.4" fill="var(--bg2,#141b26)"/></svg>';

  /* ── Manage Columns drawer ────────────────────────────────────────────── */
  var colKey = null;
  function closeColumns() {
    var ov = document.getElementById(ID.cols);
    if (ov) ov.remove();
    if (colKey) { document.removeEventListener('keydown', colKey); colKey = null; }
  }
  function openColumns() {
    if (!state.cols) loadCols();
    closeColumns();
    var working = state.cols.filter(function (c) { return !colHidden(colByKey(c.key)); }).map(function (c) { return { key: c.key, on: c.on }; });
    var ov = document.createElement('div');
    ov.id = ID.cols; ov.className = 'rb-ov';
    ov.innerHTML =
      '<div class="rb-dw rb-cd" role="dialog" aria-label="Manage Columns">' +
        '<div class="rb-dw-h"><h3>Manage Columns</h3><button class="rb-x" id="rb-cd-x" title="Close">&times;</button></div>' +
        '<div class="rb-cd-sub"><span id="rb-cd-count"></span> OF ' + working.length + ' SELECTED</div>' +
        '<div class="rb-cd-list" id="rb-cd-list"></div>' +
        '<div class="rb-cd-f"><button class="rb-btn primary" id="rb-cd-save">Save</button>' +
          '<button class="rb-btn" id="rb-cd-reset">Reset to Default</button><button class="rb-btn" id="rb-cd-cancel">Cancel</button></div>' +
      '</div>';
    document.body.appendChild(ov);
    function count() { ov.querySelector('#rb-cd-count').textContent = working.filter(function (c) { return c.on; }).length; }
    function draw() {
      var list = ov.querySelector('#rb-cd-list');
      list.innerHTML = working.map(function (c, i) {
        return '<div class="rb-cd-i" draggable="true" data-i="' + i + '"><span class="rb-cd-grip" title="Drag to reorder">&#8942;&#8942;</span>' +
          '<label><input type="checkbox"' + (c.on ? ' checked' : '') + '>' + esc(colByKey(c.key).label) + '</label></div>';
      }).join('');
      list.querySelectorAll('.rb-cd-i').forEach(function (el) {
        var i = +el.getAttribute('data-i');
        el.querySelector('input').addEventListener('change', function (e) { working[i].on = e.target.checked; count(); });
        el.addEventListener('dragstart', function (e) { el.classList.add('drag'); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(i)); });
        el.addEventListener('dragend', function () { el.classList.remove('drag'); });
        el.addEventListener('dragover', function (e) { e.preventDefault(); el.classList.add('over'); });
        el.addEventListener('dragleave', function () { el.classList.remove('over'); });
        el.addEventListener('drop', function (e) {
          e.preventDefault(); el.classList.remove('over');
          var from = parseInt(e.dataTransfer.getData('text/plain'), 10);
          if (isNaN(from) || from === i) return;
          working.splice(i, 0, working.splice(from, 1)[0]);
          draw();
        });
      });
      count();
    }
    draw();
    ov.addEventListener('mousedown', function (e) { if (e.target === ov) closeColumns(); });
    ov.querySelector('#rb-cd-x').addEventListener('click', closeColumns);
    ov.querySelector('#rb-cd-cancel').addEventListener('click', closeColumns);
    ov.querySelector('#rb-cd-reset').addEventListener('click', function () { working = defaultColState(); draw(); });
    ov.querySelector('#rb-cd-save').addEventListener('click', function () {
      if (!working.some(function (c) { return c.on; })) { toast('Select at least one column to display.', 'error'); return; }
      state.cols = working; saveCols(); closeColumns(); render();
    });
    colKey = function (e) { if (e.key === 'Escape') closeColumns(); };
    document.addEventListener('keydown', colKey);
  }

  /* ── Edit Filters drawer (Status list + pre-defined + custom "contains") ── */
  var fltKey = null;
  function closeFilters() {
    var ov = document.getElementById(ID.filters);
    if (ov) ov.remove();
    if (fltKey) { document.removeEventListener('keydown', fltKey); fltKey = null; }
  }
  function openFilters() {
    closeFilters();
    var sf = state.statusFilter ? state.statusFilter.slice() : STATUSES.slice();   // default: all selected
    var CTRY = ['usa', 'india', ''];
    var cf = state.countryFilter ? state.countryFilter.slice() : CTRY.slice();
    var TECH = allTechs();
    var tf = state.techFilter ? state.techFilter.slice() : TECH.slice();
    var predef = state.predef;
    var customs = state.customs.map(function (c) { return { key: c.key, val: c.val }; });
    var fcols = ALL_COLS.filter(function (c) { return !c.nofilter && !colHidden(c); });
    var ov = document.createElement('div');
    ov.id = ID.filters; ov.className = 'rb-ov';
    ov.innerHTML =
      '<div class="rb-dw rb-cd" role="dialog" aria-label="Edit Filters">' +
        '<div class="rb-dw-h"><h3>Edit Filters</h3><button class="rb-x" id="rb-fd-x" title="Close">&times;</button></div>' +
        '<div class="rb-fd-body">' +
          (seesAll() ? '<div class="rb-fd-sec" style="margin-top:0">Country</div><div class="rb-fd-bu" id="rb-fd-cu"></div>' : '') +
          '<div class="rb-fd-sec"' + (seesAll() ? '' : ' style="margin-top:0"') + '>Status</div><div class="rb-fd-bu" id="rb-fd-bu"></div>' +
          '<div class="rb-fd-sec">Technology</div><div class="rb-fd-bu" id="rb-fd-tu"></div>' +
          '<div class="rb-fd-sec">Pre-Defined Filters</div>' +
          '<div class="rb-fd-pd">' + PREDEF.map(function (p) {
            return '<label><input type="radio" name="rb-fd-predef" value="' + p[0] + '"' + (p[0] === predef ? ' checked' : '') + '>' + esc(p[1]) + '</label>';
          }).join('') + '</div>' +
          '<div class="rb-fd-sec">Custom Filters</div><div id="rb-fd-cf"></div>' +
          '<button class="rb-fd-add" id="rb-fd-add">+ Add Filter</button>' +
        '</div>' +
        '<div class="rb-cd-f"><button class="rb-btn" id="rb-fd-reset">Reset</button><button class="rb-btn" id="rb-fd-cancel">Cancel</button>' +
          '<button class="rb-btn primary" id="rb-fd-apply">Apply Filter</button></div>' +
      '</div>';
    document.body.appendChild(ov);
    var box = ov.querySelector('#rb-fd-bu');
    function drawBu() {
      box.innerHTML = '<label><input type="checkbox" id="rb-fd-all"' + (sf.length === STATUSES.length ? ' checked' : '') + '> <b>(All selected)</b></label>' +
        STATUSES.map(function (d) { return '<label><input type="checkbox" value="' + esc(d) + '"' + (sf.indexOf(d) !== -1 ? ' checked' : '') + '> ' + esc(d) + '</label>'; }).join('');
      box.querySelector('#rb-fd-all').addEventListener('change', function (e) { sf = e.target.checked ? STATUSES.slice() : []; drawBu(); });
      box.querySelectorAll('input[value]').forEach(function (cb) {
        cb.addEventListener('change', function () {
          var i = sf.indexOf(cb.value);
          if (cb.checked && i === -1) sf.push(cb.value); else if (!cb.checked && i !== -1) sf.splice(i, 1);
          box.querySelector('#rb-fd-all').checked = sf.length === STATUSES.length;
        });
      });
    }
    drawBu();
    var cbox = ov.querySelector('#rb-fd-cu');
    function drawCu() {
      if (!cbox) return;
      cbox.innerHTML = '<label><input type="checkbox" id="rb-fd-cuall"' + (cf.length === CTRY.length ? ' checked' : '') + '> <b>(All selected)</b></label>' +
        CTRY.map(function (c) { return '<label><input type="checkbox" value="' + c + '"' + (cf.indexOf(c) !== -1 ? ' checked' : '') + '> ' + regionLabel(c) + '</label>'; }).join('');
      cbox.querySelector('#rb-fd-cuall').addEventListener('change', function (e) { cf = e.target.checked ? CTRY.slice() : []; drawCu(); });
      cbox.querySelectorAll('input[value]').forEach(function (cb) {
        cb.addEventListener('change', function () {
          var i = cf.indexOf(cb.value);
          if (cb.checked && i === -1) cf.push(cb.value); else if (!cb.checked && i !== -1) cf.splice(i, 1);
          cbox.querySelector('#rb-fd-cuall').checked = cf.length === CTRY.length;
        });
      });
    }
    drawCu();
    var tbox = ov.querySelector('#rb-fd-tu');
    function drawTu() {
      if (!TECH.length) { tbox.innerHTML = '<div class="rb-mute" style="padding:6px 2px">No technologies to filter yet.</div>'; return; }
      tbox.innerHTML = '<label><input type="checkbox" id="rb-fd-tuall"' + (tf.length === TECH.length ? ' checked' : '') + '> <b>(All selected)</b></label>' +
        TECH.map(function (t) { return '<label><input type="checkbox" value="' + esc(t) + '"' + (tf.indexOf(t) !== -1 ? ' checked' : '') + '> ' + esc(t) + '</label>'; }).join('');
      tbox.querySelector('#rb-fd-tuall').addEventListener('change', function (e) { tf = e.target.checked ? TECH.slice() : []; drawTu(); });
      tbox.querySelectorAll('input[value]').forEach(function (cb) {
        cb.addEventListener('change', function () {
          var i = tf.indexOf(cb.value);
          if (cb.checked && i === -1) tf.push(cb.value); else if (!cb.checked && i !== -1) tf.splice(i, 1);
          tbox.querySelector('#rb-fd-tuall').checked = tf.length === TECH.length;
        });
      });
    }
    drawTu();
    ov.querySelectorAll('input[name="rb-fd-predef"]').forEach(function (r) { r.addEventListener('change', function () { predef = r.value; }); });
    var cfList = ov.querySelector('#rb-fd-cf');
    function drawCf() {
      cfList.innerHTML = customs.map(function (c, i) {
        return '<div class="rb-fd-cf"><select data-k="' + i + '">' + fcols.map(function (cc) {
          return '<option value="' + cc.key + '"' + (cc.key === c.key ? ' selected' : '') + '>' + esc(cc.label) + '</option>';
        }).join('') + '</select><input data-v="' + i + '" placeholder="contains&hellip;" value="' + esc(c.val) + '">' +
          '<button class="rb-fd-cfx" data-d="' + i + '" title="Remove">&times;</button></div>';
      }).join('');
      cfList.querySelectorAll('[data-k]').forEach(function (el) { el.addEventListener('change', function () { customs[+el.getAttribute('data-k')].key = el.value; }); });
      cfList.querySelectorAll('[data-v]').forEach(function (el) { el.addEventListener('input', function () { customs[+el.getAttribute('data-v')].val = el.value; }); });
      cfList.querySelectorAll('[data-d]').forEach(function (el) { el.addEventListener('click', function () { customs.splice(+el.getAttribute('data-d'), 1); drawCf(); }); });
    }
    drawCf();
    ov.querySelector('#rb-fd-add').addEventListener('click', function () { customs.push({ key: 'technology', val: '' }); drawCf(); });
    ov.addEventListener('mousedown', function (e) { if (e.target === ov) closeFilters(); });
    ov.querySelector('#rb-fd-x').addEventListener('click', closeFilters);
    ov.querySelector('#rb-fd-cancel').addEventListener('click', closeFilters);
    ov.querySelector('#rb-fd-reset').addEventListener('click', function () {
      sf = STATUSES.slice(); cf = CTRY.slice(); tf = TECH.slice(); predef = 'all'; customs = []; drawBu(); drawCu(); drawTu(); drawCf();
      ov.querySelectorAll('input[name="rb-fd-predef"]').forEach(function (r) { r.checked = r.value === 'all'; });
    });
    ov.querySelector('#rb-fd-apply').addEventListener('click', function () {
      state.statusFilter = sf.length === STATUSES.length ? null : sf;   // null = no restriction
      state.countryFilter = (!seesAll() || cf.length === CTRY.length) ? null : cf;
      state.techFilter = (!TECH.length || tf.length === TECH.length) ? null : tf;
      state.predef = predef;
      state.customs = customs.filter(function (c) { return c.val; });
      closeFilters(); refreshTable();
    });
    fltKey = function (e) { if (e.key === 'Escape') closeFilters(); };
    document.addEventListener('keydown', fltKey);
  }

  /* ── export (CSV / Excel / PDF-via-print) ─────────────────────────────── */
  function exportData() {
    var cols = shownCols();
    return {
      head: cols.map(function (c) { return c.label; }),
      body: filtered().map(function (r) { return cols.map(function (c) { return c.raw(r); }); }),
    };
  }
  function saveFile(bytes, name, type) {
    var blob = new Blob([bytes], { type: type }), u = URL.createObjectURL(blob), a = document.createElement('a');
    a.href = u; a.download = name; document.body.appendChild(a); a.click();
    setTimeout(function () { a.remove(); URL.revokeObjectURL(u); }, 100);
  }
  function exportCsv() {
    var d = exportData();
    var q = function (v) { v = String(v == null ? '' : v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
    saveFile('\ufeff' + [d.head].concat(d.body).map(function (r) { return r.map(q).join(','); }).join('\r\n'), 'resume-pool.csv', 'text/csv;charset=utf-8;');
  }
  function exportXlsx() {
    var d = exportData();
    saveFile(buildXlsx([d.head].concat(d.body)), 'resume-pool.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  }
  function exportPdf() {
    var d = exportData();
    var w = window.open('', '_blank');
    if (!w) { toast('Allow pop-ups to export a PDF.', 'error'); return; }
    w.document.write('<!doctype html><title>Resume Pool</title><style>body{font:12px Arial,sans-serif;margin:18px}h2{margin:0 0 10px}' +
      'table{border-collapse:collapse;width:100%}th,td{border:1px solid #bbb;padding:5px 7px;text-align:left;vertical-align:top}th{background:#eee}</style>' +
      '<h2>Resume Pool</h2><table><thead><tr>' + d.head.map(function (h) { return '<th>' + esc(h) + '</th>'; }).join('') + '</tr></thead><tbody>' +
      d.body.map(function (r) { return '<tr>' + r.map(function (v) { return '<td>' + esc(v) + '</td>'; }).join('') + '</tr>'; }).join('') + '</tbody></table>');
    w.document.close(); w.focus();
    setTimeout(function () { w.print(); }, 250);
  }
  function toggleExport(anchor) {
    var old = document.getElementById(ID.menu);
    if (old) { old.remove(); return; }
    var m = document.createElement('div');
    m.id = ID.menu; m.className = 'rb-menu';
    m.innerHTML = '<button data-x="csv">Export CSV</button><button data-x="xlsx">Export Excel (.xlsx)</button><button data-x="pdf">Export PDF (print)</button>';
    anchor.parentElement.appendChild(m);
    m.querySelectorAll('button').forEach(function (b) {
      b.addEventListener('click', function () {
        m.remove();
        if (!filtered().length) { toast('Nothing to export - no resumes match the current view.', 'error'); return; }
        if (b.dataset.x === 'csv') exportCsv(); else if (b.dataset.x === 'xlsx') exportXlsx(); else exportPdf();
      });
    });
    setTimeout(function () {
      document.addEventListener('click', function h() {
        var mm = document.getElementById(ID.menu); if (mm) mm.remove();
        document.removeEventListener('click', h);
      });
    }, 0);
  }
  /* Hand-rolled OOXML + ZIP (same as the other modules - no bundler, so no spreadsheet library). */
  function buildXlsx(rows) {
    function cl(n) { var s = ''; n++; while (n > 0) { var m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = (n - m - 1) / 26 | 0; } return s; }
    function xe(s) { return String(s).replace(/[&<>]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]; }); }
    var sr = rows.map(function (row, ri) {
      return '<row r="' + (ri + 1) + '">' + row.map(function (val, ci) {
        var ref = cl(ci) + (ri + 1);
        return (typeof val === 'number' && isFinite(val))
          ? '<c r="' + ref + '"><v>' + val + '</v></c>'
          : '<c r="' + ref + '" t="inlineStr"><is><t xml:space="preserve">' + xe(val) + '</t></is></c>';
      }).join('') + '</row>';
    }).join('');
    var files = [
      { name: '[Content_Types].xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>' },
      { name: '_rels/.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>' },
      { name: 'xl/workbook.xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Work Submissions" sheetId="1" r:id="rId1"/></sheets></workbook>' },
      { name: 'xl/_rels/workbook.xml.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>' },
      { name: 'xl/worksheets/sheet1.xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' + sr + '</sheetData></worksheet>' },
    ];
    return zipStore(files);
  }
  var CRCT = (function () {
    var t = [];
    for (var n = 0; n < 256; n++) { var c = n; for (var k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
    return t;
  })();
  function crc32(b) { var crc = -1; for (var i = 0; i < b.length; i++) crc = (crc >>> 8) ^ CRCT[(crc ^ b[i]) & 0xff]; return (crc ^ -1) >>> 0; }
  function u16(n) { return [n & 0xff, (n >>> 8) & 0xff]; }
  function u32(n) { return [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff]; }
  function zipStore(files) {
    var enc = new TextEncoder(), parts = [], central = [], offset = 0;
    files.forEach(function (f) {
      var name = enc.encode(f.name), data = enc.encode(f.data), crc = crc32(data), sz = data.length;
      var local = [].concat(u32(0x04034b50), u16(20), u16(0), u16(0), u16(0), u16(0), u32(crc), u32(sz), u32(sz), u16(name.length), u16(0));
      parts.push(new Uint8Array(local), name, data);
      central.push(new Uint8Array([].concat(u32(0x02014b50), u16(20), u16(20), u16(0), u16(0), u16(0), u16(0), u32(crc), u32(sz), u32(sz), u16(name.length), u16(0), u16(0), u16(0), u16(0), u32(0), u32(offset))), name);
      offset += local.length + name.length + data.length;
    });
    var cd = central.reduce(function (a, b) { return a + b.length; }, 0);
    var end = new Uint8Array([].concat(u32(0x06054b50), u16(0), u16(0), u16(files.length), u16(files.length), u32(cd), u32(offset), u16(0)));
    var all = parts.concat(central, [end]), total = all.reduce(function (a, b) { return a + b.length; }, 0);
    var out = new Uint8Array(total), p = 0;
    all.forEach(function (a) { out.set(a, p); p += a.length; });
    return out;
  }
  var CRCT = (function () {
    var t = [];
    for (var n = 0; n < 256; n++) { var c = n; for (var k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
    return t;
  })();
  function crc32(b) { var crc = -1; for (var i = 0; i < b.length; i++) crc = (crc >>> 8) ^ CRCT[(crc ^ b[i]) & 0xff]; return (crc ^ -1) >>> 0; }
  function u16(n) { return [n & 0xff, (n >>> 8) & 0xff]; }
  function u32(n) { return [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff]; }

  /* ── styles ───────────────────────────────────────────────────────────── */
  function ensureStyle() {
    if (document.getElementById(ID.style)) return;
    var st = document.createElement('style');
    st.id = ID.style;
    st.textContent = [
      '#' + ID.root + '{padding:24px;flex:1;overflow-y:auto;color:var(--text,#e6edf7);font-size:14px}',
      '.rb-h{display:flex;align-items:center;margin-bottom:18px}.rb-h h2{margin:0;font-size:20px;font-weight:700;flex:1}',
      '.rb-sub{color:var(--muted,#8a9bb8);font-size:13px;margin:-10px 0 18px}',
      '.rb-mute{color:var(--muted,#8a9bb8)}',
      '.rb-toolbar{display:flex;align-items:center;gap:10px;margin-bottom:16px;flex-wrap:wrap}',
      '.rb-btn{background:var(--bg3,#1c2433);color:var(--text,#e6edf7);border:1px solid var(--border,#2a3446);border-radius:8px;padding:8px 14px;font-size:13px;font-weight:600;cursor:pointer;font-family:inherit}',
      '.rb-btn:hover{border-color:var(--accent,#4f8ef7)}',
      '.rb-btn.primary{background:var(--accent,#4f8ef7);border-color:var(--accent,#4f8ef7);color:#fff}',
      '.rb-btn.danger{background:#ef4444;border-color:#ef4444;color:#fff}',
      '.rb-btn:disabled{opacity:.55;cursor:not-allowed}',
      '.rb-in{background:var(--bg2,#141b26);color:var(--text,#e6edf7);border:1px solid var(--border,#2a3446);border-radius:8px;padding:8px 10px;font-size:13px;font-family:inherit;width:100%;box-sizing:border-box}',
      '.rb-in:focus{outline:none;border-color:var(--accent,#4f8ef7)}',
      '.rb-search{max-width:300px}.rb-toolbar .rb-sel{width:auto}',
      '.rb-ta{resize:vertical;min-height:70px}',
      '.rb-count{color:var(--muted,#8a9bb8);font-size:12px}',
      '.rb-pg{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin:12px 0 8px;font-size:12.5px;color:var(--muted,#8a9bb8)}.rb-pgsp{flex:1}',
      '.rb-pg button{min-width:30px;height:30px;padding:0 8px;background:var(--bg3,#1c2433);border:1px solid var(--border,#2a3446);border-radius:8px;color:var(--text,#e6edf7);font:inherit;font-size:12px;font-weight:600;cursor:pointer}',
      '.rb-pg button:hover:not(:disabled){border-color:var(--accent,#4f8ef7);color:var(--accent,#4f8ef7)}.rb-pg button:disabled{opacity:.4;cursor:not-allowed}',
      '.rb-pg button.cur{background:var(--accent,#4f8ef7);border-color:var(--accent,#4f8ef7);color:#fff}',
      '.rb-pg select{background:var(--bg3,#1c2433);border:1px solid var(--border,#2a3446);border-radius:8px;color:var(--text,#e6edf7);font:inherit;font-size:12px;padding:5px 6px}',
      '.rb-wrap{background:var(--bg2,#141b26);border:1px solid var(--border,#2a3446);border-radius:12px;overflow:auto;max-height:560px;-webkit-overflow-scrolling:touch}',
      '.rb-table{width:100%;border-collapse:separate;border-spacing:0;font-size:13px}',
      '.rb-table th{text-align:left;padding:11px 14px;font-size:11px;letter-spacing:.04em;text-transform:uppercase;color:var(--muted,#8a9bb8);border-bottom:1px solid var(--border,#2a3446);white-space:nowrap;position:sticky;top:0;z-index:2;background:var(--bg2,#141b26)}',
      '.rb-table td{padding:11px 14px;border-bottom:1px solid var(--border2,#1d2634);vertical-align:middle}',
      '.rb-table tbody tr{cursor:pointer}.rb-table tbody tr:hover{background:var(--bg3,#1c2433)}.rb-table tbody tr:last-child td{border-bottom:none}',
      '.rb-name{font-weight:700;white-space:nowrap}',
      '.rb-table td:first-child{min-width:150px}.rb-table td{white-space:nowrap}.rb-table td .rb-chips{white-space:normal;min-width:200px}',
      '.rb-chips{display:flex;flex-wrap:wrap;gap:5px;max-width:300px}.rb-chips.r{justify-content:flex-end;max-width:100%}',
      '.rb-chip{display:inline-block;padding:2px 9px;border-radius:20px;font-size:11.5px;font-weight:600;background:rgba(79,142,247,.14);color:var(--accent,#4f8ef7);white-space:nowrap}',
      '.rb-chip.more{background:var(--bg3,#1c2433);color:var(--muted,#8a9bb8)}',
      '.rb-badge{display:inline-block;padding:3px 9px;border-radius:20px;font-size:11px;font-weight:700;white-space:nowrap}',
      '.rb-badge.ok{background:rgba(34,197,94,.15);color:#22c55e}.rb-badge.warn{background:rgba(245,158,11,.15);color:#f59e0b}',
      '.rb-badge.err{background:rgba(239,68,68,.15);color:#ef4444}.rb-badge.info{background:rgba(79,142,247,.16);color:var(--accent,#4f8ef7)}',
      '.rb-link{color:var(--accent,#4f8ef7);font-weight:600;text-decoration:none}.rb-link:hover{text-decoration:underline}',
      '.rb-empty{padding:48px;text-align:center;color:var(--muted,#8a9bb8);background:var(--bg2,#141b26);border:1px solid var(--border,#2a3446);border-radius:12px}',
      /* hover state for the.rb-empty */
      '.rb-empty:hover{box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 30%, transparent), 0 10px 26px color-mix(in srgb, var(--accent) 28%, transparent) !important;}',
      '.rb-empty .big{font-size:32px;margin-bottom:10px;opacity:.55}',
      '.rb-ov{position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:9998;display:flex;justify-content:flex-end}',
      '.rb-ov.center{justify-content:center;align-items:center;padding:16px}',
      '.rb-dw{width:min(520px,100%);background:var(--bg,#0d131c);border-left:1px solid var(--border,#2a3446);display:flex;flex-direction:column;height:100%;box-shadow:-8px 0 32px rgba(0,0,0,.4)}',
      '.rb-md{width:min(680px,100%);max-height:100%;background:var(--bg,#0d131c);border:1px solid var(--border,#2a3446);border-radius:14px;display:flex;flex-direction:column;box-shadow:0 18px 60px rgba(0,0,0,.5)}',
      '.rb-dw-h{padding:18px 22px;border-bottom:1px solid var(--border,#2a3446);display:flex;align-items:center;gap:12px}',
      '.rb-dw-h h3{margin:0;font-size:17px;font-weight:700;flex:1}',
      '.rb-x{background:none;border:none;color:var(--muted,#8a9bb8);font-size:24px;cursor:pointer;line-height:1;padding:0 4px}',
      '.rb-dw-b{padding:22px;overflow-y:auto;flex:1}',
      '.rb-dw-top{margin-bottom:8px}',
      '.rb-row2{display:flex;justify-content:space-between;padding:9px 0;border-bottom:1px solid var(--border2,#1d2634);gap:14px}',
      '.rb-row2 .k{color:var(--muted,#8a9bb8);font-size:12px;flex:none}.rb-row2 .v{font-weight:600;text-align:right;word-break:break-word}',
      '.rb-f .hlp-box{background:var(--bg2,#141b26);border:1px solid var(--border,#2a3446);border-radius:8px;min-height:38px;padding:3px 8px;gap:5px}',
      '.rb-f .hlp-box.open{border-color:var(--accent,#4f8ef7);box-shadow:none}',
      '.rb-f .hlp-chip{font-size:11.5px;padding:2px 5px 2px 9px}',
      '.rb-f .hlp-search{font-size:13px;padding:2px}',
      '.rb-cur{display:flex;align-items:center;justify-content:center;width:34px;flex:none;height:38px;border:1px solid var(--border,#2a3446);border-radius:8px;background:var(--bg3,#1c2433);font-weight:700}',
      '.rb-unit{width:112px!important;flex:none}',
      '.rb-f2{display:grid;grid-template-columns:1fr 1fr;gap:14px}@media (max-width:640px){.rb-f2{grid-template-columns:1fr}}',
      '.rb-vw-ov{z-index:10000}',
      '.rb-vw{width:min(900px,100%);height:min(92vh,900px);background:var(--bg,#0d131c);border:1px solid var(--border,#2a3446);border-radius:14px;display:flex;flex-direction:column;box-shadow:0 18px 60px rgba(0,0,0,.55);overflow:hidden}',
      '.rb-vw .rb-dw-h h3{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.rb-vw-b{flex:1;min-height:0;background:#525659;display:flex}',
      '.rb-vw-fr{flex:1;width:100%;height:100%;border:0;background:#fff}',
      '.rb-vw-msg{margin:auto;padding:30px;text-align:center;color:var(--text,#e6edf7);max-width:420px;word-break:break-word}.rb-vw-msg .big{font-size:36px;opacity:.6;margin-bottom:8px}',
      '.rb-ph{display:flex;gap:6px}.rb-ph input[type=tel]{flex:1;min-width:0}',
      '.rb-ccb{width:68px;flex:none;padding:0 6px!important;text-align:center;cursor:pointer;font-weight:600;white-space:nowrap}.rb-ccc{font-size:10px;opacity:.6}',
      '.rb-ccp{display:none;position:fixed;z-index:100004;width:260px;background:var(--bg2,#141b26);border:1px solid var(--border,#2a3446);border-radius:10px;box-shadow:0 14px 40px rgba(0,0,0,.4);padding:8px}',
      '.rb-ccp.on{display:block}.rb-ccs{height:34px!important;margin-bottom:6px}',
      '.rb-ccl{max-height:230px;overflow-y:auto}',
      '.rb-cco{display:flex;justify-content:space-between;gap:10px;padding:7px 9px;border-radius:7px;cursor:pointer;font-size:13px}',
      '.rb-cco:hover,.rb-cco.sel{background:var(--bg3,#1c2433)}.rb-cco b{color:var(--muted,#8a9bb8);font-weight:600}',
      '.rb-ccn{padding:12px;text-align:center;color:var(--muted,#8a9bb8);font-size:13px}',
      '.rb-dsec{margin-top:16px;font-size:11px;font-weight:700;letter-spacing:.09em;text-transform:uppercase;color:var(--accent,#4f8ef7);padding-bottom:4px;border-bottom:1px solid var(--border2,#1d2634)}',
      '.rb-notes{margin-top:14px;padding:12px;border-radius:10px;background:var(--bg2,#141b26);border:1px solid var(--border2,#1d2634);font-size:13px;line-height:1.5}',
      '.rb-notes .k{color:var(--muted,#8a9bb8);font-size:12px;margin-bottom:4px}',
      '.rb-resume{margin-top:18px;padding:14px;border-radius:10px;border:1px dashed var(--border,#2a3446);display:flex;flex-wrap:wrap;gap:10px;align-items:center}',
      '.rb-file{flex:1 1 100%;word-break:break-all}',
      '.rb-act{display:flex;gap:10px;margin-top:20px;flex-wrap:wrap}',
      '.rb-f{display:grid;grid-template-columns:1fr 1fr;gap:14px}.rb-f .full{grid-column:1/-1}',
      '.rb-f>.rb-sec{grid-column:1/-1;font-size:11px;font-weight:700;letter-spacing:.09em;text-transform:uppercase;color:var(--accent,#4f8ef7);padding:10px 0 6px;border-bottom:1px solid var(--border2,#1d2634)}',
      '.rb-f>.rb-sec:first-child{padding-top:0}',
      '.rb-f .rb-in:not(textarea){height:38px;padding:0 10px}',
      '.rb-lb{display:block;font-size:12px;color:var(--muted,#8a9bb8);margin-bottom:5px;font-weight:600}.rb-lb .req{color:#ef4444}',
      '.rb-drop{border:2px dashed var(--border,#2a3446);border-radius:12px;padding:22px;text-align:center;cursor:pointer;background:var(--bg2,#141b26);font-size:13px}',
      '.rb-drop:hover,.rb-drop.over{border-color:var(--accent,#4f8ef7)}.rb-drop-t{font-weight:600;margin-bottom:4px;word-break:break-all}',
      '.rb-btn.active{border-color:var(--accent,#4f8ef7);color:var(--accent,#4f8ef7)}',
      '.rb-fbadge{display:inline-flex;align-items:center;justify-content:center;min-width:16px;height:16px;padding:0 4px;border-radius:9px;background:var(--accent,#4f8ef7);color:#fff;font-size:10px;font-weight:700;margin-left:4px}',
      '.rb-menu{position:absolute;top:calc(100% + 5px);right:0;background:var(--bg2,#141b26);border:1px solid var(--border,#2a3446);border-radius:9px;overflow:hidden;z-index:60;min-width:190px;box-shadow:0 8px 24px rgba(0,0,0,.3)}',
      '.rb-menu button{display:block;width:100%;text-align:left;background:none;border:none;color:var(--text,#e6edf7);padding:10px 14px;font-size:13px;cursor:pointer;font-family:inherit}',
      '.rb-menu button:hover{background:var(--bg3,#1c2433)}',
      '.rb-cd{width:min(400px,100%)}',
      '.rb-cd-sub{padding:15px 22px 6px;font-size:11px;font-weight:700;letter-spacing:.5px;color:var(--muted,#8a9bb8)}',
      '.rb-cd-list{flex:1;overflow-y:auto;padding:10px 16px 16px}',
      '.rb-cd-i{display:flex;align-items:center;gap:10px;background:var(--bg2,#141b26);border:1px solid var(--border,#2a3446);border-radius:9px;padding:10px 12px;margin-bottom:7px;cursor:grab}',
      '.rb-cd-i.drag{opacity:.4}.rb-cd-i.over{border-color:var(--accent,#4f8ef7)}',
      '.rb-cd-grip{color:var(--muted,#8a9bb8);font-size:14px;letter-spacing:-2px;cursor:grab;user-select:none}',
      '.rb-cd-i label{flex:1;display:flex;align-items:center;gap:9px;font-size:13px;color:var(--text,#e6edf7);cursor:pointer;margin:0}',
      '.rb-cd-i input{width:16px;height:16px;accent-color:var(--accent,#4f8ef7);cursor:pointer;flex-shrink:0}',
      '.rb-cd-f{display:flex;gap:10px;padding:16px 22px;border-top:1px solid var(--border,#2a3446)}.rb-cd-f .rb-btn{flex:1;text-align:center}',
      '.rb-fd-body{flex:1;overflow-y:auto;padding:6px 22px 16px}',
      '.rb-fd-sec{font-size:11px;font-weight:700;letter-spacing:.5px;text-transform:uppercase;color:var(--muted,#8a9bb8);margin:16px 0 8px}',
      '.rb-fd-bu{background:var(--bg2,#141b26);border:1px solid var(--border,#2a3446);border-radius:9px;padding:6px 10px;max-height:190px;overflow-y:auto}',
      '.rb-fd-bu label{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--text,#e6edf7);padding:5px 2px;cursor:pointer}',
      '.rb-fd-bu input,.rb-fd-pd input{width:15px;height:15px;accent-color:var(--accent,#4f8ef7);cursor:pointer;flex-shrink:0}',
      '.rb-fd-pd{display:grid;gap:8px}',
      '.rb-fd-pd label{display:flex;align-items:center;gap:10px;background:var(--bg2,#141b26);border:1px solid var(--border,#2a3446);border-radius:8px;padding:9px 12px;font-size:13px;color:var(--text,#e6edf7);cursor:pointer}',
      '.rb-fd-pd label:hover{border-color:var(--accent,#4f8ef7)}',
      '.rb-fd-add{color:var(--accent,#4f8ef7);font-size:12.5px;font-weight:700;cursor:pointer;background:none;border:none;padding:12px 0 4px}',
      '.rb-fd-cf{display:flex;gap:6px;margin-bottom:6px}',
      '.rb-fd-cf select,.rb-fd-cf input{flex:1;min-width:0;background:var(--bg2,#141b26);border:1px solid var(--border,#2a3446);border-radius:7px;color:var(--text,#e6edf7);font:inherit;font-size:12px;padding:7px 8px}',
      '.rb-fd-cfx{flex:0 0 auto;width:30px;background:var(--bg2,#141b26);border:1px solid var(--border,#2a3446);border-radius:7px;color:#ef4444;cursor:pointer}',
      '.rb-clip{display:inline-block;max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;vertical-align:bottom}',
      '.rb-err{color:#ef4444;font-size:12.5px;margin-top:12px;min-height:16px}',
      '.rb-dupwarn{margin-bottom:12px;padding:10px 12px;border-radius:8px;font-size:13px;line-height:1.5;border:1px solid rgba(245,158,11,.45);background:rgba(245,158,11,.12)}',
      '.rb-dupwarn ul{margin:6px 0 6px 18px;padding:0}',
      '.rb-toast{position:fixed;top:20px;left:50%;transform:translateX(-50%);z-index:99999;padding:12px 22px;border-radius:10px;font-size:14px;font-weight:600;color:#fff;box-shadow:0 4px 20px rgba(0,0,0,.25);transition:opacity .4s}',
      '.rb-toast.ok{background:#22c55e}.rb-toast.err{background:#ef4444}',
      '@media (max-width:640px){#' + ID.root + '{padding:14px 12px 90px}.rb-f{grid-template-columns:1fr}.rb-search{max-width:none;flex:1 1 100%}.rb-md{max-height:100%;border-radius:0;height:100%}',
      '.rb-ov.center{padding:0}.rb-vw{height:100%;border-radius:0;border:0}.rb-dw-h{padding:14px 16px}.rb-dw-b{padding:16px}.rb-fd-body{padding:6px 16px 16px}.rb-cd-f{padding:12px 16px}',
      '.rb-toolbar>.rb-in,.rb-toolbar>.rb-btn,.rb-toolbar>div{flex:1 1 auto;width:100%}.rb-toolbar .rb-btn{width:100%;text-align:center;justify-content:center}.rb-toolbar>.rb-sel{width:100%}.rb-count{width:100%}',
      '.rb-wrap{max-height:none}.rb-menu{right:auto;left:0}.rb-ccp{width:min(260px,calc(100vw - 24px))}}',
    ].join('');
    document.head.appendChild(st);
  }

  /* ── sidebar link (directly below Work Submissions) ───────────────────── */
  var ICON = '<svg viewBox="0 0 16 16" fill="none" width="16" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M3 2.5h6.2L13 6.3v7.2H3z"/><path d="M9.2 2.6v3.7H13"/><path d="M5.4 9h5.2M5.4 11.2h3.4"/></svg>';
  function injectNav() {
    var sidebar = document.querySelector('.sidebar');
    if (!sidebar) return;
    var link = document.getElementById(ID.link);
    var subs = document.getElementById('hrms-bench-submissions-link') || sidebar.querySelector('a.nav-item[href="/recruit/bench-submissions"]');
    if (!subs) return;                       // Work Submissions not there yet (or not permitted)
    if (link && link.previousElementSibling === subs) return;
    if (!link) {
      link = document.createElement('a');
      link.className = 'nav-item';
      link.id = ID.link;
      link.href = PATH;
      link.innerHTML = '<span class="nav-icon">' + ICON + '</span>Resume Pool';
    }
    subs.parentNode.insertBefore(link, subs.nextSibling);
  }
  function markActive() {
    var link = document.getElementById(ID.link);
    if (!link) return;
    var on = state.page;
    link.classList.toggle('active', on);
    if (on) {
      var others = document.querySelectorAll('.sidebar a.nav-item.active');
      for (var i = 0; i < others.length; i++) if (others[i] !== link) others[i].classList.remove('active');
    }
  }

  /* ── send a Resume Pool entry to a job (creates a Job Applications entry) ── */
  var SJ_SOURCE = { careers: 'Careers page', widget: 'Website widget', referral: 'Referral', manual: 'Manual' };
  function dupKeyOf(jobId, email, phone) {
    var e = String(email || '').trim().toLowerCase(), p = String(phone || '').replace(/\D/g, '');
    if (!(Number(jobId) > 0) || (!e && !p)) return '';
    return Number(jobId) + '|' + e + '|' + p;
  }
  function closeSendToJob() {
    var ov = document.getElementById(ID.sendjob);
    if (ov) ov.remove();
    document.removeEventListener('keydown', sendJobKey, true);
  }
  function sendJobKey(e) { if (e.key === 'Escape') { e.stopPropagation(); closeSendToJob(); } }
  function openSendToJob(row) {
    closeSendToJob();
    var ov = document.createElement('div');
    ov.id = ID.sendjob; ov.className = 'rb-ov center';
    ov.innerHTML =
      '<div class="rb-md" role="dialog" aria-label="Send to job" style="width:min(480px,100%)">' +
        '<div class="rb-dw-h"><h3>Send to job</h3><button class="rb-x" id="rb-sj-x" title="Close">&times;</button></div>' +
        '<div class="rb-dw-b">' +
          '<div class="rb-mute" style="margin-bottom:14px;line-height:1.5">Creates an application for <b>' + esc(row.name) + '</b> in Job Applications, where the recruiter works it. The Resume Pool entry is not changed.</div>' +
          '<label class="rb-lb" for="rb-sj-job">Job</label>' +
          '<select class="rb-in rb-sel" id="rb-sj-job" style="width:100%;margin-bottom:12px"><option value="">Loading jobs…</option></select>' +
          '<label class="rb-lb" for="rb-sj-stage">Starting stage</label>' +
          '<select class="rb-in rb-sel" id="rb-sj-stage" style="width:100%;margin-bottom:12px"><option value="new">New</option><option value="screening">Screening</option></select>' +
          (row.email ? '' : '<div class="rb-err">This resume has no email address, so it cannot be sent to a job. Add one with Edit first.</div>') +
          '<div id="rb-sj-dup"></div>' +
          '<div class="rb-err" id="rb-sj-err"></div>' +
        '</div>' +
        '<div class="rb-cd-f" id="rb-sj-foot"><button class="rb-btn" id="rb-sj-cancel">Cancel</button><button class="rb-btn primary" id="rb-sj-go" disabled>Send to job</button></div>' +
      '</div>';
    document.body.appendChild(ov);

    var jobSel = ov.querySelector('#rb-sj-job'), stageSel = ov.querySelector('#rb-sj-stage'), go = ov.querySelector('#rb-sj-go');
    var dupBox = ov.querySelector('#rb-sj-dup'), errBox = ov.querySelector('#rb-sj-err');
    var jobList = [], dupList = [], dupKeyShown = '';
    function curKey() { return dupKeyOf(Number(jobSel.value) || 0, row.email, row.phone); }
    function setGoLabel() { go.textContent = dupList.length && dupKeyShown === curKey() ? 'Create anyway' : 'Send to job'; }
    function showDup(list, key) {
      dupList = list || []; dupKeyShown = key || '';
      dupBox.innerHTML = dupList.length
        ? '<div class="rb-dupwarn"><b>Possible duplicate.</b> This candidate already has an open application for this job:<ul>' +
          dupList.map(function (m) {
            return '<li>' + esc(m.reference || ('Application #' + m.id)) + ' · ' + esc(m.status ? m.status.charAt(0).toUpperCase() + m.status.slice(1) : '') +
              ' · ' + esc(SJ_SOURCE[m.source] || m.source || '') + (m.fullName ? ' · ' + esc(m.fullName) : '') + '</li>';
          }).join('') + '</ul>Check that application first. Use "Create anyway" only for a deliberate second application.</div>'
        : '';
      setGoLabel();
    }
    function runCheck() {
      var jobId = Number(jobSel.value) || 0, key = dupKeyOf(jobId, row.email, row.phone);
      if (!key) { showDup([], ''); return Promise.resolve([]); }
      return api('/recruit/applications/duplicate-check', { method: 'POST', body: { jobId: jobId, email: row.email || '', phone: row.phone || '' } })
        .then(function (d) { var list = (d && d.matches) || []; if (key === curKey()) showDup(list, key); return list; })
        .catch(function () { if (key === curKey()) showDup([], ''); return []; });
    }
    function showDone(res, title) {
      ov.querySelector('.rb-dw-b').innerHTML =
        '<div style="color:#22c55e;font-weight:600;margin-bottom:10px">Sent to ' + esc(title || 'the job') + '.</div>' +
        '<div class="rb-mute" style="line-height:1.6">Application reference <b>' + esc(res.reference || '') + '</b>. The recruiter can now work it in Job Applications.</div>';
      var canOpen = !!(res.id && window.HRMSSidecar && window.HRMSSidecar.has && window.HRMSSidecar.has('/recruit/applications'));
      ov.querySelector('#rb-sj-foot').innerHTML = '<button class="rb-btn" id="rb-sj-done">Close</button>' +
        (canOpen ? '<button class="rb-btn primary" id="rb-sj-open">Open in Job Applications</button>' : '');
      ov.querySelector('#rb-sj-done').addEventListener('click', closeSendToJob);
      var o = ov.querySelector('#rb-sj-open');
      if (o) o.addEventListener('click', function () { openInApplications(res.id); });
    }
    function send(createAnyway) {
      var jobId = Number(jobSel.value) || 0, title = '';
      jobList.forEach(function (j) { if (Number(j.id) === jobId) title = j.title; });
      go.disabled = true; go.textContent = 'Sending…'; errBox.textContent = '';
      api('/recruit/resume-bank/' + row.id + '/send-to-job', { method: 'POST', body: { jobId: jobId, status: stageSel.value, createAnyway: !!createAnyway } })
        .then(function (res) { showDone(res || {}, title); })
        .catch(function (e) {
          go.disabled = false; setGoLabel();
          if (e.status === 409 && e.data && e.data.code === 'DUPLICATE_APPLICATION') { showDup(e.data.matches || [], curKey()); return; }
          errBox.textContent = e.message || 'Could not send this resume to the job.';
        });
    }
    function submit() {
      if (!(Number(jobSel.value) > 0)) { errBox.textContent = 'Choose a job.'; return; }
      errBox.textContent = '';
      var key = curKey();
      if (key !== dupKeyShown) {
        // Not checked for this job yet: warn before creating anything.
        go.disabled = true; go.textContent = 'Checking…';
        runCheck().then(function (list) { go.disabled = false; setGoLabel(); if (!list.length) send(false); });
        return;
      }
      send(dupList.length > 0);   // "Create anyway" after the warning
    }

    document.addEventListener('keydown', sendJobKey, true);
    ov.addEventListener('mousedown', function (e) { if (e.target === ov) closeSendToJob(); });
    ov.querySelector('#rb-sj-x').addEventListener('click', closeSendToJob);
    ov.querySelector('#rb-sj-cancel').addEventListener('click', closeSendToJob);
    go.addEventListener('click', submit);
    jobSel.addEventListener('change', function () { showDup([], ''); runCheck(); });

    api('/recruit/applications/meta').then(function (meta) {
      var all = (meta && meta.jobs) || [];
      jobList = all.filter(function (j) { return /^active$/i.test(j.status || ''); });
      if (!jobList.length) jobList = all;
      if (!jobList.length) { jobSel.innerHTML = '<option value="">No jobs available</option>'; return; }
      jobSel.innerHTML = jobList.map(function (j) { return '<option value="' + j.id + '">' + esc(j.title + (j.code ? ' (' + j.code + ')' : '')) + '</option>'; }).join('');
      go.disabled = !row.email;
      runCheck();
    }).catch(function (e) {
      jobSel.innerHTML = '<option value="">Jobs could not be loaded</option>';
      errBox.textContent = e.message || 'Jobs could not be loaded.';
    });
  }
  /* After sending, open the new application in Job Applications (the sidecar page). */
  function openInApplications(id) {
    closeOverlay();
    var old = document.getElementById(ID.root);
    if (old) old.remove();
    var c = document.querySelector('.content');
    if (c && c.dataset.rbHidden) { c.style.display = ''; delete c.dataset.rbHidden; }
    state.page = false; armed = false;
    window.HRMSSidecar.go('/recruit/applications/' + id);
  }

  /* ── routing (same approach as hrms-bench-sales.js) ───────────────────── */
  function onPath() {
    var p = String(location.pathname || '').replace(/\/+$/, '');
    if (p === OLD_PATH) { try { history.replaceState({}, '', PATH + location.search + location.hash); } catch (_) {} p = PATH; }
    return p === PATH;
  }
  function requestedPath() {
    try {
      var nav = (performance.getEntriesByType('navigation') || [])[0];
      if (nav && nav.name) return new URL(nav.name, location.origin).pathname;
    } catch (_) {}
    return location.pathname;
  }
  armed = [PATH, OLD_PATH].indexOf(String(requestedPath() || '').replace(/\/+$/, '')) !== -1;

  function onNavClick(e) {
    var a = e.target && e.target.closest ? e.target.closest('a.nav-item') : null;
    if (!a) return;
    if ((a.getAttribute('href') || '') === PATH) {
      e.preventDefault(); e.stopPropagation();
      armed = true;
      history.pushState({}, '', PATH);
      ensureLayout();
      if (window.__hrmsApplyGuard) window.__hrmsApplyGuard();
    } else {
      armed = false;
    }
  }

  function ensureLayout() {
    var on = onPath();
    if (!on && armed && location.pathname === '/') {      // React's catch-all bounced us: undo it
      history.replaceState({}, '', PATH);
      on = true;
      if (window.__hrmsApplyGuard) window.__hrmsApplyGuard();
    }
    injectNav();
    if (!on) {
      var old = document.getElementById(ID.root);
      if (old) old.remove();
      closeOverlay();
      var c = document.querySelector('.content');
      if (c && c.dataset.rbHidden) { c.style.display = ''; delete c.dataset.rbHidden; }
      state.page = false;
      return;
    }
    armed = true;
    var main = document.querySelector('.main');
    var content = document.querySelector('.content');
    if (!main) return;
    ensureStyle();
    if (content && content.style.display !== 'none') { content.style.display = 'none'; content.dataset.rbHidden = '1'; }
    var root = document.getElementById(ID.root);
    var fresh = !state.page;
    if (!root) {
      root = document.createElement('div');
      root.id = ID.root;
      main.appendChild(root);
      fresh = true;
    }
    if (root.parentElement !== main) main.appendChild(root);
    state.page = true;
    markActive();
    var tt = document.querySelector('.topbar-title');
    if (tt && tt.textContent !== 'Resume Pool') tt.textContent = 'Resume Pool';
    if (fresh) render();
  }

  /* ── requisition matches ────────────────────────────────────────────────
     window.HRMSResumeMatches.render(container, jobId) fills `container` with a
     "Matching candidates" panel: Resume Bank entries and past applicants (for
     similar roles) that share a keyword with the job title. Backend:
     GET /api/recruit/jobs/<jobId>/matches (recruitment.view, region scoped). */
  function renderMatches(container, jobId) {
    if (!container || !jobId) return;
    container.innerHTML = '<div style="border:1px solid var(--border2);border-radius:10px;padding:14px 16px">' +
      '<div style="font-weight:700;margin-bottom:8px">Matching candidates</div><div data-rb="mbody" style="font-size:13px">Loading…</div></div>';
    var body = container.querySelector('[data-rb="mbody"]');
    api('/recruit/jobs/' + encodeURIComponent(jobId) + '/matches').then(function (d) {
      var rows = (d.bank || []).map(function (r) {
        return '<div style="padding:7px 0;border-bottom:1px dashed var(--border2)"><b>' + esc(r.name) + '</b> ' +
          '<span class="rb-badge info">Resume Bank</span>' + (r.email ? ' <span style="color:var(--text3)">' + esc(r.email) + '</span>' : '') +
          '<div style="color:var(--text3);font-size:12px">' + esc(r.reason) + (r.technology ? ' · ' + esc(r.technology) : '') + '</div></div>';
      }).concat((d.applicants || []).map(function (r) {
        return '<div style="padding:7px 0;border-bottom:1px dashed var(--border2)"><b>' + esc(r.name) + '</b> ' +
          '<span class="rb-badge">Past applicant · ' + esc(r.status) + '</span>' + (r.email ? ' <span style="color:var(--text3)">' + esc(r.email) + '</span>' : '') +
          '<div style="color:var(--text3);font-size:12px">' + esc(r.reference) + ' · ' + esc(r.jobTitle) + ' · ' + esc(r.reason) + '</div></div>';
      }));
      body.innerHTML = rows.length ? rows.join('') : '<div style="color:var(--text3)">No matching candidates yet.</div>';
    }).catch(function (e) { body.innerHTML = '<div style="color:var(--text3)">' + esc(e.message) + '</div>'; });
  }
  window.HRMSResumeMatches = { render: renderMatches };

  function start() {
    document.addEventListener('click', onNavClick, true);
    document.addEventListener('click', onDocClick);
    ensureLayout();
    var scheduled = false;
    new MutationObserver(function () {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(function () { scheduled = false; ensureLayout(); });
    }).observe(document.body, { childList: true, subtree: true });
    window.addEventListener('popstate', function () { armed = onPath(); setTimeout(ensureLayout, 60); });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
