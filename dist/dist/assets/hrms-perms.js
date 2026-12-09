/**
 * hrms-perms.js
 * Client-side RBAC enforcement. Loads the signed-in user's effective permission
 * codes from the Django API (/api/me/permissions) and HIDES any element tagged
 * with a `data-perm="<code>"` the user's role does not grant.
 *
 * The React bundle tags gated actions (e.g. the Leave Approve / Decline buttons
 * carry data-perm="leave.approve" / "leave.reject"); this helper does the
 * hiding — reactively, via a MutationObserver — so removing a permission in the
 * Access Control console immediately stops that role from using the action.
 *
 * Fail-open: until a permission set is actually loaded (e.g. RBAC tables not yet
 * migrated, or API unreachable) nothing is hidden, so the app keeps working.
 */
(function () {
  'use strict';

  var set = new Set();
  var known = false;   // true ONLY after a fresh, successful /api/me/permissions

  // We deliberately do NOT seed enforcement from the localStorage cache. Enforcing
  // from a stale cache (e.g. a previous user, or while the API is unreachable) can
  // leave the UI stuck hiding things — as happened here. Instead we fail OPEN until
  // the live API confirms the current role's permissions.

  function sessionEmail() {
    try { return (JSON.parse(localStorage.getItem('hrms_session') || '{}').email) || ''; }
    catch (_) { return ''; }
  }
  function can(code) { return known ? set.has(code) : true; }
  function canRoute(path, role) {
    if (!path || path === '/' || path === '/settings') return true;
    var perm = permForPath(path);
    if (!perm) return true;
    if (known) return set.has(perm);
    try {
      var cached = JSON.parse(localStorage.getItem('hrms_permissions') || '[]');
      if (Array.isArray(cached) && cached.length) {
        return cached.indexOf(perm) !== -1;
      }
    } catch (_) {}
    return true;
  }

  /* public API (parity with the other helpers) */
  window.__hrmsCan = can;
  window.__hrmsCanRoute = canRoute;
  window.__hrmsPerms = function () { return known ? Array.from(set) : null; };
  /* Let a sidecar re-run the access guard after it changes the URL itself.
     Sidecars that own routes the React bundle does not know about (see
     hrms-onboarding.js) navigate with history.pushState rather than React
     Router, so no popstate fires and the guard would otherwise not re-evaluate
     until the next 10s poll — leaving a forbidden page visible in between. */
  window.__hrmsApplyGuard = function () { try { applyRouteGuard(); } catch (_) {} };

  /* ── route → required permission (most-specific prefix first) ──────────────
     Single source of truth: drives BOTH sidebar nav hiding (applyNav) AND the
     full-page access guard (applyRouteGuard). Longer prefixes must come before
     their shorter parents so e.g. /settings/users resolves to settings.manage
     rather than the broader /settings → settings.view. */
  /* Each entry: [prefix, requiredPermission, exact?]. `exact:true` matches only
     when the path is identical (needed for '/', which otherwise prefix-matches
     every route). Listed most-specific first so the first match wins. */
  var ROUTE_PERMS = [
    // Onboarding. The stage pages need their own permission, not onboarding.view,
    // or a Manager would see an IT Assets page they cannot use — and Payroll,
    // which holds bank details, must stay closed to everyone but Payroll Admin.
    ['/onboarding/verification', 'onboarding.verify'],
    ['/onboarding/assets',       'onboarding.assets'],
    ['/onboarding/payroll',      'onboarding.payroll'],
    ['/onboarding/settings',     'onboarding.settings'],
    ['/onboarding',              'onboarding.view'],
    ['/employees/attendance',  'attendance.view'],
    ['/employees/checkin',     'attendance.view'],
    ['/employees/tasks',       'employee.view'],
    ['/employees/submissions', 'employee.view'],
    ['/employees/leave',       'leave.view'],
    ['/employees/chat',        'employee.view'],
    ['/employees/work',        'employee.view'],
    ['/settings/attendance-policies', 'attendance.policy.view'],
    ['/settings/users',        'settings.manage'],
    ['/settings/email',        'settings.manage'],
    ['/settings',              'settings.view'],
    ['/payroll',               'payroll.view'],
    ['/recruit',               'recruitment.view'],
    ['/reports',               'reports.view'],
    ['/ai-analytics',          'reports.view'],
    ['/hr',                    'employee.view'],
    ['/',                      'dashboard.view', true],   // exact: the dashboard landing page
  ];
  /* Nav uses the same map (kept as an alias for readability below). */
  var NAV_PERMS = ROUTE_PERMS;

  /* ── action-level gating: hide specific action BUTTONS by their label ──────
     The React bundle only tags the two Leave buttons with data-perm, so we
     can't rely on data-perm for the rest. Instead we match a button's visible
     text (normalised — emoji/“+ ”/punctuation stripped) against known action
     labels and hide it when the role lacks the matching permission. Labels are
     the exact ones the bundle renders (verified against the built JS). `route`
     scopes a rule to a page when its label could otherwise be ambiguous; a null
     route means "anywhere". The backend still enforces every action with a 403,
     so a missed button fails safely — this layer is purely cosmetic. */
  var ACTION_RULES = [
    // Recruitment
    { route: '/recruit', perm: 'recruitment.create', labels: [
        'post job', 'post new job', 'create interview', 'create new interview',
        'create interview generate link', 'schedule interview generate link'] },
    { route: '/recruit', perm: 'recruitment.edit', labels: [
        'generate meeting link', 'send interview invite via email', 'send invite now'] },
    // Employee (tasks / employee list under HR)
    // "+ New Submission" is deliberately absent, for the same reason as
    // "Apply Leave" below: submitting work is self-service. The API accepts a
    // submission in the caller's own name via or_self, so gating the button
    // behind employee.create hid it from Employee and Manager — the very people
    // the module exists for — while employee.create really governs submitting
    // on someone ELSE's behalf. Approve/Reject/Review stay gated.
    { route: null, perm: 'employee.create', labels: [
        'create task', 'create new task', 'new task',
        'add employee', 'add new employee'] },
    // Work submissions review — buttons are labelled "Approve"/"Reject" on the
    // submissions page; scope to that route so we don't touch the Leave page's
    // own Approve/Reject (which already carry data-perm).
    { route: '/employees/submissions', perm: 'submission.approve', labels: ['approve'] },
    { route: '/employees/submissions', perm: 'submission.reject', labels: ['reject'] },
    // Leave: "Apply Leave" is self-service — every employee may submit their OWN
    // leave request regardless of role (the API allows it via or_self), so the
    // button is intentionally NOT gated here. Gating it behind leave.create hid
    // it from HR Executive / Manager / Recruiter / IT / Payroll roles, who lack
    // that management permission but still need to request their own leave.
    // Approve/Reject already carry data-perm in the bundle and stay gated.
    // Attendance
    { route: null, perm: 'attendance.checkinout', labels: [
        'check in', 'check out', 'check in out',
        'clock in', 'clock out', 'clock in clock out'] },
    // Reports
    { route: '/reports', perm: 'reports.export', labels: ['export csv', 'export pdf'] },
  ];
  /* Normalise a label: keep letters + single spaces, lowercase. Strips emoji,
     leading "+ ", arrows and other decoration so "▶ Check In" -> "check in". */
  function normLabel(s) {
    return (s || '').replace(/[^a-zA-Z ]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  }

  /* 16x16 line icons for injected nav items, matching the bundle's own markup:
       <a class="nav-item"><span class="nav-icon"><svg …/></span>Label</a>
     `currentColor` makes them inherit the active/hover colours for free, so they
     behave exactly like React's icons in both themes. */
  function svg(body) {
    return '<svg viewBox="0 0 16 16" fill="none" width="16" stroke="currentColor" ' +
           'stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">' + body + '</svg>';
  }
  var ICON = {
    // Onboarding
    gauge:   svg('<path d="M2.5 12a5.5 5.5 0 1111 0"/><path d="M8 12l3-3.5"/><circle cx="8" cy="12" r="1" fill="currentColor" stroke="none"/>'),
    user:    svg('<circle cx="8" cy="5" r="2.6"/><path d="M2.8 13.5a5.2 5.2 0 0110.4 0"/>'),
    badge:   svg('<rect x="1.8" y="3" width="12.4" height="10" rx="1.6"/><circle cx="5.6" cy="7.4" r="1.5"/><path d="M3.4 11.2a2.6 2.6 0 014.4 0M9.6 6.8h3.1M9.6 9.4h3.1"/>'),
    file:    svg('<path d="M4 1.8h4.6L12 5.2v9H4z"/><path d="M8.4 1.9v3.4H12M5.9 8.6h4.2M5.9 11h4.2"/>'),
    check:   svg('<path d="M8 1.6l5.2 2v4.1c0 3-2.2 5.3-5.2 6.7-3-1.4-5.2-3.7-5.2-6.7V3.6z"/><path d="M5.9 7.9l1.5 1.5 2.8-3"/>'),
    laptop:  svg('<rect x="3" y="3.2" width="10" height="7" rx="1"/><path d="M1.4 12.8h13.2"/>'),
    card:    svg('<rect x="1.6" y="3.6" width="12.8" height="8.8" rx="1.5"/><path d="M1.6 6.6h12.8M4.2 9.9h2.6"/>'),
    gear:    svg('<circle cx="8" cy="8" r="2.1"/><path d="M8 1.6v1.6M8 12.8v1.6M14.4 8h-1.6M3.2 8H1.6M12.5 3.5l-1.1 1.1M4.6 11.4l-1.1 1.1M12.5 12.5l-1.1-1.1M4.6 4.6L3.5 3.5"/>'),
    // Payroll (these were injected as bare text too)
    dollar:  svg('<path d="M8 1.9v12.2M10.6 4.6H6.7a1.9 1.9 0 000 3.8h2.6a1.9 1.9 0 010 3.8H5.2"/>'),
    building:svg('<path d="M2.6 14V3.1l6-1.5V14"/><path d="M8.6 5.6h4.8V14M1.4 14h13.2M4.6 5.4h1.4M4.6 8h1.4M4.6 10.6h1.4M10.4 8.2h1.2M10.4 10.8h1.2"/>'),
    fileuser:svg('<path d="M4 1.8h4.6L12 5.2v9H4z"/><path d="M8.4 1.9v3.4H12"/><circle cx="8" cy="8.6" r="1.3"/><path d="M6 12.2a2.2 2.2 0 014 0"/>'),
    users:   svg('<circle cx="6.2" cy="5.4" r="2.2"/><path d="M1.9 13a4.4 4.4 0 018.6 0"/><path d="M10.6 3.6a2.2 2.2 0 010 3.7M11.8 9.2a4.4 4.4 0 012.4 3.1"/>'),
    handshake: svg('<path d="M1.6 6.4l2.6-2.2 3.8.9 3.8-.9 2.6 2.2"/><path d="M4.2 6.4l2.6 2.6 1.2-1.2 2.4 2.4M8 12.6l-2-2"/>'),
    // Employees section icons
    clock:   svg('<circle cx="8" cy="8" r="6.5"/><path d="M8 4.5V8l2.5 2"/>'),
    checkin:  svg('<rect x="1" y="1" width="14" height="14" rx="2.5"/><path d="M4 8l3 3 5-5"/>'),
    task:    svg('<rect x="2" y="2" width="12" height="12" rx="2"/><path d="M8 2v12M2 8h6"/>'),
    chat:    svg('<path d="M4 2.5h8a1.5 1.5 0 011.5 1.5v5a1.5 1.5 0 01-1.5 1.5H7l-3 2.5v-2.5H4A1.5 1.5 0 012.5 9V4A1.5 1.5 0 014 2.5z"/><circle cx="5.75" cy="6.5" r=".7" fill="currentColor" stroke="none"/><circle cx="8" cy="6.5" r=".7" fill="currentColor" stroke="none"/><circle cx="10.25" cy="6.5" r=".7" fill="currentColor" stroke="none"/>'),
    submit:  svg('<path d="M10 2H4a1.5 1.5 0 00-1.5 1.5v9A1.5 1.5 0 004 14h8a1.5 1.5 0 001.5-1.5V6L10 2zM10 2v4h4M6 9l1.5 1.5L11 7"/>'),
    calendar: svg('<rect x="2" y="3" width="12" height="11" rx="1.5"/><path d="M5 3V1M11 3V1M2 7h12"/>'),
    // Recruit section icons
    person:  svg('<path d="M8 2a3 3 0 100 6 3 3 0 000-6zM2 14c0-3.3 2.7-6 6-6s6 2.7 6 6"/>'),
    resume:  svg('<rect x="2" y="1" width="10" height="14" rx="1.5"/><path d="M5 5h6M5 7.5h6M5 10h4"/><circle cx="12" cy="12" r="3" fill="currentColor" opacity=".15" stroke="currentColor" stroke-width="1.1"/><path d="M11 12h2M12 11v2" stroke-width="1"/>'),
    f2f:     svg('<circle cx="6" cy="5" r="2.5"/><path d="M1 13c0-2.8 2.2-5 5-5"/><rect x="8" y="8" width="7" height="5.5" rx="1.5"/><path d="M10.5 10h2M10.5 11.5h1" stroke-width="1"/>'),
    list:    svg('<path d="M3 4h10M3 8h7M3 12h5"/>'),
    // HR Management section icons
    chart:   svg('<path d="M2 14l3-5 3 2.5 3-6.5 3 4"/>'),
    star:    svg('<polygon points="8,2 10,6 14,6.5 11,9.5 11.8,13.5 8,11.5 4.2,13.5 5,9.5 2,6.5 6,6" stroke-width="1.1"/>'),
    heart:   svg('<path d="M8 13s-6-3-6-7a4 4 0 018 0 4 4 0 018 0c0 4-6 7-6 7z"/>'),
    survey:  svg('<rect x="2" y="2" width="12" height="12" rx="2"/><path d="M5 8h6M5 5h6M5 11h3"/>'),
    comp:    svg('<path d="M2 14l2-4 4 2 2-6 2 3 2-6"/>'),
    // Intelligence icon
    analytics: svg('<circle cx="8" cy="8" r="6.5"/><path d="M5 8h6M8 5v6"/>'),
  };

  /* Nav items that the React bundle may NOT render for certain legacy roles.
     When the user holds the corresponding permission, we inject them so they
     appear in the sidebar dynamically. The React bundle hardcodes which sections
     each legacy role ('hr', 'recruitment') sees, so roles with RBAC permissions
     beyond their hardcoded set need injection here. For example, an HR Manager
     with attendance.view or recruitment.view needs those sections injected. */
  var NAV_INJECT = [
    {
      perm: 'payroll.view',
      section: 'Payroll',
      after: ['Overview'],
      items: [
        { href: '/payroll/run',              label: 'Payroll Run',           icon: ICON.dollar },
        { href: '/payroll/employer-record',  label: 'Employer of Record',    icon: ICON.building },
        { href: '/payroll/contractor-record',label: 'Contractor of Record',  icon: ICON.fileuser },
        { href: '/payroll/contractor-mgmt',  label: 'Contractor Mgmt',       icon: ICON.users },
        { href: '/payroll/peo',              label: 'PEO',                   icon: ICON.handshake },
      ]
    },
    {
      /* The Employees section (Attendance, Leave, Tasks, etc.) is only rendered
         by React for 'admin' and 'recruitment' roles. HR Manager/Executive
         roles with attendance.view or leave.view need these items injected.
         `permAny` means inject if ANY of these permissions is held. */
      perm: 'attendance.view',
      permAny: ['attendance.view', 'leave.view', 'employee.view'],
      section: 'Employees',
      after: ['HR Management', 'Payroll', 'Overview'],
      items: [
        { href: '/employees/attendance',    label: 'Attendance',        icon: ICON.clock },
        { href: '/employees/checkin',       label: 'Check In / Out',    icon: ICON.checkin },
        { href: '/employees/tasks',         label: 'Task Tracker',      icon: ICON.task },
        { href: '/employees/chat',          label: 'Employee Chat',     icon: ICON.chat },
        { href: '/employees/submissions',   label: 'Work Submissions',  icon: ICON.submit },
        { href: '/employees/leave',         label: 'Leave Management',  icon: ICON.calendar },
      ]
    },
    {
      /* The Recruit section is only rendered by React for 'admin' and
         'recruitment' roles. An HR Manager given recruitment.view needs it. */
      perm: 'recruitment.view',
      section: 'Recruit',
      after: ['Employees', 'HR Management', 'Payroll', 'Overview'],
      items: [
        { href: '/recruit',                 label: 'Recruit',           icon: ICON.person },
        { href: '/recruit/job-board',       label: 'Job Board',         icon: ICON.calendar },
        { href: '/recruit/resume-scoring',  label: 'Resume Scoring',    icon: ICON.resume },
        { href: '/recruit/interview',       label: 'F2F Interview',     icon: ICON.f2f },
      ]
    },
    {
      /* HR Management section (HRIS, Perform, Benefits, Surveys, Compensation)
         is only rendered by React for 'admin' and 'hr' roles. A Recruitment
         role given employee.view needs it. */
      perm: 'employee.view',
      section: 'HR Management',
      after: ['Overview'],
      items: [
        { href: '/hr/hris',                label: 'HRIS',              icon: ICON.chart },
        { href: '/hr/perform',             label: 'Perform',           icon: ICON.star },
        { href: '/hr/benefits',            label: 'Benefits',          icon: ICON.heart },
        { href: '/hr/surveys',             label: 'Surveys',           icon: ICON.survey },
        { href: '/hr/compensation',        label: 'Compensation',      icon: ICON.comp },
      ]
    },
    {
      perm: 'reports.view',
      section: 'Intelligence',
      after: ['Recruit', 'Employees', 'HR Management', 'Payroll', 'Overview'],
      items: [
        { href: '/ai-analytics',            label: 'AI Analytics',      icon: ICON.analytics },
      ]
    },
    {
      // The React bundle knows nothing about Onboarding — these routes exist
      // only in hrms-onboarding.js — so the whole section is injected here.
      // Individual items are then hidden per-role by applyNav() using the
      // ROUTE_PERMS entries above; a Manager sees only Dashboard, Candidates
      // and Work Authorization, never Payroll.
      perm: 'onboarding.view',
      section: 'Onboarding',
      after: ['Employees', 'HR Management', 'Overview'],   // onboarding feeds the Employees module — sit under it
      items: [
        { href: '/onboarding',              label: 'Dashboard',           icon: ICON.gauge },
        { href: '/onboarding/candidates',   label: 'Candidates',          icon: ICON.user },
        { href: '/onboarding/work-auth',    label: 'Work Authorization',  icon: ICON.badge },
        { href: '/onboarding/documents',    label: 'Documents',           icon: ICON.file },
        { href: '/onboarding/verification', label: 'Verification',        icon: ICON.check },
        { href: '/onboarding/assets',       label: 'IT Asset Allocation', icon: ICON.laptop },
        { href: '/onboarding/payroll',      label: 'Payroll Information', icon: ICON.card },
        { href: '/onboarding/settings',     label: 'Onboarding Settings',            icon: ICON.gear },
      ]
    },
    {
      // Phase 3 self-service modules, for everyone signed in. Pages live in
      // hrms-tickets.js / hrms-timesheets.js / hrms-orgchart.js (mounted by
      // hrms-sidecar.js); what each person may DO there is enforced by the API.
      perm: 'employee.view',
      permAny: ['employee.view', 'attendance.view', 'dashboard.view'],
      id: 'workspace',
      section: 'Workspace',
      after: ['Onboarding', 'Employees', 'HR Management', 'Overview'],
      items: [
        { href: '/tickets',                 label: 'Help Desk Tickets',   icon: ICON.task },
        { href: '/timesheets',              label: 'Timesheets',          icon: ICON.clock },
        { href: '/org-chart',               label: 'Org Chart',           icon: ICON.users },
        { href: '/my-pay',                  label: 'My Pay & Loans',      icon: ICON.card },
        { href: '/my-pay/tax',              label: 'Tax Declaration',     icon: ICON.file },
        { href: '/my-pay/w4',               label: 'W-4 (US)',            icon: ICON.file },
        { href: '/my-assets',               label: 'My Assets',           icon: ICON.laptop },
        { href: '/attendance/overtime',     label: 'Overtime & Comp-off', icon: ICON.clock },
        { href: '/help/guides',             label: 'Help & Guides',       icon: ICON.file },
      ]
    },
    {
      // Regional holiday calendars (hrms-holidays.js), shown right under
      // Settings in the Account section.
      perm: 'settings.view',
      permAny: ['settings.view', 'settings.manage'],
      id: 'holiday-calendars',
      section: 'Account',
      continues: 'Account',
      after: ['Account'],
      items: [
        { href: '/settings/holidays',       label: 'Holiday Calendars',   icon: ICON.calendar },
      ]
    },
    {
      // Attendance policy profiles, thresholds and penalties
      // (hrms-att-policy.js), under Settings in the Account section.
      perm: 'attendance.policy.view',
      permAny: ['attendance.policy.view', 'attendance.policy.manage'],
      id: 'attendance-policies',
      section: 'Account',
      continues: 'Account',
      after: ['Account'],
      items: [
        { href: '/settings/attendance-policies', label: 'Attendance Policies', icon: ICON.clock },
      ]
    },
    {
      // Applications from the public careers page (hrms-careers.js), as the
      // tail of the Recruit section whether React or this file rendered it.
      perm: 'recruitment.view',
      id: 'job-applications',
      section: 'Recruit',
      continues: 'Recruit',
      after: ['Recruit'],
      items: [
        { href: '/recruit/applications',    label: 'Job Applications',    icon: ICON.resume },
      ]
    },
    {
      // IT asset register (hrms-assets.js): the tail of Onboarding (next to
      // "IT Asset Allocation"); roles without Onboarding (IT Admin) get it
      // under its own "IT" heading.
      perm: 'assets.view',
      permAny: ['assets.view', 'assets.manage'],
      id: 'it-assets',
      section: 'IT',
      continues: 'Onboarding',
      after: ['Onboarding', 'Employees', 'HR Management', 'Overview'],
      items: [
        { href: '/it-assets',               label: 'IT Assets',           icon: ICON.laptop },
      ]
    }
  ];

  /* Inject a synthetic sidebar section when permitted but not rendered. */
  function injectMissingNavSections() {
    var sidebar = document.querySelector('.sidebar');
    if (!sidebar) return;
    for (var ni = 0; ni < NAV_INJECT.length; ni++) {
      var def = NAV_INJECT[ni];
      if (!known) continue;
      var hasPerm = false;
      if (def.permAny) {
        for (var pa = 0; pa < def.permAny.length; pa++) {
          if (set.has(def.permAny[pa])) { hasPerm = true; break; }
        }
      } else {
        hasPerm = set.has(def.perm);
      }
      var syntheticId = 'hrms-injected-nav-' + (def.id || def.section.toLowerCase().replace(/[^a-z0-9]+/g, '-'));
      var existing = document.getElementById(syntheticId);
      if (!hasPerm) {
        // Remove previously injected section if permission was revoked
        if (existing) existing.parentNode.removeChild(existing);
        continue;
      }
      // Check if the React bundle has already rendered items for this section.
      // Anchors WE injected must not count: they live in the sidebar too, so a
      // naive href lookup finds our own section, concludes React rendered it,
      // and deletes it — then re-injects on the next observer tick, forever.
      // The section would flicker or vanish outright depending on timing.
      var alreadyInDom = false;
      for (var ii = 0; ii < def.items.length; ii++) {
        var hit = sidebar.querySelector('a.nav-item[href="' + def.items[ii].href + '"]');
        if (hit && !(existing && existing.contains(hit))) { alreadyInDom = true; break; }
      }
      if (alreadyInDom) {
        // React rendered them — remove our injected section (if any) and let React own them
        if (existing) existing.parentNode.removeChild(existing);
        continue;
      }
      if (existing) continue; // already injected
      // Build section
      var sec = document.createElement('div');
      sec.className = 'nav-section';
      sec.id = syntheticId;
      var contSec = null;
      if (def.continues) {
        var allSecs = sidebar.querySelectorAll('.nav-section');
        for (var cs = 0; cs < allSecs.length && !contSec; cs++) {
          var cl = allSecs[cs].querySelector('.nav-label');
          if (cl && (cl.textContent || '').trim().toLowerCase() === def.continues.toLowerCase()) contSec = allSecs[cs];
        }
      }
      if (contSec) {
        // Visually part of the section above: no heading, no top gap.
        sec.style.paddingTop = '0';
        sec.setAttribute('data-continues', def.continues);
        contSec.style.paddingBottom = '0';
      } else {
        var labelEl = document.createElement('div');
        labelEl.className = 'nav-label';
        labelEl.textContent = def.section;
        sec.appendChild(labelEl);
      }
      for (var ji = 0; ji < def.items.length; ji++) {
        var item = def.items[ji];
        var a = document.createElement('a');
        a.className = 'nav-item';
        a.href = item.href;
        if (item.icon) {
          // Same markup React emits, so the icon picks up .nav-item's active and
          // hover colours (via currentColor) with no extra CSS.
          var ic = document.createElement('span');
          ic.className = 'nav-icon';
          ic.innerHTML = item.icon;
          a.appendChild(ic);
          a.appendChild(document.createTextNode(item.label));
        } else {
          a.textContent = item.label;
        }
        a.addEventListener('click', function (ev) {
          ev.preventDefault();
          navTo(this.getAttribute('href'));
        });
        sec.appendChild(a);
      }
      // Place the section where it belongs in the menu, not just at the bottom.
      // `after` names the section(s) it should follow; without it we fall back to
      // the end of the sidebar, above the footer.
      var placed = false;
      if (def.after) {
        var afterList = Array.isArray(def.after) ? def.after : [def.after];
        var secs = sidebar.querySelectorAll('.nav-section');
        for (var ai = 0; ai < afterList.length && !placed; ai++) {
          var targetAfter = afterList[ai].toLowerCase();
          for (var si = 0; si < secs.length; si++) {
            var lbl = secs[si].querySelector('.nav-label');
            var txt = ((lbl && lbl.textContent) || '').trim().toLowerCase();
            if (txt === targetAfter) {
              secs[si].parentNode.insertBefore(sec, secs[si].nextSibling);
              placed = true;
              break;
            }
          }
        }
      }
      if (!placed) {
        var footer = sidebar.querySelector('.sidebar-footer');
        if (footer && footer.parentNode) footer.parentNode.insertBefore(sec, footer);
        else sidebar.appendChild(sec);
      }
    }
  }

  /* Resolve the permission a path/href requires (shared by nav + route guard).
     Honours the optional `exact` flag so '/' only matches the dashboard itself,
     not every route (which all begin with '/'). */
  function permForPath(path) {
    if (!path) return null;
    /* Self-service: an employee may open their OWN profile (/hr/hris/<email>)
       without employee.view. The API enforces the same rule (employee_profile
       in api/views.py); this only stops the guard covering a page the server
       is happy to serve. Numeric keys (AppUser ids) are not matched because
       the session does not carry the id -- self links always use the email. */
    var selfKey = /^\/hr\/hris\/([^/]+)\/?$/.exec(path);
    if (selfKey) {
      var k = selfKey[1];
      try { k = decodeURIComponent(k); } catch (_) {}
      if (k && k.toLowerCase() === (sessionEmail() || '').toLowerCase()) return null;
    }
    for (var i = 0; i < ROUTE_PERMS.length; i++) {
      var prefix = ROUTE_PERMS[i][0], exact = ROUTE_PERMS[i][2];
      var hit = exact ? (path === prefix) : (path.indexOf(prefix) === 0);
      if (hit) return ROUTE_PERMS[i][1];
    }
    return null;
  }
  function navPermFor(href) { return permForPath(href); }
  function setHidden(el, hide, flag) {
    if (hide) {
      if (el.style.display !== 'none') { el.dataset[flag] = '1'; el.style.display = 'none'; }
    } else if (el.dataset[flag]) {
      el.style.display = '';
      delete el.dataset[flag];
    }
  }
  /* "My Team" (hrms-myteam.js) is for people who manage someone, which no
     permission expresses — /api/my-team/summary decides (`show`) and gives
     the pending-approvals count for the badge. Shown first in Workspace. */
  var myTeam = { show: false, pending: 0, at: 0 };
  function loadMyTeam(force) {
    var em = sessionEmail();
    if (!em) { myTeam.show = false; return; }
    if (!force && Date.now() - myTeam.at < 110000) return;
    myTeam.at = Date.now();
    fetch('/api/my-team/summary', { headers: { 'X-User-Email': em } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (!d) return;
        myTeam.show = !!d.show;
        myTeam.pending = +d.pending || 0;
        ensureMyTeamLink();
      })
      .catch(function () {});
  }
  function ensureMyTeamLink() {
    var sec = document.getElementById('hrms-injected-nav-workspace');
    var link = document.getElementById('hrms-nav-myteam');
    if (!myTeam.show || !sec) { if (link && link.parentNode) link.parentNode.removeChild(link); return; }
    if (!link) {
      link = document.createElement('a');
      link.id = 'hrms-nav-myteam';
      link.className = 'nav-item';
      link.href = '/my-team';
      var ic = document.createElement('span');
      ic.className = 'nav-icon';
      ic.innerHTML = ICON.users;
      link.appendChild(ic);
      link.appendChild(document.createTextNode('My Team'));
      var badge = document.createElement('span');
      badge.className = 'hrms-myteam-badge';
      badge.style.cssText = 'margin-left:auto;min-width:18px;height:18px;padding:0 6px;border-radius:9px;' +
        'background:var(--danger,#ef4444);color:#fff;font-size:11px;font-weight:700;line-height:18px;text-align:center;display:none';
      link.appendChild(badge);
      link.addEventListener('click', function (ev) { ev.preventDefault(); navTo('/my-team'); });
    }
    var label = sec.querySelector('.nav-label');
    var first = label ? label.nextSibling : sec.firstChild;
    if (link.parentNode !== sec || (first !== link)) sec.insertBefore(link, first);
    var bd = link.querySelector('.hrms-myteam-badge');
    var txt = myTeam.pending > 99 ? '99+' : String(myTeam.pending);
    if (bd.textContent !== txt) bd.textContent = txt;
    var disp = myTeam.pending > 0 ? 'inline-block' : 'none';
    if (bd.style.display !== disp) bd.style.display = disp;
    link.title = myTeam.pending ? myTeam.pending + ' approval' + (myTeam.pending === 1 ? '' : 's') + ' waiting' : 'My Team';
  }

  function applyNav() {
    if (!known) return;                 // don't restrict until we know the role's perms
    // First ensure any missing nav sections are injected for permitted modules
    injectMissingNavSections();
    loadMyTeam(false);
    ensureMyTeamLink();
    var items = document.querySelectorAll('.nav-item');
    for (var i = 0; i < items.length; i++) {
      var a = items[i];
      var perm = navPermFor(a.getAttribute('href') || '');
      if (perm) setHidden(a, !set.has(perm), 'hrmsNavHidden');
    }
    // collapse any section whose items are now all hidden (skip our own console entry)
    var secs = document.querySelectorAll('.nav-section');
    for (var j = 0; j < secs.length; j++) {
      var sec = secs[j];
      if (sec.id === 'hrms-rbac-nav') continue;
      var links = sec.querySelectorAll('.nav-item');
      if (!links.length) continue;
      var anyVisible = false;
      for (var k = 0; k < links.length; k++) { if (links[k].style.display !== 'none') { anyVisible = true; break; } }
      setHidden(sec, !anyVisible, 'hrmsSecHidden');
    }
  }

  function applyActiveNav() {
    // hrms-sidebar.js lights "Settings" while the account drawer is open; leave the sidebar alone.
    if (window.__hrmsSettingsDrawerOpen && window.__hrmsSettingsDrawerOpen()) return;
    var currentPath = (location.pathname || '/').replace(/\/+$/, '') || '/';
    // These pages sit under "Payroll Run" in the menu, which is what hrms-sidecar.js and
    // hrms-sidebar.js light for them. Without the same rule here this function switched that
    // highlight off again and the two fought: the menu flickered on every one of these pages.
    var PAYROLL_SECTIONS = ['/payroll/compliance', '/payroll/banking', '/payroll/us', '/payroll/separations'];
    for (var ps = 0; ps < PAYROLL_SECTIONS.length; ps++) {
      if (currentPath === PAYROLL_SECTIONS[ps] || currentPath.indexOf(PAYROLL_SECTIONS[ps] + '/') === 0) { currentPath = '/payroll/run'; break; }
    }
    var items = document.querySelectorAll('.nav-item[href]');
    var paths = [];
    var longestMatch = '';

    for (var i = 0; i < items.length; i++) {
      var href = items[i].getAttribute('href') || '';
      if (href.charAt(0) !== '/') { paths.push(''); continue; }
      var path = href.split(/[?#]/, 1)[0].replace(/\/+$/, '') || '/';
      paths.push(path);
      var matches = path === '/'
        ? currentPath === '/'
        : currentPath === path || currentPath.indexOf(path + '/') === 0;
      if (matches && path.length > longestMatch.length) longestMatch = path;
    }

    for (var j = 0; j < items.length; j++) {
      if (!paths[j]) continue;          // leave non-route menu links alone
      var active = paths[j] === longestMatch && !!longestMatch;
      items[j].classList.toggle('active', active);
      if (active) items[j].setAttribute('aria-current', 'page');
      else items[j].removeAttribute('aria-current');
    }
  }

  /* ── full-page access guard: block routes the role can't view ──────────── */
  /* The React bundle only tags a couple of buttons with data-perm, so hiding
     alone can't restrict whole pages. This finds the permission required by the
     CURRENT route (ROUTE_PERMS) and, when the role lacks it, covers the page
     with an "Access denied" overlay. Fail-open: only enforces once `known`. */
  var GUARD_ID = 'hrms-access-denied';
  function navTo(href) {
    // A page drawn by an overlay (hrms-sidecar.js) would otherwise restore its
    // own URL right after React navigates away, and the button looked dead.
    try { if (window.HRMSSidecar && window.HRMSSidecar.release) window.HRMSSidecar.release(); } catch (_) {}
    if (window.__reactRouterNavigate) { window.__reactRouterNavigate(href); }
    else { window.location.href = href; }
    setTimeout(function () {
      if ((location.pathname || '/') !== href) { window.location.href = href; return; }   // last resort: a real load
      applyRouteGuard();
    }, 400);
  }
  /* The first route the user IS allowed to open — used as the overlay's landing
     target so we never bounce them to a page they also can't see. Dashboard is
     preferred; otherwise the first granted module. Returns null if none. */
  function firstAllowedRoute() {
    if (set.has('dashboard.view')) return '/';
    for (var i = 0; i < ROUTE_PERMS.length; i++) {
      if (ROUTE_PERMS[i][0] === '/') continue;
      if (set.has(ROUTE_PERMS[i][1])) return ROUTE_PERMS[i][0];
    }
    return null;
  }
  function removeGuard() {
    var g = document.getElementById(GUARD_ID);
    if (g && g.parentNode) g.parentNode.removeChild(g);
  }
  function buildGuard() {
    var landing = firstAllowedRoute();
    var o = document.createElement('div');
    o.id = GUARD_ID;
    o.setAttribute('style', [
      'position:fixed', 'inset:0', 'z-index:99999',
      'display:flex', 'align-items:center', 'justify-content:center',
      'background:rgba(248,250,252,0.97)', 'backdrop-filter:blur(2px)',
      'font-family:inherit', 'text-align:center', 'padding:24px'
    ].join(';'));
    o.innerHTML =
      '<div style="max-width:420px">' +
        '<div style="font-size:44px;line-height:1;margin-bottom:16px">🔒</div>' +
        '<div style="font-size:20px;font-weight:700;color:#0f172a;margin-bottom:8px">Access denied</div>' +
        '<div style="font-size:14px;color:#475569;margin-bottom:20px">Your role doesn’t include access to this page. ' +
        'Contact an administrator if you believe this is a mistake.</div>' +
        (landing
          ? '<button id="hrms-access-denied-home" style="background:#2563eb;color:#fff;border:0;border-radius:8px;' +
            'padding:10px 18px;font-size:14px;font-weight:600;cursor:pointer">Go to an allowed page</button>'
          : '') +
      '</div>';
    var btn = o.querySelector('#hrms-access-denied-home');
    if (btn) btn.addEventListener('click', function () { navTo(landing); });
    return o;
  }
  function applyRouteGuard() {
    var perm = permForPath(location.pathname || '');
    var denied = known && perm && !set.has(perm);
    if (denied) { if (!document.getElementById(GUARD_ID)) document.body.appendChild(buildGuard()); }
    else removeGuard();
  }

  /* Hide action buttons whose label maps to a permission the role lacks. */
  function applyActions() {
    if (!known) return;
    var path = location.pathname || '';
    var btns = document.querySelectorAll('button, [role="button"], a.btn, a.button');
    for (var r = 0; r < ACTION_RULES.length; r++) {
      var rule = ACTION_RULES[r];
      if (rule.route && path.indexOf(rule.route) !== 0) continue;   // rule not for this page
      var lack = !set.has(rule.perm);
      for (var i = 0; i < btns.length; i++) {
        var el = btns[i];
        if (rule.labels.indexOf(normLabel(el.textContent)) !== -1) {
          setHidden(el, lack, 'hrmsActHidden');
        }
      }
    }
  }

  /* ── hide/show every [data-perm] element + gate nav per loaded perms ───── */
  /* The observer is DISCONNECTED while we mutate the sidebar and reconnected
     afterwards, so our own inserts/hides never re-fire it. This is what breaks
     the insert → React-reverts → observer → re-insert feedback loop that made
     the sidebar shake. */
  var _mo = null;
  function _observe() {
    if (_mo) _mo.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class']
    });
  }
  /* Hide the whole "Action" column of the Leave / Work Submissions tables when
     the user lacks leave.action / submission.action (not just the buttons). The
     column is located by the Approve/Reject buttons it contains, so it works
     regardless of the header text; falls back to an "Action(s)" header. */
  function actionColIndex(table) {
    var bodyRows = table.querySelectorAll('tbody tr');
    for (var r = 0; r < bodyRows.length; r++) {
      var cells = bodyRows[r].children;
      for (var c = 0; c < cells.length; c++) {
        var btns = cells[c].querySelectorAll('button,[role="button"],a');
        for (var b = 0; b < btns.length; b++) {
          var txt = (btns[b].textContent || '').trim().toLowerCase();
          if (txt === 'approve' || txt === 'reject') return c;
        }
      }
    }
    var headRow = table.querySelector('thead tr');
    if (headRow) {
      for (var i = 0; i < headRow.children.length; i++) {
        if (/^actions?$/i.test((headRow.children[i].textContent || '').trim())) return i;
      }
    }
    return -1;
  }
  function gateActionColumns() {
    var path = location.pathname, need = null;
    if (path.indexOf('/employees/leave') !== -1) need = 'leave.action';
    else if (path.indexOf('/employees/submissions') !== -1) need = 'submission.action';
    else return;
    var hide = known && !set.has(need);
    var tables = document.querySelectorAll('table');
    for (var t = 0; t < tables.length; t++) {
      var table = tables[t];
      var idx = actionColIndex(table);
      if (idx === -1) continue;
      // Self-service controls share the Action column: an employee deleting
      // their OWN pending leave request has a Delete button there even though
      // the role lacks leave.action. Such buttons carry data-keepcol; when any
      // is present the column must stay visible — the gated Approve/Reject
      // buttons are still hidden individually via their data-perm tags.
      var colHide = hide && !table.querySelector('[data-keepcol]');
      var headRow = table.querySelector('thead tr');
      var colCount = headRow ? headRow.children.length : 0;
      var rows = table.querySelectorAll('tr');
      for (var r = 0; r < rows.length; r++) {
        var cells = rows[r].children;
        if (colCount && cells.length !== colCount) continue; // skip colspan/empty-state rows
        if (cells[idx]) cells[idx].style.display = colHide ? 'none' : '';
      }
    }
  }

  function applyPerms() {
    if (_mo) _mo.disconnect();
    try {
      var els = document.querySelectorAll('[data-perm]');
      for (var i = 0; i < els.length; i++) {
        var el = els[i];
        var code = el.getAttribute('data-perm');
        if (!code) continue;
        setHidden(el, known && !set.has(code), 'hrmsHidden');
      }
      applyNav();
      applyActiveNav();
      applyRouteGuard();
      applyActions();
      gateActionColumns();
    } finally {
      _observe();
    }
  }
  var _t = null;
  function scheduleApply() {
    if (_t) return;                       // trailing debounce — never runs at frame rate
    _t = setTimeout(function () { _t = null; applyPerms(); }, 120);
  }

  /* ── load the effective permissions for the signed-in user ─────────────── */
  function refresh(opts) {
    var em = sessionEmail();
    if (!em) { known = false; applyPerms(); return; }
    // Skip the poll entirely while offline or backing off: a request we know
    // will fail only costs a console error, and the catch below would drop us
    // to the unenforced state for no reason. Keeping the last known permission
    // set through a connection blip is both quieter and safer.
    if (window.HRMSNet && !window.HRMSNet.ready('perms', opts)) return;
    var hdrs = {};
    try { hdrs['X-User-Email'] = em; } catch (_) {}
    (window.HRMSNet ? window.HRMSNet.fetch('perms', '/api/me/permissions?email=' + encodeURIComponent(em), { headers: hdrs })
                    : fetch('/api/me/permissions?email=' + encodeURIComponent(em), { headers: hdrs }))
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (d && Array.isArray(d.permissions)) {
          set = new Set(d.permissions);
          // The single "action" permission grants both approve & reject. The
          // React bundle still tags its Leave buttons with the old codes, so
          // alias them: leave.action ⇒ leave.approve/reject (same for submission).
          if (set.has('leave.action')) { set.add('leave.approve'); set.add('leave.reject'); }
          if (set.has('submission.action')) { set.add('submission.approve'); set.add('submission.reject'); }
          known = true;
          try {
            localStorage.setItem('hrms_permissions', JSON.stringify(d.permissions));
            localStorage.setItem('hrms_role_name', d.role || '');
          } catch (_) {}
          window.dispatchEvent(new CustomEvent('hrmsPermsLoaded', { detail: { permissions: d.permissions, role: d.role } }));
          syncSessionRole(d.accountRole);
        } else {
          known = false;   // reachable but no valid set → don't enforce
        }
        applyPerms();
      })
      .catch(function () {
        // API unreachable (e.g. server down) → fail OPEN, never hold stale restrictions
        known = false;
        applyPerms();
      });
  }

  /* The React app builds its menu from the role saved in the browser at
     login (admin → every section, recruitment → Recruit + Employees, hr →
     Payroll + HR Management) and never re-reads it. When the account's role
     changes, correct the saved session and reload ONCE so the menu follows —
     instead of a Super Admin seeing a recruiter's menu until they sign out.
     The sessionStorage guard stops a reload loop if anything else rewrites it. */
  function syncSessionRole(accountRole) {
    if (!accountRole) return;
    var s;
    try { s = JSON.parse(localStorage.getItem('hrms_session') || 'null'); } catch (_) { return; }
    if (!s || !s.email || s.role === accountRole) return;
    var guard = 'hrms_role_synced_' + s.email + '_' + accountRole;
    try { if (sessionStorage.getItem(guard)) return; sessionStorage.setItem(guard, '1'); } catch (_) { return; }
    s.role = accountRole;
    try { localStorage.setItem('hrms_session', JSON.stringify(s)); } catch (_) { return; }
    location.reload();
  }

  /* ── observe React renders + re-check on navigation ────────────────────── */
  function watch() {
    _mo = new MutationObserver(scheduleApply);
    applyPerms();   // applyPerms (re)connects the observer in its finally block
  }

  /* re-load when the signed-in account changes (same-tab login/logout) */
  var curEmail = sessionEmail();
  setInterval(function () {
    var em = sessionEmail();
    if (em !== curEmail) {
      curEmail = em;
      set = new Set(); known = false;
      if (em) refresh({ background: false }); else { try { localStorage.removeItem('hrms_permissions'); } catch (_) {} applyPerms(); }
    }
  }, 2000);
  /* pick up permission changes made by an admin without a full re-login */
  setInterval(refresh, 10000);
  /* a hidden tab stops polling, so re-sync the moment it is looked at again */
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) refresh({ background: false });
  });
  window.addEventListener('hrmsNetOnline', function () { refresh({ background: false }); });
  /* cross-tab: another tab logged in/out or perms changed */
  window.addEventListener('storage', function (e) {
    if (e.key === 'hrms_session' || e.key === 'hrms_permissions') {
      set = new Set(); known = false; curEmail = sessionEmail(); applyPerms(); refresh({ background: false });
    }
  });
  /* SPA route change → re-apply gating/guard immediately, and re-pull the live
     permission set so an admin's edits take effect on the very next navigation
     (not just on the 10s poll). */
  function onRouteChange() { scheduleApply(); applyRouteGuard(); refresh({ background: false }); }
  var _push = history.pushState;
  history.pushState = function () { _push.apply(history, arguments); onRouteChange(); };
  window.addEventListener('popstate', onRouteChange);
  /* allow other scripts to force a reload of permissions */
  window.__hrmsRefreshPerms = function () { refresh({ background: false }); };

  refresh({ background: false });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', watch);
  else watch();

  console.log('[hrms-perms] loaded — known:', known);
})();
