/**
 * hrms-onboarding.js  v1
 * Work Authorization & Employee Onboarding module.
 *
 * Same no-rebuild injection pattern as hrms-jobs-table.js / hrms-attendance.js:
 * the React bundle cannot be rebuilt, so this renders its own DOM into `.main`
 * (hiding React's `.content`, which would otherwise show a blank/404 view for
 * these routes) and is kept mounted by a MutationObserver.
 *
 * The sidebar entries live in hrms-perms.js (NAV_INJECT + ROUTE_PERMS) so that
 * per-role hiding and the access guard are driven by the same single source of
 * truth as every other module.
 *
 * Pages, all under /onboarding:
 *   /                Dashboard — cards, donut charts, alerts, recent activity
 *   /candidates      The data grid: search, filter, sort, paginate, export
 *   /work-auth       Candidates scoped to the work-authorization stage
 *   /documents       ...to documents
 *   /verification    ...to HR verification
 *   /assets          ...to IT asset allocation
 *   /payroll         ...to payroll
 *   /settings        Module configuration (read-only)
 *
 * Every stage page reuses ONE grid and ONE detail drawer, opened on the tab for
 * that stage — the alternative was seven near-identical page implementations.
 *
 * Theme-aware via the app's CSS custom properties (--bg/--text/--border/...),
 * so dark mode works with no extra code.
 */
(function () {
  'use strict';

  var BASE = '/onboarding';
  var ID = {
    root: 'hrms-ob-root', style: 'hrms-ob-style', drawer: 'hrms-ob-drawer',
    modal: 'hrms-ob-modal', menu: 'hrms-ob-exportmenu',
  };

  /* Mirrors the server's ONBOARDING_STAGES / AUTH_TYPES / AUTH_STATUSES. Kept
     in sync by hand: the server rejects anything it does not recognise, so a
     drift here surfaces as a 400 rather than as bad data. (The work-auth FIELDS
     used to be mirrored too; they are admin-built and fetched now.) */
  var STAGES = [
    ['candidate_created', 'Candidate Created'],
    ['work_authorization', 'Work Authorization'],
    ['documents', 'Documents'],
    ['hr_verification', 'HR Verification'],
    ['manager_approval', 'Manager Approval'],
    ['it_assets', 'IT Assets'],
    ['payroll', 'Payroll'],
    ['activated', 'Employee Activated'],
  ];

  /* The per-visa-type fields used to live here as a constant mirroring the
     server's. They are now admin-built and served by
     /onboarding/work-auth-type-field-config, so there is nothing to keep in
     sync — the tab renders whatever the schema says.

     WA_CORE_FALLBACK is only used if the schema call fails: the tab still needs
     a type dropdown to be usable at all. It mirrors WORK_AUTH_CORE_FIELDS. */
  var WA_CORE_FALLBACK = [
    { key: 'authType', label: 'Work Authorization Type', type: 'select', required: true, width: 'half', core: true },
    { key: 'status', label: 'Status', type: 'select', width: 'half', core: true },
    { key: 'expiryDate', label: 'Expiry Date', type: 'date', width: 'half', core: true },
    { key: 'receiptNumber', label: 'Receipt / Case Number', type: 'text', width: 'half', core: true },
    { key: 'sponsorshipRequired', label: 'Sponsorship required', type: 'checkbox', width: 'full', core: true },
  ];
  var AUTH_TYPES = ['F1', 'H1B', 'GC EAD', 'US Citizen', 'H4 EAD', 'Other'];
  /* "Other" is stored with what it actually is (authTypeOther); show both. */
  function authTypeLabel(r) {
    if (!r || !r.authType) return '';
    return r.authType === 'Other' && r.authTypeOther ? 'Other: ' + r.authTypeOther : r.authType;
  }
  var AUTH_STATUSES = ['Active', 'Pending', 'Expired', 'Extension Filed', 'Transferred', 'Rejected'];
  var CAND_STATUSES = ['Draft', 'Pending Verification', 'Pending Approval', 'Approved', 'Rejected', 'Onboarded'];
  var DOC_TYPES = [['ssn', 'SSN', 1], ['driver_license', 'Driver License', 0],
                   ['state_id', 'State ID', 0], ['visa', 'Visa (Work Authorization)', 0],
                   ['i94', 'I-94', 0], ['passport', 'Passport', 0]];
  /* Sentinel for the doc-type dropdown: not a real docType, it tells the upload
     handler to send {isCustom, label} and let the server derive the type. */
  var CUSTOM_DOC_VALUE = '__custom__';
  /* Form I-9 / E-Verify documents — mirrors I9_DOC_TYPES in api/onboarding_views.py. */
  var I9_DOC_TYPES = [
    ['us_passport', 'U.S. Passport', 'List A'],
    ['passport_card', 'U.S. Passport Card', 'List A'],
    ['permanent_resident_card', 'Permanent Resident Card (Form I-551)', 'List A'],
    ['ead', 'Employment Authorization Document (Form I-766)', 'List A'],
    ['foreign_passport_i94', 'Foreign Passport with Form I-94', 'List A'],
    ['school_id', 'School ID Card with Photo', 'List B'],
    ['voter_registration', "Voter's Registration Card", 'List B'],
    ['military_id', 'U.S. Military Card or Draft Record', 'List B'],
    ['military_dependent_id', "Military Dependent's ID Card", 'List B'],
    ['coast_guard_card', 'U.S. Coast Guard Merchant Mariner Card', 'List B'],
    ['tribal_document', 'Native American Tribal Document', 'List B'],
    ['birth_certificate', 'Birth Certificate', 'List C'],
    ['consular_birth_abroad', 'Certification of Report of Birth Abroad (FS-240)', 'List C'],
    ['us_citizen_id', 'U.S. Citizen ID Card (Form I-197)', 'List C'],
    ['i797', 'Form I-797 Notice of Action', 'Other'],
    ['i20', 'Form I-20', 'Other'],
    ['ds2019', 'Form DS-2019', 'Other'],
    ['i9_form', 'Form I-9 (completed)', 'Other'],
    ['e_verify_case', 'E-Verify Case Result', 'Other']
  ];
  var I9_GROUP_LABEL = { 'List A': 'I-9 List A — identity & work authorization', 'List B': 'I-9 List B — identity',
                         'List C': 'I-9 List C — work authorization', 'Other': 'Immigration / E-Verify' };
  /* The same slug the server derives (custom_doc_slug): lower-case, every run
     of non-alphanumerics becomes one "_", trimmed, at most 33 characters. */
  function customDocSlug(name) {
    var s = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    s = s.slice(0, 33).replace(/_+$/g, '');
    return s ? 'custom_' + s : '';
  }
  var MAX_DOC_LABEL = 120;   // mirrors MAX_CUSTOM_DOC_LABEL server-side
  var EVERSOFT_ASSETS = ['Laptop', 'Monitor', 'Mouse', 'Keyboard', 'Dock', 'Bag', 'Headset','Office365','Email_ID','Software License','ID_Card','Desktop','Mobile'];
  var ASSET_STATUSES = ['Assigned', 'Returned', 'Lost', 'Damaged','pending', 'Delivered'];
  var MAX_MB = 10;
  var WORD_MIMES = ['application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'];
  var ALLOWED_MIME = ['application/pdf', 'image/png', 'image/jpeg'].concat(WORD_MIMES);
  var EXT_MIME = {
    pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
    doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  };
  // The file's type if we accept it, else '' . Browsers often report NO type for
  // Word files (and some report application/octet-stream), so the extension decides then.
  function docMime(f) {
    if (f && ALLOWED_MIME.indexOf(f.type) !== -1) return f.type;
    var m = /\.([a-z0-9]+)$/i.exec((f && f.name) || '');
    return (m && EXT_MIME[m[1].toLowerCase()]) || '';
  }
  var PAGE_SIZES = [10, 15, 25, 50, 100];

  /* Which drawer tab each sidebar page lands on. */
  var PAGE_TAB = {
    '/candidates': 'overview', '/work-auth': 'workauth', '/documents': 'documents',
    '/verification': 'verification', '/assets': 'assets', '/payroll': 'payroll',
  };

  var state = {
    page: '', rows: [], total: 0, pg: 1, pageSize: 25, search: '', loading: false,
    filters: { status: '', authType: '' }, sortKey: 'createdAt', sortDir: -1,
    dash: null, alerts: [], detail: null, tab: 'overview',
    list: [], stageErr: '',   // stage pages (work-auth, documents, …)
    cols: null,               // candidate-grid column config; see loadColPrefs()
    loaded: false,            // candidate roster fully loaded (client-side model)
    buFilter: null,           // Edit Filters -> Business Unit (department) selection
    predef: 'all',            // Edit Filters -> pre-defined quick filter
    customFilters: [],        // Edit Filters -> custom "contains" rules: [{key,val}]
    fieldDefs: null,          // cached custom-field schema (labels for display)
    cardFilter: null,         // stage-page quick filter (a CARD_FILTERS key), set by a dashboard card
    pendingCard: null,        // card click in flight: applied by ensureLayout() when the page switches
    dashCard: '',             // dashboard card whose list is open under the cards (CARD_LINKS key)
    embed: '',                // the page that list comes from ('/candidates', '/verification', ...)
    eloading: false,          // loading flag for that embedded list (state.loading belongs to the dashboard)
  };

  /* The page whose list is on screen. On the dashboard that is the embedded list's page
     (state.embed); everywhere else it is the page itself. */
  function lp() { return state.page || state.embed || ''; }
  function ldGet() { return state.page === '' ? !!state.eloading : !!state.loading; }
  function ldSet(v) { if (state.page === '') state.eloading = v; else state.loading = v; }

  /* ── helpers ──────────────────────────────────────────────────────────── */
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function sessionEmail() {
    try { return (JSON.parse(localStorage.getItem('hrms_session') || '{}').email) || ''; }
    catch (_) { return ''; }
  }
  function can(code) { return window.__hrmsCan ? window.__hrmsCan(code) : true; }

  function api(path, opts) {
    opts = opts || {};
    if (opts.body && typeof opts.body !== 'string') opts.body = JSON.stringify(opts.body);
    var hdrs = { 'Content-Type': 'application/json' };
    var em = sessionEmail();
    if (em) hdrs['X-User-Email'] = em;   // the server's only identity signal
    opts.headers = Object.assign(hdrs, opts.headers || {});
    return fetch('/api' + path, opts).then(function (r) {
      return r.text().then(function (t) {
        var d = null;
        if (t) { try { d = JSON.parse(t); } catch (_) { d = t; } }
        if (!r.ok) {
          var e = new Error((d && (d.message || d.error || d.detail)) || ('HTTP ' + r.status));
          e.status = r.status;
          throw e;
        }
        return d;
      });
    });
  }

  function toast(msg, type) {
    var el = document.getElementById('hrms-ob-toast');
    if (el) el.remove();
    el = document.createElement('div');
    el.id = 'hrms-ob-toast';
    el.className = 'ob-toast ' + (type === 'error' ? 'err' : type === 'warn' ? 'warn' : 'ok');
    el.textContent = msg;
    document.body.appendChild(el);
    setTimeout(function () { el.style.opacity = '0'; }, 3200);
    setTimeout(function () { if (el.parentNode) el.remove(); }, 3700);
  }

  /* Company date format (Settings › General, MM/DD/YYYY by default) via
     hrms-company.js; the raw ISO value if that helper is not loaded. */
  function coDate(iso) { return window.HRMSCompany ? window.HRMSCompany.date(iso, { time: false }) : iso; }
  function coDateTime(iso) { return window.HRMSCompany ? window.HRMSCompany.date(iso, { time: true }) : iso; }
  function fmtDate(s) { return s ? coDate(String(s).slice(0, 10)) : '<span class="ob-empty-val">-</span>'; }
  function fmtDateTime(s) { return s ? coDateTime(String(s).replace('T', ' ').slice(0, 16)) : '<span class="ob-empty-val">-</span>'; }
  function stageLabel(k) {
    for (var i = 0; i < STAGES.length; i++) if (STAGES[i][0] === k) return STAGES[i][1];
    return k;
  }
  function badge(text, kind) {
    return '<span class="ob-badge ' + (kind || 'neutral') + '">' + esc(text) + '</span>';
  }
  function statusKind(s) {
    s = String(s || '').toLowerCase();
    // 'completed' matches both the stage status and 'Onboarding Completed'.
    if (s.indexOf('completed') !== -1 || s === 'approved' || s === 'onboarded' || s === 'active') return 'ok';
    if (s === 'rejected' || s === 'expired' || s === 'lost' || s === 'damaged') return 'err';
    // Any '… Pending' status, plus in-progress stages, read as warn.
    if (s.indexOf('in progress') !== -1 || s.indexOf('pending') !== -1 || s === 'extension filed') return 'warn';
    return 'neutral';
  }

  /* Days until a work authorization expires; null when there is no expiry. */
  function daysTo(dateStr) {
    if (!dateStr) return null;
    var d = new Date(dateStr + 'T00:00:00'), now = new Date();
    now.setHours(0, 0, 0, 0);
    return Math.round((d - now) / 86400000);
  }

  /* ── styles ───────────────────────────────────────────────────────────── */
  function ensureStyle() {
    if (document.getElementById(ID.style)) return;
    var st = document.createElement('style');
    st.id = ID.style;
    st.textContent = [
      '#' + ID.root + '{padding:24px;flex:1;overflow-y:auto;color:var(--text,#e6edf7);font-size:14px}',
      '.ob-h{display:flex;align-items:center;gap:12px;margin-bottom:18px;flex-wrap:wrap}',
      '.ob-h h2{margin:0;font-size:20px;font-weight:700;flex:1}',
      '.ob-sub{color:var(--muted,#8a9bb8);font-size:13px;margin:-10px 0 18px}',
      '.ob-btn{background:var(--bg3,#1c2433);color:var(--text,#e6edf7);border:1px solid var(--border,#2a3446);',
      'border-radius:8px;padding:8px 14px;font-size:13px;font-weight:600;cursor:pointer;font-family:inherit}',
      '.ob-btn:hover{border-color:var(--accent,#4f8ef7)}',
      '.ob-btn.primary{background:var(--accent,#4f8ef7);border-color:var(--accent,#4f8ef7);color:#fff}',
      '.ob-btn.danger{background:#ef4444;border-color:#ef4444;color:#fff}',
      '.ob-btn:disabled{opacity:.5;cursor:not-allowed}',
      '.ob-in,.ob-sel,.ob-ta{background:var(--bg2,#141b26);color:var(--text,#e6edf7);border:1px solid var(--border,#2a3446);',
      'border-radius:8px;padding:8px 10px;font-size:13px;font-family:inherit;width:100%;box-sizing:border-box}',
      '.ob-in,.ob-sel,.ob-ta{transition:border-color .16s ease,background .16s ease,box-shadow .16s ease}',
      '.ob-in:hover:not(:disabled),.ob-sel:hover:not(:disabled),.ob-ta:hover:not(:disabled){',
      'border-color:color-mix(in srgb, var(--accent,#4f8ef7) 55%, var(--border,#2a3446));',
      'background:color-mix(in srgb, var(--accent,#4f8ef7) 4%, var(--bg2,#141b26))}',
      '.ob-in:focus,.ob-sel:focus,.ob-ta:focus{outline:none;border-color:var(--accent,#4f8ef7);',
      'box-shadow:0 0 0 3px color-mix(in srgb, var(--accent,#4f8ef7) 16%, transparent)}',
      '#ob-dtype:hover{background:color-mix(in srgb, var(--accent,#4f8ef7) 12%, var(--bg2,#141b26))!important;',
      'box-shadow:0 0 0 3px color-mix(in srgb, var(--accent,#4f8ef7) 15%, transparent)}',
      '.ob-ta{min-height:70px;resize:vertical}',
      '.ob-search{max-width:280px}',
      '.ob-search{max-width:280px}',
      /* cards */
      '.ob-cards{display:grid;grid-template-columns:repeat(8,1fr);gap:14px;margin-bottom:22px;width:100%;box-sizing:border-box}',
      '.ob-card{background:var(--bg2,#141b26);border:1px solid var(--border,#2a3446);border-radius:12px;padding:16px 14px;box-sizing:border-box;position:relative;overflow:hidden;min-width:0;transition:transform .2s cubic-bezier(.22,1,.36,1),box-shadow .2s ease,border-color .2s ease}',
      '.ob-card:before{content:"";position:absolute;top:0;left:0;right:0;height:2px;background:var(--accent,#4f8ef7)}',
      '.ob-card.blue:before{background:var(--accent,#4f8ef7)}',
      '.ob-card.purple:before{background:var(--accent2,#7c5cfc)}',
      '.ob-card.green:before{background:var(--accent3,#22d3a5)}',
      '.ob-card.orange:before{background:var(--accent4,#f7954f)}',
      '.ob-card:hover{border-color:color-mix(in srgb, var(--accent,#4f8ef7) 26%, var(--border,#2a3446));transform:translateY(-3px);box-shadow:0 10px 26px rgba(0,0,0,.28)}',
      '.ob-card-link{cursor:pointer}',
      '.ob-card-link:focus-visible{outline:2px solid var(--accent,#4f8ef7);outline-offset:2px}',
      '.ob-card.on{border-color:var(--accent,#4f8ef7);box-shadow:0 0 0 1px var(--accent,#4f8ef7)}',
      '.ob-embed{margin:4px 0 18px}',
      '.ob-embed-h{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:10px}',
      '.ob-embed-h h3{margin:0;font-size:15px}',
      '.ob-embed-n{font-size:12px;font-weight:700;color:var(--text3);margin-left:6px}',
      '.ob-embed-a{display:flex;gap:8px}',
      '.ob-card-locked{cursor:not-allowed}',
      '.ob-card-locked:hover{transform:none;box-shadow:none;border-color:var(--border,#2a3446)}',
      '@media (hover:none){.ob-card:hover{transform:none;box-shadow:none}}',
      '@media (prefers-reduced-motion: reduce){.ob-card{transition:none}}',
      '.ob-card .l{color:var(--muted,#8a9bb8);font-size:10px;font-weight:600;letter-spacing:.5px;text-transform:uppercase;margin-bottom:8px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.ob-card .n{font-family:var(--font-d,inherit);font-size:22px;font-weight:800;line-height:1;color:var(--text,#e6edf7)}',
      /* panels & grids */
      '.ob-grid1{display:grid;grid-template-columns:1fr;gap:16px;margin-bottom:22px;width:100%;box-sizing:border-box}',
      '.ob-grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:16px;margin-bottom:22px;width:100%;box-sizing:border-box}',
      '.ob-panel{background:var(--bg2,#141b26);border:1px solid var(--border,#2a3446);border-radius:12px;padding:18px;box-sizing:border-box;width:100%}',
      /* Grouped boxes in the Documents tab (the checklist + the upload panel).
         The WHOLE box lights up on hover, not just the row under the cursor. */
      '.ob-box,.ob-sec{background:var(--bg3,#1c2433);border:1px solid var(--border,#2a3446);border-radius:12px;',
      'transition:border-color .18s ease,box-shadow .18s ease}',
      /* Every block OUTLINES itself on hover and never tints its fill. Two
         reasons: text keeps its original background so nothing reads as
         washed out, and a row or control tinting inside stays the only
         blue in the box instead of stacking into one solid slab. */
      '.ob-box:hover,.ob-sec:hover{border-color:color-mix(in srgb, var(--accent,#4f8ef7) 55%, var(--border,#2a3446));',
      'box-shadow:0 0 0 3px color-mix(in srgb, var(--accent,#4f8ef7) 12%, transparent)}',
      /* The section body must share the summary's surface, or the rows inside
         (SSN, Driver License, Visa, Work Authorization, I-94, Passport) sit on
         the drawer's darker page colour and read as an ashy strip. */
      '.ob-sec > summary{background:transparent}',
      '.ob-panel h3{margin:0 0 14px;font-size:14px;font-weight:700;color:var(--text,#e6edf7)}',
      '.ob-legend{display:flex;flex-direction:column;gap:6px;font-size:12px}',
      '.ob-legend div{display:flex;align-items:center;gap:7px}',
      '.ob-dot{width:9px;height:9px;border-radius:50%;flex-shrink:0}',
      '.ob-legend .v{margin-left:auto;font-weight:700}',
      '.ob-chart{display:flex;align-items:center;gap:18px}',
      /* table */
      '.ob-wrap{background:var(--bg2,#141b26);border:1px solid var(--border,#2a3446);border-radius:12px;overflow:auto}',
      '.ob-table{width:100%;border-collapse:collapse;font-size:13px}',
      '.ob-table th{text-align:left;padding:11px 14px;font-size:11px;letter-spacing:.04em;text-transform:uppercase;',
      'color:var(--muted,#8a9bb8);border-bottom:1px solid var(--border,#2a3446);white-space:nowrap;cursor:pointer;user-select:none}',
      '.ob-table td{padding:11px 14px;border-bottom:1px solid var(--border2,#1d2634);white-space:nowrap;text-align:left}',
      '.ob-table tbody tr{cursor:pointer;transition:background .16s ease}',
      '.ob-table tbody tr:hover{background:color-mix(in srgb, var(--accent,#4f8ef7) 7%, transparent)}',
      '.ob-table tbody tr:hover td:first-child{box-shadow:inset 3px 0 0 var(--accent,#4f8ef7)}',
      '.ob-table tbody tr:last-child td{border-bottom:none}',
      '.ob-empty{padding:44px;text-align:center;color:var(--muted,#8a9bb8)}',
      '.ob-empty .big{font-size:32px;margin-bottom:10px;opacity:.5}',
      '.ob-skel{height:14px;border-radius:5px;background:linear-gradient(90deg,var(--bg3,#1c2433) 25%,var(--border,#2a3446) 50%,var(--bg3,#1c2433) 75%);',
      'background-size:200% 100%;animation:obsk 1.2s infinite}',
      '@keyframes obsk{0%{background-position:200% 0}100%{background-position:-200% 0}}',
      /* empty dash value */
      '.ob-empty-val{text-align:center!important;color:var(--muted,#8a9bb8);display:block;width:100%;font-weight:500;user-select:none}',
      /* badges */
      '.ob-badge{display:inline-block;padding:3px 9px;border-radius:20px;font-size:11px;font-weight:700;white-space:nowrap}',
      '.ob-badge.ok{background:rgba(34,197,94,.15);color:#22c55e}',
      '.ob-badge.warn{background:rgba(245,158,11,.15);color:#f59e0b}',
      '.ob-badge.err{background:rgba(239,68,68,.15);color:#ef4444}',
      '.ob-badge.neutral{background:var(--bg3,#1c2433);color:var(--muted,#8a9bb8)}',
      '.ob-work-auth-wrap .ob-wa-badge-cell{text-align:center!important;vertical-align:middle}',
      /* centred data columns: heading and values share one centre line */
      '.ob-table th.ob-c,.ob-table td.ob-c{text-align:center!important;vertical-align:middle}',
      '.ob-table td.ob-c .ob-empty-val{margin:0 auto}',
      '.ob-table td.ob-c .ob-prog{justify-content:center}',
      '.ob-work-auth-wrap .ob-badge{display:inline-flex;align-items:center;justify-content:center;width:132px;height:24px;padding:0 6px;box-sizing:border-box;line-height:1}',
      /* pagination */
      '.ob-pg{display:flex;align-items:center;gap:10px;padding:12px 2px;font-size:12px;color:var(--muted,#8a9bb8)}',
      '.ob-pg .sp{flex:1}',
      /* drawer */
      '.ob-ov{position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:9998;display:flex;justify-content:flex-end}',
      '.ob-dw{width:min(760px,100%);background:var(--bg,#0d131c);border-left:1px solid var(--border,#2a3446);',
      'display:flex;flex-direction:column;height:100%;box-shadow:-8px 0 32px rgba(0,0,0,.4)}',
      '.ob-dw-h{padding:18px 22px;border-bottom:1px solid var(--border,#2a3446);display:flex;align-items:center;gap:12px}',
      '.ob-dw-h h3{margin:0;font-size:17px;font-weight:700;flex:1}',
      '.ob-x{background:none;border:none;color:var(--muted,#8a9bb8);font-size:24px;cursor:pointer;line-height:1;padding:0 4px}',
      '.ob-tabs{display:flex;gap:2px;padding:0 14px;border-bottom:1px solid var(--border,#2a3446);overflow-x:auto}',
      '.ob-tab{background:none;border:none;border-bottom:2px solid transparent;color:var(--muted,#8a9bb8);',
      'padding:11px 12px;font-size:13px;font-weight:600;cursor:pointer;white-space:nowrap;font-family:inherit}',
      '.ob-tab.on{color:var(--accent,#4f8ef7);border-bottom-color:var(--accent,#4f8ef7)}',
      '.ob-dw-b{padding:22px;overflow-y:auto;flex:1}',
      /* forms */
      '.ob-f{display:grid;grid-template-columns:1fr 1fr;gap:14px}',
      '.ob-f .full{grid-column:1/-1}',
      /* Hover belongs to the CONTROL, never to its caption: hovering
         "Work Authorization Type", "Status", "Expiry Date", "Asset Source"
         or "Asset Tag(s)" must do nothing — only the select / input / date
         box under it reacts (see the .ob-in/.ob-sel/.ob-ta rules above).
         A checkbox is the exception: its label IS the click target. */
      '.ob-chk{transition:color .16s ease}',
      '.ob-chk:hover{color:var(--accent,#4f8ef7)}',
      '.ob-lb{display:block;font-size:12px;color:var(--muted,#8a9bb8);margin-bottom:5px;font-weight:600}',
      '.ob-lb .req{color:#ef4444}',
      '.ob-row{display:flex;justify-content:space-between;align-items:center;gap:18px;',
      'padding:12px 12px;margin:0 -12px;border-bottom:1px solid var(--border2,#1d2634);border-radius:8px;',
      'transition:background .16s ease,box-shadow .16s ease}',
      '.ob-row:hover{background:color-mix(in srgb, var(--accent,#4f8ef7) 7%, transparent);',
      'box-shadow:inset 3px 0 0 var(--accent,#4f8ef7)}',
      '.ob-row:last-child{border-bottom:none}',
      '.ob-row .k{color:var(--muted,#8a9bb8);font-size:12px;flex:0 0 auto;min-width:160px}',
      '.ob-row:hover .k{color:var(--text,#e6edf7)}',
      '.ob-row .v{font-weight:600;text-align:right;word-break:break-word;flex:1 1 auto;min-width:0}',
      '.ob-row.status-left{gap:12px}',
      '.ob-row.status-left .k{flex:0 1 42%;min-width:0}',
      '.ob-row.status-left .v{flex:1 1 58%}',
      '@media (max-width:640px){.ob-row .k{min-width:110px}}',
      '.ob-act{display:flex;gap:10px;margin-top:20px;flex-wrap:wrap}',
      '.ob-chk{display:flex;align-items:center;gap:9px;padding:9px 0;font-size:13px;cursor:pointer}',
      '.ob-chk input{width:16px;height:16px;accent-color:var(--accent,#4f8ef7);cursor:pointer}',
      '.ob-err{color:#ef4444;font-size:12px;margin-top:10px;min-height:16px}',
      /* stage rail */
      '.ob-rail{display:flex;flex-wrap:wrap;gap:7px;margin-bottom:20px}',
      /* dropzone */
      '.ob-dz{border:2px dashed var(--border,#2a3446);border-radius:12px;padding:22px 20px;text-align:center;',
      'color:var(--muted,#8a9bb8);cursor:pointer;transition:.15s;margin-bottom:12px;background:var(--bg2,#141b26)}',
      '.ob-dz:hover,.ob-dz.over{border-color:var(--accent,#4f8ef7);background:var(--bg3,#1c2433)}',
      '.ob-dz .big{font-size:26px;margin-bottom:6px}',
      /* Monthly bars: never wider than their card; tighter on phones so six months fit */
      '.ob-panel{min-width:0}.ob-mbars{min-width:0;max-width:100%}',
      '@media (max-width:560px){.ob-mbars{gap:4px!important;padding:10px 0 0!important}.ob-mbars>div>div:last-child{font-size:9.5px!important}}',
      '.ob-bar{height:4px;border-radius:3px;background:var(--bg3,#1c2433);overflow:hidden;margin-top:10px}',
      '.ob-bar i{display:block;height:100%;background:var(--accent,#4f8ef7);width:0;transition:width .2s}',
      /* timeline */
      '.ob-tl{position:relative;padding-left:22px}',
      '.ob-tl:before{content:"";position:absolute;left:5px;top:5px;bottom:5px;width:2px;background:var(--border,#2a3446)}',
      '.ob-tl-i{position:relative;padding-bottom:18px}',
      '.ob-tl-i:before{content:"";position:absolute;left:-21px;top:4px;width:10px;height:10px;border-radius:50%;',
      'background:var(--accent,#4f8ef7);border:2px solid var(--bg,#0d131c)}',
      '.ob-tl-i .e{font-weight:700;font-size:13px}',
      '.ob-tl-i .m{color:var(--muted,#8a9bb8);font-size:12px;margin-top:3px}',
      /* alerts & notifications */
      '.ob-al{display:flex;align-items:flex-start;gap:12px;padding:12px 10px;border-bottom:1px solid var(--border2,#1d2634);font-size:13px;border-radius:8px;transition:background .15s}',
      '.ob-al:hover{background:var(--bg3,#1c2433)}',
      '.ob-al:last-child{border-bottom:none}',
      '.ob-al-ic{font-size:16px;line-height:1.2;flex-shrink:0;padding-top:1px}',
      '.ob-al-content{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px}',
      '.ob-al-who{font-weight:600;color:var(--text,#e6edf7);font-size:13px;word-break:break-word}',
      '.ob-al-msg{color:var(--muted,#8a9bb8);font-size:12px;line-height:1.4;word-break:break-word}',
      '.ob-al-when{margin-left:auto;color:var(--muted,#8a9bb8);font-size:11.5px;white-space:nowrap;flex-shrink:0;padding-top:2px}',
      /* uniform recent item list rows */
      '.ob-rec-item{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 8px;border-bottom:1px solid var(--border2,#1d2634);border-radius:7px;transition:background .15s}',
      '.ob-rec-item:hover{background:var(--bg3,#1c2433)}',
      '.ob-rec-item:last-child{border-bottom:none}',
      '.ob-rec-info{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}',
      '.ob-rec-title{font-weight:600;font-size:13px;color:var(--text,#e6edf7);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.ob-rec-sub{font-size:11.5px;color:var(--muted,#8a9bb8);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.ob-rec-meta{flex-shrink:0;margin-left:8px;text-align:right}',
      /* toast + menu */
      '.ob-toast{position:fixed;top:20px;left:50%;transform:translateX(-50%);z-index:99999;padding:12px 22px;',
      'border-radius:10px;font-size:14px;font-weight:600;color:#fff;box-shadow:0 4px 20px rgba(0,0,0,.25);transition:opacity .4s}',
      '.ob-toast.ok{background:#22c55e}.ob-toast.err{background:#ef4444}.ob-toast.warn{background:#f59e0b}',
      '.ob-menu{position:absolute;top:calc(100% + 5px);right:0;background:var(--bg2,#141b26);border:1px solid var(--border,#2a3446);',
      'border-radius:9px;overflow:hidden;z-index:60;min-width:170px;box-shadow:0 8px 24px rgba(0,0,0,.3)}',
      '.ob-menu button{display:block;width:100%;text-align:left;background:none;border:none;color:var(--text,#e6edf7);',
      'padding:10px 14px;font-size:13px;cursor:pointer;font-family:inherit}',
      '.ob-menu button:hover{background:var(--bg3,#1c2433)}',
      /* Edit Columns drawer (reuses .ob-ov / .ob-dw / .ob-dw-h / .ob-x) */
      '.ob-cd{width:min(400px,100%)}',
      '.ob-cd-sub{padding:15px 22px 6px;font-size:11px;font-weight:700;letter-spacing:.5px;color:var(--muted,#8a9bb8)}',
      '.ob-cd-list{flex:1;overflow-y:auto;padding:10px 16px 16px}',
      '.ob-cd-i{display:flex;align-items:center;gap:10px;background:var(--bg2,#141b26);border:1px solid var(--border,#2a3446);',
      'border-radius:9px;padding:10px 12px;margin-bottom:7px;cursor:grab}',
      '.ob-cd-i.drag{opacity:.4}',
      '.ob-cd-i.over{border-color:var(--accent,#4f8ef7)}',
      '.ob-cd-grip{color:var(--muted,#8a9bb8);font-size:14px;letter-spacing:-2px;cursor:grab;user-select:none}',
      '.ob-cd-i label{flex:1;display:flex;align-items:center;gap:9px;font-size:13px;color:var(--text,#e6edf7);cursor:pointer;margin:0}',
      '.ob-cd-i input{width:16px;height:16px;accent-color:var(--accent,#4f8ef7);cursor:pointer;flex-shrink:0}',
      '.ob-cd-f{display:flex;gap:10px;padding:16px 22px;border-top:1px solid var(--border,#2a3446)}',
      '.ob-cd-f .ob-btn{flex:1;text-align:center}',
      /* Progress column cell */
      '.ob-prog{display:flex;align-items:center;gap:8px;min-width:120px}',
      '.ob-prog-bar{flex:1;height:6px;border-radius:4px;background:var(--bg3,#1c2433);overflow:hidden}',
      '.ob-prog-bar i{display:block;height:100%;background:var(--accent,#4f8ef7)}',
      '.ob-prog span{font-size:11px;color:var(--muted,#8a9bb8);font-weight:600;min-width:30px;text-align:right}',
      /* Edit Filters drawer + active-filter button */
      '.ob-btn.active{border-color:var(--accent,#4f8ef7);color:var(--accent,#4f8ef7)}',
      '.ob-fbadge{display:inline-flex;align-items:center;justify-content:center;min-width:16px;height:16px;padding:0 4px;',
      'border-radius:9px;background:var(--accent,#4f8ef7);color:#fff;font-size:10px;font-weight:700;margin-left:4px}',
      '.ob-fd-body{flex:1;overflow-y:auto;padding:6px 22px 16px}',
      '.ob-fd-sec{font-size:11px;font-weight:700;letter-spacing:.5px;text-transform:uppercase;color:var(--muted,#8a9bb8);margin:16px 0 8px}',
      '.ob-fd-bu{background:var(--bg2,#141b26);border:1px solid var(--border,#2a3446);border-radius:9px;padding:6px 10px;max-height:190px;overflow-y:auto}',
      '.ob-fd-bu label{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--text,#e6edf7);padding:5px 2px;cursor:pointer}',
      '.ob-fd-bu input,.ob-fd-pd input{width:15px;height:15px;accent-color:var(--accent,#4f8ef7);cursor:pointer;flex-shrink:0}',
      '.ob-fd-empty{color:var(--muted,#8a9bb8);font-size:12px;padding:6px 2px}',
      '.ob-fd-pd{display:grid;gap:8px}',
      '.ob-fd-pd label{display:flex;align-items:center;gap:10px;background:var(--bg2,#141b26);border:1px solid var(--border,#2a3446);',
      'border-radius:8px;padding:9px 12px;font-size:13px;color:var(--text,#e6edf7);cursor:pointer}',
      '.ob-fd-pd label:hover{border-color:var(--accent,#4f8ef7)}',
      '.ob-fd-add{color:var(--accent,#4f8ef7);font-size:12.5px;font-weight:700;cursor:pointer;background:none;border:none;padding:12px 0 4px}',
      '.ob-fd-cf{display:flex;gap:6px;margin-bottom:6px}',
      '.ob-fd-cf select,.ob-fd-cf input{flex:1;min-width:0;background:var(--bg2,#141b26);border:1px solid var(--border,#2a3446);',
      'border-radius:7px;color:var(--text,#e6edf7);font:inherit;font-size:12px;padding:7px 8px}',
      '.ob-fd-cfx{flex:0 0 auto;width:30px;background:var(--bg2,#141b26);border:1px solid var(--border,#2a3446);border-radius:7px;color:#ef4444;cursor:pointer}',
      /* responsive tablet styles */
      '@media (max-width: 1100px) and (min-width: 641px){',
      '  .ob-cards{grid-template-columns:repeat(4,1fr)!important;gap:10px!important}',
      '}',
      /* responsive mobile styles */
      '@media (max-width: 640px){',
      '  #' + ID.root + '{padding:14px 12px 140px!important;width:100%!important;max-width:100vw!important;box-sizing:border-box!important}',
      '  .ob-cards{grid-template-columns:repeat(2,1fr)!important;gap:8px!important;width:100%!important}',
      '  .ob-card{padding:12px 10px!important}',
      '  .ob-card .n{font-size:22px!important}',
      '  .ob-grid2{grid-template-columns:1fr!important;gap:12px!important;width:100%!important}',
      '  .ob-panel{padding:14px 12px!important;width:100%!important}',
      '  .ob-al{padding:10px 6px!important;gap:8px!important}',
      '  .ob-al-who{font-size:12.5px!important}',
      '  .ob-al-msg{font-size:11.5px!important}',
      '  .ob-rec-item{padding:9px 6px!important;gap:8px!important}',
      '  .ob-rec-title{font-size:12.5px!important}',
      '  .ob-rec-meta{max-width:45%!important}',
      '}',
      '@page{size:landscape;margin:8mm}',
      '@media print{',
      '  body,html{background:#fff!important;color:#000!important;font-size:11px!important}',
      '  .sidebar,.topbar,#ob-search,#ob-fstatus,#ob-fauth,#ob-filters,#ob-columns,#ob-export,#ob-new,.ob-pg,.ob-actions,.ob-menu,#hrms-ob-toast,.ob-ov,#hrms-ob-modal,#ob-doc-modal{display:none!important}',
      '  #' + ID.root + '{overflow:visible!important;padding:0!important;margin:0!important;width:100%!important;max-width:100%!important;color:#000!important}',
      '  .ob-h{display:block!important;margin-bottom:8px!important}',
      '  .ob-h h2{color:#0f172a!important;font-size:18px!important;font-weight:800!important;margin:0 0 4px!important}',
      '  .ob-sub{display:block!important;color:#475569!important;font-size:11px!important;margin-bottom:12px!important}',
      '  .ob-wrap{border:1px solid #cbd5e1!important;background:#fff!important;overflow:visible!important;width:100%!important;box-shadow:none!important;border-radius:4px!important}',
      '  .ob-panel,.ob-card{border-color:#cbd5e1!important;background:#fff!important;color:#000!important}',
      '  .ob-table{width:100%!important;border-collapse:collapse!important;font-size:10px!important}',
      '  .ob-table th{background:#f1f5f9!important;color:#1e293b!important;padding:6px 8px!important;font-size:9.5px!important;font-weight:700!important;border:1px solid #cbd5e1!important;white-space:normal!important;word-break:break-word!important}',
      '  .ob-table td{color:#0f172a!important;padding:5px 8px!important;font-size:10px!important;border:1px solid #e2e8f0!important;white-space:normal!important;word-break:break-word!important}',
      '  .ob-badge{border:1px solid #94a3b8!important;padding:1px 5px!important;font-size:9.5px!important}',
      '}',
    ].join('\n');
    document.head.appendChild(st);
  }

  /* ── charts: hand-rolled SVG (no chart library is reachable without a bundler) */
  var PALETTE = ['#22c55e', '#f59e0b', '#3b82f6', '#ef4444', '#a855f7', '#06b6d4', '#8a9bb8'];

  function sliceColor(label, i) {
    var l = String(label || '').toLowerCase();
    if (l.indexOf('approved') !== -1 || l.indexOf('completed') !== -1 || l.indexOf('onboarded') !== -1 || l.indexOf('active') !== -1) return '#22c55e';
    if (l.indexOf('in progress') !== -1 || l.indexOf('verification') !== -1 || l.indexOf('review') !== -1 || l.indexOf('extension') !== -1) return '#f59e0b';
    if (l.indexOf('pending') !== -1 || l.indexOf('missing') !== -1 || l.indexOf('expir') !== -1 || l.indexOf('rejected') !== -1) return '#ef4444';
    if (l.indexOf('citizen') !== -1 || l.indexOf('us') !== -1) return '#22c55e';
    if (l.indexOf('gc') !== -1 || l.indexOf('green card') !== -1) return '#10b981';
    if (l.indexOf('h-1b') !== -1 || l.indexOf('h1b') !== -1) return '#3b82f6';
    if (l.indexOf('f-1') !== -1 || l.indexOf('f1') !== -1 || l.indexOf('opt') !== -1) return '#a855f7';
    if (l.indexOf('h-4') !== -1 || l.indexOf('h4') !== -1) return '#06b6d4';
    return PALETTE[i % PALETTE.length];
  }

  var MONTH_NAMES = {
    '01': 'January', '02': 'February', '03': 'March', '04': 'April',
    '05': 'May', '06': 'June', '07': 'July', '08': 'August',
    '09': 'September', '10': 'October', '11': 'November', '12': 'December',
    '1': 'January', '2': 'February', '3': 'March', '4': 'April',
    '5': 'May', '6': 'June', '7': 'July', '8': 'August',
    '9': 'September'
  };
  function fmtMonth(mStr) {
    if (!mStr) return '';
    var part = mStr.indexOf('-') !== -1 ? mStr.split('-')[1] : mStr;
    return MONTH_NAMES[part] || MONTH_NAMES[mStr] || mStr;
  }

  function donut(data) {
    var total = data.reduce(function (a, d) { return a + d.count; }, 0);
    if (!total) return '<div class="ob-empty" style="padding:26px">No data yet</div>';
    var R = 52, r = 32, cx = 60, cy = 60, a0 = -Math.PI / 2, segs = '';
    data.forEach(function (d, i) {
      var frac = d.count / total, a1 = a0 + frac * Math.PI * 2;
      var col = sliceColor(d.label, i);
      if (frac >= 0.9999) {
        segs += '<circle cx="' + cx + '" cy="' + cy + '" r="' + ((R + r) / 2) + '" fill="none" stroke="' +
                col + '" stroke-width="' + (R - r) + '"/>';
        return;
      }
      var big = frac > 0.5 ? 1 : 0;
      var x0 = cx + R * Math.cos(a0), y0 = cy + R * Math.sin(a0);
      var x1 = cx + R * Math.cos(a1), y1 = cy + R * Math.sin(a1);
      var xi1 = cx + r * Math.cos(a1), yi1 = cy + r * Math.sin(a1);
      var xi0 = cx + r * Math.cos(a0), yi0 = cy + r * Math.sin(a0);
      segs += '<path d="M' + x0 + ' ' + y0 + ' A' + R + ' ' + R + ' 0 ' + big + ' 1 ' + x1 + ' ' + y1 +
              ' L' + xi1 + ' ' + yi1 + ' A' + r + ' ' + r + ' 0 ' + big + ' 0 ' + xi0 + ' ' + yi0 + ' Z" fill="' +
              col + '"/>';
      a0 = a1;
    });
    var legend = data.map(function (d, i) {
      var col = sliceColor(d.label, i);
      return '<div><span class="ob-dot" style="background:' + col + '"></span>' +
             esc(d.label) + '<span class="v">' + d.count + '</span></div>';
    }).join('');
    return '<div class="ob-chart"><svg width="120" height="120" viewBox="0 0 120 120">' + segs +
           '<text x="60" y="58" text-anchor="middle" font-size="19" font-weight="700" fill="currentColor">' + total + '</text>' +
           '<text x="60" y="74" text-anchor="middle" font-size="9" fill="#8a9bb8">total</text></svg>' +
           '<div class="ob-legend" style="flex:1">' + legend + '</div></div>';
  }

  function bars(data) {
    if (!data || !data.length) return '<div class="ob-empty" style="padding:26px">No monthly data yet</div>';
    var max = Math.max.apply(null, data.map(function (d) { return d.count; }).concat([1]));
    return '<div class="ob-mbars" style="display:flex;align-items:flex-end;gap:14px;height:160px;padding:10px 10px 0;width:100%;box-sizing:border-box">' + data.map(function (d) {
      var h = Math.round((d.count / max) * 110);
      var monthName = fmtMonth(d.month);
      return '<div style="flex:1;display:flex;flex-direction:column;align-items:center;gap:6px;min-width:0">' +
             '<div style="font-size:12px;font-weight:700;color:var(--text,#e6edf7)">' + d.count + '</div>' +
             '<div style="width:100%;max-width:48px;height:' + Math.max(h, 4) + 'px;background:var(--accent,#4f8ef7);border-radius:6px 6px 0 0;transition:height 0.3s ease"></div>' +
             '<div style="font-size:11px;font-weight:500;color:var(--muted,#8a9bb8);text-align:center;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;width:100%" title="' + esc(monthName) + '">' + esc(monthName) + '</div></div>';
    }).join('') + '</div>';
  }

  /* ── data ─────────────────────────────────────────────────────────────────
     Load the FULL candidate roster into memory, then search / filter / sort /
     paginate entirely client-side — the same model as the Job Board grid. This
     is what lets the Edit Filters drawer (Business Unit, pre-defined, custom
     "contains") and sorting work across every record rather than one page.

     The server caps pageSize at 200, so page through until the whole roster is
     collected (bounded by a safety cap so a huge table can't spin forever). */
  var LOAD_PS = 200, LOAD_MAX_PAGES = Infinity;   // no ceiling: every candidate is loaded, however many pages that takes
  function loadCandidates(quiet) {
    if (!quiet) {
      ldSet(true);
      state.loaded = false;
      render();
    }
    function finish(items) {
      if (quiet && JSON.stringify(items) === JSON.stringify(state.rows)) return;
      state.rows = items;
      state.total = items.length;   // full loaded count (viewGrid shows the filtered count)
      state.loaded = true;
      ldSet(false);
      render();
    }
    api('/onboarding/candidates?page=1&pageSize=' + LOAD_PS).then(function (d) {
      var items = (d && d.items) || [];
      var total = (d && d.total) || items.length;
      var pages = Math.min(Math.ceil(total / LOAD_PS), LOAD_MAX_PAGES);
      if (pages <= 1) { finish(items); return; }
      var reqs = [];
      for (var p = 2; p <= pages; p++) reqs.push(api('/onboarding/candidates?page=' + p + '&pageSize=' + LOAD_PS));
      Promise.all(reqs).then(function (rest) {
        rest.forEach(function (r) { items = items.concat((r && r.items) || []); });
        finish(items);
      }).catch(function () { finish(items); });   // a partial roster beats none
    }).catch(function (e) {
      if (quiet) return;   // a background refresh that fails just tries again later
      state.rows = []; state.loaded = true; ldSet(false); render();
      toast(e.message, 'error');
    });
  }

  function loadDashboard(quiet) {
    if (!quiet) {
      state.loading = true;
      render();
    }
    Promise.all([api('/onboarding/dashboard'), api('/onboarding/alerts')])
      .then(function (r) {
        if (quiet && JSON.stringify(r) === JSON.stringify([state.dash, state.alerts || []])) return;
        state.dash = r[0]; state.alerts = r[1] || []; state.loading = false; render();
      })
      .catch(function (e) { if (quiet) return; state.loading = false; render(); toast(e.message, 'error'); });
  }

  /* ── sorting (client-side, across the whole loaded roster) ────────────── */
  function sortVal(row, k) { return k === 'progress' ? progressPct(row) : row[k]; }
  function sorted(rows) {
    var k = state.sortKey, dir = state.sortDir;
    return rows.slice().sort(function (a, b) {
      var x = sortVal(a, k), y = sortVal(b, k);
      if (typeof x === 'number' && typeof y === 'number') return (x - y) * dir;
      if (x == null) x = ''; if (y == null) y = '';
      return String(x).localeCompare(String(y), undefined, { numeric: true }) * dir;
    });
  }

  /* ── filtering (client-side) ──────────────────────────────────────────────
     Combines the inline Search + Status + Work Auth controls with the Edit
     Filters drawer (Business Unit, pre-defined, custom "contains"). */
  function cellRaw(row, key) {
    if (key === 'progress') return progressPct(row) + '%';
    var v = row[key];
    return v == null ? '' : String(v);
  }
  function distinctVals(key) {
    var seen = {}, out = [];
    state.rows.forEach(function (r) {
      var v = String(r[key] == null ? '' : r[key]);
      if (!(v in seen)) { seen[v] = 1; out.push(v); }
    });
    return out.sort();
  }
  // Pre-defined quick filters offered in the Edit Filters drawer.
  var CAND_PREDEF = [
    ['all', 'All Candidates'], ['inprogress', 'In Progress'],
    ['completed', 'Onboarding Completed'], ['rejected', 'Rejected'],
    ['expiringAuth', 'Work Auth Expiring (≤60d)'], ['expiredAuth', 'Work Auth Expired'],
    ['noAuth', 'No Work Authorization'],
  ];
  function matchPredef(r) {
    var p = state.predef;
    if (!p || !p.length || (p.length === 1 && p[0] === 'all') || (Array.isArray(p) && p.indexOf('all') !== -1 && p.length === 1)) {
      return true;
    }
    var selected = Array.isArray(p) ? p.filter(function (x) { return x !== 'all'; }) : [p];
    if (!selected.length) return true;

    var s = String(r.status || '').toLowerCase();
    var d = daysTo(r.authExpiryDate);

    // Group selected filters into status vs auth categories
    var statusFilters = selected.filter(function (k) { return ['inprogress', 'completed', 'rejected'].indexOf(k) !== -1; });
    var authFilters = selected.filter(function (k) { return ['expiringAuth', 'expiredAuth', 'noAuth'].indexOf(k) !== -1; });

    var statusMatch = true;
    if (statusFilters.length > 0) {
      statusMatch = statusFilters.some(function (k) {
        if (k === 'inprogress') return s.indexOf('completed') === -1 && s.indexOf('activated') === -1 && s !== 'rejected' && s !== 'onboarded' && s !== 'approved' && progressPct(r) < 100;
        if (k === 'completed') return s.indexOf('completed') !== -1 || s.indexOf('activated') !== -1 || s === 'onboarded' || s === 'approved' || s.indexOf('onboard') !== -1 || progressPct(r) === 100;
        if (k === 'rejected') return s === 'rejected';
        return false;
      });
    }

    var authMatch = true;
    if (authFilters.length > 0) {
      authMatch = authFilters.some(function (k) {
        if (k === 'expiringAuth') return d != null && d >= 0 && d <= 60;
        if (k === 'expiredAuth') return d != null && d < 0;
        if (k === 'noAuth') return !r.authType;
        return false;
      });
    }

    return statusMatch && authMatch;
  }
  function filteredRows() {
    var q = (state.search || '').toLowerCase();
    return state.rows.filter(function (r) {
      if (q) {
        var hay = ((r.name || '') + ' ' + (r.email || '') + ' ' + (r.jobTitle || '') + ' ' +
                   (r.candidateCode || '') + ' ' + (r.phone || '')).toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      if (state.filters.status && r.status !== state.filters.status) return false;
      if (state.filters.authType && r.authType !== state.filters.authType) return false;
      if (state.buFilter && state.buFilter.indexOf(String(r.department || '')) === -1) return false;
      if (!matchPredef(r)) return false;
      for (var i = 0; i < state.customFilters.length; i++) {
        var cf = state.customFilters[i];
        if (cf.val && cellRaw(r, cf.key).toLowerCase().indexOf(cf.val.toLowerCase()) === -1) return false;
      }
      return true;
    });
  }
  function activeFilterCount() {
    var n = 0;
    if (state.buFilter) n++;
    if (state.predef && state.predef.length && (state.predef.indexOf('all') === -1 || state.predef.length > 1)) {
      n += (Array.isArray(state.predef) ? state.predef : [state.predef]).filter(function (x) { return x !== 'all'; }).length;
    }
    n += state.customFilters.filter(function (c) { return c.val; }).length;
    return n;
  }

  /* ── page: dashboard ──────────────────────────────────────────────────── */
  var CARDS = [
    ['totalCandidates', 'Total Candidates'],
    ['pendingVerification', 'Pending Verification'],
    ['pendingApproval', 'Pending Approval'],
    ['completedOnboarding', 'Completed Onboarding'],
    ['missingDocuments', 'Missing Documents'],
    ['expiringWorkAuth', 'Expiring Work Auth'],
    ['itAssetsPending', 'IT Assets Pending'],
    ['payrollPending', 'Payroll Pending'],
  ];

  /* Where each dashboard card leads. Candidates cards set that page's existing status
     filter; the others open a stage page with a quick filter (CARD_FILTERS) that selects
     exactly the people the card counts (same rules as the dashboard query on the server).
     `perm`: the page is restricted, so a user without it sees the number but no link. */
  var CARD_LINKS = {
    totalCandidates:     { page: '/candidates', status: '' },
    pendingApproval:     { page: '/candidates', status: 'Pending Approval' },
    completedOnboarding: { page: '/candidates', status: 'Onboarded' },
    pendingVerification: { page: '/verification', filter: 'pendingVerification' },
    missingDocuments:    { page: '/documents', filter: 'missingDocuments' },
    expiringWorkAuth:    { page: '/work-auth', filter: 'expiringWorkAuth' },
    itAssetsPending:     { page: '/assets', filter: 'itAssetsPending' },
    payrollPending:      { page: '/payroll', filter: 'payrollPending', perm: 'onboarding.payroll' },
  };
  var EXPIRY_SOON_DAYS = 60;   // = EXPIRY_WARNING_DAYS in api/onboarding_views.py
  function stagePending(r) { return r.stageStatus === 'Pending' || r.stageStatus === 'In Progress'; }
  var CARD_FILTERS = {
    pendingVerification: { page: '/verification', label: 'Pending verification',
      test: function (r) { return r.candidateStatus === 'Pending Verification'; } },
    missingDocuments:    { page: '/documents', label: 'Missing documents',
      test: function (r) { return !!(r.missing && r.missing.length); } },
    expiringWorkAuth:    { page: '/work-auth', label: 'Expiring soon',
      test: function (r) { return r.daysToExpiry != null && r.daysToExpiry >= 0 && r.daysToExpiry <= EXPIRY_SOON_DAYS; } },
    itAssetsPending:     { page: '/assets', label: 'Pending', unique: true, test: stagePending },
    payrollPending:      { page: '/payroll', label: 'Pending', unique: true, test: stagePending },
  };
  function cardFilterFor(page) {
    return Object.keys(CARD_FILTERS).filter(function (k) { return CARD_FILTERS[k].page === page; });
  }
  function activeCardFilter() {
    var f = state.cardFilter && CARD_FILTERS[state.cardFilter];
    return f && f.page === lp() ? f : null;
  }
  /* Clicking a card keeps you on the dashboard and shows that card's list right under the
     cards (the My Team / IT Assets pattern); clicking it again closes the list. The list is
     the same table as the full page, driven by the same state (see lp()). */
  function openCard(key) {
    var l = CARD_LINKS[key];
    if (!l) return;
    if (l.perm && !can(l.perm)) { toast('This page is restricted to Payroll Admins.', 'warn'); return; }
    if (state.dashCard === key) { closeEmbed(); return; }
    showEmbed(key, false);
    setTimeout(function () {
      var el = document.getElementById('ob-embed');
      if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }, 60);
  }
  function resetListState() {
    state.pg = 1; state.search = ''; state.sortKey = null; state.sortDir = 1;
    state.stageErr = ''; state.cardFilter = null;
    state.filters.status = ''; state.filters.authType = '';
  }
  function closeEmbed() {
    state.dashCard = ''; state.embed = '';
    resetListState();
    render();
  }
  /* keep = true when restoring after a refresh: the search / page / status were already
     read back from the URL, so leave them alone. */
  function showEmbed(key, keep) {
    var l = CARD_LINKS[key];
    if (!l) return;
    state.dashCard = key;
    state.embed = l.page;
    if (!keep) {
      resetListState();
      if (l.page === '/candidates') { state.sortKey = 'createdAt'; state.sortDir = -1; state.filters.status = l.status || ''; }
    }
    state.cardFilter = l.filter || null;
    if (STAGE_PAGES[l.page]) { state.list = []; loadStage(); }
    else if (state.loaded) { render(); loadCandidates(true); }
    else loadCandidates();
  }
  /* The old behaviour, kept as the "Open full page" link above the embedded list. */
  function openCardPage(key) {
    var l = CARD_LINKS[key];
    if (!l) return;
    state.pendingCard = { page: l.page, status: l.status || '', filter: l.filter || null };
    navigate(l.page);
  }
  function embedHtml() {
    if (!state.dashCard || !state.embed) return '';
    var c = CARDS.filter(function (k) { return k[0] === state.dashCard; })[0];
    var n = state.dash && state.dash.cards ? (state.dash.cards[state.dashCard] || 0) : 0;
    var inner = STAGE_PAGES[state.embed] ? viewStage() : viewGrid();
    return '<div class="ob-embed" id="ob-embed">' +
      '<div class="ob-embed-h"><h3>' + esc(c ? c[1] : '') + ' <span class="ob-embed-n">' + n + '</span></h3>' +
        '<div class="ob-embed-a"><button class="ob-btn" id="ob-embed-full">Open full page \u2197</button>' +
        '<button class="ob-btn" id="ob-embed-close" aria-label="Close list" title="Close">\u2715</button></div></div>' +
      inner + '</div>';
  }

  // base64 -> a blob: URL. A 10 MB file as a data: URL is a ~13 MB string held in the
  // page and some browsers will not show a PDF from one; a blob URL is the file itself.
  function b64ToBlobUrl(b64, mime) {
    try {
      var bin = atob(b64), n = bin.length, bytes = new Uint8Array(n);
      for (var i = 0; i < n; i++) bytes[i] = bin.charCodeAt(i);
      return URL.createObjectURL(new Blob([bytes], { type: mime }));
    } catch (_) {
      return 'data:' + mime + ';base64,' + b64;
    }
  }

  /* The document viewer. Always inside the app, never a new browser tab (a tab
     opened with an empty address is a blank page outside the site):
     PDFs, images and Word files are shown in place; anything else offers Download.
     The Download button stays at the top right of the viewer for every type.
     d = { fileData (base64), fileMime, fileName, docType?, version?, uploadedAt?, _cid?, _did? } */
  function showDocModal(d) {
    if (!d || !d.fileData) { toast('Document data not available', 'warn'); return; }
    var prev = document.getElementById('hrms-ob-doc-modal');
    if (prev) prev.remove();
    var modal = document.createElement('div');
    modal.id = 'hrms-ob-doc-modal';
    modal.className = 'ob-ov';
    modal.style.zIndex = '99999';
    var mime = d.fileMime || 'application/octet-stream';
    var src = b64ToBlobUrl(d.fileData, mime);
    var isPdf = mime === 'application/pdf' || (d.fileName || '').toLowerCase().endsWith('.pdf');
    var isImg = mime.indexOf('image/') === 0 || /\.(png|jpg|jpeg|gif|webp|svg)$/i.test(d.fileName || '');

    var isWord = WORD_MIMES.indexOf(mime) !== -1 || /\.docx?$/i.test(d.fileName || '');
    var wordHost = isWord && d._cid && d._did;
    var bodyContent = '';
    if (wordHost) {
      bodyContent = '<div id="ob-doc-word" style="min-height:40vh;display:flex;align-items:center;justify-content:center;color:var(--muted,#8a9bb8);font-size:13px">Opening document…</div>';
    } else if (isPdf) {
      bodyContent = '<iframe src="' + src + '" style="border:0;width:100%;height:78vh;border-radius:6px;background:#fff"></iframe>';
    } else if (isImg) {
      bodyContent = '<div style="text-align:center;max-height:78vh;overflow:auto;padding:12px;background:rgba(0,0,0,0.15);border-radius:8px;display:flex;align-items:center;justify-content:center">' +
                    '<img src="' + src + '" style="max-width:100%;max-height:74vh;object-fit:contain;border-radius:6px;box-shadow:0 4px 20px rgba(0,0,0,0.3)" alt="' + esc(d.fileName || 'Screenshot') + '">' +
                    '</div>';
    } else {
      bodyContent = '<div style="padding:48px 20px;text-align:center">' +
                    '<div style="font-size:36px;margin-bottom:12px">📄</div>' +
                    '<p style="font-size:14px;font-weight:600;margin-bottom:6px;color:var(--text,#ffffff)">' + esc(d.fileName || 'Document') + '</p>' +
                    '<p style="font-size:12.5px;margin:0 0 16px;color:var(--muted,#8a9bb8)">This file type cannot be shown in the browser. Download it to open it.</p>' +
                    '<a href="' + src + '" download="' + esc(d.fileName || 'document') + '" class="ob-btn primary" style="text-decoration:none">Download File</a></div>';
    }

    modal.innerHTML =
      '<div style="position:fixed;inset:0;background:rgba(0,0,0,0.7);display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box">' +
        '<div style="background:var(--bg2,#141b26);border:1px solid var(--border,#2a3446);border-radius:14px;width:min(920px,96vw);max-height:92vh;display:flex;flex-direction:column;box-shadow:0 16px 48px rgba(0,0,0,0.55);overflow:hidden">' +
          '<div style="display:flex;align-items:center;justify-content:space-between;padding:14px 18px;border-bottom:1px solid var(--border,#2a3446);gap:12px">' +
            '<div style="flex:1;min-width:0">' +
              '<h3 style="margin:0;font-size:15px;font-weight:700;color:var(--text,#ffffff);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(d.fileName || d.docType || 'Document Preview') + '</h3>' +
              '<span style="font-size:11.5px;color:var(--muted,#8a9bb8)">Version ' + (d.version || 1) + (d.uploadedAt ? ' • ' + fmtDateTime(d.uploadedAt) : '') + '</span>' +
            '</div>' +
            '<div style="display:flex;align-items:center;gap:8px;flex-shrink:0">' +
              '<a href="' + src + '" download="' + esc(d.fileName || 'download') + '" class="ob-btn" style="text-decoration:none;padding:5px 11px;font-size:12px">Download</a>' +
              '<button class="ob-x" id="ob-doc-modal-close" style="font-size:22px;line-height:1;cursor:pointer;padding:0 4px" title="Close">×</button>' +
            '</div>' +
          '</div>' +
          '<div style="padding:14px;overflow-y:auto;flex:1">' + bodyContent + '</div>' +
        '</div>' +
      '</div>';

    document.body.appendChild(modal);
    function closeModal() {
      modal.remove();
      if (src.indexOf('blob:') === 0) { try { URL.revokeObjectURL(src); } catch (_) {} }
      document.removeEventListener('keydown', onKey);
    }
    function onKey(e) { if (e.key === 'Escape') closeModal(); }
    document.addEventListener('keydown', onKey);
    modal.addEventListener('click', function (e) {
      if (e.target === modal || e.target.id === 'ob-doc-modal-close' || e.target === modal.firstChild) closeModal();
    });
    var closeBtn = modal.querySelector('#ob-doc-modal-close');
    if (closeBtn) closeBtn.addEventListener('click', closeModal);

    // Word files: the server turns the file into safe HTML, shown in a sandboxed frame (no scripts).
    if (wordHost) {
      api('/onboarding/candidates/' + d._cid + '/documents/' + d._did + '/preview').then(function (r) {
        var host = modal.querySelector('#ob-doc-word');
        if (!host) return;                                  // viewer was closed meanwhile
        host.style.cssText = 'padding:0';
        host.innerHTML = '<iframe sandbox title="' + esc(d.fileName || 'Document') + '" style="border:0;width:100%;height:78vh;border-radius:6px;background:#e6e9ef"></iframe>';
        host.firstChild.srcdoc = r.html;
      }).catch(function (e) {
        var host = modal.querySelector('#ob-doc-word');
        if (!host) return;
        host.style.cssText = 'padding:40px 20px;text-align:center;display:block';
        host.innerHTML = '<div style="font-size:36px;margin-bottom:12px">📄</div>' +
          '<p style="font-size:14px;font-weight:600;margin-bottom:6px;color:var(--text,#ffffff)">' + esc(d.fileName || 'Document') + '</p>' +
          '<p style="font-size:12.5px;margin:0;color:var(--muted,#8a9bb8)">' + esc((e && e.message) || 'This file could not be previewed.') + ' Use Download (top right) to open it.</p>';
      });
    }
  }

  /* A dialog in the middle of the page (never the browser's alert box, which sits
     at the top of the window, outside the site). Returns the root element. */
  function showInfoModal(title, subtitle, bodyHtml, wide) {
    var prev = document.getElementById('hrms-ob-info-modal');
    if (prev) prev.remove();
    var modal = document.createElement('div');
    modal.id = 'hrms-ob-info-modal';
    modal.className = 'ob-ov';
    modal.style.zIndex = '99990';
    modal.innerHTML =
      '<div data-bd style="position:fixed;inset:0;background:rgba(0,0,0,0.65);display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box">' +
        '<div role="dialog" aria-modal="true" style="background:var(--bg2,#141b26);border:1px solid var(--border,#2a3446);border-radius:14px;width:min(' + (wide ? 880 : 640) + 'px,96vw);max-height:86vh;display:flex;flex-direction:column;box-shadow:0 16px 48px rgba(0,0,0,0.55);overflow:hidden">' +
          '<div style="display:flex;align-items:center;justify-content:space-between;padding:14px 18px;border-bottom:1px solid var(--border,#2a3446);gap:12px">' +
            '<div style="flex:1;min-width:0">' +
              '<h3 style="margin:0;font-size:15px;font-weight:700;color:var(--text,#ffffff)">' + esc(title) + '</h3>' +
              (subtitle ? '<span style="font-size:11.5px;color:var(--muted,#8a9bb8)">' + esc(subtitle) + '</span>' : '') +
            '</div>' +
            '<button class="ob-x" data-close style="font-size:22px;line-height:1;cursor:pointer;padding:0 4px" title="Close">×</button>' +
          '</div>' +
          '<div style="padding:14px 18px;overflow:auto;flex:1">' + bodyHtml + '</div>' +
          '<div style="display:flex;justify-content:flex-end;padding:12px 18px;border-top:1px solid var(--border,#2a3446)">' +
            '<button class="ob-btn primary" data-close style="padding:6px 18px">Close</button>' +
          '</div>' +
        '</div>' +
      '</div>';
    document.body.appendChild(modal);
    function close() { modal.remove(); document.removeEventListener('keydown', onKey); }
    function onKey(e) {
      // the document viewer opens on top of this one: Esc closes the top-most first
      if (e.key === 'Escape' && !document.getElementById('hrms-ob-doc-modal')) close();
    }
    document.addEventListener('keydown', onKey);
    modal.addEventListener('click', function (e) {
      if (e.target.hasAttribute('data-close') || e.target.hasAttribute('data-bd')) close();
    });
    return modal;
  }

  /* A yes/no question in the middle of the page, in place of the browser's confirm box
     (which opens at the top of the window, outside the site).
     opts: { title, yes (button text), danger (red button) }. onYes runs only on a yes. */
  function askConfirm(message, opts, onYes) {
    opts = opts || {};
    var prev = document.getElementById('hrms-ob-confirm');
    if (prev) prev.remove();
    var box = document.createElement('div');
    box.id = 'hrms-ob-confirm';
    box.className = 'ob-ov';
    box.style.zIndex = '100001';
    box.innerHTML =
      '<div data-bd style="position:fixed;inset:0;background:rgba(0,0,0,0.65);display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box">' +
        '<div role="alertdialog" aria-modal="true" style="background:var(--bg2,#141b26);border:1px solid var(--border,#2a3446);border-radius:14px;width:min(440px,94vw);box-shadow:0 16px 48px rgba(0,0,0,0.55);overflow:hidden">' +
          '<div style="padding:18px 20px 6px">' +
            '<h3 style="margin:0 0 8px;font-size:16px;font-weight:700;color:var(--text,#ffffff)">' + esc(opts.title || 'Please confirm') + '</h3>' +
            '<p style="margin:0;font-size:13.5px;line-height:1.55;color:var(--text2,#c3cde0)">' + esc(message) + '</p>' +
          '</div>' +
          '<div style="display:flex;justify-content:flex-end;gap:10px;padding:16px 20px 18px">' +
            '<button class="ob-btn" data-no style="padding:7px 18px">Cancel</button>' +
            '<button class="ob-btn ' + (opts.danger ? '' : 'primary') + '" data-yes style="padding:7px 18px;' +
              (opts.danger ? 'background:var(--danger,#f75f4f);border-color:var(--danger,#f75f4f);color:#fff;font-weight:700' : '') + '">' + esc(opts.yes || 'OK') + '</button>' +
          '</div>' +
        '</div>' +
      '</div>';
    document.body.appendChild(box);
    function close() { box.remove(); document.removeEventListener('keydown', onKey, true); }
    function onKey(e) {
      if (e.key === 'Escape') { e.stopPropagation(); close(); }
    }
    document.addEventListener('keydown', onKey, true);       // capture: Esc answers this question first
    box.addEventListener('click', function (e) {
      if (e.target.hasAttribute('data-yes')) { close(); onYes(); }
      else if (e.target.hasAttribute('data-no') || e.target.hasAttribute('data-bd')) close();
    });
    var yes = box.querySelector('[data-yes]');
    if (yes) yes.focus();
  }

  // Version history of one document: every upload, newest first, each one viewable.
  function showDocHistory(cid, docType, versions) {
    var rows = (versions || []).map(function (v) {
      return '<tr>' +
        '<td style="padding:8px 10px;font-weight:700">v' + esc(v.version) + '</td>' +
        '<td style="padding:8px 10px;word-break:break-word">' + esc(v.fileName || '—') + '</td>' +
        '<td style="padding:8px 10px">' + (v.isActive
          ? '<span style="color:var(--success,#22d3a5);font-weight:700">Current</span>'
          : '<span style="color:var(--muted,#8a9bb8)">Superseded</span>') + '</td>' +
        '<td style="padding:8px 10px;white-space:nowrap">' + esc(fmtDateTime(v.uploadedAt)) + '</td>' +
        '<td style="padding:8px 10px;word-break:break-all">' + esc(v.uploadedBy || '—') + '</td>' +
        '<td style="padding:8px 10px;text-align:right"><button class="ob-btn" style="padding:3px 9px" data-hv="' + esc(v.id) + '">View</button></td>' +
      '</tr>';
    }).join('');
    var th = 'padding:7px 10px;text-align:left;font-size:11px;letter-spacing:.4px;text-transform:uppercase;color:var(--muted,#8a9bb8);border-bottom:1px solid var(--border,#2a3446)';
    var body = rows
      ? '<table style="width:100%;border-collapse:collapse;font-size:13px;color:var(--text,#fff)"><thead><tr>' +
          '<th style="' + th + '">Version</th><th style="' + th + '">File</th><th style="' + th + '">Status</th>' +
          '<th style="' + th + '">Uploaded</th><th style="' + th + '">By</th><th style="' + th + '"></th></tr></thead><tbody>' + rows + '</tbody></table>'
      : '<p style="margin:8px 0;color:var(--muted,#8a9bb8)">No versions.</p>';
    var modal = showInfoModal('Document history', (versions && versions.length ? versions.length + ' version' + (versions.length > 1 ? 's' : '') : '') , body, true);
    modal.querySelectorAll('[data-hv]').forEach(function (b) {
      b.addEventListener('click', function () { previewCandidateDoc(cid, b.getAttribute('data-hv')); });
    });
  }

  function previewCandidateDoc(cid, did) {
    if (!cid || !did) return;
    toast('Loading preview…', 'ok');
    api('/onboarding/candidates/' + cid + '/documents/' + did)
      .then(function (d) { d._cid = cid; d._did = did; showDocModal(d); })
      .catch(function (e) { toast(e.message || 'Could not load document', 'error'); });
  }

  function renderRecentCandidates(list) {
    if (!list || !list.length) return '<div class="ob-empty" style="padding:22px">No candidates yet</div>';
    return list.map(function (c) {
      return '<div class="ob-rec-item" data-open-cid="' + c.id + '" style="cursor:pointer" title="View candidate">' +
             '<div class="ob-rec-info">' +
               '<div class="ob-rec-title">' + esc(c.name || c.email) + '</div>' +
               '<div class="ob-rec-sub">' + esc(c.candidateCode || c.jobTitle || 'Candidate') + '</div>' +
             '</div>' +
             '<div class="ob-rec-meta">' + badge(c.status, statusKind(c.status)) + '</div>' +
             '</div>';
    }).join('');
  }

  function renderRecentDocuments(list) {
    if (!list || !list.length) return '<div class="ob-empty" style="padding:22px">No documents yet</div>';
    return list.map(function (x) {
      return '<div class="ob-rec-item ob-doc-item" data-cid="' + (x.candidateId || x.candidate) + '" data-did="' + x.id + '" style="cursor:pointer" title="Click to view/open document">' +
             '<div class="ob-rec-info">' +
               '<div class="ob-rec-title">' + esc(x.fileName || x.docType) + '</div>' +
               '<div class="ob-rec-sub">' + esc(x.docType || 'Document') + '</div>' +
             '</div>' +
             '<div class="ob-rec-meta">' +
               '<span class="ob-badge neutral">v' + (x.version || 1) + '</span>' +
             '</div>' +
             '</div>';
    }).join('');
  }

  function renderRecentApprovals(list) {
    if (!list || !list.length) return '<div class="ob-empty" style="padding:22px">No approvals yet</div>';
    return list.map(function (x) {
      var dt = x.actedAt ? x.actedAt.slice(0, 10) : '';
      var tm = x.actedAt && x.actedAt.length > 11 ? x.actedAt.slice(11, 16) : '';
      return '<div class="ob-rec-item" data-open-cid="' + (x.candidateId || x.candidate) + '" style="cursor:pointer" title="View approval">' +
             '<div class="ob-rec-info">' +
               '<div class="ob-rec-title">' + esc(x.approver || 'Manager') + '</div>' +
               '<div class="ob-rec-sub">Approved candidate</div>' +
             '</div>' +
             '<div class="ob-rec-meta" style="text-align:right">' +
               '<div style="font-size:11.5px;font-weight:600;color:var(--text,#ffffff);white-space:nowrap">' + (dt || '—') + '</div>' +
               (tm ? '<div style="font-size:10px;color:var(--muted,#8a9bb8);white-space:nowrap">' + tm + '</div>' : '') +
             '</div>' +
             '</div>';
    }).join('');
  }

  function viewDashboard() {
    if (state.loading || !state.dash) {
      return '<div class="ob-cards">' + CARDS.map(function (c) {
        return '<div class="ob-card"><div class="ob-skel" style="width:44px;height:26px"></div>' +
               '<div class="ob-skel" style="width:80%;margin-top:10px"></div></div>';
      }).join('') + '</div>';
    }
    var d = state.dash;
    var CARD_COLORS = ['blue', 'purple', 'green', 'orange'];
    var cards = CARDS.map(function (c, i) {
      var n = d.cards[c[0]] || 0;
      var link = CARD_LINKS[c[0]];
      var open = link && !(link.perm && !can(link.perm));
      var attrs = open
        ? ' data-card="' + c[0] + '" role="button" tabindex="0" aria-pressed="' + (state.dashCard === c[0]) + '" title="Show ' + esc(c[1]) + '"'
        : ' title="Restricted to Payroll Admins"';
      return '<div class="ob-card ' + CARD_COLORS[i % CARD_COLORS.length] + (open ? ' ob-card-link' : ' ob-card-locked') + (state.dashCard === c[0] ? ' on' : '') + '"' + attrs + '>' +
             '<div class="l">' + c[1] + '</div>' +
             '<div class="n">' + n + '</div></div>';
    }).join('');

    var alerts = state.alerts.length
      ? state.alerts.slice(0, 8).map(function (a) {
          var ic = a.severity === 'error' ? '🔴' : '⚠️';
          return '<div class="ob-al" data-cid="' + a.candidateId + '" style="cursor:pointer" title="View candidate">' +
                 '<span class="ob-al-ic">' + ic + '</span>' +
                 '<div class="ob-al-content">' +
                   '<div class="ob-al-who">' + esc(a.candidate || '—') + '</div>' +
                   '<div class="ob-al-msg">' + esc(a.message) + '</div>' +
                 '</div>' +
                 '<span class="ob-al-when">' + (a.date ? fmtDate(a.date) : '') + '</span></div>';
        }).join('')
      : '<div class="ob-empty" style="padding:26px">Nothing needs attention 🎉</div>';

    return '<div class="ob-cards">' + cards + '</div>' + embedHtml() +
      '<div class="ob-grid2">' +
        '<div class="ob-panel"><h3>Work Authorization Distribution</h3>' + donut(d.charts.workAuthDistribution) + '</div>' +
        '<div class="ob-panel"><h3>Candidate Status</h3>' + donut(d.charts.candidateStatus) + '</div>' +
        '<div class="ob-panel"><h3>Onboarding Progress</h3>' + donut(d.charts.onboardingProgress) + '</div>' +
      '</div>' +
      '<div class="ob-grid1">' +
        '<div class="ob-panel"><h3>Alerts &amp; Notifications</h3>' + alerts + '</div>' +
      '</div>' +
      '<div class="ob-grid2">' +
        '<div class="ob-panel"><h3>Recently Added Candidates</h3>' + renderRecentCandidates(d.recent.candidates) + '</div>' +
        '<div class="ob-panel"><h3>Recently Uploaded Documents</h3>' + renderRecentDocuments(d.recent.documents) + '</div>' +
        '<div class="ob-panel"><h3>Recently Approved</h3>' + renderRecentApprovals(d.recent.approvals) + '</div>' +
      '</div>' +
      '<div class="ob-grid1">' +
        '<div class="ob-panel"><h3>Monthly Onboarded Employees</h3>' + bars(d.charts.monthlyOnboarded) + '</div>' +
      '</div>';
  }

  /* ── page: candidate grid ─────────────────────────────────────────────────
     Salesforce / HubSpot-style column management. The grid renders from a
     user-customisable, ordered, show/hide column set (state.cols) that is
     persisted to localStorage and restored on load — the same idea as the Job
     Board module's "Edit Column" drawer, adapted to this module's styling. */

  // Default columns — shown out of the box, in this order.
  var DEFAULT_COLS = [
    ['candidateCode', 'Candidate Code'], ['name', 'Candidate Name'], ['email', 'Email'],
    ['phone', 'Phone'], ['department', 'Department'], ['jobTitle', 'Designation'],
    ['manager', 'Manager'], ['workLocation', 'Location'], ['authType', 'Work Authorization'],
    ['authExpiryDate', 'Work Authorization Expiry'], ['status', 'Status'], ['joiningDate', 'Joining Date'],
    ['createdAt', 'Created Date'],
  ];
  // Optional columns — hidden by default, offered in the Edit Columns drawer.
  // (The spec's "Work Location" and "Current Status" read the same underlying
  //  fields as the default Location and Status columns, so they aren't duplicated.)
  var OPTIONAL_COLS = [
    ['dob', 'Date of Birth'], ['gender', 'Gender'], ['address', 'Address'],
    ['client', 'Client'], ['vendor', 'Vendor'], ['recruiter', 'Recruiter'],
    ['progress', 'Progress'],
  ];
  var ALL_COLS = DEFAULT_COLS.concat(OPTIONAL_COLS);
  // Identity / free-text columns stay left-aligned; every other column is
  // centred under its heading (see .ob-c).
  var GRID_LEFT = { candidateCode: 1, name: 1, email: 1, address: 1 };
  var COLS = DEFAULT_COLS;                        // legacy alias (kept inert)
  var LS_COLS = 'hrms_ob_candidate_columns_v1';   // {key,on}[] in display order

  function colByKey(key) {
    for (var i = 0; i < ALL_COLS.length; i++) if (ALL_COLS[i][0] === key) return ALL_COLS[i];
    return [key, key];
  }
  function colLabel(key) { return colByKey(key)[1]; }

  // Out-of-the-box configuration: defaults visible, optionals hidden.
  function defaultColState() {
    return DEFAULT_COLS.map(function (c) { return { key: c[0], on: true }; })
      .concat(OPTIONAL_COLS.map(function (c) { return { key: c[0], on: false }; }));
  }
  // Restore saved visibility + order, reconciled against the current catalog:
  // unknown keys are dropped and newly-added columns are appended at their
  // default visibility, so an upgrade never loses or orphans a column.
  function loadColPrefs() {
    var saved = null;
    try { saved = JSON.parse(localStorage.getItem(LS_COLS) || 'null'); } catch (_) {}
    var known = {}; ALL_COLS.forEach(function (c) { known[c[0]] = 1; });
    var cols;
    if (Array.isArray(saved) && saved.length) {
      var seen = {};
      cols = saved
        .filter(function (c) { return c && c.key && known[c.key] && !seen[c.key] && (seen[c.key] = 1); })
        .map(function (c) { return { key: c.key, on: c.on !== false }; });
      defaultColState().forEach(function (dc) {
        if (!cols.some(function (c) { return c.key === dc.key; })) cols.push(dc);
      });
    } else {
      cols = defaultColState();
    }
    state.cols = cols;
  }
  function saveColPrefs() { try { localStorage.setItem(LS_COLS, JSON.stringify(state.cols)); } catch (_) {} }
  function ensureCols() { if (!state.cols || !state.cols.length) loadColPrefs(); }
  function shownCols() { ensureCols(); return state.cols.filter(function (c) { return c.on; }); }

  // Onboarding progress as a % of completed stages — powers the optional
  // Progress column and its sort value.
  function progressPct(row) {
    var stages = row && row.stages;
    if (stages && stages.length) {
      var done = 0;
      stages.forEach(function (s) {
        var st = String(s.status || '').toLowerCase();
        if (s.completedAt || st.indexOf('complete') !== -1 || st === 'approved' || st === 'done' || st === 'active') done++;
      });
      return Math.min(100, Math.round(done / STAGES.length * 100));
    }
    var ss = String(row && row.status || '').toLowerCase();
    if (ss.indexOf('completed') !== -1 || ss === 'activated' || ss === 'active') return 100;
    return 0;
  }

  /* Small inline action buttons for the grid's Actions column. Gated by the
     same RBAC codes the drawer uses. */
  function rowActions(r) {
    var mini = 'style="padding:3px 8px;font-size:11px"';
    var b = '<button class="ob-btn" ' + mini + ' data-act="view" data-id="' + r.id + '">View</button>';
    if (can('onboarding.edit')) b += ' <button class="ob-btn" ' + mini + ' data-act="edit" data-id="' + r.id + '">Edit</button>';
    if (can('onboarding.delete')) b += ' <button class="ob-btn danger" ' + mini + ' data-act="del" data-id="' + r.id + '">Delete</button>';
    return b;
  }

  function cell(row, key) {
    if (key === 'status') return badge(row.status, statusKind(row.status));
    if (key === 'authType') return row.authType ? badge(authTypeLabel(row), 'neutral') : '<span class="ob-empty-val">-</span>';
    if (key === 'authExpiryDate') {
      if (!row.authExpiryDate) return '<span class="ob-empty-val">-</span>';
      var d = daysTo(row.authExpiryDate);
      // Surface an imminent expiry right in the grid — this is the number the
      // whole module exists to keep an eye on.
      var kind = d < 0 ? 'err' : d <= 60 ? 'warn' : 'neutral';
      var suffix = d < 0 ? ' (expired)' : d <= 60 ? ' (' + d + 'd)' : '';
      return badge(fmtDate(row.authExpiryDate) + suffix, kind);
    }
    if (key === 'joiningDate') return row.joiningDate ? fmtDate(row.joiningDate) : '<span class="ob-empty-val">-</span>';
    if (key === 'createdAt') return row.createdAt ? fmtDate(row.createdAt) : '<span class="ob-empty-val">-</span>';
    if (key === 'dob') return row.dob ? fmtDate(row.dob) : '<span class="ob-empty-val">-</span>';
    if (key === 'progress') {
      var pp = progressPct(row);
      return '<div class="ob-prog" title="' + pp + '% complete">' +
             '<div class="ob-prog-bar"><i style="width:' + pp + '%"></i></div><span>' + pp + '%</span></div>';
    }
    var val = row[key];
    if (val == null || String(val).trim() === '' || val === '—' || val === '-') {
      return '<span class="ob-empty-val">-</span>';
    }
    return esc(val);
  }

  var ICON_COLUMNS = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
    'stroke-width="1.8" style="vertical-align:-2px;margin-right:6px"><rect x="3" y="4" width="5.5" height="16" rx="1"/>' +
    '<rect x="9.5" y="4" width="5.5" height="16" rx="1"/><rect x="16" y="4" width="5" height="16" rx="1"/></svg>';
  var ICON_FILTERS = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
    'stroke-width="2" stroke-linecap="round" style="vertical-align:-2px;margin-right:6px"><line x1="4" y1="7" x2="20" y2="7"/>' +
    '<circle cx="9" cy="7" r="2.4" fill="var(--bg2,#141b26)"/><line x1="4" y1="17" x2="20" y2="17"/>' +
    '<circle cx="15" cy="17" r="2.4" fill="var(--bg2,#141b26)"/></svg>';

  function viewGrid() {
    var cols = shownCols();
    var span = cols.length + 1;   // + Actions column
    // Filter → sort → paginate, all client-side over the full loaded roster.
    var all = sorted(filteredRows());
    var total = all.length;
    var pages = Math.max(1, Math.ceil(total / state.pageSize));
    if (state.pg > pages) state.pg = pages;
    var start = (state.pg - 1) * state.pageSize;
    var pageRows = all.slice(start, start + state.pageSize);
    var from = total ? start + 1 : 0;
    var to = Math.min(start + state.pageSize, total);
    var afc = activeFilterCount();

    var body;
    if (ldGet()) {
      body = new Array(6).join('x').split('x').map(function () {
        return '<tr>' + cols.map(function () { return '<td><div class="ob-skel"></div></td>'; }).join('') +
               '<td><div class="ob-skel"></div></td></tr>';
      }).join('');
    } else if (!total) {
      body = '<tr><td colspan="' + span + '"><div class="ob-empty"><div class="big">📋</div>' +
             (state.search || state.filters.status || state.filters.authType || afc
               ? 'No candidates match these filters.'
               : 'No candidates yet. Add the first one to get started.') +
             '</div></td></tr>';
    } else {
      body = pageRows.map(function (r) {
        return '<tr data-id="' + r.id + '">' + cols.map(function (c) {
          return '<td' + (GRID_LEFT[c.key] ? '' : ' class="ob-c"') + '>' + cell(r, c.key) + '</td>';
        }).join('') +
        '<td class="ob-actions">' + rowActions(r) + '</td></tr>';
      }).join('');
    }

    var head = cols.map(function (c) {
      var arrow = state.sortKey === c.key ? (state.sortDir === 1 ? ' ▲' : ' ▼') : '';
      return '<th data-sort="' + c.key + '"' + (GRID_LEFT[c.key] ? '' : ' class="ob-c"') + '>' + esc(colLabel(c.key)) + arrow + '</th>';
    }).join('') + '<th>Actions</th>';

    return '<div class="ob-h">' +
        '<input class="ob-in ob-search" id="ob-search" placeholder="Search name, email, job title…" value="' + esc(state.search) + '">' +
        '<select class="ob-sel" id="ob-fstatus" style="width:auto">' +
          '<option value="">All statuses</option>' +
          CAND_STATUSES.map(function (s) {
            return '<option' + (state.filters.status === s ? ' selected' : '') + '>' + s + '</option>';
          }).join('') +
        '</select>' +
        '<select class="ob-sel" id="ob-fauth" style="width:auto">' +
          '<option value="">All work auth</option>' +
          AUTH_TYPES.map(function (s) {
            return '<option' + (state.filters.authType === s ? ' selected' : '') + '>' + s + '</option>';
          }).join('') +
        '</select>' +
        '<button class="ob-btn' + (afc ? ' active' : '') + '" id="ob-filters" title="Edit Filters">' + ICON_FILTERS + 'Filters' +
          (afc ? '<span class="ob-fbadge">' + afc + '</span>' : '') + '</button>' +
        '<button class="ob-btn" id="ob-columns" title="Show, hide and reorder columns">' + ICON_COLUMNS + 'Manage Columns</button>' +
        '<div style="position:relative"><button class="ob-btn" id="ob-export">⭳ Export ▾</button></div>' +
        (can('onboarding.create') ? '<button class="ob-btn primary" id="ob-new">+ New Candidate</button>' : '') +
      '</div>' +
      '<div class="ob-wrap"><table class="ob-table"><thead><tr>' + head + '</tr></thead><tbody>' + body + '</tbody></table></div>' +
      // The site's one pager (hrms-pager.css, same as the Dashboard directory).
      '<div class="hrms-dir-pagination hrms-pg-split">' +
        '<div class="hrms-pg-count">Showing ' + from + '–' + to + ' of ' + total + ' records</div>' +
        '<div class="hrms-dir-pagination-controls">' +
          '<label class="hrms-dir-page-size"><select id="ob-psize" aria-label="Rows per page">' +
            PAGE_SIZES.map(function (n) {
              return '<option value="' + n + '"' + (state.pageSize === n ? ' selected' : '') + '>' + n + ' / page</option>';
            }).join('') + '</select></label>' +
          '<button type="button" class="hrms-dir-page-btn" id="ob-prev" aria-label="Previous page"' + (state.pg <= 1 ? ' disabled' : '') + '>Prev</button>' +
          '<span class="hrms-dir-page-current" aria-current="page">' + state.pg + '</span>' +
          '<button type="button" class="hrms-dir-page-btn" id="ob-next" aria-label="Next page"' + (state.pg >= pages ? ' disabled' : '') + '>Next</button>' +
        '</div>' +
      '</div>';
  }

  /* ── stage pages ──────────────────────────────────────────────────────────
     Each sidebar page shows the data IT is about — the documents page shows
     document coverage, the payroll page shows bank/tax status — rather than
     repeating the candidate roster with a different heading. Every row still
     opens the same detail drawer, on the tab for that stage.

     Each is one call to its own endpoint; search and sort run client-side over
     the returned rows.
  */
  function chip(on, label) {
    if (on) {
      return badge('✔ ' + label, 'ok');
    }
    return badge('⚠ —', 'err');
  }

  function getDocCell(row, type) {
    var doc = row.docs[type] || row.docs['custom_' + type];
    if (!doc) {
      // Find in row.docs by matching label case-insensitively
      var reqs = row.requestedDocs || [];
      var item = reqs.find(function (it) { return it.type === type; });
      if (item) {
        var labelLower = (item.label || '').toLowerCase();
        for (var k in row.docs) {
          if (row.docs[k] && row.docs[k].label && row.docs[k].label.toLowerCase() === labelLower) {
            doc = row.docs[k];
            break;
          }
        }
      }
    }
    if (doc) {
      var label = (type === 'ssn') ? 'v' + doc.version : 'Uploaded';
      return chip(doc, label);
    }
    var reqs = row.requestedDocs || [];
    var found = reqs.find(function(item) { return item.type === type; });
    if (found) {
      if (!found.sendToCandidate) {
        return badge('—', 'neutral');
      }
      return badge('⚠ —', 'err');
    }
    return badge('—', 'neutral');
  }


  var STAGE_PAGES = {
    '/work-auth': {
      url: '/onboarding/work-authorizations',
      tab: 'workauth',
      empty: 'No candidates yet.',
      cols: [
        ['candidate', 'Candidate'],
        ['email', 'Email'],
        ['authType', 'Type', function (r) {
          return r.authType ? badge(authTypeLabel(r), 'neutral') : badge('Not set', 'warn');
        }],
        ['status', 'Status', function (r) {
          return r.status ? badge(r.status, statusKind(r.status)) : '<span class="ob-empty-val">-</span>';
        }],
        ['expiryDate', 'Expiry', function (r) {
          if (!r.expiryDate) return '<span class="ob-empty-val">-</span>';
          var d = r.daysToExpiry;
          var kind = d < 0 ? 'err' : d <= 60 ? 'warn' : 'ok';
          var sfx = d < 0 ? ' (expired)' : d <= 60 ? ' (' + d + 'd)' : '';
          return badge(r.expiryDate + sfx, kind);
        }],
        ['receiptNumber', 'Receipt / Case #'],
        ['sponsorshipRequired', 'Sponsorship', function (r) {
          return r.sponsorshipRequired ? badge('Required', 'warn') : badge('No', 'neutral');
        }],
      ],
    },
    '/documents': {
      url: '/onboarding/documents',
      tab: 'documents',
      empty: 'No candidates yet.',
      cols: [
        ['candidate', 'Candidate'],
        ['ssn', 'SSN', function (r) { return getDocCell(r, 'ssn'); }],
        ['driver_license', 'Driver License', function (r) { return getDocCell(r, 'driver_license'); }],
        ['state_id', 'State ID', function (r) { return getDocCell(r, 'state_id'); }],
        ['visa', 'Visa', function (r) { return getDocCell(r, 'visa'); }],
        ['i94', 'I-94', function (r) { return getDocCell(r, 'i94'); }],
        ['passport', 'Passport', function (r) { return getDocCell(r, 'passport'); }],
        ['uploaded', 'Uploaded', function (r) { return (r.uploaded || 0) + ' / ' + (r.totalRequested || 6); }],
        ['missing', 'Missing', function (r) {
          return r.missing.length ? badge('⚠ ' + r.missing.join(', '), 'err') : badge('✔ Complete', 'ok');
        }],
      ],
    },
    '/verification': {
      url: '/onboarding/verifications',
      tab: 'verification',
      empty: 'Nothing awaiting verification.',
      cols: [
        ['candidate', 'Candidate'],
        ['status', 'Verification', function (r) { return badge(r.status, statusKind(r.status)); }],
        ['checked', 'Checklist', function (r) { return r.checked + ' / 6 checked'; }],
        ['backgroundChecked', 'Background', function (r) { return (r.backgroundChecked || 0) + ' / 6 checked'; }],
        ['missing', 'Blocking', function (r) {
          var st = String(r.status || '').toLowerCase();
          var cst = String(r.candidateStatus || '').toLowerCase();
          if (st === 'rejected' || cst === 'rejected') {
            return badge('Rejected', 'err');
          }
          return r.missing && r.missing.length ? badge('Missing: ' + r.missing.join(', '), 'err') : badge('Ready', 'ok');
        }],
        ['verifiedBy', 'Verified By'],
        ['verifiedAt', 'Verified At', function (r) { return fmtDateTime(r.verifiedAt); }],
      ],
    },
    '/assets': {
      url: '/onboarding/asset-allocations',
      tab: 'assets',
      empty: 'No allocations yet.',
      cols: [
        ['candidate', 'Candidate'],
        ['assetSource', 'Source', function (r) {
          return r.assetSource ? badge(r.assetSource, 'neutral') : '<span class="ob-empty-val">-</span>';
        }],
        ['clientName', 'Client'],
        ['assets', 'Assets', function (r) { return esc((r.assets || []).join(', ') || '') || '<span class="ob-empty-val">-</span>'; }],
        ['assetId', 'Asset ID'],
        ['issuedDate', 'Issued', function (r) { return fmtDate(r.issuedDate); }],
        ['status', 'Status', function (r) {
          return badge(r.status, r.status === 'Not allocated' ? 'warn' : statusKind(r.status));
        }],
      ],
    },
    '/payroll': {
      url: '/onboarding/payroll',
      tab: 'payroll',
      empty: 'No candidates yet.',
      cols: [
        ['candidate', 'Candidate'],
        ['bankName', 'Bank'],
        ['accountNumberMasked', 'Account', function (r) {
          // Masked server-side; the raw number never reaches the browser.
          return r.accountNumberMasked ? '<code>' + esc(r.accountNumberMasked) + '</code>' : '<span class="ob-empty-val">-</span>';
        }],
        ['routingNumber', 'Routing'],
        ['taxState', 'Tax State'],
        ['directDeposit', 'Direct Deposit', function (r) {
          return r.directDeposit ? badge('Yes', 'ok') : badge('No', 'neutral');
        }],
        ['status', 'Status', function (r) { return badge(r.status, statusKind(r.status)); }],
      ],
    },
  };

  function loadStage(quiet) {
    var spec = STAGE_PAGES[lp()];
    if (!spec) return;
    if (!quiet) {
      ldSet(true);
      state.stageErr = '';
      render();
    }
    api(spec.url).then(function (rows) {
      if (quiet && !state.stageErr && JSON.stringify(rows || []) === JSON.stringify(state.list)) return;
      state.list = rows || [];
      ldSet(false);
      state.stageErr = '';

      if (lp() === '/documents') {
        var cols = [
          ['candidate', 'Candidate']
        ];
        var seenTypes = {};
        
        // Define standard columns
        var standard = [
          { type: 'ssn', label: 'SSN' },
          { type: 'driver_license', label: 'Driver License' },
          { type: 'state_id', label: 'State ID' },
          { type: 'visa', label: 'Visa' },
          { type: 'i94', label: 'I-94' },
          { type: 'passport', label: 'Passport' }
        ];
        standard.forEach(function (std) {
          seenTypes[std.type] = true;
          cols.push([std.type, std.label, function (r) { return getDocCell(r, std.type); }]);
        });

        // Scan candidate rows for any custom/other document slots that were configured
        state.list.forEach(function (r) {
          var reqs = r.requestedDocs || [];
          reqs.forEach(function (item) {
            if (!seenTypes[item.type]) {
              seenTypes[item.type] = true;
              cols.push([item.type, item.label, function (row) { return getDocCell(row, item.type); }]);
            }
          });
        });

        // Append final aggregate columns
        cols.push(['uploaded', 'Uploaded', function (r) {
          return (r.uploaded || 0) + ' / ' + (r.totalRequested || 6);
        }]);
        cols.push(['missing', 'Missing', function (r) {
          return r.missing.length ? badge('⚠ ' + r.missing.join(', '), 'err') : badge('✔ Complete', 'ok');
        }]);

        spec.cols = cols;
      }

      render();
    }).catch(function (e) {
      if (quiet) return;
      state.list = [];
      ldSet(false);
      // A 403 here is the point of the payroll page, not a failure to hide.
      state.stageErr = e.message;
      render();
    });
  }

  function stageRows(spec) {
    var q = state.search.toLowerCase();
    var rows = state.list.filter(function (r) {
      if (!q) return true;
      return JSON.stringify(r).toLowerCase().indexOf(q) !== -1;
    });
    var cf = activeCardFilter();
    if (cf) {
      rows = rows.filter(cf.test);
      if (cf.unique) {   // one row per person, like the card counts people (assets: one row per allocation)
        var seen = {};
        rows = rows.filter(function (r) { if (seen[r.candidateId]) return false; seen[r.candidateId] = 1; return true; });
      }
    }
    var k = state.sortKey, dir = state.sortDir;
    if (k && rows.length && (k in rows[0])) {
      rows = rows.slice().sort(function (a, b) {
        var x = a[k], y = b[k];
        if (x == null) x = ''; if (y == null) y = '';
        return String(x).localeCompare(String(y), undefined, { numeric: true }) * dir;
      });
    }
    return rows;
  }

  function viewStage() {
    var spec = STAGE_PAGES[lp()];
    var allRows = stageRows(spec);
    // Paginate (same pager as the Candidates grid / Dashboard directory).
    var total = allRows.length;
    var pages = Math.max(1, Math.ceil(total / state.pageSize));
    if (state.pg > pages) state.pg = pages;
    var start = (state.pg - 1) * state.pageSize;
    var rows = allRows.slice(start, start + state.pageSize);
    var from = total ? start + 1 : 0;
    var to = Math.min(start + state.pageSize, total);

    if (state.stageErr) {
      return '<div class="ob-wrap"><div class="ob-empty"><div class="big">🔒</div>' +
             esc(state.stageErr) + '</div></div>';
    }

    /* Every column after the identity columns (Candidate, plus Email on Work
       Authorization) is centred, heading and cells alike, so each value sits
       exactly under the middle of its heading. */
    var leftCols = lp() === '/work-auth' ? 2 : 1;
    var head = spec.cols.map(function (c, i) {
      var arrow = state.sortKey === c[0] ? (state.sortDir === 1 ? ' ▲' : ' ▼') : '';
      return '<th data-sort="' + c[0] + '"' + (i >= leftCols ? ' class="ob-c"' : '') + '>' + c[1] + arrow + '</th>';
    }).join('');

    var body;
    if (ldGet()) {
      body = new Array(6).join('x').split('x').map(function () {
        return '<tr>' + spec.cols.map(function () { return '<td><div class="ob-skel"></div></td>'; }).join('') + '</tr>';
      }).join('');
    } else if (!rows.length) {
      body = '<tr><td colspan="' + spec.cols.length + '"><div class="ob-empty">' +
             '<div class="big">📋</div>' + ((state.search || activeCardFilter()) ? 'Nothing matches your search.' : spec.empty) +
             '</div></td></tr>';
    } else {
      body = rows.map(function (r) {
        return '<tr data-id="' + r.candidateId + '">' + spec.cols.map(function (c, i) {
          var val = c[2] ? c[2](r) : r[c[0]];
          if (val == null || val === '' || val === '—' || val === '-') val = '<span class="ob-empty-val">-</span>';
          else if (!c[2]) val = esc(val);
          var cls = (i >= leftCols ? 'ob-c' : '') + (lp() === '/work-auth' && c[2] ? ' ob-wa-badge-cell' : '');
          return '<td' + (cls.trim() ? ' class="' + cls.trim() + '"' : '') + '>' + val + '</td>';
        }).join('') + '</tr>';
      }).join('');
    }

    var cfKeys = cardFilterFor(lp());
    var cfSel = cfKeys.length
      ? '<select class="ob-sel" id="ob-cardfilter" aria-label="Filter" style="width:auto">' +
          '<option value="">All</option>' +
          cfKeys.map(function (k) {
            return '<option value="' + k + '"' + (state.cardFilter === k ? ' selected' : '') + '>' + esc(CARD_FILTERS[k].label) + '</option>';
          }).join('') + '</select>'
      : '';
    return '<div class="ob-h">' +
        '<input class="ob-in ob-search" id="ob-search" placeholder="Search…" value="' + esc(state.search) + '">' +
        cfSel +
        '<div style="position:relative"><button class="ob-btn" id="ob-export">⭳ Export ▾</button></div>' +
      '</div>' +
      '<div class="ob-wrap' + (lp() === '/work-auth' ? ' ob-work-auth-wrap' : '') + '"><table class="ob-table"><thead><tr>' + head + '</tr></thead><tbody>' +
      body + '</tbody></table></div>' +
      '<div class="hrms-dir-pagination hrms-pg-split">' +
        '<div class="hrms-pg-count">Showing ' + from + '\u2013' + to + ' of ' + total + ' records</div>' +
        '<div class="hrms-dir-pagination-controls">' +
          '<label class="hrms-dir-page-size"><select id="ob-psize" aria-label="Rows per page">' +
            PAGE_SIZES.map(function (n) {
              return '<option value="' + n + '"' + (state.pageSize === n ? ' selected' : '') + '>' + n + ' / page</option>';
            }).join('') + '</select></label>' +
          '<button type="button" class="hrms-dir-page-btn" id="ob-prev" aria-label="Previous page"' + (state.pg <= 1 ? ' disabled' : '') + '>Prev</button>' +
          '<span class="hrms-dir-page-current" aria-current="page">' + state.pg + '</span>' +
          '<button type="button" class="hrms-dir-page-btn" id="ob-next" aria-label="Next page"' + (state.pg >= pages ? ' disabled' : '') + '>Next</button>' +
        '</div>' +
      '</div>';
  }

  /* ── page: settings ───────────────────────────────────────────────────── */
  function viewSettings() {
    function rows(list) {
      return list.map(function (r) {
        return '<div class="ob-row"><span class="k">' + r[0] + '</span><span class="v">' + r[1] + '</span></div>';
      }).join('');
    }
    function statusRows(list) {
      return list.map(function (r) {
        return '<div class="ob-row status-left"><span class="k">' + r[0] + '</span><span class="v">' + r[1] + '</span></div>';
      }).join('');
    }

    // Candidate-form panel — its own async load, rendered into a placeholder.
    // Candidate-form panel — its own async load, rendered into a placeholder.
    if (can('onboarding.settings')) {
      api('/onboarding/field-config').then(function (cfg) {
        var box = document.getElementById('ob-cf-panel');
        if (!box) return;
        var sections = (cfg && cfg.sections) || [];
        var count = flattenSections(sections).length;
        box.innerHTML =
          '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:12px">' +
            '<h3 style="margin:0">New Candidate Form</h3>' +
            '<button class="ob-btn primary" id="ob-cf-edit" style="display:inline-flex;align-items:center;gap:5px;padding:5px 12px;font-size:12px;font-weight:700">✏️ Edit Form Fields</button>' +
          '</div>' +
          (count
            ? sections.map(function (s) {
                return '<div class="ob-row" style="cursor:pointer" title="Click to edit form fields"><span class="k" style="font-weight:600">' + esc(s.title || 'Section') + '</span>' +
                  '<span class="v">' + (s.fields || []).length + ' field(s)</span></div>' +
                  (s.fields || []).map(function (f) {
                    return '<div class="ob-row" style="padding-left:12px;cursor:pointer" title="Click to edit form fields"><span class="k">' + esc(f.label) +
                      (f.required ? ' <span style="color:#ef4444">*</span>' : '') + '</span>' +
                      '<span class="v">' + badge(f.type, 'neutral') + '</span></div>';
                  }).join('');
              }).join('') +
              '<div style="margin-top:14px;padding-top:12px;border-top:1px solid var(--border,#2a3446);display:flex;justify-content:flex-end">' +
                '<button class="ob-btn primary" id="ob-cf-edit-bot" style="display:inline-flex;align-items:center;gap:6px;padding:6px 14px;font-size:12px;font-weight:700">⚙ Open Form Builder</button>' +
              '</div>'
            : '<div class="ob-sub" style="margin:6px 0 0">No custom fields yet. Build the sections shown on the New Candidate form.</div>' +
              '<div style="margin-top:12px"><button class="ob-btn primary" id="ob-cf-edit-bot">⚙ Open Form Builder</button></div>');
        var eb = document.getElementById('ob-cf-edit'), ebb = document.getElementById('ob-cf-edit-bot');
        if (eb) eb.addEventListener('click', onbOpenBuilder);
        if (ebb) ebb.addEventListener('click', onbOpenBuilder);
        box.querySelectorAll('.ob-row').forEach(function (r) { r.addEventListener('click', onbOpenBuilder); });
      }).catch(function () {});

      // Work-auth extra fields — same shape, its own schema.
      api('/onboarding/work-auth-field-config').then(function (cfg) {
        var box = document.getElementById('ob-wa-panel');
        if (!box) return;
        var sections = (cfg && cfg.sections) || [];
        box.innerHTML =
          '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:12px">' +
            '<h3 style="margin:0">Work Authorization Fields</h3>' +
            '<button class="ob-btn primary" id="ob-wa-edit" style="display:inline-flex;align-items:center;gap:5px;padding:5px 12px;font-size:12px;font-weight:700">✏️ Edit Fields</button>' +
          '</div>' +
          (flattenSections(sections).length
            ? sections.map(function (s) {
                return '<div class="ob-row" style="cursor:pointer" title="Click to edit fields"><span class="k" style="font-weight:600">' + esc(s.title || 'Section') + '</span>' +
                  '<span class="v">' + (s.fields || []).length + ' field(s)</span></div>' +
                  (s.fields || []).map(function (f) {
                    return '<div class="ob-row" style="padding-left:12px;cursor:pointer" title="Click to edit fields"><span class="k">' + esc(f.label) +
                      (f.required ? ' <span style="color:#ef4444">*</span>' : '') + '</span>' +
                      '<span class="v">' + badge(f.type, 'neutral') + '</span></div>';
                  }).join('');
              }).join('') +
              '<div style="margin-top:14px;padding-top:12px;border-top:1px solid var(--border,#2a3446);display:flex;justify-content:flex-end">' +
                '<button class="ob-btn primary" id="ob-wa-edit-bot" style="display:inline-flex;align-items:center;gap:6px;padding:6px 14px;font-size:12px;font-weight:700">⚙ Open Form Builder</button>' +
              '</div>'
            : '<div class="ob-sub" style="margin:6px 0 0">No extra fields yet. These are added to the ' +
              'Work Authorization tab for every candidate, on top of the per-visa-type fields below.</div>' +
              '<div style="margin-top:12px"><button class="ob-btn primary" id="ob-wa-edit-bot">⚙ Open Form Builder</button></div>');
        var wb = document.getElementById('ob-wa-edit'), wbb = document.getElementById('ob-wa-edit-bot');
        if (wb) wb.addEventListener('click', function () { openFormBuilder('workAuth'); });
        if (wbb) wbb.addEventListener('click', function () { openFormBuilder('workAuth'); });
        box.querySelectorAll('.ob-row').forEach(function (r) { r.addEventListener('click', function () { openFormBuilder('workAuth'); }); });
      }).catch(function () {});
    }

    // The per-visa-type field counts. Readable by anyone who can view
    // onboarding — only the builder button is settings-gated.
    api('/onboarding/work-auth-type-field-config').then(function (cfg) {
      var box = document.getElementById('ob-wat-panel');
      if (!box) return;
      var sections = (cfg && cfg.sections) || [];
      box.innerHTML =
        '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:12px">' +
          '<h3 style="margin:0">Work Authorization Types</h3>' +
          (can('onboarding.settings')
            ? '<button class="ob-btn primary" id="ob-wat-edit" style="display:inline-flex;align-items:center;gap:5px;padding:5px 12px;font-size:12px;font-weight:700">✏️ Edit Types</button>'
            : '') +
        '</div>' +
        statusRows(sections.map(function (s) {
          var n = (s.fields || []).length;
          return [esc(s.id), n ? n + ' field(s)' : 'no extra fields'];
        }));
      var tb = document.getElementById('ob-wat-edit');
      if (tb) tb.addEventListener('click', function () { openFormBuilder('workAuthTypes'); });
    }).catch(function () {});

    var cfPanel = can('onboarding.settings')
      ? '<div class="ob-panel" id="ob-cf-panel"><h3>New Candidate Form</h3><div class="ob-skel" style="height:40px"></div></div>' +
        '<div class="ob-panel" id="ob-wa-panel"><h3>Work Authorization Fields</h3><div class="ob-skel" style="height:40px"></div></div>'
      : '';

    return '<div class="ob-grid2 ob-settings-grid">' + cfPanel + '</div>' +
      '<div class="ob-grid2 ob-settings-grid">' +
      '<div class="ob-panel"><h3>Workflow Stages</h3>' + statusRows(STAGES.map(function (s, i) {
        return [(i + 1) + '. ' + s[1], badge(s[0], 'neutral')];
      })) + '</div>' +
      '<div class="ob-panel"><h3>Document Rules</h3>' + statusRows([
        ['Mandatory', badge('SSN', 'err') + ' ' + badge('Driver License OR State ID', 'err')],
        ['Optional', badge('Visa', 'neutral') + ' ' + badge('I-94', 'neutral')],
        ['Allowed types', 'PDF, Word (DOC/DOCX), PNG, JPG'],
        ['Maximum size', MAX_MB + ' MB'],
        ['Versioning', 'Re-upload supersedes; history kept'],
      ]) + '</div>' +
      '<div class="ob-panel" id="ob-wat-panel"><h3>Work Authorization Types</h3>' +
        '<div class="ob-skel" style="height:40px"></div></div>' +
      '<div class="ob-panel"><h3>Your Permissions</h3>' + statusRows([
        ['View', can('onboarding.view') ? badge('Yes', 'ok') : badge('No', 'err')],
        ['Create / Edit', can('onboarding.create') ? badge('Yes', 'ok') : badge('No', 'err')],
        ['Verify documents', can('onboarding.verify') ? badge('Yes', 'ok') : badge('No', 'err')],
        ['Approve', can('onboarding.approve') ? badge('Yes', 'ok') : badge('No', 'err')],
        ['Allocate assets', can('onboarding.assets') ? badge('Yes', 'ok') : badge('No', 'err')],
        ['Payroll', can('onboarding.payroll') ? badge('Yes', 'ok') : badge('No', 'err')],
      ]) + '</div>' +
    '</div>' +
    '<div class="ob-sub" style="margin-top:6px">Permissions are managed in Settings → Access Control. ' +
    'Expiring work authorizations are flagged 60 days ahead.</div>';
  }

  /* ── detail drawer ────────────────────────────────────────────────────── */
  var TABS = [
    ['overview', 'Overview'], ['workauth', 'Work Auth'], ['documents', 'Documents'],
    ['verification', 'Verification'], ['approval', 'Approval'], ['assets', 'IT Assets'],
    ['payroll', 'Payroll'], ['forms', 'Paper Forms'], ['timeline', 'Timeline'],
  ];


  /* The address bar always says what is on screen, so a refresh (F5) brings back the
     same view instead of the bare list: the open candidate panel and its tab, the search
     text, the page number and the two filters. replaceState: no extra Back-button steps,
     and React Router does not observe it. Read back by readRestore() below. */
  function syncUrl() {
    var page = pageFor(location.pathname);
    if (page === null) return;                       // not on one of our pages
    var q = [];
    function add(k, v) { q.push(k + '=' + encodeURIComponent(v)); }
    if (state.detail) { add('candidate', state.detail.id); add('tab', state.tab); }
    if (state.search) add('q', state.search);
    if (state.pg > 1) add('page', state.pg);
    if (state.filters.status) add('status', state.filters.status);
    if (state.filters.authType) add('auth', state.filters.authType);
    if (activeCardFilter()) add('card', state.cardFilter);
    if (page === '' && state.dashCard) add('open', state.dashCard);
    var url = BASE + page + (q.length ? '?' + q.join('&') : '');
    if (location.pathname + location.search !== url) {
      try { history.replaceState(history.state, '', url); } catch (_) {}
    }
  }

  function openDetail(id, tab) {
    state.tab = tab || 'overview';
    api('/onboarding/candidates/' + id).then(function (c) {
      state.detail = c;
      renderDrawer();
    }).catch(function (e) { toast(e.message, 'error'); });
  }

  function closeDrawer() {
    var ov = document.getElementById(ID.drawer);
    if (ov) ov.remove();
    state.detail = null;
    syncUrl();
  }

  function renderDrawer() {
    var c = state.detail;
    if (!c) return;
    var ov = document.getElementById(ID.drawer);
    if (!ov) {
      ov = document.createElement('div');
      ov.id = ID.drawer;
      ov.className = 'ob-ov';
      ov.addEventListener('click', function (e) { if (e.target === ov) closeDrawer(); });
      document.body.appendChild(ov);
    }
    var rail = STAGES.map(function (s) {
      var st = (c.stages || []).filter(function (x) { return x.stage === s[0]; })[0];
      return badge(s[1], statusKind(st && st.status));
    }).join('');

    ov.innerHTML =
      '<div class="ob-dw">' +
        '<div class="ob-dw-h"><h3>' + esc(c.name || c.email) + '</h3>' +
          badge(c.status, statusKind(c.status)) +
          '<button class="ob-x" id="ob-close">×</button></div>' +
        '<div class="ob-tabs">' + TABS.map(function (t) {
        return '<button class="ob-tab' + (state.tab === t[0] ? ' on' : '') + '" data-tab="' + t[0] + '" id="ob-tab-' + t[0] + '">' + t[1] + '</button>';
        }).join('') + '</div>' +
        '<div class="ob-dw-b"><div class="ob-rail">' + rail + '</div><div id="ob-tabbody"></div></div>' +
      '</div>';

    ov.querySelector('#ob-close').addEventListener('click', closeDrawer);
    ov.querySelectorAll('.ob-tab').forEach(function (b) {
      b.addEventListener('click', function () { state.tab = b.dataset.tab; renderDrawer(); });
    });
    renderTab();
    syncUrl();
  }

  function tabBody() { return document.getElementById('ob-tabbody'); }

  function renderTab() {
    var c = state.detail, el = tabBody();
    if (!c || !el) return;
    var t = state.tab;
    if (t === 'overview') return tabOverview(el, c);
    if (t === 'workauth') return tabWorkAuth(el, c);
    if (t === 'documents') return tabDocuments(el, c);
    if (t === 'verification') return tabVerification(el, c);
    if (t === 'approval') return tabApproval(el, c);
    if (t === 'assets') return tabAssets(el, c);
    if (t === 'payroll') return tabPayroll(el, c);
    if (t === 'forms') return tabForms(el, c);
    if (t === 'timeline') return tabTimeline(el, c);
  }


  function refreshDetail() {
    api('/onboarding/candidates/' + state.detail.id).then(function (c) {
      state.detail = c;
      renderDrawer();
      if (state.page === '') loadDashboard();
      if (STAGE_PAGES[lp()]) loadStage();
      loadCandidates();
    });
  }

  /* -- overview -- */
  function tabOverview(el, c) {
    var done = (c.stages || []).filter(function (s) { return s.status === 'Completed'; }).length;
    var canActivate = done >= 7 && c.status !== 'Onboarded';
    var canEdit = can('onboarding.edit');
    function row(k, v) {
      return '<div class="ob-row"><span class="k">' + k + '</span><span class="v">' + v + '</span></div>';
    }
    function heading(t) {
      return '<div class="ob-lb" style="font-size:13px;margin:18px 0 4px;color:var(--text,#e6edf7)">' + t + '</div>';
    }

    // Custom fields, labelled from the cached schema (fetched lazily once).
    var cf = c.customFields || {};
    var customRows = '';
    if (Object.keys(cf).length) {
      var defs = state.fieldDefs || [];
      var byKey = {};
      defs.forEach(function (f) { byKey[f.key] = f; });
      customRows = Object.keys(cf).map(function (k) {
        var f = byKey[k] || { label: k, type: 'text' };
        var raw = cf[k];
        var val = Array.isArray(raw) ? raw.join(', ')
          : f.type === 'checkbox' ? (raw ? 'Yes' : 'No') : raw;
        return '<div class="ob-row"><span class="k">' + esc(f.label) + '</span><span class="v">' + esc(val) + '</span></div>';
      }).join('');
      if (!state.fieldDefs) {
        // First time: fetch labels, then re-render this tab.
        api('/onboarding/field-config').then(function (r) {
          state.fieldDefs = (r && r.fields) || [];
          if (state.tab === 'overview') renderTab();
        }).catch(function () { state.fieldDefs = []; });
      }
    }

    el.innerHTML =
      heading('Personal Information').replace('margin:18px', 'margin:2px') +
      row('Candidate Code', esc(c.candidateCode || '—')) +
      row('Name', esc(c.name || '—')) +
      row('Email', esc(c.email)) +
      row('Phone', esc(c.phone || '—')) +
      row('Date of Birth', fmtDate(c.dob)) +
      row('Gender', esc(c.gender || '—')) +
      row('Address', esc(c.address || '—')) +
      heading('Professional Information') +
      row('Designation', esc(c.jobTitle || '—')) +
      row('Department', esc(c.department || '—')) +
      row('Manager', esc(c.manager || '—')) +
      row('Work Location', esc(c.workLocation || '—')) +
      row('Client', esc(c.client || '—')) +
      row('Vendor', esc(c.vendor || '—')) +
      row('Recruiter', esc(c.recruiter || '—')) +
      row('Joining Date', fmtDate(c.joiningDate)) +
      (customRows ? heading('Additional Information') + customRows : '') +
      heading('Onboarding') +
      row('Current Status', badge(c.status, statusKind(c.status))) +
      row('Progress', done + ' / ' + STAGES.length + ' stages') +
      (canEdit
        ? '<div style="margin-top:12px"><label class="ob-lb">Change Status</label>' +
          '<div style="display:flex;gap:8px">' +
            '<select class="ob-sel" id="ov-status" style="flex:1">' +
              CAND_STATUSES.map(function (s) {
                return '<option' + (c.status === s ? ' selected' : '') + '>' + s + '</option>';
              }).join('') +
            '</select>' +
            '<button class="ob-btn" id="ov-status-btn" style="white-space:nowrap">Change Status</button>' +
          '</div></div>'
        : '') +
      '<div class="ob-act">' +
        (canEdit ? '<button class="ob-btn" id="ob-edit">✎ Edit Candidate</button>' : '') +
        (canActivate && canEdit
          ? '<button class="ob-btn primary" id="ob-activate">✓ Activate Employee</button>' : '') +
        (can('onboarding.delete')
          ? '<button class="ob-btn danger" id="ob-del">Delete Candidate</button>' : '') +
      '</div><div class="ob-err" id="ob-e"></div>';

    var editBtn = el.querySelector('#ob-edit');
    if (editBtn) editBtn.addEventListener('click', function () { openCandidateModal(c); });

    var sBtn = el.querySelector('#ov-status-btn');
    if (sBtn) sBtn.addEventListener('click', function () {
      var ns = el.querySelector('#ov-status').value;
      var errEl = el.querySelector('#ob-e');
      if (ns === c.status) { errEl.textContent = 'That is already the current status.'; return; }
      // Confirmation dialog before a manual status change, per the workflow spec.
      askConfirm('Change status of ' + (c.name || c.email) + ' to "' + ns + '"?', { title: 'Change status', yes: 'Change status' }, function () {
        sBtn.disabled = true; errEl.textContent = '';
        api('/onboarding/candidates/' + c.id, { method: 'PATCH', body: { status: ns } })
          .then(function () { toast('Status changed to ' + ns); refreshDetail(); })
          .catch(function (e) { sBtn.disabled = false; errEl.textContent = e.message; });
      });
    });

    var act = el.querySelector('#ob-activate');
    if (act) act.addEventListener('click', function () {
      act.disabled = true;
      api('/onboarding/candidates/' + c.id + '/activate', { method: 'POST', body: {} })
        .then(function () { toast('Employee activated — login account created'); refreshDetail(); })
        .catch(function (e) { act.disabled = false; el.querySelector('#ob-e').textContent = e.message; });
    });
    var del = el.querySelector('#ob-del');
    if (del) del.addEventListener('click', function () {
      askConfirm('Delete ' + (c.name || c.email) + '? The audit trail is kept.', { title: 'Delete candidate', yes: 'Delete', danger: true }, function () {
        api('/onboarding/candidates/' + c.id, { method: 'DELETE' })
          .then(function () { toast('Candidate deleted'); closeDrawer(); loadCandidates(); })
          .catch(function (e) { toast(e.message, 'error'); });
      });
    });
  }

  /* One core work-auth field. These map to WorkAuthorization columns and need
     bespoke inputs — the type dropdown drives the rest of the form — so they
     are rendered here rather than by customFieldInput. Everything cosmetic
     (label, order, width, required) still comes from the admin's schema. */
  function waCoreInput(f, a, ro) {
    var dis = ro ? ' disabled' : '';
    var lab = '<label class="ob-lb">' + esc(f.label) + (f.required ? ' <span class="req">*</span>' : '') + '</label>';
    var wrap = f.width === 'half' ? '<div>' : '<div class="full">';
    if (f.key === 'authType') {
      return wrap + lab + '<select class="ob-sel" id="wa-type"' + dis + '><option value="">Select…</option>' +
        AUTH_TYPES.map(function (t) {
          return '<option' + (a.authType === t ? ' selected' : '') + '>' + t + '</option>';
        }).join('') + '</select>' +
        // Shown only while the type is "Other": what that other type is.
        '<div id="wa-type-other-wrap" style="margin-top:10px;' + (a.authType === 'Other' ? '' : 'display:none') + '">' +
          '<label class="ob-lb" for="wa-type-other">Specify other type <span class="req">*</span></label>' +
          '<input class="ob-in" id="wa-type-other" maxlength="120" placeholder="e.g. L-1, TN, O-1, E-3" value="' +
            esc(a.authTypeOther || '') + '"' + dis + '>' +
        '</div></div>';
    }
    if (f.key === 'status') {
      return wrap + lab + '<select class="ob-sel" id="wa-status"' + dis + '>' +
        AUTH_STATUSES.map(function (t) {
          return '<option' + (a.status === t ? ' selected' : '') + '>' + t + '</option>';
        }).join('') + '</select></div>';
    }
    if (f.key === 'expiryDate') {
      return wrap + lab + '<input type="date" class="ob-in" id="wa-expiry" value="' +
        esc(a.expiryDate || '') + '"' + dis + '></div>';
    }
    if (f.key === 'receiptNumber') {
      return wrap + lab + '<input class="ob-in" id="wa-receipt" value="' +
        esc(a.receiptNumber || '') + '"' + dis + '></div>';
    }
    if (f.key === 'sponsorshipRequired') {
      return '<div class="full"><label class="ob-chk"><input type="checkbox" id="wa-spons"' +
        (a.sponsorshipRequired ? ' checked' : '') + dis + '> ' + esc(f.label) + '</label></div>';
    }
    return '';
  }

  /* -- work authorization (the dynamic form) --
     Three sets of fields land here, all admin-configurable:
       core       — the five built-in fields, rendered from the schema's ``core``
                    entries by waCoreInput; they map to columns.
       #wa-dyn    — the fields the selected visa type asks for, swapped whenever
                    the type dropdown changes.
       #wa-custom — extra fields that apply to every candidate and every type.
     Core renders first, then per-type, then extras — the schema orders within
     each group, not across them. */
  function tabWorkAuth(el, c) {
    Promise.all([
      api('/onboarding/candidates/' + c.id + '/work-authorization'),
      // Falling back to the built-in core fields keeps the tab usable if the
      // config call fails, rather than rendering an empty form.
      api('/onboarding/work-auth-field-config').catch(function () { return null; }),
      api('/onboarding/work-auth-type-field-config').catch(function () { return null; }),
    ]).then(function (res) {
      var a = res[0] || {};
      var cfgSections = (res[1] && res[1].sections) || [{ fields: WA_CORE_FALLBACK }];
      var typeSections = (res[2] && res[2].sections) || [];
      var typeFields = {};
      typeSections.forEach(function (s) { typeFields[s.id] = s.fields || []; });

      var coreFields = [];
      cfgSections.forEach(function (s) {
        (s.fields || []).forEach(function (f) { if (f.core) coreFields.push(f); });
      });

      var ro = !can('onboarding.edit');
      // Adding a field edits the shared schema for every candidate, so the
      // button is a settings action even though it lives on this tab.
      var canFields = can('onboarding.settings');
      el.innerHTML =
        '<div class="ob-f">' +
          coreFields.map(function (f) { return waCoreInput(f, a, ro); }).join('') +
          '<div class="full" id="wa-dyn"></div>' +
          '<div class="full" id="wa-custom">' +
            '<div class="ob-f">' + renderCustomSections(cfgSections, a.customFields) + '</div>' +
          '</div>' +
        '</div>' +
        (ro && !canFields ? '' :
          '<div class="ob-act">' +
            (ro ? '' : '<button class="ob-btn primary" id="wa-save">Save Work Authorization</button>') +
            (canFields
              ? '<button class="ob-btn" id="wa-fields" style="margin-left:auto" ' +
                'title="Add fields to this tab for every candidate">⚙ Add / Edit Fields</button>'
              : '') +
          '</div>') +
        '<div class="ob-err" id="wa-e"></div>';

      // renderCustomSections() has no read-only mode — it is shared with the
      // New Candidate modal, which is always editable. Radio groups carry
      // data-ck on a wrapping div, so disable the controls themselves.
      if (ro) {
        el.querySelectorAll('#wa-custom input, #wa-custom select, #wa-custom textarea')
          .forEach(function (i) { i.disabled = true; });
      }

      function renderDyn() {
        var type = el.querySelector('#wa-type').value;
        var box = el.querySelector('#wa-dyn');
        var fields = typeFields[type] || [];
        if (!type) { box.innerHTML = '<div class="ob-sub">Select a type to see its fields.</div>'; return; }
        if (!fields.length) {
          box.innerHTML = '<div class="ob-sub">A ' + esc(type) + ' needs no additional work-authorization fields.</div>';
          return;
        }
        // Rendered by the shared field renderer, so a per-type field supports
        // the whole palette (select, date, textarea…) rather than text/date.
        box.innerHTML = '<div class="ob-f">' +
          renderCustomSections([{ fields: fields }], a.details) + '</div>';
        if (ro) {
          box.querySelectorAll('input, select, textarea').forEach(function (i) { i.disabled = true; });
        }
      }
      function syncOther(focus) {
        var wrapEl = el.querySelector('#wa-type-other-wrap');
        if (!wrapEl) return;
        var isOther = el.querySelector('#wa-type').value === 'Other';
        wrapEl.style.display = isOther ? '' : 'none';
        if (isOther && focus) { var oi = el.querySelector('#wa-type-other'); if (oi && !oi.value) oi.focus(); }
      }
      el.querySelector('#wa-type').addEventListener('change', function () { renderDyn(); syncOther(true); });
      renderDyn();
      syncOther(false);

      var fieldsBtn = el.querySelector('#wa-fields');
      if (fieldsBtn) fieldsBtn.addEventListener('click', function () { openFormBuilder('workAuth'); });

      var save = el.querySelector('#wa-save');
      if (save) save.addEventListener('click', function () {
        var e = el.querySelector('#wa-e');
        var type = el.querySelector('#wa-type').value;
        if (!type) { e.textContent = 'Select a work authorization type.'; return; }
        var otherIn = el.querySelector('#wa-type-other');
        var otherVal = otherIn ? otherIn.value.trim() : '';
        if (type === 'Other' && !otherVal) {
          e.textContent = 'Specify the other work authorization type.';
          if (otherIn) otherIn.focus();
          return;
        }
        save.disabled = true;
        e.textContent = '';
        var body = {
          authType: type,
          authTypeOther: type === 'Other' ? otherVal : '',
          details: collectCustom(el.querySelector('#wa-dyn')),
          customFields: collectCustom(el.querySelector('#wa-custom')),
        };
        // Each core field is only sent if the schema actually rendered it, so a
        // reordered or relabelled form never posts a null over a live column.
        var st = el.querySelector('#wa-status'); if (st) body.status = st.value;
        var ex = el.querySelector('#wa-expiry'); if (ex) body.expiryDate = ex.value || null;
        var rc = el.querySelector('#wa-receipt'); if (rc) body.receiptNumber = rc.value;
        var sp = el.querySelector('#wa-spons'); if (sp) body.sponsorshipRequired = sp.checked;
        api('/onboarding/candidates/' + c.id + '/work-authorization', { method: 'PUT', body: body })
          .then(function (res) {
            toast('Work authorization saved');
            c.authType = type;
            c.authTypeOther = body.authTypeOther;
            if (body.status) c.status = 'In Progress';
            if (body.expiryDate) c.authExpiryDate = body.expiryDate;
            refreshDetail();
          })
          .catch(function (err) { save.disabled = false; e.textContent = err.message; });
      });
    }).catch(function (e) { el.innerHTML = '<div class="ob-err">' + esc(e.message) + '</div>'; });
  }

  /* -- custom modal for adding document requirement slots -- */
  function openAddDocumentModal(c, requestedDocsList, onSaved) {
    var ov = document.createElement('div');
    ov.id = 'ob-add-doc-modal';
    ov.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.65);z-index:99999;display:flex;align-items:center;justify-content:center;backdrop-filter:blur(3px);';
    
    var modal = document.createElement('div');
    modal.style.cssText = 'background:var(--bg2,#111827);border:1px solid var(--border,#2a3446);border-radius:14px;width:min(460px,92vw);padding:24px;box-shadow:0 20px 40px rgba(0,0,0,0.5);display:flex;flex-direction:column;gap:16px;color:var(--text,#e6edf7);font-family:inherit;';
    
    modal.innerHTML = 
      '<h3 style="margin:0;font-size:16px;font-weight:700;font-family:var(--font-d);">Add Document Requirement</h3>' +
      '<div style="display:flex;flex-direction:column;gap:6px;">' +
        '<label class="ob-lb" style="margin:0">Document</label>' +
        '<select class="ob-sel" id="adm-kind" style="margin:0">' +
          '<option value="">Custom document (type a name below)</option>' +
          ['List A', 'List B', 'List C', 'Other'].map(function (g) {
            return '<optgroup label="' + I9_GROUP_LABEL[g] + '">' + I9_DOC_TYPES.filter(function (d) { return d[2] === g; }).map(function (d) {
              return '<option value="' + d[0] + '">' + d[1] + '</option>';
            }).join('') + '</optgroup>';
          }).join('') +
        '</select>' +
      '</div>' +
      '<div style="display:flex;flex-direction:column;gap:6px;">' +
        '<label class="ob-lb" style="margin:0">Document Name / Label</label>' +
        '<input type="text" class="ob-in" id="adm-name" placeholder="e.g. NDA, Degree Certificate" autofocus>' +
      '</div>' +
      '<div style="display:flex;flex-direction:column;gap:6px;margin-top:4px;">' +
        '<label class="ob-chk" style="padding:0;margin:0"><input type="checkbox" id="adm-send" checked> Send to Candidate</label>' +
        '<label class="ob-chk" style="padding:0;margin:0;margin-top:8px"><input type="checkbox" id="adm-req"> Required (Mandatory)</label>' +
      '</div>' +
      '<div class="ob-err" id="adm-err" style="margin:0;min-height:0;font-size:12px;color:#ef4444;"></div>' +
      '<div style="display:flex;justify-content:flex-end;gap:10px;margin-top:8px;">' +
        '<button class="ob-btn" id="adm-cancel" style="padding:6px 14px;">Cancel</button>' +
        '<button class="ob-btn primary" id="adm-save" style="padding:6px 16px;">Add Slot</button>' +
      '</div>';
      
    ov.appendChild(modal);
    document.body.appendChild(ov);
    
    var nameInp = modal.querySelector('#adm-name');
    var kindSel = modal.querySelector('#adm-kind');
    kindSel.addEventListener('change', function () {
      var d = I9_DOC_TYPES.filter(function (x) { return x[0] === kindSel.value; })[0];
      if (d) nameInp.value = d[1];
    });
    var sendChk = modal.querySelector('#adm-send');
    var reqChk = modal.querySelector('#adm-req');
    var errDiv = modal.querySelector('#adm-err');
    var cancelBtn = modal.querySelector('#adm-cancel');
    var saveBtn = modal.querySelector('#adm-save');
    
    function close() {
      ov.remove();
    }
    
    cancelBtn.addEventListener('click', close);
    ov.addEventListener('click', function(e) { if (e.target === ov) close(); });
    
    nameInp.addEventListener('keydown', function(e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        saveBtn.click();
      } else if (e.key === 'Escape') {
        close();
      }
    });
    
    saveBtn.addEventListener('click', function() {
      var name = (nameInp.value || '').trim();
      if (!name) {
        errDiv.textContent = 'Document name is required.';
        return;
      }
      // An I-9 / E-Verify pick keeps its own type; anything else gets the same
      // custom_<slug> the server derives, so uploads always match this slot.
      var picked = I9_DOC_TYPES.filter(function (x) { return x[0] === kindSel.value; })[0];
      var typeKey = picked ? picked[0] : customDocSlug(name);
      if (!typeKey) { errDiv.textContent = 'The name needs at least one letter or number.'; return; }
      if (requestedDocsList.some(function (item) { return item.type === typeKey || item.label.toLowerCase() === name.toLowerCase(); })) {
        errDiv.textContent = 'A document slot with this name already exists.';
        return;
      }
      
      var newDocSlot = {
        type: typeKey,
        label: name,
        required: reqChk.checked,
        sendToCandidate: sendChk.checked
      };
      
      saveBtn.disabled = true;
      saveBtn.textContent = 'Adding...';
      
      api('/onboarding/candidates/' + c.id, {
        method: 'PATCH',
        body: { requestedDocs: requestedDocsList.concat(newDocSlot) }
      }).then(function (updatedCandidate) {
        toast('Document slot "' + name + '" added to checklist');
        onSaved(updatedCandidate.requestedDocs, newDocSlot);
        close();
      }).catch(function(err) {
        saveBtn.disabled = false;
        saveBtn.textContent = 'Add Slot';
        errDiv.textContent = err.message || 'Failed to add document slot.';
      });
    });
  }

  /* -- documents (drag & drop, multi-upload, versions) -- */
  function tabDocuments(el, c) {
    var ro = !can('onboarding.edit');
    api('/onboarding/candidates/' + c.id + '/documents').then(function (docs) {
      docs = docs || [];
      var have = {};
      docs.forEach(function (d) { have[d.docType] = d; });

      var circleCheck = '<span style="display:inline-block;width:14px;height:14px;border-radius:50%;background:#22c55e;color:#fff;text-align:center;line-height:14px;font-size:9px;margin-right:6px;font-weight:bold">✓</span>';
      var circleWarning = '<span style="display:inline-block;width:14px;height:14px;border-radius:50%;background:#ef4444;color:#fff;text-align:center;line-height:14px;font-size:9px;margin-right:6px;font-weight:bold">!</span>';
      var circleInfo = '<span style="display:inline-block;width:14px;height:14px;border-radius:50%;background:#64748b;color:#fff;text-align:center;line-height:14px;font-size:9px;margin-right:6px;font-weight:bold">-</span>';


      // Update the Documents tab badge with current upload count
      function updateTabBadge(count) {
        var tabBtn = document.getElementById('ob-tab-documents');
        if (tabBtn) {
          tabBtn.innerHTML = 'Documents' +
            (count > 0
              ? ' <span style="font-size:10px;background:#22c55e33;color:#4ade80;border:1px solid #22c55e66;border-radius:10px;padding:1px 6px;margin-left:3px;font-weight:600">' + count + '</span>'
              : '');
        }
      }
      updateTabBadge(docs.length);

      // Ensure requestedDocs array is initialized in candidate object
      var requestedDocsList = (c.requestedDocs && Array.isArray(c.requestedDocs) && c.requestedDocs.length > 0) ? c.requestedDocs : [
        {type: 'ssn', label: 'SSN', required: true, sendToCandidate: true},
        {type: 'driver_license', label: 'Driver License', required: false, sendToCandidate: true},
        {type: 'state_id', label: 'State ID', required: false, sendToCandidate: false},
        {type: 'visa', label: 'Visa (Work Authorization)', required: false, sendToCandidate: true},
        {type: 'i94', label: 'I-94', required: false, sendToCandidate: true},
        {type: 'passport', label: 'Passport', required: false, sendToCandidate: true}
      ];

      /* The action buttons are identical for fixed and custom documents. */
      function docActions(d) {
        var label = d.label || d.docType;
        if (label === 'ssn') label = 'SSN';
        else if (label === 'driver_license') label = 'Driver License';
        else if (label === 'state_id') label = 'State ID';
        else if (label === 'visa') label = 'Visa (Work Authorization)';
        else if (label === 'i94') label = 'I-94';
        else if (label === 'passport') label = 'Passport';
        return badge('v' + d.version + ' · ' + label, 'ok') +
          ' <button class="ob-btn" style="padding:3px 9px" data-dl="' + d.id + '">View</button>' +
          ' <button class="ob-btn" style="padding:3px 9px" data-hist="' + esc(d.docType) + '">History</button>' +
          (ro ? '' : ' <button class="ob-btn danger" style="padding:3px 9px" data-rm="' + d.id + '">Delete</button>');
      }

      // Render the checklist table
      var checklistRows = requestedDocsList.map(function (item, index) {
        var d = have[item.type] || have['custom_' + item.type] || have[item.type.toLowerCase().replace(/\s+/g, '_')];
        // If not found, check by label matching (case insensitive)
        if (!d) {
          d = docs.find(function (x) {
            return (x.label || '').toLowerCase() === (item.label || '').toLowerCase() ||
                   (x.docType || '').toLowerCase() === (item.type || '').toLowerCase();
          });
        }

        var chkRequired = '<input type="checkbox" class="chk-required" data-index="' + index + '"' + (item.required ? ' checked' : '') + (ro ? ' disabled' : '') + '>';
        var chkSend = '<input type="checkbox" class="chk-send" data-index="' + index + '"' + (item.sendToCandidate ? ' checked' : '') + (ro ? ' disabled' : '') + '>';

        var isSystem = ['ssn', 'driver_license', 'state_id', 'visa', 'i94', 'passport'].indexOf(item.type) !== -1;
        var delBtn = (isSystem || ro) ? '' : ' <button class="ob-btn danger" style="padding:2px 6px;margin-left:4px" data-del-checklist-idx="' + index + '">×</button>';

        // STATUS column — show circular tick symbol on upload, circular warning symbol when not uploaded
        var statusCell;
        if (d) {
          statusCell = circleCheck + badge('v' + d.version + ' · ' + esc(item.label), 'ok');
        } else if (!item.sendToCandidate) {
          statusCell = circleInfo + badge('Not requested', 'neutral');
        } else if (item.required) {
          statusCell = circleWarning + badge('Mandatory — not uploaded', 'err');
        } else {
          statusCell = circleWarning + badge('Optional — not uploaded', 'neutral');
        }

        // ACTION column — view/history/delete/upload
        var actionCell = d
          ? ('<button class="ob-btn" style="padding:3px 9px" data-dl="' + d.id + '">View</button>' +
             ' <button class="ob-btn" style="padding:3px 9px" data-hist="' + esc(d.docType) + '">History</button>' +
             (ro ? '' : ' <button class="ob-btn" style="padding:3px 9px" data-quick-upload="' + item.type + '" title="Upload new version">⬆ Replace</button>') +
             (ro ? '' : ' <button class="ob-btn danger" style="padding:3px 9px" data-rm="' + d.id + '">Delete</button>'))
             : (ro ? '<span class="ob-empty-val">-</span>' : '<button class="ob-btn primary" style="padding:3px 10px;font-size:12px" data-quick-upload="' + item.type + '" title="Upload ' + esc(item.label) + '">⬆ Upload File</button>');

        return '<tr>' +
          '<td style="vertical-align:middle">' +
            '<strong>' + esc(item.label) + '</strong>' +
            (item.required ? ' <span style="color:#ef4444;font-weight:700">*</span>' : '') +
            delBtn +
          '</td>' +
          '<td style="text-align:center;vertical-align:middle">' + chkSend + '</td>' +
          '<td style="text-align:center;vertical-align:middle">' + chkRequired + '</td>' +
          '<td style="vertical-align:middle;white-space:nowrap">' + statusCell + '</td>' +
          '<td style="vertical-align:middle;white-space:nowrap">' + actionCell + '</td>' +
          '</tr>';
      }).join('');

      var checklistTable = [
        '<div class="ob-box" style="margin-bottom:20px;padding:16px">',
        '  <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">',
        '    <h4 style="margin:0;font-size:15px">Onboarding Checklist &amp; Candidate Portal Uploads</h4>',
        (ro ? '' : '    <button class="ob-btn primary" id="btn-add-doc-name" style="padding:4px 12px">+ Add Document Name</button>'),
        '  </div>',
        '  <div style="overflow-x:auto;max-height:280px;overflow-y:auto;width:100%;max-width:100%;box-sizing:border-box">',
        '  <table class="ob-table" style="width:100%;margin-top:10px;border-collapse:collapse">',
        '    <thead>',
        '      <tr>',
        '        <th style="text-align:left;padding:8px 10px;width:auto">Document Type / Label</th>',
        '        <th style="text-align:center;width:110px;padding:8px 10px">Send to Candidate</th>',
        '        <th style="text-align:center;width:70px;padding:8px 10px">Required</th>',
        '        <th style="text-align:left;width:160px;padding:8px 10px">Status</th>',
        '        <th style="text-align:left;width:150px;padding:8px 10px">Action</th>',
        '      </tr>',
        '    </thead>',
        '    <tbody>',
        '       ' + (checklistRows || '<tr><td colspan="5" class="ob-empty">No documents configured.</td></tr>'),
        '    </tbody>',
        '  </table>',
        '  </div>',
        '</div>'
      ].join('\n');

      el.innerHTML =
        checklistTable +
        (ro ? '' :
          '<div class="ob-box" style="padding:16px;margin-top:16px">' +
            '<div style="margin-bottom:10px">' +
              '<label class="ob-lb" style="margin:0 0 6px;font-size:13px;font-weight:700;color:var(--text,#ffffff)">Select Document Type to Upload:</label>' +
              '<select class="ob-sel" id="ob-dtype" style="width:100%;margin:0;font-weight:600;background:var(--bg2,#141b26);border-color:var(--accent,#4f8ef7)">' +
                requestedDocsList.map(function (t) {
                  return '<option value="' + t.type + '">Upload as: ' + t.label + (t.required ? ' (required)' : ' (optional)') + '</option>';
                }).join('') +
                '<option value="' + CUSTOM_DOC_VALUE + '">Upload as: Custom document…</option>' +
              '</select>' +
            '</div>' +
            '<input class="ob-in" id="ob-dlabel" style="margin-bottom:10px;display:none" maxlength="' +
              MAX_DOC_LABEL + '" placeholder="Name this document (e.g. Work Permit), then choose the file below">' +
            '<div class="ob-dz" id="ob-dz"><div class="big">⬆</div>' +
            '<div id="ob-dz-txt"><b>Drag &amp; drop</b> files here, or click to choose</div>' +
            '<div class="ob-sub" style="margin:6px 0 0">PDF, Word, PNG or JPG · max ' + MAX_MB + ' MB each</div></div>' +
            '<input type="file" id="ob-file" accept=".pdf,.doc,.docx,.png,.jpg,.jpeg" multiple hidden>' +
            '<div class="ob-bar" id="ob-bar" style="display:none"><i></i></div>' +
            '<div class="ob-err" id="ob-de"></div>' +
          '</div>');

      // Event listener for adding custom doc type
      var addBtn = el.querySelector('#btn-add-doc-name');
      if (addBtn) {
        addBtn.addEventListener('click', function () {
          openAddDocumentModal(c, requestedDocsList, function(updatedDocs, newItem) {
            requestedDocsList = updatedDocs;
            c.requestedDocs = updatedDocs;
            renderTab();
          });
        });
      }

      // Event listener for deleting custom doc index
      el.querySelectorAll('[data-del-checklist-idx]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var idx = parseInt(btn.dataset.delChecklistIdx);
          askConfirm('Remove this document slot from the checklist? Any already uploaded file will remain in custom uploads.',
            { title: 'Remove document slot', yes: 'Remove', danger: true }, function () {
            requestedDocsList.splice(idx, 1);

            api('/onboarding/candidates/' + c.id, {
              method: 'PATCH',
              body: { requestedDocs: requestedDocsList }
            }).then(function (updatedCandidate) {
              toast('Document slot removed');
              c.requestedDocs = updatedCandidate.requestedDocs;
              renderTab();
            }).catch(function (err) { toast(err.message, 'error'); });
          });
        });
      });

      // Event listener for checkbox checklist saves
      function saveChecklist() {
        api('/onboarding/candidates/' + c.id, {
          method: 'PATCH',
          body: { requestedDocs: requestedDocsList }
        }).then(function (updatedCandidate) {
          c.requestedDocs = updatedCandidate.requestedDocs;
          toast('Checklist configurations updated');
        }).catch(function (err) { toast(err.message, 'error'); });
      }

      el.querySelectorAll('.chk-send').forEach(function (chk) {
        chk.addEventListener('change', function () {
          var idx = parseInt(chk.dataset.index);
          requestedDocsList[idx].sendToCandidate = chk.checked;
          // Update status cell live
          var row = chk.closest('tr');
          var statusTd = row ? row.cells[3] : null;
          if (statusTd) {
            var item = requestedDocsList[idx];
            var have2 = {}; docs.forEach(function(dd){ have2[dd.docType]=dd; });
            var doc2 = have2[item.type] || have2['custom_'+item.type];
            if (!doc2) statusTd.innerHTML = chk.checked
              ? (item.required ? circleWarning + badge('Mandatory — not uploaded','err') : circleWarning + badge('Optional — not uploaded','neutral'))
              : circleInfo + badge('Not requested','neutral');
          }
          // Rebuild upload dropdown
          var sel = el.querySelector('#ob-dtype');
          if (sel) {
            var prev = sel.value;
            sel.innerHTML = requestedDocsList.filter(function(t){ return t.sendToCandidate; }).map(function(t){
              return '<option value="'+t.type+'">Upload as: '+t.label+(t.required?' (required)':' (optional)')+'</option>';
            }).join('') + '<option value="'+CUSTOM_DOC_VALUE+'">Upload as: Custom document…</option>';
            sel.value = prev;
          }
          saveChecklist();
        });
      });

      el.querySelectorAll('.chk-required').forEach(function (chk) {
        chk.addEventListener('change', function () {
          var idx = parseInt(chk.dataset.index);
          requestedDocsList[idx].required = chk.checked;
          var item = requestedDocsList[idx];
          // Update label badge live
          var row = chk.closest('tr');
          if (row) {
            var labelTd = row.cells[0];
            var strong = labelTd ? labelTd.querySelector('strong') : null;
            if (strong) {
              // Remove any existing span/star elements after strong
              var next = strong.nextSibling;
              while (next) {
                var current = next;
                next = next.nextSibling;
                if (current.tagName === 'SPAN') {
                  current.remove();
                }
              }
              if (chk.checked) {
                var star = document.createElement('span');
                star.style.cssText = 'color:#ef4444;font-weight:700';
                star.textContent = ' *';
                strong.parentNode.insertBefore(star, strong.nextSibling);
              }
            }
            // Update status cell
            var statusTd = row.cells[3];
            var have2 = {}; docs.forEach(function(dd){ have2[dd.docType]=dd; });
            var doc2 = have2[item.type] || have2['custom_'+item.type];
            if (statusTd && !doc2 && item.sendToCandidate) {
              statusTd.innerHTML = chk.checked
                ? circleWarning + badge('Mandatory — not uploaded','err')
                : circleWarning + badge('Optional — not uploaded','neutral');
            }
          }
          // Update dropdown label
          var sel = el.querySelector('#ob-dtype');
          if (sel) {
            var opt = sel.querySelector('option[value="'+item.type+'"]');
            if (opt) opt.textContent = 'Upload as: '+item.label+(chk.checked?' (required)':' (optional)');
          }
          saveChecklist();
        });
      });

      el.querySelectorAll('[data-dl]').forEach(function (b) {
        b.addEventListener('click', function () { previewCandidateDoc(c.id, b.dataset.dl); });
      });

      el.querySelectorAll('[data-hist]').forEach(function (b) {
        b.addEventListener('click', function () {
          api('/onboarding/candidates/' + c.id + '/document-versions/' + b.dataset.hist)
            .then(function (vs) { showDocHistory(c.id, b.dataset.hist, vs); })
            .catch(function (e) { toast(e.message || 'Could not load the history', 'error'); });
        });
      });

      el.querySelectorAll('[data-rm]').forEach(function (b) {
        b.addEventListener('click', function () {
          askConfirm('Delete this document? The previous version is restored if there is one.',
            { title: 'Delete document', yes: 'Delete', danger: true }, function () {
            api('/onboarding/candidates/' + c.id + '/documents/' + b.dataset.rm, { method: 'DELETE' })
              .then(function () { toast('Document deleted'); renderTab(); })
              .catch(function (e) { toast(e.message, 'error'); });
          });
        });
      });

      // Event listener for row-level quick upload buttons
      el.querySelectorAll('[data-quick-upload]').forEach(function (btn) {
        btn.addEventListener('click', function (e) {
          e.stopPropagation();
          var type = btn.dataset.quickUpload;
          var sel = el.querySelector('#ob-dtype');
          var fileInp = el.querySelector('#ob-file');
          if (sel) {
            sel.value = type;
            syncLabelBox();
          }
          if (fileInp) fileInp.click();
        });
      });

      if (ro) return;
      var dz = el.querySelector('#ob-dz'), inp = el.querySelector('#ob-file');
      var dtype = el.querySelector('#ob-dtype'), dlabel = el.querySelector('#ob-dlabel');
      var dcustom = el.querySelector('#ob-dcustom');

      // The dropdown is the single source of truth for which mode we are in;
      // the button is a shortcut that selects (or clears) the custom option.
      function syncLabelBox() {
        var custom = dtype.value === CUSTOM_DOC_VALUE;
        dlabel.style.display = custom ? '' : 'none';
        inp.multiple = !custom;
        if (dcustom) {
          dcustom.textContent = custom ? '✕ Cancel custom' : '+ Add Custom Document';
          dcustom.classList.toggle('primary', custom);
        }
        var dzTxt = el.querySelector('#ob-dz-txt');
        if (dzTxt) {
          var opt = dtype.options[dtype.selectedIndex];
          var optText = opt ? opt.text.replace(/^Upload as:\s*/, '') : 'files';
          dzTxt.innerHTML = '<b>Drag &amp; drop</b> file for <span style="color:var(--accent,#4f8ef7);font-weight:700">' + esc(optText) + '</span> here, or click to choose';
        }
      }
      dtype.addEventListener('change', syncLabelBox);
      if (dcustom) {
        dcustom.addEventListener('click', function () {
          var wasCustom = dtype.value === CUSTOM_DOC_VALUE;
          dtype.value = wasCustom ? requestedDocsList[0].type : CUSTOM_DOC_VALUE;
          if (wasCustom) dlabel.value = '';
          syncLabelBox();
          if (!wasCustom) dlabel.focus();
        });
      }
      syncLabelBox();

      dz.addEventListener('click', function () { inp.click(); });
      dz.addEventListener('dragover', function (e) { e.preventDefault(); dz.classList.add('over'); });
      dz.addEventListener('dragleave', function () { dz.classList.remove('over'); });
      dz.addEventListener('drop', function (e) {
        e.preventDefault(); dz.classList.remove('over');
        upload(Array.prototype.slice.call(e.dataTransfer.files));
      });
      inp.addEventListener('change', function () {
        upload(Array.prototype.slice.call(inp.files));
      });

      function upload(files) {
        var errEl = el.querySelector('#ob-de');
        var docType = dtype.value;
        var isCustom = docType === CUSTOM_DOC_VALUE;
        var label = dlabel.value.trim();
        var bar = el.querySelector('#ob-bar'), fill = bar.querySelector('i');
        errEl.textContent = '';

        if (isCustom) {
          if (!label) { errEl.textContent = 'Name the document before uploading it.'; return; }
          if (files.length > 1) {
            errEl.textContent = 'Upload one file at a time when naming a custom document — ' +
              'a single drop of multiple files represents distinct categories.';
            return;
          }
        }
        var invalid = files.filter(function (f) { return !docMime(f); });
        if (invalid.length) {
          errEl.textContent = 'Only PDF, Word (DOC/DOCX), PNG or JPG files are allowed.';
          return;
        }
        var big = files.filter(function (f) { return f.size > MAX_MB * 1024 * 1024; });
        if (big.length) {
          errEl.textContent = 'Files must be smaller than ' + MAX_MB + ' MB.';
          return;
        }

        bar.style.display = '';
        fill.style.width = '0';
        var idx = 0;

        function nextFile() {
          if (idx >= files.length) {
            bar.style.display = 'none';
            toast('Uploaded ' + files.length + ' file(s)');
            renderTab();
            return;
          }
          var f = files[idx];
          var reader = new FileReader();
          reader.onload = function (e) {
            var base64 = e.target.result.split(',')[1];
            api('/onboarding/candidates/' + c.id + '/documents', {
              method: 'POST',
              body: {
                docType: docType,
                isCustom: isCustom,
                label: label,
                fileName: f.name,
                fileMime: docMime(f),
                fileData: base64,
              },
            }).then(function () {
              fill.style.width = Math.round(((idx + 1) / files.length) * 100) + '%';
              idx++;
              nextFile();
            }).catch(function (err) {
              bar.style.display = 'none';
              errEl.textContent = 'Failed to upload ' + f.name + ': ' + err.message;
            });
          };
          reader.readAsDataURL(f);
        }
        nextFile();
      }
    }).catch(function (e) { el.innerHTML = '<div class="ob-err">' + esc(e.message) + '</div>'; });
  }

  function readFile(f) {
    return new Promise(function (res, rej) {
      var r = new FileReader();
      r.onload = function () { res(String(r.result).split(',')[1]); };
      r.onerror = function () { rej(new Error('Could not read ' + f.name)); };
      r.readAsDataURL(f);
    });
  }

  /* -- HR verification -- */
  var CHECKS = [
    ['ssnVerified', 'SSN Verified'], ['driverLicenseVerified', 'Driver License Verified'],
    ['stateIdVerified', 'State ID Verified'], ['visaVerified', 'Visa Verified'],
    ['i94Verified', 'I-94 Verified'], ['passportVerified', 'Passport Verified'],
  ];
  /* The background-check areas this stage exists to cover. Kept apart from
     CHECKS: those confirm a document arrived, these confirm a check came back. */
  var BG_CHECKS = [
    ['identityVerified', 'Identity Verified'], ['educationVerified', 'Education Verified'],
    ['employmentVerified', 'Employment Verified'], ['addressVerified', 'Address Verified'],
    ['criminalVerified', 'Criminal History Verified'], ['referenceVerified', 'References Verified'],
  ];

  function tabVerification(el, c) {
    if (!can('onboarding.verify')) {
      el.innerHTML = '<div class="ob-empty">You do not have permission to verify documents.</div>';
      return;
    }
    api('/onboarding/candidates/' + c.id + '/verify').then(function (v) {
      v = v || {};
      var missing = v.missingDocuments || [];
      el.innerHTML =
        (missing.length
          ? '<div class="ob-panel" style="border-color:#ef4444;margin-bottom:16px">' +
            '<b style="color:#ef4444">Cannot approve yet</b><div class="ob-sub" style="margin:6px 0 0">Missing: ' +
            esc(missing.join(', ')) + '</div></div>'
          : '') +
        '<div class="ob-sub" style="margin:0 0 4px">Documents</div>' +
        CHECKS.map(function (k) {
          return '<label class="ob-chk"><input type="checkbox" data-v="' + k[0] + '"' +
                 (v[k[0]] ? ' checked' : '') + '> ' + k[1] + '</label>';
        }).join('') +
        '<div class="ob-sub" style="margin:12px 0 4px">Background verification</div>' +
        BG_CHECKS.map(function (k) {
          return '<label class="ob-chk"><input type="checkbox" data-v="' + k[0] + '"' +
                 (v[k[0]] ? ' checked' : '') + '> ' + k[1] + '</label>';
        }).join('') +
        // Custom documents get a tick-box each, keyed by docType. The list is
        // per-candidate, so unlike CHECKS it comes from the server.
        ((v.customDocuments || []).length
          ? '<div class="ob-sub" style="margin:12px 0 4px">Custom documents</div>' +
            v.customDocuments.map(function (d) {
              return '<label class="ob-chk"><input type="checkbox" data-cv="' + esc(d.docType) + '"' +
                     ((v.customVerified || {})[d.docType] ? ' checked' : '') + '> ' +
                     esc(d.label) + ' Verified</label>';
            }).join('')
          : '') +
        '<div style="margin-top:14px"><label class="ob-lb">Remarks</label>' +
        '<textarea class="ob-ta" id="hv-remarks">' + esc(v.remarks || '') + '</textarea></div>' +
        '<div class="ob-act">' +
          '<button class="ob-btn primary" id="hv-ok"' + (missing.length ? ' disabled title="Documents are missing"' : '') + '>Approve</button>' +
          '<button class="ob-btn danger" id="hv-no">Reject</button>' +
          '<button class="ob-btn" id="hv-save">Save Progress</button>' +
        '</div>' +
        '<div class="ob-err" id="hv-e"></div>' +
        (v.verifiedBy ? '<div class="ob-sub" style="margin-top:12px">Last updated by ' + esc(v.verifiedBy) +
          ' · ' + fmtDateTime(v.verifiedAt) + '</div>' : '');

      function submit(status) {
        var body = { status: status, remarks: el.querySelector('#hv-remarks').value };
        el.querySelectorAll('[data-v]').forEach(function (i) { body[i.dataset.v] = i.checked; });
        var cv = {};
        el.querySelectorAll('[data-cv]').forEach(function (i) { cv[i.dataset.cv] = i.checked; });
        body.customVerified = cv;
        api('/onboarding/candidates/' + c.id + '/verify', { method: 'POST', body: body })
          .then(function () { toast('Verification ' + status.toLowerCase()); refreshDetail(); })
          .catch(function (e) { el.querySelector('#hv-e').textContent = e.message; });
      }
      el.querySelector('#hv-ok').addEventListener('click', function () { submit('Approved'); });
      el.querySelector('#hv-no').addEventListener('click', function () { submit('Rejected'); });
      el.querySelector('#hv-save').addEventListener('click', function () { submit('Pending'); });
    });
  }

  /* -- manager approval -- */
  function tabApproval(el, c) {
    api('/onboarding/candidates/' + c.id + '/approve').then(function (hist) {
      hist = hist || [];
      var history = hist.length
        ? '<div class="ob-tl" style="margin-top:18px">' + hist.map(function (h) {
            return '<div class="ob-tl-i"><div class="e">' + esc(h.action) + '</div>' +
                   '<div class="m">' + esc(h.approver) + ' · ' + fmtDateTime(h.actedAt) +
                   (h.comments ? '<br>' + esc(h.comments) : '') + '</div></div>';
          }).join('') + '</div>'
        : '<div class="ob-sub" style="margin-top:16px;text-align:center">No decisions yet.</div>';

      if (!can('onboarding.approve')) {
        el.innerHTML = '<div style="display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:32px 16px;width:100%;box-sizing:border-box"><div class="ob-empty" style="padding:16px;display:inline-block;margin-bottom:8px">You do not have permission to approve.</div>' + history + '</div>';
        return;
      }
      el.innerHTML =
        '<div style="background:var(--bg3,#1c2433);border:1px solid var(--border,#2a3446);border-radius:10px;padding:14px;margin-bottom:16px">' +
          '<div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;color:var(--accent,#4f8ef7);margin-bottom:4px">Approval Type: Candidate Onboarding (Manager Sign-Off)</div>' +
          '<div style="font-size:13px;color:var(--text,#e6edf7);font-weight:600">Candidate: ' + esc(c.name || c.email) + ' · Current Status: ' + badge(c.status, statusKind(c.status)) + '</div>' +
          '<div class="ob-sub" style="margin:4px 0 0">Authorize candidate onboarding progress and sign-off on HR verification documents.</div>' +
        '</div>' +
        '<label class="ob-lb">Comments <span class="ob-sub" style="display:inline">(required to reject or return)</span></label>' +
        '<textarea class="ob-ta" id="ma-c" placeholder="Enter comments or notes for candidate approval / rejection..."></textarea>' +
        '<div class="ob-act" style="display:flex;gap:10px;flex-wrap:wrap">' +
          '<button class="ob-btn primary" id="ma-ok">✓ Approve Candidate Onboarding</button>' +
          '<button class="ob-btn danger" id="ma-no">✕ Reject Candidate Onboarding</button>' +
          '<button class="ob-btn" id="ma-ret">↩ Return for Correction</button>' +
        '</div><div class="ob-err" id="ma-e"></div>' + history;

      function act(action) {
        api('/onboarding/candidates/' + c.id + '/approve', {
          method: 'POST',
          body: { action: action, comments: el.querySelector('#ma-c').value },
        }).then(function () { toast('Candidate onboarding ' + action.toLowerCase()); refreshDetail(); })
          .catch(function (e) { el.querySelector('#ma-e').textContent = e.message; });
      }
      el.querySelector('#ma-ok').addEventListener('click', function () { act('Approved'); });
      el.querySelector('#ma-no').addEventListener('click', function () { act('Rejected'); });
      el.querySelector('#ma-ret').addEventListener('click', function () { act('Returned'); });
    });
  }

  /* -- IT assets -- */
  function tabAssets(el, c) {
    api('/onboarding/candidates/' + c.id + '/assets').then(function (list) {
      list = list || [];
      var ro = !can('onboarding.assets');
      var existing = list.length
        ? list.map(function (a) {
            return '<div class="ob-row"><span class="k">' +
              badge(a.assetSource, 'neutral') + ' ' + esc((a.assets || []).join(', ') || a.assetId || '—') +
              ((a.assets || []).length && a.assetId ? ' <span style="font-size:11px;font-family:ui-monospace,Menlo,Consolas,monospace">' + esc(a.assetId) + '</span>' : '') +
              (a.clientName ? '<br><span style="font-size:11px">' + esc(a.clientName) + '</span>' : '') +
              '</span><span class="v">' + badge(a.status, statusKind(a.status)) +
              (ro ? '' : ' <button class="ob-btn danger" style="padding:3px 9px" data-rma="' + a.id + '">Remove</button>') +
              '</span></div>';
          }).join('')
        : '<div class="ob-sub" style="margin-top:12px;text-align:center">No assets allocated yet.</div>';

      if (ro) {
        el.innerHTML = '<div style="display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:32px 16px;width:100%;box-sizing:border-box"><div class="ob-empty" style="padding:16px;display:inline-block;margin-bottom:8px">You do not have permission to allocate assets.</div>' + existing + '</div>';
        return;
      }

      el.innerHTML = existing +
        '<h3 style="margin:22px 0 12px;font-size:14px">Allocate Assets</h3>' +
        '<div class="ob-f">' +
          '<div><label class="ob-lb">Asset Source</label><select class="ob-sel" id="as-src">' +
            '<option>Eversoft</option><option>Client</option></select></div>' +
          '<div><label class="ob-lb">Status</label><select class="ob-sel" id="as-status">' +
            ASSET_STATUSES.map(function (s) { return '<option>' + s + '</option>'; }).join('') + '</select></div>' +
          '<div id="as-clientwrap" style="display:none"><label class="ob-lb">Client Name <span class="req">*</span></label>' +
            '<input class="ob-in" id="as-client"></div>' +
          '<div><label class="ob-lb">Asset Tag(s)</label><input class="ob-in" id="as-id" maxlength="120" placeholder="Pick from stock below, or type EVS-1042, EVS-1043"></div>' +
          '<div><label class="ob-lb">Issued Date</label><input type="date" class="ob-in" id="as-date"></div>' +
          '<div class="full" id="as-items"><label class="ob-lb">Assets</label>' +
            EVERSOFT_ASSETS.map(function (a) {
              return '<label class="ob-chk" style="display:inline-flex;margin-right:16px">' +
                     '<input type="checkbox" data-a="' + a + '"> ' + a + '</label>';
            }).join('') + '</div>' +
          // In-stock picker: what HR hands over is taken from (and recorded in) the IT asset register.
          '<div class="full" id="as-stockwrap" style="display:none"><label class="ob-lb">Pick from IT asset stock</label>' +
            '<input class="ob-in" id="as-stockq" placeholder="Search in-stock assets by tag, name or serial">' +
            '<div id="as-stock" style="margin-top:6px;max-height:190px;overflow:auto;border:1px solid var(--border2);border-radius:8px"></div>' +
            '<div style="font-size:11px;color:var(--text3);margin-top:4px">Picked assets are assigned to this candidate in IT Assets; tags not in the register are added to it.</div></div>' +
        '</div>' +
        '<div class="ob-act"><button class="ob-btn primary" id="as-save">Allocate</button></div>' +
        '<div class="ob-err" id="as-e"></div>';

      var src = el.querySelector('#as-src');
      src.addEventListener('change', function () {
        // Client-owned kit is tracked by client + asset ID, not by our checklist
        // — the server rejects unknown asset names for Eversoft sources anyway.
        var isClient = src.value === 'Client';
        el.querySelector('#as-clientwrap').style.display = isClient ? '' : 'none';
        el.querySelector('#as-items').style.display = isClient ? 'none' : '';
      });

      var picked = [];
      var CAT_ITEM = { laptop: 'Laptop', desktop: 'Desktop', monitor: 'Monitor', phone: 'Mobile', access_card: 'ID_Card', license: 'Software License' };
      var stockBox = el.querySelector('#as-stock'), stockQ = el.querySelector('#as-stockq'), stockTimer = null;
      function idTags() { return el.querySelector('#as-id').value.split(/[,;]+/).map(function (t) { return t.trim(); }).filter(Boolean); }
      function loadStock() {
        api('/assets/stock?q=' + encodeURIComponent(stockQ.value.trim())).then(function (d) {
          el.querySelector('#as-stockwrap').style.display = '';
          var rows = (d && d.assets) || [];
          var have = idTags().map(function (t) { return t.toLowerCase(); });
          stockBox.innerHTML = rows.length ? rows.map(function (a) {
            var on = have.indexOf(String(a.assetTag).toLowerCase()) !== -1;
            return '<button type="button" data-stk="' + esc(a.assetTag) + '" data-cat="' + esc(a.category) + '" style="display:flex;justify-content:space-between;gap:8px;width:100%;text-align:left;' +
              'background:' + (on ? 'var(--bg3)' : 'none') + ';border:none;border-bottom:1px solid var(--border);padding:7px 10px;color:var(--text);cursor:pointer;font:inherit;font-size:12.5px">' +
              '<span><b>' + esc(a.assetTag) + '</b> ' + esc(a.label) + (a.serialNumber ? ' <span style="color:var(--text3)">S/N ' + esc(a.serialNumber) + '</span>' : '') + '</span>' +
              '<span style="color:' + (on ? 'var(--success)' : 'var(--text3)') + '">' + (on ? 'Picked ✓' : esc(a.category.replace('_', ' '))) + '</span></button>';
          }).join('') : '<div style="padding:10px;font-size:12px;color:var(--text3)">No in-stock assets match.</div>';
          stockBox.querySelectorAll('[data-stk]').forEach(function (b) {
            b.addEventListener('click', function () {
              var tag = b.getAttribute('data-stk'), tags = idTags();
              var i = tags.map(function (t) { return t.toLowerCase(); }).indexOf(tag.toLowerCase());
              if (i === -1) {
                tags.push(tag); picked.push(tag);
                var item = CAT_ITEM[b.getAttribute('data-cat')];
                var box = item && el.querySelector('[data-a="' + item + '"]');
                if (box) box.checked = true;
              } else {
                tags.splice(i, 1);
                picked = picked.filter(function (t) { return t.toLowerCase() !== tag.toLowerCase(); });
              }
              el.querySelector('#as-id').value = tags.join(', ');
              loadStock();
            });
          });
        }).catch(function () { el.querySelector('#as-stockwrap').style.display = 'none'; });   // no register access: free text only
      }
      stockQ.addEventListener('input', function () { clearTimeout(stockTimer); stockTimer = setTimeout(loadStock, 250); });
      loadStock();

      el.querySelectorAll('[data-rma]').forEach(function (b) {
        b.addEventListener('click', function () {
          api('/onboarding/candidates/' + c.id + '/assets/' + b.dataset.rma, { method: 'DELETE' })
            .then(function () { toast('Allocation removed'); refreshDetail(); })
            .catch(function (e) { toast(e.message, 'error'); });
        });
      });

      el.querySelector('#as-save').addEventListener('click', function () {
        var assets = [];
        el.querySelectorAll('[data-a]').forEach(function (i) { if (i.checked) assets.push(i.dataset.a); });
        api('/onboarding/candidates/' + c.id + '/assets', {
          method: 'POST',
          body: {
            assetSource: src.value,
            clientName: el.querySelector('#as-client').value,
            assets: src.value === 'Client' ? [] : assets,
            assetId: el.querySelector('#as-id').value,
            assetTags: picked.filter(function (t) { return idTags().indexOf(t) !== -1; }),
            issuedDate: el.querySelector('#as-date').value || null,
            status: el.querySelector('#as-status').value,
          },
        }).then(function () { toast('Assets allocated'); refreshDetail(); })
          .catch(function (e) { el.querySelector('#as-e').textContent = e.message; });
      });
    });
  }

  /* -- payroll -- */
  function tabPayroll(el, c) {
    if (!can('onboarding.payroll')) {
      // Not just a hidden button: the server returns 403 on GET too, because
      // bank details are the one thing a Manager or IT Admin must never read.
      el.innerHTML = '<div class="ob-empty"><div class="big">🔒</div>' +
        'Bank details are restricted to Payroll Admins.</div>';
      return;
    }
    api('/onboarding/candidates/' + c.id + '/payroll').then(function (p) {
      p = p || {};
      el.innerHTML =
        '<div class="ob-f">' +
          '<div><label class="ob-lb">Bank Name <span class="req">*</span></label>' +
            '<input class="ob-in" id="pr-bank" value="' + esc(p.bankName || '') + '"></div>' +
          '<div><label class="ob-lb">Account Number <span class="req">*</span></label>' +
            '<input class="ob-in" id="pr-acct" placeholder="' +
            (p.hasAccountNumber ? esc(p.accountNumberMasked) + ' (enter to replace)' : 'Account number') + '"></div>' +
          '<div><label class="ob-lb">Routing Number <span class="req">*</span></label>' +
            '<input class="ob-in" id="pr-rout" value="' + esc(p.routingNumber || '') + '"></div>' +
          '<div><label class="ob-lb">Tax State <span class="req">*</span></label>' +
            '<input class="ob-in" id="pr-state" value="' + esc(p.taxState || '') + '"></div>' +
          '<div class="full"><label class="ob-chk"><input type="checkbox" id="pr-dd"' +
            (p.directDeposit ? ' checked' : '') + '> Direct deposit</label></div>' +
        '</div>' +
        '<div class="ob-act">' +
          '<button class="ob-btn primary" id="pr-done">Mark Completed</button>' +
          '<button class="ob-btn" id="pr-save">Save Progress</button>' +
        '</div><div class="ob-err" id="pr-e"></div>' +
        (p.status ? '<div class="ob-sub" style="margin-top:12px">Status: ' + esc(p.status) +
          (p.completedBy ? ' · ' + esc(p.completedBy) : '') + '</div>' : '');

      function submit(status) {
        var acct = el.querySelector('#pr-acct').value;
        var body = {
          status: status,
          bankName: el.querySelector('#pr-bank').value,
          routingNumber: el.querySelector('#pr-rout').value,
          taxState: el.querySelector('#pr-state').value,
          directDeposit: el.querySelector('#pr-dd').checked,
        };
        // The stored number never comes back from the API (it is masked), so an
        // empty box means "unchanged" — sending '' would wipe it.
        if (acct) body.accountNumber = acct;
        else if (p.hasAccountNumber) body.accountNumber = undefined;
        if (status === 'Completed' && !acct && !p.hasAccountNumber) {
          el.querySelector('#pr-e').textContent = 'accountNumber is required to complete payroll';
          return;
        }
        if (status === 'Completed' && !acct && p.hasAccountNumber) {
          el.querySelector('#pr-e').textContent =
            'Re-enter the account number to confirm completion.';
          return;
        }
        api('/onboarding/candidates/' + c.id + '/payroll', { method: 'PUT', body: body })
          .then(function () { toast('Payroll ' + status.toLowerCase()); refreshDetail(); })
          .catch(function (e) { el.querySelector('#pr-e').textContent = e.message; });
      }
      el.querySelector('#pr-done').addEventListener('click', function () { submit('Completed'); });
      el.querySelector('#pr-save').addEventListener('click', function () { submit('Pending'); });
    }).catch(function (e) {
      el.innerHTML = '<div class="ob-empty"><div class="big">🔒</div>' + esc(e.message) + '</div>';
    });
  }

  /* -- paper forms & candidate signatures (admin-side) -- */
  function tabForms(el, c) {
    if (!can('onboarding.edit')) {
      el.innerHTML = '<div class="ob-empty">You do not have permission to manage onboarding forms.</div>';
      return;
    }

    function isAdmin() {
      try {
        var sess = JSON.parse(localStorage.getItem('hrms_session') || '{}');
        var role = (sess.role || '').toLowerCase();
        return role === 'admin' || role.indexOf('admin') !== -1;
      } catch (_) {
        return false;
      }
    }

    var portalLink = c.portalToken
      ? (window.location.protocol + '//' + window.location.host + '/onboarding/fill?token=' + c.portalToken)
      : '';

    // Fetch template forms, candidate submissions, and candidate uploaded docs
    Promise.all([
      api('/onboarding/forms'),
      api('/onboarding/candidates/' + c.id + '/submissions'),
      api('/onboarding/candidates/' + c.id + '/documents')
    ]).then(function (results) {
      var templates = results[0] || [];
      var submissions = results[1] || [];
      var docs = results[2] || [];
      
      var subsMap = {};
      submissions.forEach(function (s) { subsMap[s.formId] = s; });

      // Which candidate-facing documents were requested (sendToCandidate), and
      // which of them have actually arrived — one matcher reused for both the
      // counter and the rows so the two can never disagree.
      var activeChecklistDocs = (c.requestedDocs || []).filter(function (item) { return item.sendToCandidate; });
      function docMatch(item) {
        return docs.find(function (d) {
          return d.docType === item.type ||
                 d.docType === 'custom_' + item.type ||
                 (d.label || '').toLowerCase() === (item.label || '').toLowerCase();
        });
      }

      var formsDone = templates.filter(function (f) { return subsMap[f.id]; }).length;
      var formsTotal = templates.length;
      var docsDone = activeChecklistDocs.filter(docMatch).length;
      var docsTotal = activeChecklistDocs.length;
      var doneItems = formsDone + docsDone;
      var totalItems = formsTotal + docsTotal;
      var pct = totalItems ? Math.round(doneItems / totalItems * 100) : 0;

      // A count pill for a section header — green once everything is in.
      function countPill(done, total) {
        if (!total) return badge('none', 'neutral');
        return badge(done + ' / ' + total + (done >= total ? ' ✓' : ''), done >= total ? 'ok' : 'warn');
      }

      var submissionsList = templates.map(function (f) {
        var sub = subsMap[f.id];
        var actionBtns = '';
        if (sub) {
          actionBtns =
            ' <button class="ob-btn" style="padding:3px 9px" data-view-pdf="' + sub.id + '">View Signed PDF</button>' +
            (sub.mode === 'digital' ? ' <button class="ob-btn" style="padding:3px 9px" data-view-data="' + sub.id + '">View Data</button>' : '');
        }
        return '<div class="ob-row">' +
          '<span class="k">' + esc(f.name) + '</span>' +
          '<span class="v">' +
            (sub ? badge('Completed (' + sub.mode + ')', 'ok') + actionBtns : badge('Pending', 'warn')) +
          '</span></div>';
      }).join('');

      var checklistDocsHtml = activeChecklistDocs.map(function (item) {
        var match = docMatch(item);
        var actionBtns = match
          ? ' <button class="ob-btn" style="padding:3px 9px" data-dl="' + match.id + '">View</button>' : '';
        return '<div class="ob-row">' +
          '<span class="k">' + esc(item.label) + (item.required ? ' <span style="color:#ef4444">*</span>' : '') + '</span>' +
          '<span class="v">' +
            (match ? badge('Uploaded', 'ok') + actionBtns : badge('Awaiting upload', 'warn')) +
          '</span></div>';
      }).join('');

      var templatesList = templates.map(function (f) {
        return '<div class="ob-row">' +
          '<span class="k">' + esc(f.name) + ' (' + esc(f.fileName) + ')</span>' +
          '<span class="v">' +
            (f.isActive ? badge('Active', 'ok') : badge('Inactive', 'neutral')) +
            (isAdmin() ? ' <button class="ob-btn danger" style="padding:3px 9px" data-del-tmpl="' + f.id + '">Delete</button>' : '') +
          '</span></div>';
      }).join('');

      // Portal link state: how long the link lasts, in friendly terms.
      function expiryLabel(s) {
        if (!s) return '';
        var d = new Date(s.slice(0, 10) + 'T00:00:00');
        if (isNaN(d.getTime())) return '';
        var days = Math.ceil((d.getTime() - Date.now()) / 86400000);
        var nice = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
        if (days < 0) return 'link expired ' + nice;
        if (days === 0) return 'link expires today';
        return 'expires in ' + days + ' day' + (days === 1 ? '' : 's') + ' · ' + nice;
      }
      var expInfo = expiryLabel(c.portalTokenExpiresAt);

      // Collapsible section — native <details> so it needs no JS. Open by
      // default keeps operational content visible; the admin drawer ships
      // closed so setup controls stay out of the daily flow.
      function section(title, pill, body, opts) {
        opts = opts || {};
        return '<details class="ob-sec"' + (opts.closed ? '' : ' open') +
          ' style="margin-bottom:14px;overflow:hidden">' +
          '<summary style="cursor:pointer;padding:12px 16px;display:flex;align-items:center;gap:10px;' +
            'font-weight:600">' +
            '<span style="flex:1">' + esc(title) + '</span>' + (pill || '') +
          '</summary>' +
          '<div style="padding:8px 16px 14px">' + body + '</div>' +
        '</details>';
      }

      el.innerHTML =
        // ── Header: portal link fused with live progress ──
        '<div class="ob-box" style="margin-bottom:16px;padding:16px 18px;border-radius:14px">' +
          '<div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap">' +
            '<h4 style="margin:0;flex:1">Onboarding Portal</h4>' +
            (portalLink ? badge('Link active', 'ok') : badge('Not sent yet', 'neutral')) +
          '</div>' +
          '<div style="margin:12px 0 4px;display:flex;align-items:center;gap:10px">' +
            '<div style="flex:1;height:8px;border-radius:99px;background:var(--border,#2a3446);overflow:hidden">' +
              '<div style="height:100%;width:' + pct + '%;background:#0f9d58;transition:width .3s"></div>' +
            '</div>' +
            '<span class="ob-sub" style="white-space:nowrap;font-weight:600">' + doneItems + ' / ' + totalItems + ' complete</span>' +
          '</div>' +
          '<div class="ob-sub" style="margin-bottom:12px">' +
            docsDone + '/' + docsTotal + ' documents uploaded · ' + formsDone + '/' + formsTotal + ' forms signed' +
            (expInfo ? ' · ' + esc(expInfo) : '') +
          '</div>' +
          '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
            '<button class="ob-btn primary" id="btn-send-portal">' +
              (portalLink ? 'Resend invite' : 'Send portal link') + '</button>' +
            (portalLink ? '<button class="ob-btn" id="btn-copy-link">Copy link</button>' : '') +
          '</div>' +
          (portalLink
            ? '<input class="ob-in" id="portal-url" style="margin-top:10px;font-family:monospace;font-size:11px" ' +
              'value="' + esc(portalLink) + '" readonly onClick="this.select()">'
            : '') +
        '</div>' +

        // ── Documents requested ──
        section('Documents requested', countPill(docsDone, docsTotal),
          checklistDocsHtml ||
            '<div class="ob-empty" style="padding:10px">No documents are set to be requested from the candidate. ' +
            'Configure the checklist under Manage below.</div>') +

        // ── Forms to sign ──
        section('Forms to sign', countPill(formsDone, formsTotal),
          submissionsList ||
            '<div class="ob-empty" style="padding:10px">No forms assigned yet. Upload a template under Manage below.</div>') +

        // ── Admin: templates & management (collapsed) ──
        (isAdmin()
          ? section('⚙ Manage form templates', badge('Admin', 'neutral'),
              '<div class="ob-sub" style="margin:0 0 8px">Blank PDF templates assigned to every candidate.</div>' +
              (templatesList || '<div class="ob-empty" style="padding:10px">No blank form templates uploaded yet.</div>') +
              '<div style="margin-top:14px;padding-top:14px;border-top:1px solid var(--border,#2a3446)">' +
                '<div class="ob-lb" style="margin-bottom:8px">Upload a new blank form template (PDF)</div>' +
                '<div class="ob-f">' +
                  '<div class="full"><label class="ob-lb">Form name (e.g. W-4, Direct Deposit)</label>' +
                    '<input class="ob-in" id="new-tmpl-name" placeholder="Enter form name"></div>' +
                  '<div class="full"><label class="ob-lb">Form PDF file</label>' +
                    '<input type="file" class="ob-in" id="new-tmpl-file" accept=".pdf"></div>' +
                '</div>' +
                '<button class="ob-btn primary" style="margin-top:12px" id="btn-upload-tmpl">Upload template</button>' +
                '<div class="ob-err" id="tmpl-err"></div>' +
              '</div>',
              { closed: true })
          : '');

      // Event handlers for templates list
      if (isAdmin()) {
        el.querySelectorAll('[data-del-tmpl]').forEach(function (b) {
          b.addEventListener('click', function () {
            askConfirm('Delete this form template? Active candidates will no longer be assigned this form.',
              { title: 'Delete form template', yes: 'Delete', danger: true }, function () {
              api('/onboarding/forms/' + b.dataset.delTmpl, { method: 'DELETE' })
                .then(function () { toast('Template deleted'); renderTab(); })
                .catch(function (err) { toast(err.message, 'error'); });
            });
          });
        });
      }

      // Event handlers to view uploaded checklist documents
      el.querySelectorAll('[data-dl]').forEach(function (b) {
        b.addEventListener('click', function () { previewCandidateDoc(c.id, b.dataset.dl); });
      });

      // Event handlers for viewing signed PDF
      el.querySelectorAll('[data-view-pdf]').forEach(function (b) {
        b.addEventListener('click', function () {
          api('/onboarding/candidates/' + c.id + '/submissions/' + b.dataset.viewPdf + '/pdf')
            .then(function (sub) {
              showDocModal({ fileData: sub && sub.fileData, fileMime: (sub && sub.fileMime) || 'application/pdf',
                             fileName: (sub && sub.fileName) || 'Signed form.pdf', docType: 'Signed form' });
            }).catch(function (err) { toast(err.message, 'error'); });
        });
      });

      // Event handlers for viewing filled data
      el.querySelectorAll('[data-view-data]').forEach(function (b) {
        b.addEventListener('click', function () {
          var sub = subsMap[b.dataset.viewData];
          if (sub) {
            showInfoModal('Submitted answers', '',
              '<pre style="margin:0;white-space:pre-wrap;word-break:break-word;font-size:12.5px;line-height:1.55;color:var(--text,#fff)">' +
              esc(JSON.stringify(sub.filledData, null, 2)) + '</pre>', true);
          }
        });
      });

      // Copy the portal URL to the clipboard, with a select-and-copy fallback
      // for browsers that block the async clipboard API.
      var copyBtn = el.querySelector('#btn-copy-link');
      if (copyBtn) copyBtn.addEventListener('click', function () {
        var url = (el.querySelector('#portal-url') || {}).value || portalLink;
        function done() { toast('Portal link copied'); }
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(url).then(done).catch(function () {
            var i = el.querySelector('#portal-url'); if (i) { i.select(); document.execCommand('copy'); done(); }
          });
        } else {
          var i = el.querySelector('#portal-url'); if (i) { i.select(); document.execCommand('copy'); done(); }
        }
      });

      // Send Link
      el.querySelector('#btn-send-portal').addEventListener('click', function () {
        var btn = this;
        btn.disabled = true;
        btn.textContent = 'Sending email invite…';
        api('/onboarding/candidates/' + c.id + '/send-portal-link', { method: 'POST' })
          .then(function (res) {
            btn.disabled = false;
            btn.textContent = 'Resend invite';
            if (res && res.emailSent === false && res.warning) {
              toast('Portal link generated! (' + res.warning + ')', 'warn');
            } else {
              toast('Portal invitation link emailed to candidate!');
            }
            refreshDetail();
          })
          .catch(function (err) {
            btn.disabled = false;
            btn.textContent = portalLink ? 'Resend invite' : 'Send portal link';
            toast('Failed to process invite: ' + err.message, 'error');
            refreshDetail();
          });
      });

      // Upload template
      if (isAdmin()) {
        el.querySelector('#btn-upload-tmpl').addEventListener('click', function () {
          var name = el.querySelector('#new-tmpl-name').value.trim();
          var fileInp = el.querySelector('#new-tmpl-file');
          var errEl = el.querySelector('#tmpl-err');
          errEl.textContent = '';

          if (!name) { errEl.textContent = 'Form name is required.'; return; }
          var file = fileInp.files[0];
          if (!file) { errEl.textContent = 'Please choose a PDF file template.'; return; }

          var btn = this;
          btn.disabled = true;
          btn.textContent = 'Uploading template…';

          var reader = new FileReader();
          reader.onload = function (e) {
            var base64 = e.target.result.split(',')[1];
            api('/onboarding/forms', {
              method: 'POST',
              body: {
                name: name,
                fileData: base64,
                fileName: file.name,
                fileMime: file.type,
                schema: []
              }
            }).then(function () {
              toast('Template uploaded successfully!');
              renderTab();
            }).catch(function (err) {
              btn.disabled = false;
              btn.textContent = 'Upload Template Form';
              errEl.textContent = err.message;
            });
          };
          reader.readAsDataURL(file);
        });
      }

    }).catch(function (err) {
      el.innerHTML = '<div class="ob-empty">' + esc(err.message) + '</div>';
    });
  }

  /* -- timeline -- */
  function tabTimeline(el, c) {

    el.innerHTML = '<div class="ob-skel" style="height:80px"></div>';
    api('/onboarding/candidates/' + c.id + '/timeline').then(function (logs) {
      logs = logs || [];
      if (!logs.length) { el.innerHTML = '<div class="ob-empty">No activity yet.</div>'; return; }
      el.innerHTML = '<div class="ob-tl">' + logs.map(function (l) {
        return '<div class="ob-tl-i">' +
          '<div class="e">' + esc(l.event) + '</div>' +
          '<div class="m">' + fmtDateTime(l.createdAt) + ' · ' + esc(l.actorName || l.actorEmail || 'system') +
          (l.comments ? '<br>' + esc(l.comments) : '') + '</div></div>';
      }).join('') + '</div>';
    });
  }

  /* ── custom field rendering (shared by the New Candidate form & preview) ── */
  var FIELD_TYPES = [
    ['text', 'Text'], ['textarea', 'Text Area'], ['number', 'Number'],
    ['date', 'Date'], ['email', 'Email'], ['phone', 'Phone'], ['url', 'URL'],
    ['select', 'Dropdown'], ['multiselect', 'Multi Select'], ['radio', 'Radio'],
    ['checkbox', 'Checkbox'],
  ];
  var OPTION_TYPES = { select: 1, multiselect: 1, radio: 1 };

  function slug(s) {
    return String(s || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  }

  /* One custom field's input. Carries data-ck (key) + data-ct (type) so
     collectCustom() can gather values by key. Used live in the New Candidate
     modal and, read-only, in the builder preview. */
  function customFieldInput(f, value) {
    var id = 'ncf-' + f.key;
    var req = f.required ? ' <span class="req">*</span>' : '';
    var help = f.help ? '<div class="ob-sub" style="margin:4px 0 0">' + esc(f.help) + '</div>' : '';
    var ph = esc(f.placeholder || '');
    var da = ' data-ck="' + esc(f.key) + '" data-ct="' + f.type + '"';
    var input;

    if (f.type === 'textarea') {
      input = '<textarea class="ob-ta" id="' + id + '"' + da + ' placeholder="' + ph + '">' + esc(value || '') + '</textarea>';
    } else if (f.type === 'select') {
      input = '<select class="ob-sel" id="' + id + '"' + da + '><option value="">Select…</option>' +
        (f.options || []).map(function (o) {
          return '<option value="' + esc(o.value) + '"' + (value === o.value ? ' selected' : '') + '>' + esc(o.label) + '</option>';
        }).join('') + '</select>';
    } else if (f.type === 'multiselect') {
      var vals = Array.isArray(value) ? value : [];
      input = '<select class="ob-sel" id="' + id + '"' + da + ' multiple size="' +
        Math.min(Math.max((f.options || []).length, 2), 5) + '">' +
        (f.options || []).map(function (o) {
          return '<option value="' + esc(o.value) + '"' + (vals.indexOf(o.value) !== -1 ? ' selected' : '') + '>' + esc(o.label) + '</option>';
        }).join('') + '</select>' +
        '<div class="ob-sub" style="margin:3px 0 0">Ctrl/Cmd-click for multiple</div>';
    } else if (f.type === 'radio') {
      input = '<div' + da + ' id="' + id + '">' + (f.options || []).map(function (o) {
        return '<label class="ob-chk" style="display:inline-flex;margin-right:14px">' +
          '<input type="radio" name="' + id + '" value="' + esc(o.value) + '"' + (value === o.value ? ' checked' : '') + '> ' + esc(o.label) + '</label>';
      }).join('') + '</div>';
    } else if (f.type === 'checkbox') {
      return '<div class="' + (f.width === 'half' ? '' : 'full') + '"><label class="ob-chk">' +
        '<input type="checkbox" id="' + id + '"' + da + (value ? ' checked' : '') + '> ' + esc(f.label) + '</label>' + help + '</div>';
    } else {
      var t = f.type === 'number' ? 'number' : f.type === 'date' ? 'date' :
        f.type === 'email' ? 'email' : f.type === 'url' ? 'url' : f.type === 'phone' ? 'tel' : 'text';
      input = '<input class="ob-in" id="' + id + '"' + da + ' type="' + t + '" placeholder="' + ph + '" value="' + esc(value == null ? '' : value) + '">';
    }
    return '<div class="' + (f.width === 'half' ? '' : 'full') + '">' +
      '<label class="ob-lb">' + esc(f.label) + req + '</label>' + input + help + '</div>';
  }

  /* Render the admin-built sections (headers + fields) as one form body.

     Core fields are skipped: they map to real columns and each form renders
     them with its own bespoke input (the work-auth type dropdown drives the
     rest of the tab, for instance), so emitting them here would duplicate
     them. Mirrors the server's form_fields(include_core=False). */
  function renderCustomSections(sections, values) {
    values = values || {};
    return (sections || []).map(function (s) {
      var fields = (s.fields || []).filter(function (f) { return !f.core; }).map(function (f) {
        return customFieldInput(f, values[f.key]);
      }).join('');
      if (!fields) return '';
      var head = s.title
        ? '<div class="full" style="border-top:1px solid var(--border,#2a3446);margin-top:6px;padding-top:14px">' +
          '<div class="ob-lb" style="font-size:13px;color:var(--text,#e6edf7)">' + esc(s.title) + '</div></div>'
        : '';
      return head + fields;
    }).join('');
  }

  function collectCustom(scope) {
    var out = {};
    scope.querySelectorAll('[data-ck]').forEach(function (i) {
      var key = i.getAttribute('data-ck'), t = i.getAttribute('data-ct');
      if (t === 'checkbox') { out[key] = i.checked; return; }
      if (t === 'multiselect') {
        var vals = Array.prototype.slice.call(i.selectedOptions || []).map(function (o) { return o.value; });
        if (vals.length) out[key] = vals;
        return;
      }
      if (t === 'radio') {
        var picked = i.querySelector('input[type=radio]:checked');
        if (picked) out[key] = picked.value;
        return;
      }
      if (i.value !== '') out[key] = i.value;
    });
    return out;
  }

  function flattenSections(sections) {
    var out = [];
    (sections || []).forEach(function (s) { (s.fields || []).forEach(function (f) { out.push(f); }); });
    return out;
  }

  /* The full Candidate Form Builder engine (hrms-onboarding-form-builder.js)
     owns the New Candidate form and the builder — exactly like the Job Post
     builder owns Post-a-Job. These wrappers prefer the engine and fall back to
     the lightweight modal/builder below if it failed to load. */
  function onbOpenForm() {
    if (window.__hrmsOnbForm) return window.__hrmsOnbForm.openForm();
    openNewModal();
  }
  function onbOpenBuilder() {
    if (window.__hrmsOnbForm) return window.__hrmsOnbForm.openBuilder();
    openFormBuilder();
  }

  /* ── new candidate modal (fallback if the engine is unavailable) ────────── */
  /* GENDERS list for the candidate modal's Gender dropdown (kept from feature/onboarding). */
  var GENDERS = ['', 'Male', 'Female', 'Other', 'Prefer not to say'];

  /* ── candidate modal (create + edit) ──────────────────────────────────────
     One form serves both flows. With no argument it creates (Create Candidate,
     with an initial Status); passed a candidate object it edits (Save Changes,
     PATCH). Kept from feature/onboarding for its full fixed-field set (DOB,
     gender, address, manager, work location) and edit support, with develop's
     admin-built custom fields grafted in below the fixed fields. */
  function openCandidateModal(existing) {
    var isEdit = !!existing;
    var d = existing || {};
    var formFields = [];   // flat non-core custom-field defs, for required-validation

    function field(id, label, req, type, val) {
      return '<div><label class="ob-lb">' + label + (req ? ' <span class="req">*</span>' : '') + '</label>' +
             '<input class="ob-in" id="nc-' + id + '"' + (type ? ' type="' + type + '"' : '') +
             ' value="' + esc(val || '') + '"></div>';
    }
    function heading(t) {
      return '<div class="ob-lb full" style="font-size:13px;margin:6px 0 2px;color:var(--text,#e6edf7)">' + t + '</div>';
    }

    var ov = document.createElement('div');
    ov.id = 'ob-cand-modal';
    ov.className = 'ob-ov';
    ov.style.alignItems = 'center';
    ov.style.justifyContent = 'center';

    ov.innerHTML =
      '<div class="ob-dw" style="width:min(680px,100%);height:auto;max-height:90vh;border-radius:14px;border:1px solid var(--border,#2a3446)">' +
        '<div class="ob-dw-h"><h3>' + (isEdit ? 'Edit Candidate' : 'New Candidate') + '</h3>' +
          '<button class="ob-x" id="nc-x">×</button></div>' +
        '<div class="ob-dw-b">' +
        (isEdit && d.candidateCode
          ? '<div class="ob-sub" style="margin-top:0">Candidate Code: <b>' + esc(d.candidateCode) + '</b></div>' : '') +
        '<div class="ob-f">' +
          heading('Personal Information') +
          field('first', 'First Name', 1, '', d.firstName) +
          field('last', 'Last Name', 0, '', d.lastName) +
          field('email', 'Email', 1, 'email', d.email) +
          field('phone', 'Phone', 0, '', d.phone) +
          field('dob', 'Date of Birth', 0, 'date', d.dob) +
          '<div><label class="ob-lb">Gender</label><select class="ob-sel" id="nc-gender">' +
            GENDERS.map(function (g) {
              return '<option value="' + g + '"' + (d.gender === g ? ' selected' : '') + '>' + (g || 'Select…') + '</option>';
            }).join('') + '</select></div>' +
          '<div class="full"><label class="ob-lb">Address</label>' +
            '<textarea class="ob-ta" id="nc-address">' + esc(d.address || '') + '</textarea></div>' +
          heading('Professional Information') +
          field('title', 'Designation', 0, '', d.jobTitle) +
          field('dept', 'Department', 0, '', d.department) +
          field('manager', 'Manager', 0, '', d.manager) +
          field('location', 'Work Location', 0, '', d.workLocation) +
          field('client', 'Client', 0, '', d.client) +
          field('vendor', 'Vendor', 0, '', d.vendor) +
          field('recruiter', 'Recruiter', 0, '', d.recruiter || (isEdit ? '' : sessionEmail())) +
          field('join', 'Joining Date', 0, 'date', d.joiningDate) +
          '<div><label class="ob-lb">Status</label><select class="ob-sel" id="nc-status">' +
            CAND_STATUSES.map(function (s) {
              return '<option' + ((d.status || 'Draft') === s ? ' selected' : '') + '>' + s + '</option>';
            }).join('') + '</select></div>' +
          '<div class="full" id="nc-custom"></div>' +
        '</div>' +
        '<div class="ob-act">' +
          (isEdit
            ? '<button class="ob-btn primary" id="nc-savechanges">Save Changes</button>'
            : '<button class="ob-btn primary" id="nc-save">Create Candidate</button>') +
          '<button class="ob-btn" id="nc-cancel">Cancel</button>' +
          (can('onboarding.settings')
            ? '<button class="ob-btn" id="nc-fields" style="margin-left:auto">⚙ Edit Form</button>' : '') +
        '</div>' +
        '<div class="ob-err" id="nc-e"></div></div>' +
      '</div>';
    document.body.appendChild(ov);

    function close() { ov.remove(); }
    ov.addEventListener('click', function (e) { if (e.target === ov) close(); });
    ov.querySelector('#nc-x').addEventListener('click', close);
    ov.querySelector('#nc-cancel').addEventListener('click', close);

    var fbtn = ov.querySelector('#nc-fields');
    if (fbtn) fbtn.addEventListener('click', function () { close(); openFormBuilder(); });

    // Admin-built custom fields (develop): render into the placeholder, prefilled
    // on edit. Fetched lazily so the fixed form shows instantly.
    api('/onboarding/field-config').then(function (cfg) {
      var sections = (cfg && cfg.sections) || [];
      formFields = flattenSections(sections).filter(function (f) { return !f.core; });
      var box = ov.querySelector('#nc-custom');
      if (box) box.innerHTML = renderCustomSections(sections, isEdit ? (d.customFields || {}) : {});
    }).catch(function () {});

    var e = ov.querySelector('#nc-e');
    var v = function (id) { return ov.querySelector('#nc-' + id).value.trim(); };

    function collect() {
      return {
        firstName: v('first'), lastName: v('last'), email: v('email'), phone: v('phone'),
        dob: v('dob') || null, gender: ov.querySelector('#nc-gender').value, address: v('address'),
        jobTitle: v('title'), department: v('dept'), manager: v('manager'),
        workLocation: v('location'), client: v('client'), vendor: v('vendor'),
        recruiter: v('recruiter'), joiningDate: v('join') || null,
        status: ov.querySelector('#nc-status').value,
        customFields: collectCustom(ov),
      };
    }
    function valid() {
      if (!v('first')) { e.textContent = 'First name is required.'; return false; }
      if (!v('email')) { e.textContent = 'Email is required.'; return false; }
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v('email'))) { e.textContent = 'Enter a valid email address.'; return false; }
      if (v('dob') && v('dob') > new Date().toISOString().slice(0, 10)) {
        e.textContent = 'Date of birth cannot be in the future.'; return false;
      }
      var custom = collectCustom(ov);
      for (var i = 0; i < formFields.length; i++) {
        var f = formFields[i];
        if (f.required && (custom[f.key] === undefined || custom[f.key] === '' ||
            (Array.isArray(custom[f.key]) && !custom[f.key].length))) {
          e.textContent = f.label + ' is required.'; return false;
        }
      }
      return true;
    }

    if (isEdit) {
      var save = ov.querySelector('#nc-savechanges');
      save.addEventListener('click', function () {
        if (!valid()) return;
        save.disabled = true; e.textContent = '';
        api('/onboarding/candidates/' + existing.id, { method: 'PATCH', body: collect() })
          .then(function () {
            close();
            toast('Candidate updated');
            if (state.detail && state.detail.id === existing.id) refreshDetail();
            else loadCandidates();
          })
          .catch(function (err) { save.disabled = false; e.textContent = err.message; });
      });
    } else {
      var saveBtn = ov.querySelector('#nc-save');
      saveBtn.addEventListener('click', function () {
        if (!valid()) return;
        saveBtn.disabled = true; e.textContent = '';
        api('/onboarding/candidates', { method: 'POST', body: collect() })
          .then(function (c) {
            close();
            toast('Candidate created');
            loadCandidates();
            openDetail(c.id, 'overview');   // open the new candidate's profile
          })
          .catch(function (err) { saveBtn.disabled = false; e.textContent = err.message; });
      });
    }
  }

  function openNewModal() {
    // Fetch the admin-built form first, so it reflects the current schema.
    api('/onboarding/field-config').then(function (cfg) {
      renderNewModal((cfg && cfg.sections) || []);
    }).catch(function () { renderNewModal([]); });
  }

  function renderNewModal(sections) {
    var fields = flattenSections(sections);
    var ov = document.createElement('div');
    ov.id = ID.modal;
    ov.className = 'ob-ov';
    ov.style.alignItems = 'center';
    ov.style.justifyContent = 'center';

    ov.innerHTML =
      '<div class="ob-dw" style="width:min(640px,100%);height:auto;max-height:90vh;border-radius:14px;border:1px solid var(--border,#2a3446)">' +
        '<div class="ob-dw-h"><h3>New Candidate</h3><button class="ob-x" id="nc-x">×</button></div>' +
        '<div class="ob-dw-b"><div class="ob-f">' +
          '<div><label class="ob-lb">First Name <span class="req">*</span></label><input class="ob-in" id="nc-first"></div>' +
          '<div><label class="ob-lb">Last Name</label><input class="ob-in" id="nc-last"></div>' +
          '<div><label class="ob-lb">Email <span class="req">*</span></label><input class="ob-in" id="nc-email" type="email"></div>' +
          '<div><label class="ob-lb">Phone</label><input class="ob-in" id="nc-phone"></div>' +
          '<div><label class="ob-lb">Client</label><input class="ob-in" id="nc-client"></div>' +
          '<div><label class="ob-lb">Vendor</label><input class="ob-in" id="nc-vendor"></div>' +
          '<div><label class="ob-lb">Recruiter</label><input class="ob-in" id="nc-recruiter" value="' + esc(sessionEmail()) + '"></div>' +
          '<div><label class="ob-lb">Job Title</label><input class="ob-in" id="nc-title"></div>' +
          '<div><label class="ob-lb">Department</label><input class="ob-in" id="nc-dept"></div>' +
          '<div><label class="ob-lb">Joining Date</label><input class="ob-in" id="nc-join" type="date"></div>' +
          renderCustomSections(sections, {}) +
        '</div>' +
        '<div class="ob-act"><button class="ob-btn primary" id="nc-save">Create Candidate</button>' +
        '<button class="ob-btn" id="nc-cancel">Cancel</button>' +
        (can('onboarding.settings')
          ? '<button class="ob-btn" id="nc-fields" style="margin-left:auto">⚙ Edit Form</button>' : '') +
        '</div>' +
        '<div class="ob-err" id="nc-e"></div></div>' +
      '</div>';
    document.body.appendChild(ov);

    function close() { ov.remove(); }
    ov.addEventListener('click', function (e) { if (e.target === ov) close(); });
    ov.querySelector('#nc-x').addEventListener('click', close);
    ov.querySelector('#nc-cancel').addEventListener('click', close);
    var fbtn = ov.querySelector('#nc-fields');
    if (fbtn) fbtn.addEventListener('click', function () { close(); openFormBuilder(); });

    ov.querySelector('#nc-save').addEventListener('click', function () {
      var e = ov.querySelector('#nc-e');
      var v = function (id) { return ov.querySelector('#nc-' + id).value.trim(); };
      if (!v('first')) { e.textContent = 'First name is required.'; return; }
      if (!v('email')) { e.textContent = 'Email is required.'; return; }
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v('email'))) { e.textContent = 'Enter a valid email address.'; return; }
      var custom = collectCustom(ov);
      for (var i = 0; i < fields.length; i++) {
        var f = fields[i];
        if (f.required && (custom[f.key] === undefined || custom[f.key] === '' ||
            (Array.isArray(custom[f.key]) && !custom[f.key].length))) {
          e.textContent = f.label + ' is required.'; return;
        }
      }
      var btn = ov.querySelector('#nc-save');
      btn.disabled = true;
      e.textContent = '';
      api('/onboarding/candidates', {
        method: 'POST',
        body: {
          firstName: v('first'), lastName: v('last'), email: v('email'), phone: v('phone'),
          client: v('client'), vendor: v('vendor'), recruiter: v('recruiter'),
          jobTitle: v('title'), department: v('dept'), joiningDate: v('join') || null,
          customFields: custom,
        },
      }).then(function (c) {
        close();
        toast('Candidate created');
        loadCandidates();
        openDetail(c.id, 'workauth');
      }).catch(function (err) {
        btn.disabled = false;
        e.textContent = err.message;
      });
    });
  }

  /* ── form builder (admin) ─────────────────────────────────────────────────
     A job-builder-style two-pane editor: sections of fields on the left, a live
     preview of the New Candidate form on the right. `bstate.sections` is the
     single source of truth; text edits mutate it in place and refresh only the
     preview (to preserve focus), while structural changes re-render the left
     pane too. Fields reorder within a section by drag or with ▲▼, and move
     between sections via the per-field section dropdown. */
  var bstate = null;

  /* The builder edits one of two schemas. Everything that differs between them
     lives here, so the editor itself stays target-agnostic. */
  var BUILDER_TARGETS = {
    candidate: {
      endpoint: '/onboarding/field-config',
      title: 'Candidate Form Builder',
      intro: 'Build the extra sections of the New Candidate form. Core fields (name, email, …) always appear first.',
      previewTitle: 'Live Preview — New Candidate',
      previewHead:
        '<div><label class="ob-lb">First Name <span class="req">*</span></label><input class="ob-in"></div>' +
        '<div><label class="ob-lb">Email <span class="req">*</span></label><input class="ob-in"></div>',
      emptySection: 'Additional Information',
    },
    workAuth: {
      key: 'workAuth',
      group: 'workAuth',
      switchLabel: 'General fields (all candidates)',
      endpoint: '/onboarding/work-auth-field-config',
      title: 'Work Authorization Field Builder',
      intro: 'The Work Authorization tab\'s own fields. The five built-in ones are marked ' +
             '"core" — you can relabel, reorder and require them, but not delete or retype ' +
             'them, since they map to real columns. Anything you add here shows for every ' +
             'candidate, whatever their visa type.',
      previewTitle: 'Live Preview — Work Authorization',
      previewHead:
        '<div><label class="ob-lb">Work Authorization Type <span class="req">*</span></label><select class="ob-sel"></select></div>' +
        '<div><label class="ob-lb">Status</label><select class="ob-sel"></select></div>',
      emptySection: 'Additional Work Authorization Details',
    },
    workAuthTypes: {
      key: 'workAuthTypes',
      group: 'workAuth',
      switchLabel: 'Fields by visa type',
      endpoint: '/onboarding/work-auth-type-field-config',
      title: 'Work Authorization — Fields by Visa Type',
      intro: 'One section per visa type: its fields are what that type asks for. The list of ' +
             'types is fixed (a candidate\'s type is stored as its name), so sections cannot ' +
             'be added, renamed or removed — only their fields. Removing a field hides it; ' +
             'values already saved against it are kept.',
      previewTitle: 'Live Preview — fields by type',
      previewHead: '',
      // Sections here ARE the visa types: fixed set, and keys are unique within
      // a type rather than across the form.
      fixedSections: true,
      uniquePerSection: true,
      emptySection: '',
    },
  };

  function openFormBuilder(targetKey) {
    var target = BUILDER_TARGETS[targetKey] || BUILDER_TARGETS.candidate;
    api(target.endpoint).then(function (cfg) {
      bstate = { sections: normaliseSections((cfg && cfg.sections) || []), target: target };
      // A fixed-section target always ships its sections (one per visa type),
      // so an empty result there means a failure, not a blank slate to seed.
      if (!bstate.sections.length && !target.fixedSections) {
        bstate.sections = [{ id: uid(), title: target.emptySection, fields: [] }];
      }
      renderFormBuilder();
    }).catch(function (e) { toast(e.message, 'error'); });
  }

  function uid() { return 's_' + Math.random().toString(36).slice(2, 9); }

  function normaliseSections(sections) {
    return sections.map(function (s) {
      return {
        id: s.id || uid(),
        title: s.title || '',
        fields: (s.fields || []).map(function (f) {
          return {
            key: f.key || '', label: f.label || '', type: f.type || 'text',
            required: !!f.required, width: f.width === 'half' ? 'half' : 'full',
            placeholder: f.placeholder || '', help: f.help || '',
            // Preserved deliberately: builderSchema() sends it back, and losing
            // it would turn a core field into a custom one on save.
            core: !!f.core,
            options: (f.options || []).map(function (o) {
              return typeof o === 'string' ? o : o.value;
            }),
          };
        }),
      };
    });
  }

  function renderFormBuilder() {
    var ov = document.getElementById('hrms-ob-builder');
    if (!ov) {
      ov = document.createElement('div');
      ov.id = 'hrms-ob-builder';
      ov.className = 'ob-ov';
      ov.style.alignItems = 'center';
      ov.style.justifyContent = 'center';
      document.body.appendChild(ov);
      ov.addEventListener('click', function (e) { if (e.target === ov) closeBuilder(); });
    }
    ov.innerHTML =
      '<div class="ob-dw" style="width:min(1100px,100%);height:auto;max-height:92vh;border-radius:14px;border:1px solid var(--border,#2a3446)">' +
        '<div class="ob-dw-h"><h3>' + esc(bstate.target.title) + '</h3>' +
          // Work Auth is split across two schemas (general vs per-visa-type);
          // this switches between them without leaving the builder.
          (bstate.target.group
            ? '<select class="ob-sel" id="fb-target" style="width:auto;margin:0 8px 0 auto">' +
                Object.keys(BUILDER_TARGETS).filter(function (k) {
                  return BUILDER_TARGETS[k].group === bstate.target.group;
                }).map(function (k) {
                  return '<option value="' + k + '"' + (k === bstate.target.key ? ' selected' : '') +
                         '>' + esc(BUILDER_TARGETS[k].switchLabel) + '</option>';
                }).join('') +
              '</select>'
            : '') +
          '<button class="ob-btn primary" id="fb-save">Save Form</button>' +
          '<button class="ob-x" id="fb-x">×</button></div>' +
        '<div style="display:grid;grid-template-columns:1.15fr 1fr;gap:0;overflow:hidden;flex:1;min-height:0">' +
          '<div class="ob-dw-b" id="fb-build" style="border-right:1px solid var(--border,#2a3446)"></div>' +
          '<div class="ob-dw-b" id="fb-preview" style="background:var(--bg2,#141b26)"></div>' +
        '</div>' +
        '<div class="ob-err" id="fb-e" style="padding:0 22px 14px"></div>' +
      '</div>';
    ov.querySelector('#fb-x').addEventListener('click', closeBuilder);
    ov.querySelector('#fb-save').addEventListener('click', saveBuilder);
    var tsel = ov.querySelector('#fb-target');
    if (tsel) tsel.addEventListener('change', function () {
      // Switching reloads from the server, so anything unsaved is lost.
      openFormBuilder(tsel.value);
    });
    // Delegated listeners attach ONCE to the persistent #fb-build element.
    // (Re-attaching them on every renderBuilderList would stack duplicates, so
    // one click would fire the handler N times — fields would land in the wrong
    // section and counts would double.)
    wireBuilderList(ov.querySelector('#fb-build'));
    renderBuilderList();
    renderBuilderPreview();
  }

  function closeBuilder() {
    var ov = document.getElementById('hrms-ob-builder');
    if (ov) ov.remove();
    bstate = null;
  }

  function renderBuilderList() {
    var host = document.getElementById('fb-build');
    if (!host) return;
    host.innerHTML =
      '<div class="ob-sub" style="margin-top:0">' + esc(bstate.target.intro) + '</div>' +
      bstate.sections.map(sectionHtml).join('') +
      (bstate.target.fixedSections ? '' : '<button class="ob-btn" id="fb-addsec">+ Add Section</button>');
    // Wiring is delegated + attached once in renderFormBuilder — nothing to bind
    // here, so re-rendering never duplicates handlers.
  }

  function sectionHtml(s, si) {
    // For a fixed-section target the section IS a visa type — its name is
    // identity (candidates store it), so it is shown, not edited.
    var head = bstate.target.fixedSections
      ? '<div class="ob-lb" style="font-size:13px;margin:0 0 10px">' + esc(s.title || s.id) + '</div>'
      : '<div style="display:flex;gap:8px;align-items:center;margin-bottom:10px">' +
          '<input class="ob-in" data-sec="title" placeholder="Section title" value="' + esc(s.title || '') + '" style="font-weight:600">' +
          '<button class="ob-btn" data-sec="up" title="Move up" style="padding:6px 9px">▲</button>' +
          '<button class="ob-btn" data-sec="down" title="Move down" style="padding:6px 9px">▼</button>' +
          '<button class="ob-btn danger" data-sec="del" title="Delete section" style="padding:6px 9px">✕</button>' +
        '</div>';
    return '<div class="fb-sec" data-si="' + si + '" style="border:1px solid var(--border,#2a3446);border-radius:10px;padding:12px;margin:12px 0">' +
      head +
      (s.fields || []).map(function (f, fi) { return fieldRowHtml(f, si, fi); }).join('') +
      '<button class="ob-btn" data-sec="addfield" style="margin-top:6px">+ Add Field</button>' +
    '</div>';
  }

  function fieldRowHtml(f, si, fi) {
    var isOpt = !!OPTION_TYPES[f.type];
    // A core field maps to a real column: its key and type are the contract, so
    // only the label, order, width and required flag are editable. Deleting one
    // would break the tab, and the server re-injects it anyway.
    var core = !!f.core;
    return '<div class="fb-fld" draggable="true" data-si="' + si + '" data-fi="' + fi + '" ' +
      'style="border:1px solid var(--border2,#1d2634);border-radius:8px;padding:9px;margin-bottom:8px;background:var(--bg,#0d131c)">' +
      '<div style="display:grid;grid-template-columns:1.3fr 1.2fr auto;gap:7px;align-items:center">' +
        '<input class="ob-in" data-f="label" placeholder="Label" value="' + esc(f.label || '') + '">' +
        '<select class="ob-sel" data-f="type"' + (core ? ' disabled title="A built-in field\'s type is fixed"' : '') + '>' +
          FIELD_TYPES.map(function (t) {
            return '<option value="' + t[0] + '"' + (f.type === t[0] ? ' selected' : '') + '>' + t[1] + '</option>';
          }).join('') +
          // The core types (select for authType/status) are not all in the
          // palette, so keep the current one selectable to avoid a blank box.
          (FIELD_TYPES.some(function (t) { return t[0] === f.type; })
            ? '' : '<option value="' + esc(f.type) + '" selected>' + esc(f.type) + '</option>') +
        '</select>' +
        '<span style="white-space:nowrap">' +
          '<button class="ob-btn" data-f="up" style="padding:5px 8px">▲</button>' +
          '<button class="ob-btn" data-f="down" style="padding:5px 8px">▼</button>' +
          (core
            ? '<span class="ob-sub" style="padding:0 4px" title="Built-in field — maps to a database column">core</span>'
            : '<button class="ob-btn danger" data-f="del" style="padding:5px 8px">✕</button>') +
        '</span>' +
      '</div>' +
      '<div style="display:grid;grid-template-columns:1fr 1fr auto;gap:7px;align-items:center;margin-top:7px">' +
        '<input class="ob-in" data-f="key" placeholder="key (auto from label)" value="' + esc(f.key || '') + '"' +
          (core ? ' disabled title="A built-in field\'s key is fixed"' : '') + '>' +
        '<select class="ob-sel" data-f="width"><option value="full"' + (f.width !== 'half' ? ' selected' : '') + '>Full width</option>' +
          '<option value="half"' + (f.width === 'half' ? ' selected' : '') + '>Half width</option></select>' +
        '<label class="ob-chk" style="white-space:nowrap"><input type="checkbox" data-f="required"' + (f.required ? ' checked' : '') + '> Required</label>' +
      '</div>' +
      '<input class="ob-in" data-f="placeholder" placeholder="Placeholder (optional)" value="' + esc(f.placeholder || '') + '" style="margin-top:7px">' +
      // A core select (authType, status) draws its options from the app, not
      // the schema, so the options box would be misleading there.
      '<input class="ob-in" data-f="options" placeholder="Options, comma-separated" value="' + esc((f.options || []).join(', ')) +
        '" style="margin-top:7px;display:' + (isOpt && !core ? 'block' : 'none') + '">' +
    '</div>';
  }

  function wireBuilderList(host) {
    // Text inputs: update the model in place, refresh only the preview.
    host.addEventListener('input', function (e) {
      var f = e.target.getAttribute('data-f'), sc = e.target.getAttribute('data-sec');
      if (sc === 'title') {
        bstate.sections[+e.target.closest('.fb-sec').dataset.si].title = e.target.value;
        renderBuilderPreview(); return;
      }
      if (!f) return;
      var fld = fieldOf(e.target);
      if (!fld) return;
      if (f === 'options') fld.options = e.target.value.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
      else fld[f] = e.target.value;
      renderBuilderPreview();
    });
    // Selects / checkboxes.
    host.addEventListener('change', function (e) {
      var f = e.target.getAttribute('data-f');
      if (!f) return;
      var fld = fieldOf(e.target);
      if (!fld) return;
      if (f === 'required') fld.required = e.target.checked;
      else fld[f] = e.target.value;
      if (f === 'type') { renderBuilderList(); }   // show/hide options box
      renderBuilderPreview();
    });
    // Buttons: structural changes.
    host.addEventListener('click', function (e) {
      if (e.target.id === 'fb-addsec') {
        bstate.sections.push({ id: uid(), title: 'New Section', fields: [] });
        renderBuilderList(); renderBuilderPreview();
        return;
      }
      var secBtn = e.target.getAttribute('data-sec');
      var fBtn = e.target.getAttribute('data-f');
      if (secBtn && secBtn !== 'title') {
        var si = +e.target.closest('.fb-sec').dataset.si;
        if (secBtn === 'del') bstate.sections.splice(si, 1);
        else if (secBtn === 'up' && si > 0) swap(bstate.sections, si, si - 1);
        else if (secBtn === 'down' && si < bstate.sections.length - 1) swap(bstate.sections, si, si + 1);
        else if (secBtn === 'addfield') bstate.sections[si].fields.push({ label: '', key: '', type: 'text', required: false, width: 'full', options: [] });
        else return;
        renderBuilderList(); renderBuilderPreview();
      } else if (fBtn && ['up', 'down', 'del'].indexOf(fBtn) !== -1) {
        var row = e.target.closest('.fb-fld');
        var s = bstate.sections[+row.dataset.si].fields, fi = +row.dataset.fi;
        if (fBtn === 'del') s.splice(fi, 1);
        else if (fBtn === 'up' && fi > 0) swap(s, fi, fi - 1);
        else if (fBtn === 'down' && fi < s.length - 1) swap(s, fi, fi + 1);
        else return;
        renderBuilderList(); renderBuilderPreview();
      }
    });
    // Drag to reorder fields (within or across sections).
    var drag = null;
    host.addEventListener('dragstart', function (e) {
      var row = e.target.closest && e.target.closest('.fb-fld');
      if (!row) return;
      drag = { si: +row.dataset.si, fi: +row.dataset.fi };
      row.classList.add('drag');
      try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', 'f'); } catch (_) {}
    });
    host.addEventListener('dragover', function (e) {
      if (drag) e.preventDefault();
    });
    host.addEventListener('drop', function (e) {
      if (!drag) return;
      e.preventDefault();
      var row = e.target.closest && e.target.closest('.fb-fld');
      var sec = e.target.closest && e.target.closest('.fb-sec');
      if (!sec) { drag = null; return; }
      var from = bstate.sections[drag.si].fields;
      var moved = from.splice(drag.fi, 1)[0];
      var tsi = +sec.dataset.si;
      var to = bstate.sections[tsi].fields;
      var tfi = row ? +row.dataset.fi : to.length;
      if (drag.si === tsi && drag.fi < tfi) tfi--;   // account for the removal
      to.splice(tfi, 0, moved);
      drag = null;
      renderBuilderList(); renderBuilderPreview();
    });
    host.addEventListener('dragend', function () {
      drag = null;
      host.querySelectorAll('.drag').forEach(function (el) { el.classList.remove('drag'); });
    });
  }

  function fieldOf(node) {
    var row = node.closest('.fb-fld');
    if (!row) return null;
    return bstate.sections[+row.dataset.si].fields[+row.dataset.fi];
  }
  function swap(arr, a, b) { var t = arr[a]; arr[a] = arr[b]; arr[b] = t; }

  /* Normalise the working model into the schema the API expects, filling in
     keys from labels and dropping blank fields. */
  function builderSchema() {
    // Per-visa-type schemas scope keys to their section: each type has its own
    // details blob, and the defaults genuinely reuse keys across types
    // (eadNumber in both GC EAD and H4 EAD). Deduping globally would silently
    // drop the second one.
    var perSection = !!bstate.target.uniquePerSection;
    var seen = {};
    var sections = bstate.sections.map(function (s) {
      if (perSection) seen = {};
      var fields = [];
      (s.fields || []).forEach(function (f) {
        if (!f.label && !f.key) return;   // blank row
        var key = (f.key || '').trim() || slug(f.label);
        if (!key || seen[key.toLowerCase()]) return;   // skip blank/dup keys
        seen[key.toLowerCase()] = 1;
        var out = {
          key: key, label: f.label || key, type: f.type || 'text',
          required: !!f.required, width: f.width === 'half' ? 'half' : 'full',
          placeholder: f.placeholder || '', help: f.help || '',
        };
        // Core fields map to real columns; the server rejects the key as
        // reserved unless it is flagged, so this must survive the round-trip.
        if (f.core) out.core = true;
        if (OPTION_TYPES[out.type] && !f.core) out.options = (f.options || []).filter(Boolean);
        fields.push(out);
      });
      return { id: s.id, title: (s.title || '').trim(), fields: fields };
    });
    // A fixed-section target's sections ARE the visa types — an emptied one is
    // a real state, not a stray heading to prune.
    if (!bstate.target.fixedSections) {
      sections = sections.filter(function (s) { return s.fields.length; });
    }
    return { sections: sections };
  }

  function renderBuilderPreview() {
    var host = document.getElementById('fb-preview');
    if (!host) return;
    var schema = builderSchema();
    host.innerHTML =
      '<div class="ob-lb" style="font-size:13px;margin-bottom:12px">' + esc(bstate.target.previewTitle) + '</div>' +
      '<div class="ob-f" style="pointer-events:none;opacity:.95">' +
        bstate.target.previewHead +
        renderCustomSections(schema.sections, {}) +
      '</div>';
  }

  function saveBuilder() {
    var e = document.getElementById('fb-e');
    e.textContent = '';
    var target = bstate.target;
    api(target.endpoint, { method: 'PUT', body: builderSchema() })
      .then(function () {
        toast('Form saved');
        // Only the candidate form feeds the overview tab's label cache.
        if (target === BUILDER_TARGETS.candidate) state.fieldDefs = null;
        closeBuilder();
        if (state.page === '/settings') render();
        // The builder can be opened from the Work Auth tab, which is still
        // behind it — re-render so the new fields show without reopening.
        else if (state.detail) renderTab();
      })
      .catch(function (err) { e.textContent = err.message; });
  }

  /* ── export (CSV / Excel / PDF-via-print) ─────────────────────────────── */
  /* Export whatever table is on screen, not always the candidate roster. */
  function exportRows() {
    var spec = STAGE_PAGES[lp()];
    if (spec) {
      return {
        head: spec.cols.map(function (c) { return c[1]; }),
        body: stageRows(spec).map(function (r) {
          return spec.cols.map(function (c) {
            if (c[0] === 'authType') return authTypeLabel(r);
            var v = r[c[0]];
            if (Array.isArray(v)) return v.join(', ');
            if (typeof v === 'boolean') return v ? 'Yes' : 'No';
            if (v && typeof v === 'object') return '';
            return String(v == null ? '' : v);
          });
        }),
      };
    }
    var cols = shownCols();   // export matches the columns the user has chosen to see
    return {
      head: cols.map(function (c) { return colLabel(c.key); }),
      body: sorted(filteredRows()).map(function (r) {   // and respects the active filters
        return cols.map(function (c) {
          var k = c.key;
          if (k === 'authExpiryDate' || k === 'joiningDate' || k === 'dob' || k === 'createdAt') {
            var fd = fmtDate(r[k]); return fd === '—' ? '' : fd;
          }
          if (k === 'progress') return progressPct(r) + '%';
          if (k === 'authType') return authTypeLabel(r);
          var v = r[k];
          return String(v == null ? '' : v);
        });
      }),
    };
  }
  function exportName() {
    return 'onboarding-' + (lp() ? lp().replace('/', '') : 'dashboard');
  }
  function download(bytes, name, type) {
    var b = new Blob([bytes], { type: type }), u = URL.createObjectURL(b), a = document.createElement('a');
    a.href = u; a.download = name; document.body.appendChild(a); a.click();
    setTimeout(function () { a.remove(); URL.revokeObjectURL(u); }, 100);
  }
  function exportCsv() {
    var d = exportRows();
    var q = function (v) {
      v = String(v == null ? '' : v);
      return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
    };
    download('﻿' + [d.head].concat(d.body).map(function (r) { return r.map(q).join(','); }).join('\r\n'),
             exportName() + '.csv', 'text/csv;charset=utf-8;');
  }
  function exportXlsx() {
    var d = exportRows();
    download(buildXlsx([d.head].concat(d.body)), exportName() + '.xlsx',
             'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  }

  /* Hand-rolled OOXML + ZIP, same as hrms-jobs-table.js — there is no bundler,
     so a spreadsheet library cannot be added. */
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
      { name: 'xl/workbook.xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Onboarding" sheetId="1" r:id="rId1"/></sheets></workbook>' },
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

  function toggleExportMenu(anchor) {
    var old = document.getElementById(ID.menu);
    if (old) { old.remove(); return; }
    var m = document.createElement('div');
    m.id = ID.menu;
    m.className = 'ob-menu';
    m.innerHTML = '<button data-x="csv">Export CSV</button>' +
                  '<button data-x="xlsx">Export Excel (.xlsx)</button>' +
                  '<button data-x="pdf">Export PDF (print)</button>';
    anchor.parentElement.appendChild(m);
    /* The menu hangs from the button's right edge. When the button sits near the
       left of a narrow screen that pushes the menu past the left edge, so keep
       it inside the window. */
    (function keepOnScreen() {
      var r = m.getBoundingClientRect(), vw = document.documentElement.clientWidth, pad = 8;
      if (r.left < pad) { m.style.left = '0'; m.style.right = 'auto'; r = m.getBoundingClientRect(); }
      if (r.right > vw - pad) { m.style.left = 'auto'; m.style.right = Math.min(0, (vw - pad) - r.right) + 'px'; }
    })();
    m.querySelectorAll('button').forEach(function (b) {
      b.addEventListener('click', function () {
        m.remove();
        if (b.dataset.x === 'csv') exportCsv();
        else if (b.dataset.x === 'xlsx') exportXlsx();
        else window.print();   // the browser's "Save as PDF" — see the @media print rules
      });
    });
    setTimeout(function () {
      document.addEventListener('click', function h() {
        var mm = document.getElementById(ID.menu);
        if (mm) mm.remove();
        document.removeEventListener('click', h);
      });
    }, 0);
  }

  /* ── render + routing ─────────────────────────────────────────────────── */
  var TITLES = {
    '': ['Onboarding Dashboard', 'Work authorization, documents and employee onboarding at a glance.'],
    '/candidates': ['Candidates', 'Every person currently being onboarded.'],
    '/work-auth': ['Work Authorization', 'Visa status and expiry across all candidates.'],
    '/documents': ['Documents', 'Open a candidate to upload, preview or replace their documents.'],
    '/verification': ['HR Verification', 'Check documents and clear candidates for approval.'],
    '/assets': ['IT Asset Allocation', 'Hand over and track hardware.'],
    '/payroll': ['Payroll Information', 'Bank and tax details. Restricted to Payroll Admins.'],
    '/settings': ['Onboarding Settings', 'How this module is configured.'],
  };

  /* ── Edit Filters drawer (Business Unit + pre-defined + custom "contains") ──
     The job-board-style side panel. Business Unit is the distinct department
     set; pre-defined filters are candidate-specific quick filters; custom rows
     match "contains" against any column. Everything applies client-side. */
  var filterDrawerKey = null;
  function closeFiltersDrawer() {
    var ov = document.getElementById('hrms-ob-fdrawer');
    if (ov) ov.remove();
    if (filterDrawerKey) { document.removeEventListener('keydown', filterDrawerKey); filterDrawerKey = null; }
  }
  function openFiltersDrawer() {
    closeFiltersDrawer();
    ensureStyle();
    var depts = distinctVals('department');
    var bu = state.buFilter ? state.buFilter.slice() : depts.slice();   // default: all selected
    var predef = Array.isArray(state.predef) ? state.predef.slice() : (state.predef ? [state.predef] : ['all']);
    if (!predef.length) predef = ['all'];
    var customs = state.customFilters.map(function (c) { return { key: c.key, val: c.val }; });

    var ov = document.createElement('div');
    ov.id = 'hrms-ob-fdrawer';
    ov.className = 'ob-ov';
    ov.innerHTML =
      '<div class="ob-dw ob-cd" role="dialog" aria-label="Edit Filters">' +
        '<div class="ob-dw-h"><h3>Edit Filters</h3><button class="ob-x" id="ob-fd-x" title="Close">×</button></div>' +
        '<div class="ob-fd-body">' +
          '<div class="ob-fd-sec" style="margin-top:0">Business Unit</div>' +
          '<div class="ob-fd-bu" id="ob-fd-bu"></div>' +
          '<div class="ob-fd-sec">Pre-Defined Filters</div>' +
          '<div class="ob-fd-pd" id="ob-fd-pd-box">' + CAND_PREDEF.map(function (p) {
            var isChecked = predef.indexOf(p[0]) !== -1;
            return '<label><input type="checkbox" name="ob-fd-predef" value="' + p[0] + '"' + (isChecked ? ' checked' : '') + '> ' + esc(p[1]) + '</label>';
          }).join('') + '</div>' +
          '<div class="ob-fd-sec">Custom Filters</div>' +
          '<div id="ob-fd-cf"></div>' +
          '<button class="ob-fd-add" id="ob-fd-add">+ Add Filter</button>' +
        '</div>' +
        '<div class="ob-cd-f">' +
          '<button class="ob-btn primary" id="ob-fd-apply">Apply</button>' +
          '<button class="ob-btn" id="ob-fd-reset">Reset</button>' +
          '<button class="ob-btn" id="ob-fd-cancel">Cancel</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(ov);

    var buBox = ov.querySelector('#ob-fd-bu');
    function drawBu() {
      if (!depts.length) { buBox.innerHTML = '<div class="ob-fd-empty">No departments to filter yet.</div>'; return; }
      buBox.innerHTML =
        '<label><input type="checkbox" id="ob-fd-buall"' + (bu.length === depts.length ? ' checked' : '') + '> <b>(All selected)</b></label>' +
        depts.map(function (d) {
          return '<label><input type="checkbox" value="' + esc(d) + '"' + (bu.indexOf(d) !== -1 ? ' checked' : '') + '> ' + (d === '' ? '(blank)' : esc(d)) + '</label>';
        }).join('');
      buBox.querySelector('#ob-fd-buall').addEventListener('change', function (e) { bu = e.target.checked ? depts.slice() : []; drawBu(); });
      buBox.querySelectorAll('input[value]').forEach(function (cb) {
        cb.addEventListener('change', function () {
          var v = cb.value;
          if (cb.checked) { if (bu.indexOf(v) === -1) bu.push(v); }
          else { var i = bu.indexOf(v); if (i !== -1) bu.splice(i, 1); }
          var a = buBox.querySelector('#ob-fd-buall'); if (a) a.checked = bu.length === depts.length;
        });
      });
    }
    drawBu();

    ov.querySelectorAll('input[name="ob-fd-predef"]').forEach(function (cb) {
      cb.addEventListener('change', function () {
        var v = cb.value;
        if (v === 'all') {
          if (cb.checked) {
            predef = ['all'];
            ov.querySelectorAll('input[name="ob-fd-predef"]').forEach(function (o) {
              if (o.value !== 'all') o.checked = false;
            });
          } else {
            predef = [];
          }
        } else {
          var allCb = ov.querySelector('input[name="ob-fd-predef"][value="all"]');
          if (allCb) allCb.checked = false;
          var allIdx = predef.indexOf('all');
          if (allIdx !== -1) predef.splice(allIdx, 1);

          if (cb.checked) {
            if (predef.indexOf(v) === -1) predef.push(v);
          } else {
            var idx = predef.indexOf(v);
            if (idx !== -1) predef.splice(idx, 1);
          }
          if (!predef.length && allCb) {
            allCb.checked = true;
            predef = ['all'];
          }
        }
      });
    });

    var cfList = ov.querySelector('#ob-fd-cf');
    function drawCf() {
      cfList.innerHTML = customs.map(function (c, i) {
        return '<div class="ob-fd-cf"><select data-cfk="' + i + '">' + ALL_COLS.map(function (cc) {
          return '<option value="' + cc[0] + '"' + (cc[0] === c.key ? ' selected' : '') + '>' + esc(cc[1]) + '</option>';
        }).join('') + '</select>' +
        '<input data-cfv="' + i + '" placeholder="contains…" value="' + esc(c.val) + '">' +
        '<button class="ob-fd-cfx" data-cfd="' + i + '" title="Remove">×</button></div>';
      }).join('');
      cfList.querySelectorAll('[data-cfk]').forEach(function (sel) { sel.addEventListener('change', function () { customs[+sel.getAttribute('data-cfk')].key = sel.value; }); });
      cfList.querySelectorAll('[data-cfv]').forEach(function (inp) { inp.addEventListener('input', function () { customs[+inp.getAttribute('data-cfv')].val = inp.value; }); });
      cfList.querySelectorAll('[data-cfd]').forEach(function (b) { b.addEventListener('click', function () { customs.splice(+b.getAttribute('data-cfd'), 1); drawCf(); }); });
    }
    drawCf();
    ov.querySelector('#ob-fd-add').addEventListener('click', function () { customs.push({ key: 'name', val: '' }); drawCf(); });

    ov.addEventListener('click', function (e) { if (e.target === ov) closeFiltersDrawer(); });
    ov.querySelector('#ob-fd-x').addEventListener('click', closeFiltersDrawer);
    ov.querySelector('#ob-fd-cancel').addEventListener('click', closeFiltersDrawer);
    ov.querySelector('#ob-fd-reset').addEventListener('click', function () {
      bu = depts.slice(); predef = ['all']; customs = [];
      drawBu(); drawCf();
      ov.querySelectorAll('input[name="ob-fd-predef"]').forEach(function (r) { r.checked = r.value === 'all'; });
    });
    ov.querySelector('#ob-fd-apply').addEventListener('click', function () {
      state.buFilter = (bu.length === depts.length) ? null : bu;   // null = no restriction
      state.predef = predef.length ? predef : ['all'];
      state.customFilters = customs.filter(function (c) { return c.val; });
      state.pg = 1;
      closeFiltersDrawer();
      render();
    });
    filterDrawerKey = function (e) { if (e.key === 'Escape') closeFiltersDrawer(); };
    document.addEventListener('keydown', filterDrawerKey);
  }

  /* ── Edit Columns drawer (show/hide + drag-reorder, saved to localStorage) ──
     Mirrors the Job Board module's column manager, reusing this module's overlay
     and drawer styles. Uses native HTML5 drag-and-drop — this frontend has no
     bundler, so a React DnD library (react-beautiful-dnd / @hello-pangea/dnd)
     cannot be loaded here; native DnD is exactly what the Job Board grid uses. */
  var colDrawerKey = null;
  function closeColumnsDrawer() {
    var ov = document.getElementById('hrms-ob-coldrawer');
    if (ov) ov.remove();
    if (colDrawerKey) { document.removeEventListener('keydown', colDrawerKey); colDrawerKey = null; }
  }
  function openColumnsDrawer() {
    ensureCols();
    closeColumnsDrawer();
    ensureStyle();
    // Work on a copy — nothing is committed until the user hits Save.
    var working = state.cols.map(function (c) { return { key: c.key, on: c.on }; });

    var ov = document.createElement('div');
    ov.id = 'hrms-ob-coldrawer';
    ov.className = 'ob-ov';
    ov.innerHTML =
      '<div class="ob-dw ob-cd" role="dialog" aria-label="Edit Columns">' +
        '<div class="ob-dw-h"><h3>Edit Columns</h3><button class="ob-x" id="ob-cd-x" title="Close">×</button></div>' +
        '<div class="ob-cd-sub"><span id="ob-cd-count"></span> OF ' + working.length + ' SELECTED</div>' +
        '<div class="ob-cd-list" id="ob-cd-list"></div>' +
        '<div class="ob-cd-f">' +
          '<button class="ob-btn primary" id="ob-cd-save">Save</button>' +
          '<button class="ob-btn" id="ob-cd-reset">Reset to Default</button>' +
          '<button class="ob-btn" id="ob-cd-cancel">Cancel</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(ov);

    function updateCount() {
      var el = ov.querySelector('#ob-cd-count');
      if (el) el.textContent = working.filter(function (c) { return c.on; }).length;
    }
    function renderList() {
      var list = ov.querySelector('#ob-cd-list');
      list.innerHTML = working.map(function (c, i) {
        return '<div class="ob-cd-i" draggable="true" data-i="' + i + '">' +
          '<span class="ob-cd-grip" title="Drag to reorder">⋮⋮</span>' +
          '<label><input type="checkbox"' + (c.on ? ' checked' : '') + '>' + esc(colLabel(c.key)) + '</label>' +
        '</div>';
      }).join('');
      list.querySelectorAll('.ob-cd-i').forEach(function (el) {
        var i = +el.getAttribute('data-i');
        el.querySelector('input').addEventListener('change', function (e) { working[i].on = e.target.checked; updateCount(); });
        el.addEventListener('dragstart', function (e) { el.classList.add('drag'); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(i)); });
        el.addEventListener('dragend', function () { el.classList.remove('drag'); });
        el.addEventListener('dragover', function (e) { e.preventDefault(); el.classList.add('over'); });
        el.addEventListener('dragleave', function () { el.classList.remove('over'); });
        el.addEventListener('drop', function (e) {
          e.preventDefault(); el.classList.remove('over');
          var from = parseInt(e.dataTransfer.getData('text/plain'), 10), to = i;
          if (isNaN(from) || from === to) return;
          var moved = working.splice(from, 1)[0];
          working.splice(to, 0, moved);
          renderList();
        });
      });
      updateCount();
    }
    renderList();

    ov.addEventListener('click', function (e) { if (e.target === ov) closeColumnsDrawer(); });
    ov.querySelector('#ob-cd-x').addEventListener('click', closeColumnsDrawer);
    ov.querySelector('#ob-cd-cancel').addEventListener('click', closeColumnsDrawer);
    ov.querySelector('#ob-cd-reset').addEventListener('click', function () { working = defaultColState(); renderList(); });
    ov.querySelector('#ob-cd-save').addEventListener('click', function () {
      if (!working.some(function (c) { return c.on; })) { toast('Select at least one column to display.', 'warn'); return; }
      state.cols = working;
      saveColPrefs();
      closeColumnsDrawer();
      render();
    });
    colDrawerKey = function (e) { if (e.key === 'Escape') closeColumnsDrawer(); };
    document.addEventListener('keydown', colDrawerKey);
  }

  function render() {
    var root = document.getElementById(ID.root);
    if (!root) return;
    var t = TITLES[state.page] || TITLES[''];
    var body;
    if (state.page === '') body = viewDashboard();
    else if (state.page === '/settings') body = viewSettings();
    else if (state.page === '/candidates') body = viewGrid();
    else if (STAGE_PAGES[state.page]) body = viewStage();
    else body = viewGrid();

    root.innerHTML = '<div class="ob-h" style="margin-bottom:6px"><h2>' + t[0] + '</h2></div>' +
                     '<div class="ob-sub">' + t[1] + '</div>' + body;

    // React still owns the topbar and would otherwise keep showing the title of
    // whatever route it thinks we are on ("Settings").
    var tt = document.querySelector('.topbar-title');
    if (tt) tt.textContent = t[0];

    wire(root);
    syncUrl();
  }

  function wire(root) {
    var s = root.querySelector('#ob-search');
    if (s) {
      s.addEventListener('input', function () {
        state.search = s.value;
        state.pg = 1;
        // The candidate roster and stage lists are both in memory, so filter
        // locally with no round-trip; keep the caret across the re-render.
        var pos = s.selectionStart;
        render();
        var s2 = document.getElementById('ob-search');
        if (s2) { s2.focus(); try { s2.setSelectionRange(pos, pos); } catch (_) {} }
      });
    }
    var fs = root.querySelector('#ob-fstatus');
    if (fs) fs.addEventListener('change', function () { state.filters.status = fs.value; state.pg = 1; render(); });
    var fa = root.querySelector('#ob-fauth');
    if (fa) fa.addEventListener('change', function () { state.filters.authType = fa.value; state.pg = 1; render(); });
    var cfs = root.querySelector('#ob-cardfilter');
    if (cfs) cfs.addEventListener('change', function () { state.cardFilter = cfs.value || null; state.pg = 1; render(); });
    var ef = root.querySelector('#ob-embed-full');
    if (ef) ef.addEventListener('click', function () { openCardPage(state.dashCard); });
    var ec = root.querySelector('#ob-embed-close');
    if (ec) ec.addEventListener('click', closeEmbed);
    root.querySelectorAll('.ob-card[data-card]').forEach(function (el) {
      function go() { openCard(el.dataset.card); }
      el.addEventListener('click', go);
      el.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); }
      });
    });
    var ps = root.querySelector('#ob-psize');
    if (ps) ps.addEventListener('change', function () { state.pageSize = +ps.value; state.pg = 1; render(); });
    var pv = root.querySelector('#ob-prev');
    if (pv) pv.addEventListener('click', function () { if (state.pg > 1) { state.pg--; render(); } });
    var nx = root.querySelector('#ob-next');
    if (nx) nx.addEventListener('click', function () { state.pg++; render(); });
    var nw = root.querySelector('#ob-new');
    if (nw) nw.addEventListener('click', function () { openCandidateModal(); });
    var ex = root.querySelector('#ob-export');
    if (ex) ex.addEventListener('click', function (e) { e.stopPropagation(); toggleExportMenu(ex); });
    var ff = root.querySelector('#ob-filters');
    if (ff) ff.addEventListener('click', function (e) { e.stopPropagation(); openFiltersDrawer(); });
    var mc = root.querySelector('#ob-columns');
    if (mc) mc.addEventListener('click', function (e) { e.stopPropagation(); openColumnsDrawer(); });

    root.querySelectorAll('th[data-sort]').forEach(function (th) {
      th.addEventListener('click', function () {
        var k = th.dataset.sort;
        if (state.sortKey === k) state.sortDir = -state.sortDir;
        else { state.sortKey = k; state.sortDir = 1; }
        render();
      });
    });
    root.querySelectorAll('tbody tr[data-id]').forEach(function (tr) {
      tr.addEventListener('click', function () {
        openDetail(+tr.dataset.id, PAGE_TAB[lp()] || 'overview');
      });
    });
    // Row action buttons (candidate grid only). stopPropagation so the row's
    // own click (which opens the drawer) does not also fire.
    root.querySelectorAll('td.ob-actions button[data-act]').forEach(function (b) {
      b.addEventListener('click', function (ev) {
        ev.stopPropagation();
        var id = +b.dataset.id, act = b.dataset.act;
        if (act === 'view') { openDetail(id, 'overview'); return; }
        if (act === 'edit') {
          api('/onboarding/candidates/' + id)
            .then(function (c) { openCandidateModal(c); })
            .catch(function (e) { toast(e.message, 'error'); });
          return;
        }
        if (act === 'del') {
          var r = state.rows.filter(function (x) { return x.id === id; })[0] || {};
          askConfirm('Delete ' + (r.name || r.email || 'this candidate') + '? The audit trail is kept.',
            { title: 'Delete candidate', yes: 'Delete', danger: true }, function () {
            api('/onboarding/candidates/' + id, { method: 'DELETE' })
              .then(function () { toast('Candidate deleted'); loadCandidates(); })
              .catch(function (e) { toast(e.message, 'error'); });
          });
        }
      });
    });
    root.querySelectorAll('.ob-al[data-cid]').forEach(function (a) {
      a.addEventListener('click', function () { openDetail(+a.dataset.cid, 'workauth'); });
    });
    root.querySelectorAll('.ob-rec-item[data-open-cid]').forEach(function (el) {
      el.addEventListener('click', function () { openDetail(+el.dataset.openCid, 'overview'); });
    });
    root.querySelectorAll('.ob-doc-item[data-cid][data-did]').forEach(function (el) {
      el.addEventListener('click', function (ev) {
        ev.stopPropagation();
        previewCandidateDoc(el.dataset.cid, el.dataset.did);
      });
    });
  }

  /* ── routing ──────────────────────────────────────────────────────────────
     The React bundle has NO /onboarding route, and its catch-all redirects
     unknown paths to '/' for non-admin roles. Two consequences we must handle,
     or the module is simply unreachable for Manager / IT Admin / Payroll Admin:

       1. Never hand an /onboarding URL to React Router. Our sidebar links are
          intercepted below and navigated with history.pushState, which React
          Router does not observe — so it cannot redirect us.
       2. A deep link or an F5 still boots React at /onboarding, which bounces
          to '/'. We re-assert the URL when that happens (`armed` below).

     `armed` holds the onboarding path we intend to be on. It is cleared the
     moment the user genuinely navigates elsewhere, so we never fight a real
     navigation — we only undo React's bounce, which always lands on '/'.
  */
  function pageFor(pathname) {
    var p = String(pathname || '').replace(/\/+$/, '');
    if (p === BASE) return '';
    if (p.indexOf(BASE + '/') === 0) return p.slice(BASE.length);
    return null;   // not one of ours
  }
  function currentPage() { return pageFor(location.pathname); }

  /* The URL the browser was ORIGINALLY asked for.
     We cannot read it from location: this script tag sits after the React
     module tag, so the bundle has already booted and rewritten location by the
     time we evaluate — location.pathname would just read '/' and we would have
     nothing to restore. The Navigation Timing entry records the requested URL
     and is unaffected by client-side redirects. */
  function requestedPath() {
    try {
      var nav = (performance.getEntriesByType('navigation') || [])[0];
      if (nav && nav.name) return new URL(nav.name, location.origin).pathname;
    } catch (_) {}
    return location.pathname;
  }

  var armed = pageFor(requestedPath());

  /* What the page being reloaded was showing (see syncUrl). Taken from the originally
     requested URL for the same reason as requestedPath(): React has already rewritten
     location by the time this script runs. Used once, by the first ensureLayout(). */
  function readRestore() {
    try {
      var nav = (performance.getEntriesByType('navigation') || [])[0];
      var sp = new URL((nav && nav.name) || location.href, location.origin).searchParams;
      var tab = sp.get('tab');
      var out = {
        candidate: parseInt(sp.get('candidate'), 10) || 0,
        tab: TABS.some(function (t) { return t[0] === tab; }) ? tab : 'overview',
        q: sp.get('q') || '',
        page: parseInt(sp.get('page'), 10) || 1,
        status: sp.get('status') || '',
        auth: sp.get('auth') || '',
        card: sp.get('card') || '',
        open: sp.get('open') || '',
      };
      return (out.candidate || out.q || out.page > 1 || out.status || out.auth || out.card || out.open) ? out : null;
    } catch (_) { return null; }
  }
  var pendingRestore = armed !== null ? readRestore() : null;

  function navigate(page) {
    armed = page;
    history.pushState({}, '', BASE + page);
    ensureLayout();
    // No popstate is fired (that would wake React Router and re-trigger the
    // redirect), so nudge the access guard by hand.
    if (window.__hrmsApplyGuard) window.__hrmsApplyGuard();
  }

  /* Deep link for notifications: go to an onboarding page and, optionally,
     open one candidate's drawer on a given tab. Uses our own navigate() —
     a popstate would wake React Router and bounce us to '/'. */
  window.__hrmsOnboardingOpen = function (page, candidateId, tab) {
    navigate(page || '');
    if (candidateId) openDetail(candidateId, tab);
  };

  function onNavClick(e) {
    var a = e.target && e.target.closest ? e.target.closest('a.nav-item') : null;
    if (!a) return;
    var href = a.getAttribute('href') || '';
    if (href === BASE || href.indexOf(BASE + '/') === 0) {
      // Ours: bypass React Router entirely. Capture phase + stopPropagation so
      // the generic NAV_INJECT handler in hrms-perms.js (which would call
      // __reactRouterNavigate) never sees the click.
      e.preventDefault();
      e.stopPropagation();
      navigate(href === BASE ? '' : href.slice(BASE.length));
    } else {
      armed = null;   // a real navigation away — stop re-asserting our URL
    }
  }

  function ensureLayout() {
    var page = currentPage();

    // React bounced our deep link. Its catch-all always lands on '/', so that
    // is the only case we undo — anywhere else is a genuine navigation and we
    // must not fight it.
    if (page === null && armed !== null && location.pathname === '/') {
      history.replaceState({}, '', BASE + armed);
      page = armed;
      if (window.__hrmsApplyGuard) window.__hrmsApplyGuard();
    }

    if (page === null) {
      var old = document.getElementById(ID.root);
      if (old) { old.remove(); closeDrawer(); }
      // Give React's own page back when we navigate away.
      var c = document.querySelector('.content');
      if (c && c.dataset.obHidden) { c.style.display = ''; delete c.dataset.obHidden; }
      return;
    }
    armed = page;
    var main = document.querySelector('.main');
    var content = document.querySelector('.content');
    if (!main) return;

    ensureStyle();

    // React renders nothing meaningful for /onboarding/* (it has no such route),
    // so hide its content pane rather than letting a blank view show through.
    if (content && content.style.display !== 'none') {
      content.style.display = 'none';
      content.dataset.obHidden = '1';
    }

    var root = document.getElementById(ID.root);
    var changed = page !== state.page;
    if (!root) {
      root = document.createElement('div');
      root.id = ID.root;
      main.appendChild(root);
      changed = true;
    }
    if (root.parentElement !== main) main.appendChild(root);
    if (!changed) return;

    state.page = page;
    state.pg = 1;
    state.search = '';
    state.sortKey = null;
    state.sortDir = 1;
    state.list = [];
    state.stageErr = '';
    state.dashCard = '';
    state.embed = '';
    var restoreOpen = '';
    // A dashboard card was clicked: carry its filter to the page it opens. Any other way
    // of arriving (sidebar, back button) starts unfiltered, as before.
    var pc = state.pendingCard;
    state.pendingCard = null;
    state.cardFilter = pc && pc.filter ? pc.filter : null;
    if (pc) { state.filters.status = pc.page === '/candidates' ? pc.status : ''; state.filters.authType = ''; }
    if (pendingRestore) {                       // the first load after a refresh: put the view back
      var pr = pendingRestore;
      pendingRestore = null;
      state.search = pr.q;
      state.pg = pr.page;
      state.filters.status = pr.status;
      state.filters.authType = pr.auth;
      state.cardFilter = pr.card && CARD_FILTERS[pr.card] && CARD_FILTERS[pr.card].page === page ? pr.card : null;
      if (page === '' && pr.open && CARD_LINKS[pr.open]) restoreOpen = pr.open;
      if (pr.candidate) setTimeout(function () { openDetail(pr.candidate, pr.tab); }, 0);
    }
    if (page === '') {
      state.dash = null; loadDashboard();
      if (restoreOpen) setTimeout(function () { showEmbed(restoreOpen, true); }, 0);   // reopen the list after a refresh
    }
    else if (page === '/settings') render();
    else if (page === '/candidates') { state.sortKey = 'createdAt'; state.sortDir = -1; loadCandidates(); }
    else if (STAGE_PAGES[page]) loadStage();
    else render();
  }

  function start() {
    loadColPrefs();   // restore the saved candidate-grid column configuration
    // Capture phase: must run before the nav-item's own click handler.
    document.addEventListener('click', onNavClick, true);
    // The form-builder engine creates candidates; when it does, open the new
    // candidate's drawer at the next stage and refresh whatever list is showing.
    window.addEventListener('hrmsOnbCandidateCreated', function (e) {
      state.fieldDefs = null;   // schema/labels may have changed
      if (state.page === '') loadDashboard(); else if (STAGE_PAGES[state.page]) loadStage(); else loadCandidates();
      var id = e && e.detail && e.detail.id;
      if (id) openDetail(id, 'workauth');
    });
    // Republish from the builder -> refresh cached labels + settings view.
    window.addEventListener('hrmsOnbFormPublished', function () {
      state.fieldDefs = null;
      if (state.page === '/settings') render();
    });
    /* Trackpads and tilt wheels add a little sideways motion to an up/down swipe. Over a wide
       table (its own sideways scroller) that dragged the table left and right while the page
       was only meant to scroll up or down. While a swipe is mostly vertical, switch the
       table's sideways scrolling off for a moment; a genuinely sideways swipe, or shift+wheel,
       still scrolls it. */
    var wheelTimer = null, lockedWrap = null;
    document.addEventListener('wheel', function (e) {
      var wrap = e.target && e.target.closest ? e.target.closest('.ob-wrap') : null;
      if (!wrap || wrap.scrollWidth <= wrap.clientWidth + 1) return;
      var ax = Math.abs(e.deltaX), ay = Math.abs(e.deltaY);
      if (e.shiftKey || ay === 0 || ax * 2 > ay) return;      // sideways intent: leave it alone
      if (lockedWrap && lockedWrap !== wrap) lockedWrap.style.overflowX = '';
      lockedWrap = wrap;
      wrap.style.overflowX = 'hidden';
      clearTimeout(wheelTimer);
      wheelTimer = setTimeout(function () { wrap.style.overflowX = ''; lockedWrap = null; }, 180);
    }, { passive: true, capture: true });
    ensureLayout();
    var scheduled = false;
    new MutationObserver(function () {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(function () { scheduled = false; ensureLayout(); });
    }).observe(document.body, { childList: true, subtree: true });
    window.addEventListener('popstate', function () {
      // Back/forward is a real navigation: trust the URL it lands on.
      armed = currentPage();
      setTimeout(ensureLayout, 60);
    });

    /* Live refresh. Onboarding is a hand-off between roles (a recruiter adds a
       candidate, a manager approves, IT and Payroll follow), so the lists went
       stale the moment someone else acted and only a reload showed it. Re-fetch
       the page being viewed in the background; nothing on screen changes unless
       the data did, and it waits while a drawer, a modal or a field is in use. */
    function refreshQuiet() {
      if (document.hidden || !document.getElementById(ID.root)) return;
      if (document.getElementById(ID.drawer) || document.getElementById(ID.modal)) return;
      var ae = document.activeElement;
      if (ae && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName) && document.getElementById(ID.root).contains(ae)) return;
      if (state.page === '') {
        loadDashboard(true);
        if (STAGE_PAGES[state.embed]) loadStage(true); else if (state.embed === '/candidates') loadCandidates(true);
      }
      else if (STAGE_PAGES[state.page]) loadStage(true);
      else if (state.page === '/candidates') loadCandidates(true);
    }
    setInterval(refreshQuiet, 15000);
    document.addEventListener('visibilitychange', refreshQuiet);
    window.addEventListener('focus', refreshQuiet);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
