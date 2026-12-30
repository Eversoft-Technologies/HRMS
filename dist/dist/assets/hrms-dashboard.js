/**
 * hrms-dashboard.js — Professional Real-Time Main System Dashboard (Flicker-Free)
 *
 * Provides:
 *  - Instant synchronous cached mount (eliminating startup flash and flickering)
 *  - Live KPI Cards with live database calculations and in-place DOM updates
 *  - Professional Department Breakdown (Doughnut / Pie / Bar View) with in-place chart sync
 *  - Headcount Growth Trend and Workforce Attendance status charts
 *  - Ultra-Professional Employee Directory Filters (Quick Department pills, Status toggles, live search, column sorting)
 *  - Isolated table search & filtering (no canvas re-renders or page tear-down)
 *  - Smooth in-place data updates on background refresh, focus, and visibility changes
 */
(function () {
  'use strict';

  var DASHBOARD_MOUNT_ID = 'hrms-live-dashboard-wrap';
  var CACHE_KEY = 'hrms_dash_stats_cache';

  var state = {
    data: null,
    loading: false,
    inFlightPromise: null,
    lastUpdated: null,
    charts: {}, // map of id -> Chart instance
    searchQuery: '',
    deptFilter: 'all',
    statusFilter: 'all',
    page: 1,
    pageSize: 10,
    deptChartType: 'doughnut', // doughnut | pie | bar
    sortColumn: 'name',
    sortAsc: true,
    mounted: false
  };

  var DEPT_PALETTE = [
    { color: '#6366f1', hover: '#4f46e5' }, // Purple / Indigo (Non-IT)
    { color: '#06b6d4', hover: '#0891b2' }, // Cyan (IT)
    { color: '#10b981', hover: '#059669' }, // Emerald (Engineering)
    { color: '#f59e0b', hover: '#d97706' }, // Amber
    { color: '#f43f5e', hover: '#e11d48' }, // Rose
    { color: '#8b5cf6', hover: '#7c3aed' }, // Purple
    { color: '#3b82f6', hover: '#2563eb' }, // Blue
    { color: '#ec4899', hover: '#db2777' }, // Pink
    { color: '#14b8a6', hover: '#0d9488' }  // Teal
  ];

  /* USA view. The server sends d.usa to the Recruiter (USA) role only (and only
     for that signed-in user), so every other role renders exactly as before. */
  var USA = false;
  var REGION = false;   // USA or India recruiter: a region-only view that starts empty
  var HIDE_DEAD = false; // USA or India recruiter: no links to pages the role cannot open
  function usaOn(d) {
    return !!(d && d.usa && String(d.usa.email || '').toLowerCase() === String(getEmail() || '').toLowerCase());
  }
  function indiaOn(d) {
    return !!(d && d.india && String(d.india.email || '').toLowerCase() === String(getEmail() || '').toLowerCase());
  }
  function usd(v) {
    v = Number(v) || 0;
    if (v >= 1e6) return '$' + (v / 1e6).toFixed(2) + 'M';
    if (v >= 1e3) return '$' + (v / 1e3).toFixed(1) + 'K';
    return '$' + v.toLocaleString('en-US', { maximumFractionDigits: 0 });
  }
  function pct(n, total) { return total ? Math.round((n / total) * 100) : 0; }

  /* The four KPI cards: [{id,label,val,sub,trend,color}]. */
  function kpiCards(d) {
    var att = d.attendance || { present: 0, total: 1, rate: 100, wfh: 0, late: 0, onLeave: 0 };
    if (USA) {
      var u = d.usa.attendance || {};
      return [
        { id: 'dash-kpi-emp', label: 'Total Employees', val: d.totalEmployees || '0',
          sub: (d.activeEmployees || '0') + ' active employees',
          trend: '\u2191 +' + (d.newJoinersThisMonth || 0) + ' this month', color: 'blue' },
        { id: 'dash-kpi-pay', label: 'Payroll This Pay Period', val: usd(d.usa.payrollValue),
          sub: 'Estimated Gross Payroll', trend: (d.usa.payFrequency || 'Monthly') + ' pay schedule', color: 'purple' },
        { id: 'dash-kpi-pos', label: 'Open Positions', val: d.openPositions || '0',
          sub: 'Active Job Openings', trend: (d.totalOpenings || '0') + ' total openings', color: 'green' },
        { id: 'dash-kpi-att', label: 'Today\'s Time & Attendance', val: pct(u.clockedIn || 0, u.total || 0) + '%',
          sub: (u.clockedIn || 0) + ' Clocked In \u2022 ' + (u.notYetClockedIn || 0) + ' Not Yet Clocked In',
          trend: (u.onPto || 0) + ' on PTO \u2022 ' + (u.absent || 0) + ' Absent', color: 'orange' }
      ];
    }
    return [
      { id: 'dash-kpi-emp', label: 'Total Employees', val: d.totalEmployees || '0',
        sub: d.activeEmployees + ' active in directory', trend: '\u2191 +' + (d.newJoinersThisMonth || 0) + ' this month', color: 'blue' },
      { id: 'dash-kpi-pay', label: 'Monthly Payroll', val: d.monthlyPayroll || '\u20b90',
        sub: 'Estimated Gross', trend: 'Live Calculation', color: 'purple' },
      { id: 'dash-kpi-pos', label: 'Open Positions', val: d.openPositions || '0',
        sub: d.totalOpenings + ' total openings', trend: 'Active Job Posts', color: 'green' },
      { id: 'dash-kpi-att', label: 'Attendance Today', val: att.rate + '%',
        sub: att.present + ' / ' + att.total + ' present',
        trend: (att.wfh ? att.wfh + ' WFH \u2022 ' : '') + (att.late ? att.late + ' Late' : 'On track'), color: 'orange' }
    ];
  }

  /* Bars of the Today's Attendance chart. */
  function attSeries(d) {
    var att = d.attendance || {};
    if (USA) {
      var u = d.usa.attendance || {};
      return {
        labels: ['Clocked In', 'Clocked Out', 'On PTO', 'Absent', 'Remote'],
        data: [u.clockedIn || 0, u.clockedOut || 0, u.onPto || 0, u.absent || 0, u.remote || 0],
        colors: ['#10b981', '#64748b', '#ef4444', '#f59e0b', '#2563eb'],
        total: u.total || 0
      };
    }
    var presentOffice = Math.max(0, (att.present || 0) - (att.wfh || 0));
    return {
      labels: ['Present in Office', 'Work From Home', 'Late Check-in', 'Leave Today'],
      data: [presentOffice, att.wfh || 0, att.late || 0, att.onLeave || 0],
      colors: ['#10b981', '#2563eb', '#f59e0b', '#ef4444'],
      total: 0
    };
  }

  /* A Review button must not lead to an Access denied page: hide it when the
     signed-in role lacks the permission that page needs. */
  var USA_PATH_PERMS = {
    '/employees/leave': 'leave.view',
    '/employees/attendance': 'attendance.view',
    '/employees/checkin': 'attendance.view',
    '/employees/submissions': 'employee.view',
    '/recruit/job-board': 'recruitment.view',
    '/hr/hris': 'employee.view'
  };
  function usaCanOpen(path) {
    var need = USA_PATH_PERMS[String(path || '').split(/[?#]/)[0]];
    if (!need || typeof window.__hrmsCan !== 'function') return true;
    try { return !!window.__hrmsCan(need); } catch (_) { return true; }
  }

  function usaPendingLabel(label) {
    return String(label)
      .replace(/leave request/, 'PTO request')
      .replace(/WFH request/, 'remote work request')
      .replace(/attendance correction/, 'timecard correction')
      .replace(/work deliverable/, 'timesheet submission')
      .replace(/active job post/, 'active job opening');
  }

  /* Five columns under the attendance chart (the markup ships with four). */
  function usaAttAxis(d) {
    if (!USA) return;
    var axis = document.querySelector('.hrms-att-bottom-axis');
    if (!axis) return;
    var cols = axis.querySelectorAll('.hrms-att-bottom-col');
    while (cols.length && cols.length < 5) {
      axis.appendChild(cols[cols.length - 1].cloneNode(true));
      cols = axis.querySelectorAll('.hrms-att-bottom-col');
    }
    axis.style.gridTemplateColumns = 'repeat(5, 1fr)';
    var labels = attSeries(d).labels;
    for (var i = 0; i < cols.length; i++) {
      var l = cols[i].querySelector('.hrms-att-col-label');
      if (l && l.textContent !== labels[i]) l.textContent = labels[i];
    }
  }

  /* Departments shown on the dashboard: the same ten as Employee Records. A department that
     shares a word with one of them is counted under it (Sales -> Bench Sales, HR -> HR
     Department, Operations -> Operations Head), in the chart, the list, the pills and the
     directory filter. A department that matches none keeps its own entry. */
  var DEPT_GROUPS = ['Bench Sales', 'Data', 'Design', 'Engineering', 'Finance', 'HR Department', 'IT',
                     'Operations Head', 'Product', 'Recruitment'];
  function deptWords(x) { return String(x || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean); }
  function deptGroup(name) {
    var n = String(name || '').trim(), lc = n.toLowerCase(), i, w;
    if (!n) return n;
    for (i = 0; i < DEPT_GROUPS.length; i++) if (DEPT_GROUPS[i].toLowerCase() === lc) return DEPT_GROUPS[i];
    w = deptWords(n);
    for (i = 0; i < DEPT_GROUPS.length; i++) {
      if (deptWords(DEPT_GROUPS[i]).some(function (x) { return w.indexOf(x) !== -1; })) return DEPT_GROUPS[i];
    }
    return n;
  }
  function groupDepartments(d) {
    if (!d || !Array.isArray(d.departments)) return d;
    var by = {}, order = [];
    d.departments.forEach(function (x) {
      var g = deptGroup(x && x.department);
      if (!g) return;
      if (!by[g]) { by[g] = Object.assign({}, x, { department: g, count: 0 }); order.push(g); }
      by[g].count += Number(x.count) || 0;
    });
    d.departments = order.map(function (g) { return by[g]; }).sort(function (a, b) {
      return (b.count - a.count) || a.department.localeCompare(b.department);
    });
    return d;
  }

  function cacheKey() {
    var r = benchRegion();
    return r ? CACHE_KEY + ':bench:' + r : CACHE_KEY;
  }

  function getCachedStats() {
    try {
      var raw = localStorage.getItem(cacheKey());
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && (parsed.totalEmployees !== undefined || parsed.attendance)) {
        return groupDepartments(parsed);
      }
    } catch (_) {}
    return null;
  }

  function setCachedStats(data) {
    if (!data) return;
    try {
      localStorage.setItem(cacheKey(), JSON.stringify(data));
    } catch (_) {}
  }

  function injectDashboardStyles() {
    var existingStyle = document.getElementById('hrms-dash-pro-styles');
    if (existingStyle) return;
    var style = document.createElement('style');
    style.id = 'hrms-dash-pro-styles';
    style.textContent = [
      '#hrms-live-dashboard-wrap { font-family: Inter, system-ui, -apple-system, sans-serif; color: var(--text); }',
      '.hrms-dash-header-bar { display: flex; align-items: center; justify-content: space-between; margin-bottom: 20px; flex-wrap: wrap; gap: 12px; background: var(--bg2); border: 1px solid var(--border2); padding: 12px 18px; border-radius: 14px; box-shadow: 0 2px 8px rgba(0,0,0,0.03); backdrop-filter: blur(8px); }',
      '.hrms-live-badge { display: inline-flex; align-items: center; gap: 8px; font-size: 13px; font-weight: 600; color: var(--text); }',
      '.hrms-live-dot { width: 9px; height: 9px; border-radius: 50%; background: #10b981; box-shadow: 0 0 10px #10b981; animation: hrmsPulse 2s infinite; }',
      '@keyframes hrmsPulse { 0% { transform: scale(0.95); box-shadow: 0 0 0 0 rgba(16, 185, 129, 0.7); } 70% { transform: scale(1.05); box-shadow: 0 0 0 8px rgba(16, 185, 129, 0); } 100% { transform: scale(0.95); box-shadow: 0 0 0 0 rgba(16, 185, 129, 0); } }',
      
      /* 3-Column Layout */
      '.hrms-dash-3col-row { display: grid; grid-template-columns: 1.15fr 1fr 1fr; gap: 16px; margin-bottom: 24px; align-items: stretch; }',
      '@media (max-width: 1100px) { .hrms-dash-3col-row { grid-template-columns: 1fr; } }',

      /* Chart cards. Grid items default to min-width:auto, so a card could not
         shrink below the canvas's last rendered width and ran off the right of
         a phone screen; min-width:0 lets Chart.js resize to the card instead. */
      '.hrms-dash-charts > .card, .hrms-dash-charts > .hrms-dash-pro-card { min-width: 0; overflow: hidden; }',
      '.hrms-dash-charts canvas { max-width: 100% !important; }',
      /* Side by side: the headcount chart fills its card, so it is as tall as the
         department card next to it instead of stopping at a fixed 250px. */
      '@media (min-width: 769px) {' +
        '.hrms-dash-charts > .card { display: flex; flex-direction: column; }' +
        '.hrms-dash-charts > .card > .hrms-dash-chart-box { flex: 1 1 0; height: auto !important; min-height: 250px; }' +
      '}',
      '.hrms-dept-body { min-width: 0; }',
      '.hrms-dept-body > div { min-width: 0; }',
      '@media (max-width: 768px) {' +
        '.hrms-dash-charts { gap: 14px !important; margin-bottom: 18px !important; }' +
        '.hrms-dash-chart-box { height: 210px !important; }' +
        /* Department card: title row, then the Doughnut / Pie / Bar switch on its
           own row; donut above the legend instead of beside it. */
        '.hrms-dept-head { flex-wrap: wrap; gap: 8px; }' +
        '.hrms-dept-head > .hrms-chart-controls { flex: 1 1 100%; }' +
        '.hrms-dept-body { grid-template-columns: 1fr !important; gap: 10px !important; min-height: 0 !important; }' +
        '.hrms-dept-body > div:first-child { height: 170px !important; }' +
      '}',
      '.hrms-dash-pro-card { background: var(--bg2); border: 1px solid var(--border2); border-radius: 14px; padding: 16px 18px; box-shadow: 0 2px 10px rgba(0,0,0,0.02); display: flex; flex-direction: column; justify-content: space-between; }',
      '.hrms-pro-card-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 14px; min-height: 28px; }',
      '.hrms-pro-card-title { display: flex; align-items: center; gap: 8px; font-size: 12px; font-weight: 700; color: var(--text); letter-spacing: 0.5px; text-transform: uppercase; }',
      '.hrms-pro-card-accent-bar { width: 3.5px; height: 14px; background: #3b82f6; border-radius: 2px; flex-shrink: 0; }',
      '.hrms-pro-pill-btn { display: inline-flex; align-items: center; justify-content: center; padding: 3px 12px; font-size: 11px; font-weight: 600; color: var(--text2); background: var(--bg3); border: 1px solid var(--border2); border-radius: 6px; text-decoration: none; cursor: pointer; transition: all 0.15s ease; white-space: nowrap; }',
      '.hrms-chart-controls .hrms-pro-pill-btn { min-height: 26px; box-sizing: border-box; }',
      '.hrms-pro-pill-btn:hover { background: var(--surface); border-color: var(--accent); color: var(--text); transform: translateY(-1px); }',
      '.hrms-chart-controls .hrms-pro-pill-btn:hover { background: var(--bg3); border-color: #4f8ef7; color: var(--text2); transform: none; }',
      /* Doughnut / Pie / Bar switch: pill shaped, and the chosen one filled indigo like the Active status pill */
      '.hrms-chart-controls .hrms-pro-pill-btn { border-radius: 20px; padding: 3px 14px; }',
      '.hrms-dash .hrms-chart-controls .hrms-pro-pill-btn.active, .hrms-dash .hrms-chart-controls .hrms-pro-pill-btn.active:hover, .hrms-chart-controls .hrms-pro-pill-btn.active, .hrms-chart-controls .hrms-pro-pill-btn.active:hover { background: #4f46e5 !important; color: #ffffff !important; border-color: #4f46e5 !important; font-weight: 700; box-shadow: 0 2px 6px rgba(79, 70, 229, 0.3), 0 0 0 2px rgba(79, 70, 229, 0.35); }',
      '.hrms-dash-opts-btn { width: 24px; height: 24px; display: inline-grid; place-items: center; border: 1px solid transparent; border-radius: 6px; background: transparent; color: var(--text3,#94a3b8); font-size: 15px; line-height: 1; cursor: pointer; padding: 0; }',
      '.hrms-dash-opts-btn:hover, .hrms-dash-opts-btn[aria-expanded="true"] { background: var(--bg3); border-color: var(--border2,#d1d5db); color: var(--text); }',
      '#hrms-dash-opts-menu { position: fixed; z-index: 9000; min-width: 190px; padding: 5px; border-radius: 10px; background: var(--surface,#fff); border: 1px solid var(--border2,#d1d5db); box-shadow: 0 16px 40px rgba(15,23,42,.22); }',
      '#hrms-dash-opts-menu button { display: flex; align-items: center; gap: 8px; width: 100%; padding: 8px 10px; border: 0; border-radius: 7px; background: transparent; color: var(--text,#111827); font-size: 12.5px; font-weight: 500; text-align: left; cursor: pointer; }',
      '#hrms-dash-opts-menu button:hover, #hrms-dash-opts-menu button:focus-visible { background: var(--bg3,#f3f4f6); outline: none; }',
      
      '.hrms-dept-row-item { display: flex; align-items: center; justify-content: space-between; padding: 10px 8px; border-bottom: 1px solid var(--border2); cursor: pointer; border-radius: 6px; transition: all 0.15s ease; }',
      '.hrms-dept-row-item:last-child { border-bottom: none; }',
      '.hrms-dept-row-item:hover { background: var(--bg3); }',
      '.hrms-dept-row-item.active { background: rgba(99, 102, 241, 0.15); font-weight: 600; }',

      '.hrms-action-row { display: flex; align-items: center; justify-content: space-between; padding: 9px 0; border-bottom: 1px solid var(--border2); }',
      '.hrms-action-row:last-child { border-bottom: none; padding-bottom: 0; }',
      '.hrms-action-left { display: flex; align-items: center; gap: 10px; }',
      '.hrms-action-icon-box { width: 28px; height: 28px; border-radius: 7px; display: flex; align-items: center; justify-content: center; flex-shrink: 0; }',
      '.hrms-action-text { font-size: 12.5px; font-weight: 500; color: var(--text); }',
      '.hrms-action-text b { font-weight: 700; margin-right: 4px; color: var(--text); }',
      
      '.hrms-event-row { display: flex; align-items: center; justify-content: space-between; padding: 8px 0; border-bottom: 1px solid var(--border2); }',
      '.hrms-event-row:last-child { border-bottom: none; padding-bottom: 0; }',
      '.hrms-event-left { display: flex; align-items: center; gap: 10px; }',
      '.hrms-event-avatar { width: 30px; height: 30px; border-radius: 7px; display: flex; align-items: center; justify-content: center; color: #ffffff; font-weight: 700; font-size: 13px; flex-shrink: 0; }',
      '.hrms-event-title { font-size: 12px; font-weight: 600; color: var(--text); line-height: 1.3; }',
      '.hrms-event-sub { font-size: 11px; color: var(--text2); line-height: 1.2; }',
      '.hrms-event-status-dot { width: 7px; height: 7px; border-radius: 50%; background: #10b981; box-shadow: 0 0 6px rgba(16, 185, 129, 0.6); flex-shrink: 0; }',
      
      '.hrms-att-bottom-axis { display: grid; grid-template-columns: repeat(4, 1fr); text-align: center; margin-top: 8px; padding-top: 6px; }',
      '.hrms-att-bottom-col { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px; }',
      '.hrms-att-col-icon { color: var(--text2); display: flex; align-items: center; justify-content: center; height: 20px; }',
      '.hrms-att-col-label { font-size: 10.5px; font-weight: 600; color: var(--text); line-height: 1.15; }',

      '.hrms-filter-container { background: var(--bg2); border: 1px solid var(--border2); border-radius: 14px; padding: 16px; margin-bottom: 20px; box-shadow: 0 2px 10px rgba(0,0,0,0.02); }',
      '.hrms-filter-row { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 12px; }',
      '.hrms-search-box { position: relative; display: inline-flex; align-items: center; min-width: 260px; max-width: 380px; flex: 1; }',
      '.hrms-search-box input { width: 100%; padding: 8px 36px 8px 34px; font-size: 13px; border: 1px solid var(--border2); border-radius: 10px; background: var(--bg3); color: var(--text); outline: none; transition: all 0.2s ease; }',
      /* hover state for the hrms-search-box */
      '.hrms-search-box:hover input { border-color: #6366f1; background: var(--bg2); }',
      '.hrms-search-box input:focus { border-color: #6366f1; background: var(--bg2); box-shadow: 0 0 0 3px rgba(99, 102, 241, 0.15); }',
      '.hrms-search-icon { position: absolute; left: 11px; font-size: 13px; color: var(--text3); pointer-events: none; }',
      '.hrms-clear-search { position: absolute; right: 10px; cursor: pointer; color: var(--text3); font-size: 13px; border: none; background: transparent; padding: 2px 4px; border-radius: 4px; }',
      '.hrms-clear-search:hover { color: #ef4444; }',
      '.hrms-pill-group { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }',
      '.hrms-filter-pill { border: 1px solid var(--border2); background: var(--bg3); color: var(--text2); padding: 5px 12px; border-radius: 20px; font-size: 12px; font-weight: 500; cursor: pointer; transition: all 0.18s ease; display: inline-flex; align-items: center; gap: 6px; user-select: none; }',
      '.hrms-filter-pill:hover { border-color: #6366f1; color: var(--accent, #4f46e5); transform: translateY(-1px); }',
      '.hrms-filter-pill.active { background: #4f46e5; color: #ffffff; border-color: #4f46e5; font-weight: 600; box-shadow: 0 2px 6px rgba(79, 70, 229, 0.3); }',
      '.hrms-pill-count { font-size: 10px; padding: 1px 6px; border-radius: 10px; background: rgba(0,0,0,0.12); color: inherit; }',
      '.hrms-filter-pill.active .hrms-pill-count { background: rgba(255,255,255,0.25); color: #ffffff; }',
      '.hrms-chart-controls { display: flex; align-items: center; gap: 6px; }',
      '.hrms-chart-switch-btn { border: 1px solid var(--border2); background: var(--bg3); color: var(--text2); padding: 4px 10px; border-radius: 8px; font-size: 11px; font-weight: 600; cursor: pointer; transition: all 0.15s ease; }',
      '.hrms-chart-switch-btn:hover { background: var(--bg2); color: var(--text); border-color: var(--border2); }',
      '.hrms-chart-switch-btn.active { background: #4f46e5; color: #ffffff; border-color: #4f46e5; }',
      '.hrms-table-header-sortable { cursor: pointer; user-select: none; transition: color 0.15s ease; }',
      '.hrms-table-header-sortable:hover { color: var(--accent, #4f46e5) !important; }',

      /* Live Employee Directory table. Only palette variables (--text, --text2,
         --bg3, --success, --danger) so both themes stay legible; the old inline
         styles leaned on --text1 / --bg1, which the theme never defines. */
      '.hrms-dir-table { width: 100%; border-collapse: collapse; text-align: left; }',
      '.hrms-dir-table thead tr { background: var(--bg3); border-bottom: 1px solid var(--border2); }',
      '.hrms-dir-table th { padding: 12px 10px; font-size: 11px; font-weight: 700; letter-spacing: 0.5px; text-transform: uppercase; color: var(--text2); white-space: nowrap; text-align: left; }',
      '.hrms-dir-row { border-bottom: 1px solid var(--border2); cursor: pointer; transition: background 0.15s ease; }',
      '.hrms-dir-row:last-child { border-bottom: none; }',
      '.hrms-dir-row:hover { background: var(--bg3); }',
      '.hrms-dir-row td { padding: 12px 10px; vertical-align: middle; font-size: 12px; color: var(--text2); text-align: left; }',
      '.hrms-dir-code { display: inline-block; width: 78px; box-sizing: border-box; text-align: center; white-space: nowrap; background: rgba(79, 142, 247, 0.12); color: var(--accent); border: 1px solid rgba(79, 142, 247, 0.3); border-radius: 6px; padding: 3px 8px; font-size: 11px; font-weight: 700; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; letter-spacing: 0.5px; }',
      '.hrms-dir-person { display: flex; align-items: center; justify-content: flex-start; gap: 10px; min-width: 0; }',
      '.hrms-dir-avatar { width: 32px; height: 32px; border-radius: 50%; background: linear-gradient(135deg, #4f46e5, #06b6d4); color: #fff; display: flex; align-items: center; justify-content: center; font-size: 11px; font-weight: 700; flex-shrink: 0; box-shadow: 0 2px 5px rgba(79, 70, 229, 0.25); }',
      '.hrms-dir-name { display: inline-block; font-size: 13px; font-weight: 600; color: var(--text); line-height: 1.25; text-decoration: underline; text-decoration-color: transparent; text-underline-offset: 3px; cursor: pointer; }',
      '.hrms-dir-name:hover, .hrms-dir-name:focus-visible { color: var(--accent); text-decoration-color: currentColor; outline: none; }',
      '.hrms-dir-email { font-size: 11px; color: var(--text2); line-height: 1.25; margin-top: 2px; }',
      '.hrms-dir-dept { font-weight: 500; }',
      '.hrms-dir-role { font-weight: 600; color: var(--text); }',
      '.hrms-dir-badge { display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px; border-radius: 12px; font-size: 11px; font-weight: 600; line-height: 1.4; white-space: nowrap; }',
      '.hrms-dir-badge::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }',
      '.hrms-dir-badge.active { background: rgba(34, 211, 165, 0.14); color: var(--success, #15a37f); border: 1px solid rgba(34, 211, 165, 0.35); }',
      '.hrms-dir-badge.inactive { background: rgba(247, 95, 79, 0.14); color: var(--danger, #d94835); border: 1px solid rgba(247, 95, 79, 0.35); }',
      '.hrms-dir-date { white-space: nowrap; }',
      '.hrms-dir-action { font-size: 12px; font-weight: 600; color: var(--accent); white-space: nowrap; }',
      '.hrms-dir-row:hover .hrms-dir-action { text-decoration: underline; }',
      '.hrms-dir-pagination { display:flex;align-items:center;justify-content:flex-end;gap:12px;flex-wrap:wrap;min-height:70px;box-sizing:border-box;padding:16px 2px;color:var(--text2);font-size:12px;border-top:1px solid var(--border2);border-bottom:1px solid var(--border2); }',
      '.hrms-dir-pagination-controls { display:flex;align-items:center;gap:10px; }',
      '.hrms-dir-page-size select,.hrms-dir-page-btn { height:36px;color:var(--text2);background:var(--bg2);border:1px solid var(--border2);border-radius:10px;padding:0 12px;font:inherit;font-weight:600; }',
      '.hrms-dir-page-size select { min-width:112px;cursor:pointer; }',
      '.hrms-dir-page-btn { min-width:64px;cursor:pointer; }',
      '.hrms-dir-page-btn:disabled { opacity:.45;cursor:not-allowed; }',
      '.hrms-dir-page-current { display:inline-flex;align-items:center;justify-content:center;min-width:40px;height:36px;box-sizing:border-box;padding:0 12px;border-radius:10px;background:#315eea;color:#fff;font-size:13px;font-weight:700; }'
    ].join('\n');
    document.head.appendChild(style);
  }

  function loadChartJs(callback) {
    if (window.Chart) {
      callback();
      return;
    }
    var existing = document.querySelector('script[src*="chart.js"]');
    if (existing) {
      var count = 0;
      var interval = setInterval(function () {
        count++;
        if (window.Chart) {
          clearInterval(interval);
          callback();
        } else if (count > 60) {
          clearInterval(interval);
        }
      }, 50);
      return;
    }
    var s = document.createElement('script');
    s.src = 'https://cdn.jsdelivr.net/npm/chart.js';
    s.onload = function () { callback(); };
    document.head.appendChild(s);
  }

  function getToken() {
    return localStorage.getItem('auth_token') || localStorage.getItem('token') || '';
  }

  function getEmail() {
    try {
      var sess = JSON.parse(localStorage.getItem('hrms_session') || '{}');
      return sess.email || localStorage.getItem('employee_email') || '';
    } catch (_) {
      return localStorage.getItem('employee_email') || '';
    }
  }

  /* Bench Sales Recruiter: one dashboard that shows both recruiter teams combined
     ("all") or either team on its own ("usa" / "india"). The role is only used to
     decide whether to ask; the server decides what the caller may see. */
  var BENCH_ROLE = 'Bench Sales Recruiter';
  var BENCH_KEY = 'hrms_bench_region';
  function isBenchRole() {
    try { return localStorage.getItem('hrms_role_name') === BENCH_ROLE; } catch (_) { return false; }
  }
  function benchRegion() {
    if (!isBenchRole()) return '';
    var v = '';
    try { v = sessionStorage.getItem(BENCH_KEY) || ''; } catch (_) {}
    return (v === 'usa' || v === 'india') ? v : 'all';
  }
  function benchToggleHtml(d) {
    if (!d || !d.benchSales || String(d.benchSales.email || '').toLowerCase() !== String(getEmail() || '').toLowerCase()) return '';
    var cur = d.benchSales.region || 'all';
    var opts = [['all', 'All teams'], ['usa', 'USA'], ['india', 'India']];
    return '<div class="hrms-bench-region" role="tablist" aria-label="Recruiter team" style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:16px;">' +
      '<span style="font-size:12px;font-weight:700;color:var(--text2);letter-spacing:.5px;text-transform:uppercase;">Showing</span>' +
      '<div style="display:inline-flex;gap:4px;padding:4px;border:1px solid var(--border2,var(--border));border-radius:10px;background:var(--bg2,transparent);">' +
      opts.map(function (o) {
        var on = o[0] === cur;
        return '<button type="button" role="tab" aria-selected="' + on + '" data-bench-region="' + o[0] + '" style="border:0;cursor:pointer;padding:7px 16px;border-radius:7px;font-size:13px;font-weight:600;font-family:inherit;' +
          (on ? 'background:var(--accent,#2563eb);color:#fff;' : 'background:transparent;color:var(--text2);') + '">' + o[1] + '</button>';
      }).join('') + '</div>' +
      '<span style="font-size:12px;color:var(--text2);">' + (cur === 'all' ? 'USA + India combined' : (cur === 'usa' ? 'USA recruiter team' : 'India recruiter team')) + '</span></div>';
  }
  document.addEventListener('click', function (e) {
    var b = e.target && e.target.closest ? e.target.closest('[data-bench-region]') : null;
    if (!b || !isBenchRole()) return;
    var v = b.getAttribute('data-bench-region');
    try { sessionStorage.setItem(BENCH_KEY, v); } catch (_) {}
    var wrap = document.getElementById(DASHBOARD_MOUNT_ID);
    if (wrap) wrap.remove();   // each team has its own layout: draw it afresh from the new data
    state.data = null;
    (state.inFlightPromise || Promise.resolve()).then(function () { return fetchDashboardStats(); });
  });

  /* After a failed fetch, wait before trying again.

     The page re-attempts a fetch on every DOM mutation while the dashboard is
     not mounted, the 15s timer, window focus and tab visibility. That was
     harmless while the endpoint always answered 200, but a refusal (401/403 —
     the endpoint now requires dashboard.view) or an outage left the dashboard
     unmounted, so every mutation fired another request: a retry storm against
     a server that had just said no. A refusal now cools down for a minute, any
     other failure for a few seconds. The cooldown is tied to the signed-in
     account, so switching users never inherits the previous user's "no". */
  var RETRY_AUTH_MS = 60000;
  var RETRY_OTHER_MS = 5000;

  function coolingDown() {
    return !!state.retryAfter && Date.now() < state.retryAfter && state.retryFor === getEmail();
  }

  function fetchDashboardStats() {
    if (state.inFlightPromise) return state.inFlightPromise;
    if (coolingDown()) return Promise.resolve();
    state.loading = true;
    var headers = {
      'Accept': 'application/json',
      'Content-Type': 'application/json'
    };
    var tok = getToken();
    if (tok) headers['Authorization'] = 'Token ' + tok;
    var em = getEmail();
    if (em) headers['X-User-Email'] = em;

    state.inFlightPromise = fetch('/api/dashboard/stats' + (benchRegion() ? '?region=' + benchRegion() : ''), { headers: headers })
      .then(function (r) {
        if (!r.ok) {
          var httpErr = new Error('HTTP ' + r.status);
          httpErr.status = r.status;
          throw httpErr;
        }
        return r.json();
      })
      .then(function (data) {
        state.retryAfter = 0;
        groupDepartments(data);
        state.data = data;
        setCachedStats(data);
        state.lastUpdated = new Date();
        state.loading = false;
        state.inFlightPromise = null;
        updateLiveDashboard(data);
        return data;
      })
      .catch(function (err) {
        console.warn('[HRMS Dashboard] Fetch warning:', err);
        var refused = err && (err.status === 401 || err.status === 403);
        state.retryAfter = Date.now() + (refused ? RETRY_AUTH_MS : RETRY_OTHER_MS);
        state.retryFor = getEmail();
        state.loading = false;
        state.inFlightPromise = null;
      });

    return state.inFlightPromise;
  }

  function getInitials(name, email) {
    if (name) {
      var parts = name.trim().split(/\s+/);
      if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
      if (parts[0].length >= 2) return parts[0].substring(0, 2).toUpperCase();
      return parts[0].toUpperCase();
    }
    if (email) return email.substring(0, 2).toUpperCase();
    return 'EM';
  }

  function esc(s) {
    if (s == null) return '';
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function isDarkTheme() {
    var dt = document.documentElement.getAttribute('data-theme') || document.documentElement.getAttribute('data-theme-choice');
    if (dt === 'light') return false;
    if (dt === 'dark') return true;
    if (document.documentElement.classList.contains('theme-light')) return false;
    if (document.documentElement.classList.contains('dark') || document.body.classList.contains('dark')) return true;
    try {
      var stored = localStorage.getItem('hrms-theme') || localStorage.getItem('theme');
      if (stored === 'light') return false;
      if (stored === 'dark') return true;
    } catch (_) {}
    return true; // Default HRMS theme is dark
  }

  function getFilteredEmployees(d) {
    var employees = (d && d.employees) || [];
    var q = (state.searchQuery || '').trim().toLowerCase();
    var deptFlt = state.deptFilter;
    var statusFlt = state.statusFilter;

   var filtered = employees.filter(function (emp) {
    var empDept = typeof emp.department === 'object' && emp.department !== null
        ? (emp.department.name || emp.department.title || '')
        : (emp.department || '');
    if (deptFlt && deptFlt !== 'all' && deptGroup(empDept).toLowerCase() !== deptFlt.toLowerCase()) {
        return false;
    }
      if (statusFlt !== 'all' && (emp.status || '').toLowerCase() !== statusFlt.toLowerCase()) {
        return false;
      }
      if (!q) return true;
      var match = (emp.name + ' ' + emp.email + ' ' + emp.department + ' ' + emp.role + ' ' + emp.location).toLowerCase();
      return match.indexOf(q) !== -1;
    });

    var sortCol = state.sortColumn;
    var isAsc = state.sortAsc;
    filtered.sort(function (a, b) {
      var vA = (a[sortCol] || '').toString().toLowerCase();
      var vB = (b[sortCol] || '').toString().toLowerCase();
      if (vA < vB) return isAsc ? -1 : 1;
      if (vA > vB) return isAsc ? 1 : -1;
      return 0;
    });

    return filtered;
  }

  function renderTableRowsHtml(filteredEmployees) {
    if (filteredEmployees.length === 0) {
      return '<tr><td colspan="8" style="text-align:center;padding:36px;color:var(--text3,#94a3b8);font-size:13px;">' +
        '<div style="font-size:24px;margin-bottom:8px;">🔍</div>' +
        '<div style="font-weight:600;color:var(--text2,#64748b);">No employees match your active filter criteria.</div>' +
        '<button type="button" id="hrms-dash-empty-reset" class="btn-sm" style="margin-top:12px;font-size:12px;padding:6px 14px;cursor:pointer;">Reset Filters</button>' +
      '</td></tr>';
    }

    return filteredEmployees.map(function (emp) {
      var isAct = emp.status === 'Active';
      var empCode = emp.employeeId || (window.HRMSCompany ? window.HRMSCompany.empId(emp.id) : ('EV-' + String(emp.id).padStart(4, '0')));
      // A row with no stored name still needs a readable first line.
      var nameText = emp.name || String(emp.email || '').split('@')[0] || '\u2014';
      return '<tr class="hrms-dir-row" onclick="location.href=\'/hr/hris/' + emp.id + '\'">' +
        '<td><span class="hrms-dir-code">' + esc(empCode) + '</span></td>' +
        '<td>' +
          '<div class="hrms-dir-person">' +
            '<div class="hrms-dir-avatar">' + esc(emp.initials || getInitials(emp.name, emp.email)) + '</div>' +
            '<div style="min-width:0;">' +
              '<a class="hrms-dir-name" href="/hr/hris/' + encodeURIComponent(emp.id) + '" aria-label="View ' + esc(nameText) + ' profile">' + esc(nameText) + '</a>' +
              '<div class="hrms-dir-email">' + esc(emp.email) + '</div>' +
            '</div>' +
          '</div>' +
        '</td>' +
        '<td class="hrms-dir-dept">' + esc(emp.department) + '</td>' +
        '<td class="hrms-dir-role">' + esc(emp.role) + '</td>' +
        '<td><span class="hrms-dir-badge ' + (isAct ? 'active' : 'inactive') + '">' + esc(emp.status) + '</span></td>' +
        '<td>' + esc(emp.location) + '</td>' +
        '<td class="hrms-dir-date">' + esc(emp.joinDate) + '</td>' +
        '<td style="text-align:center;"><span class="hrms-dir-action">View \u2192</span></td>' +
      '</tr>';
    }).join('');
  }

  function getPageInfo(filteredCount) {
    var pageCount = Math.max(1, Math.ceil(filteredCount / state.pageSize));
    state.page = Math.min(Math.max(state.page, 1), pageCount);
    var startIndex = (state.page - 1) * state.pageSize;
    return {
      pageCount: pageCount,
      startIndex: startIndex,
      endIndex: Math.min(startIndex + state.pageSize, filteredCount),
      start: filteredCount ? startIndex + 1 : 0,
      end: Math.min(startIndex + state.pageSize, filteredCount)
    };
  }

  function renderPaginationHtml(pageInfo) {
    return '<div class="hrms-dir-pagination-controls">' +
      '<label class="hrms-dir-page-size">' +
        '<select id="hrms-dash-page-size" aria-label="Rows per page">' +
          [10, 25, 50].map(function (size) {
            return '<option value="' + size + '"' + (state.pageSize === size ? ' selected' : '') + '>' + size + ' / page</option>';
          }).join('') +
        '</select>' +
      '</label>' +
      '<button type="button" class="hrms-dir-page-btn" id="hrms-dash-page-prev" aria-label="Previous page"' + (state.page <= 1 ? ' disabled' : '') + '>Prev</button>' +
      '<span class="hrms-dir-page-current" aria-current="page">' + state.page + '</span>' +
      '<button type="button" class="hrms-dir-page-btn" id="hrms-dash-page-next" aria-label="Next page"' + (state.page >= pageInfo.pageCount ? ' disabled' : '') + '>Next</button>' +
    '</div>';
  }

  function bindPaginationEvents() {
    var pageSizeSelect = document.getElementById('hrms-dash-page-size');
    if (pageSizeSelect) {
      pageSizeSelect.addEventListener('change', function () {
        state.pageSize = Number(pageSizeSelect.value);
        state.page = 1;
        updateEmployeeTable();
      });
    }

    var prevButton = document.getElementById('hrms-dash-page-prev');
    if (prevButton) {
      prevButton.addEventListener('click', function () {
        state.page--;
        updateEmployeeTable();
      });
    }

    var nextButton = document.getElementById('hrms-dash-page-next');
    if (nextButton) {
      nextButton.addEventListener('click', function () {
        state.page++;
        updateEmployeeTable();
      });
    }
  }

  function updateEmployeeTable() {
    var d = state.data;
    if (!d) return;
    var filtered = getFilteredEmployees(d);
    var total = (d.employees || []).length;
    var pageInfo = getPageInfo(filtered.length);

    var tbody = document.getElementById('dash-employee-tbody');
    if (tbody) {
      tbody.innerHTML = renderTableRowsHtml(filtered.slice(pageInfo.startIndex, pageInfo.endIndex));
      var resetInEmpty = document.getElementById('hrms-dash-empty-reset');
      if (resetInEmpty) {
        resetInEmpty.addEventListener('click', function (e) {
          e.preventDefault();
          state.searchQuery = '';
          state.deptFilter = 'all';
          state.statusFilter = 'all';
          state.page = 1;
          var sInput = document.getElementById('hrms-dash-search');
          if (sInput) sInput.value = '';
          updateEmployeeTable();
        });
      }
    }

    var countEl = document.getElementById('dash-employee-count');
    if (countEl) {
      countEl.textContent = 'Showing ' + pageInfo.start + '-' + pageInfo.end + ' of ' + filtered.length +
        ' matching employees (' + total + ' registered)';
    }

    var paginationEl = document.getElementById('dash-employee-pagination');
    if (paginationEl) {
      paginationEl.innerHTML = renderPaginationHtml(pageInfo);
      bindPaginationEvents();
    }

    var hasActiveFilters = state.searchQuery || state.deptFilter !== 'all' || state.statusFilter !== 'all';
    var resetTopBtn = document.getElementById('hrms-dash-reset-filters');
    if (resetTopBtn) {
      resetTopBtn.style.display = hasActiveFilters ? 'inline-flex' : 'none';
    }

    var clearBtn = document.getElementById('hrms-dash-clear-search');
    if (clearBtn) {
      clearBtn.style.display = state.searchQuery ? 'block' : 'none';
    }

    // Update active class on filter pills
    document.querySelectorAll('[data-status-filter]').forEach(function (btn) {
      var st = btn.getAttribute('data-status-filter');
      if (st === state.statusFilter) btn.classList.add('active');
      else btn.classList.remove('active');
    });

    document.querySelectorAll('[data-dept-filter]').forEach(function (btn) {
      var dp = btn.getAttribute('data-dept-filter');
      if (dp.toLowerCase() === state.deptFilter.toLowerCase()) btn.classList.add('active');
      else btn.classList.remove('active');
    });

    document.querySelectorAll('.hrms-dept-row-item').forEach(function (row) {
      var dp = row.getAttribute('data-dept');
      if (dp && dp.toLowerCase() === state.deptFilter.toLowerCase()) row.classList.add('active');
      else row.classList.remove('active');
    });

    // Update sort headers indicators
    document.querySelectorAll('.hrms-table-header-sortable').forEach(function (th) {
      var col = th.getAttribute('data-sort');
      var label = th.getAttribute('data-label') || th.textContent.replace(/[▲▼]/g, '').trim();
      if (!th.getAttribute('data-label')) th.setAttribute('data-label', label);
      if (col === state.sortColumn) {
        th.textContent = label + ' ' + (state.sortAsc ? '▲' : '▼');
      } else {
        th.textContent = label;
      }
    });
  }

  function renderDeptListHtml(departments, totalDeptEmployees) {
    return departments.map(function (dp, idx) {
      var col = DEPT_PALETTE[idx % DEPT_PALETTE.length].color;
      var pct = totalDeptEmployees > 0 ? ((dp.count / totalDeptEmployees) * 100).toFixed(1) : '0';
      var isSelected = state.deptFilter.toLowerCase() === dp.department.toLowerCase();
      return '<div class="hrms-dept-row-item' + (isSelected ? ' active' : '') + '" data-dept="' + esc(dp.department) + '" title="Filter table by ' + esc(dp.department) + '">' +
        '<div style="display:flex;align-items:center;gap:10px;">' +
          '<span style="width:10px;height:10px;border-radius:50%;background:' + col + ';flex-shrink:0;"></span>' +
          '<span style="font-size:13px;font-weight:600;color:var(--text);">' + esc(dp.department) + '</span>' +
        '</div>' +
        '<span style="font-size:12.5px;font-weight:600;color:var(--text2);">' + dp.count + ' (' + pct + '%)</span>' +
      '</div>';
    }).join('');
  }

  function renderPendingActionsHtml(actions) {
    var list = actions || [
      { label: '4 leave requests', type: 'leave', color: 'blue', path: '/employees/leave#leave-requests' },
      { label: '4 WFH requests', type: 'wfh', color: 'purple', path: '/employees/checkin#hrms-att-wfh' },
      { label: '0 attendance corrections', type: 'correction', color: 'orange', path: '/employees/checkin?regularizations=1#hrms-att-regz' },
      { label: '3 work deliverables', type: 'submission', color: 'green', path: '/employees/submissions#submission-queue' },
      { label: '14 active job posts', type: 'job', color: 'cyan', path: '/recruit/job-board#active-jobs' }
    ];

    var actionIcons = {
      leave: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#ffffff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
      wfh: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#ffffff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>',
      correction: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#ffffff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>',
      submission: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#ffffff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
      job: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#ffffff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="7" width="20" height="14" rx="2" ry="2"/><path d="M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"/></svg>'
    };
    var actionColors = {
      leave: '#2563eb',
      wfh: '#9333ea',
      correction: '#ea580c',
      submission: '#16a34a',
      job: '#0891b2'
    };

    return list.map(function (act) {
      var aType = act.type || (act.label.indexOf('leave') !== -1 ? 'leave' : act.label.indexOf('WFH') !== -1 ? 'wfh' : act.label.indexOf('correction') !== -1 ? 'correction' : act.label.indexOf('job') !== -1 ? 'job' : 'submission');
      var shown = USA ? usaPendingLabel(act.label) : act.label;
      var match = String(shown).match(/^(\d+)\s+(.*)$/);
      var formattedLabel = match ? '<b>' + match[1] + '</b> ' + esc(match[2]) : esc(shown);
      var bgCol = actionColors[aType] || '#2563eb';
      var iconSvg = actionIcons[aType] || actionIcons.leave;
      return '<div class="hrms-action-row">' +
        '<div class="hrms-action-left">' +
          '<div class="hrms-action-icon-box" style="background:' + bgCol + ';">' + iconSvg + '</div>' +
          '<div class="hrms-action-text">' + formattedLabel + '</div>' +
        '</div>' +
        (HIDE_DEAD && !usaCanOpen(act.path) ? '' : '<a href="' + esc(act.path || '#') + '" class="hrms-pro-pill-btn">Review →</a>') +
      '</div>';
    }).join('');
  }

  function renderHighlightsHtml(highlights) {
    // A region view starts empty: an empty feed shows a message, never the sample rows.
    if (REGION && !(highlights && highlights.length)) {
      return '<div style="padding:22px 6px;text-align:center;font-size:12px;color:var(--text2);">No activity yet</div>';
    }
    var list = (highlights && highlights.length) ? highlights : [
      { initial: 'S', isCheckIn: true, color: '#10b981', dot: '#10b981', title: 'sri — Check In', sub: 'At 02:49 PM (Nellore)' },
      { initial: 'S', isCheckIn: true, color: '#10b981', dot: '#10b981', title: 'sree — Check In', sub: 'At 02:47 PM (Nellore)' },
      { initial: 'S', isCheckIn: false, color: '#f97316', dot: '#10b981', title: 'sri — Check Out', sub: 'At 02:39 PM (Nellore)' },
      { initial: 'S', isCheckIn: true, color: '#10b981', dot: '#10b981', title: 'sri — Check In', sub: 'At 03:39 PM (Nellore)' }
    ];

    return list.slice(0, 4).map(function (h) {
      var isCheckIn = h.isCheckIn !== false && (!h.title || h.title.indexOf('Check Out') === -1);
      var avatarBg = isCheckIn ? '#10b981' : '#f97316';
      if (h.kind) avatarBg = { 'in': '#10b981', out: '#f97316', pto: '#2563eb', join: '#8b5cf6', sheet: '#0891b2', remote: '#9333ea' }[h.kind] || avatarBg;
      var initial = h.initial || (h.title ? h.title.charAt(0).toUpperCase() : 'S');
      return '<div class="hrms-event-row">' +
        '<div class="hrms-event-left">' +
          '<div class="hrms-event-avatar" style="background:' + avatarBg + ';">' + esc(initial) + '</div>' +
          '<div>' +
            '<div class="hrms-event-title">' + esc(h.title) + '</div>' +
            '<div class="hrms-event-sub">' + esc(h.sub) + '</div>' +
          '</div>' +
        '</div>' +
        '<span class="hrms-event-status-dot"></span>' +
      '</div>';
    }).join('');
  }

  function renderStatCard(idPrefix, label, val, sub, trend, color) {
    var isDown = trend && (trend.indexOf('↓') !== -1 || trend.toLowerCase().indexOf('drop') !== -1);
    var trendClass = isDown ? 'stat-trend down' : 'stat-trend';
    var href = idPrefix === 'dash-kpi-emp' ? '/hr/hris'
      : idPrefix === 'dash-kpi-pay' ? '/payroll/run'
      : idPrefix === 'dash-kpi-pos' ? '/recruit/job-board#active-jobs'
      : idPrefix === 'dash-kpi-att' ? '/employees/attendance'
      : '';
    return '<div class="stat-card ' + esc(color) + '"' +
      (href ? ' data-kpi-href="' + esc(href) + '" role="link" tabindex="0"' : '') + '>' +
      '<div class="stat-label" id="' + idPrefix + '-label">' + esc(label) + '</div>' +
      '<div class="stat-value" id="' + idPrefix + '-val">' + esc(val) + '</div>' +
      '<div class="stat-sub" id="' + idPrefix + '-sub">' + esc(sub || '') + '</div>' +
      '<div class="' + trendClass + '" id="' + idPrefix + '-trend">' + esc(trend || '') + '</div>' +
    '</div>';
  }

  function renderFullDashboard(d) {
    var container = document.querySelector('.hrms-dash');
    if (!container) return;

    USA = usaOn(d);
    HIDE_DEAD = USA || indiaOn(d);
    REGION = HIDE_DEAD;
    injectDashboardStyles();

    var att = d.attendance || { present: 0, total: 1, rate: 100, wfh: 0, late: 0, onLeave: 0 };
    var departments = d.departments || [];
    var totalDeptEmployees = departments.reduce(function (s, x) { return s + x.count; }, 0) || d.totalEmployees || (REGION ? 0 : 1);
    var filteredEmployees = getFilteredEmployees(d);
    var pageInfo = getPageInfo(filteredEmployees.length);
    var hasActiveFilters = state.searchQuery || state.deptFilter !== 'all' || state.statusFilter !== 'all';

    var html = '<div id="' + DASHBOARD_MOUNT_ID + '">' +
      benchToggleHtml(d) +
      // Top Stat Cards
      '<div class="stat-grid" style="margin-bottom:24px;">' +
        kpiCards(d).map(function (c) { return renderStatCard(c.id, c.label, c.val, c.sub, c.trend, c.color); }).join('') +
      '</div>' +

      // Grid 2: Charts
      '<div class="grid-2 mb-16 hrms-dash-charts" style="gap:18px;margin-bottom:24px;">' +
        // Headcount Growth Chart
        '<div class="card" style="box-shadow: 0 4px 14px rgba(0,0,0,0.03);">' +
          '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:12px;">' +
            '<div class="card-title" style="margin-bottom:0;display:flex;align-items:center;gap:8px;"><span class="hrms-pro-card-accent-bar"></span><span style="font-size:12px;font-weight:700;color:var(--text);letter-spacing:0.5px;text-transform:uppercase;">HEADCOUNT &amp; HIRING GROWTH (6 MONTHS)</span></div>' +
            '<span style="font-size:11px;color:var(--text2);font-weight:600;">Monthly Trend</span>' +
          '</div>' +
          '<div class="hrms-dash-chart-box" style="position:relative;height:250px;"><canvas id="dash-chart-headcount"></canvas></div>' +
        '</div>' +

        // Professional Department Breakdown Card
        '<div class="hrms-dash-pro-card" style="box-shadow: 0 4px 14px rgba(0,0,0,0.03);">' +
          '<div class="hrms-pro-card-header hrms-dept-head" style="align-items:flex-start;margin-bottom:8px;">' +
            '<div>' +
              '<div class="hrms-pro-card-title">' +
                '<span class="hrms-pro-card-accent-bar"></span>' +
                '<span>DEPARTMENT HEADCOUNT BREAKDOWN</span>' +
              '</div>' +
              '<div id="dash-dept-subtitle" style="font-size:11.5px;color:var(--text2);margin-top:3px;margin-left:11.5px;">' + departments.length + ' Departments • ' + totalDeptEmployees + ' Total Staff</div>' +
            '</div>' +
            '<div class="hrms-chart-controls" style="display:flex;align-items:center;gap:6px;">' +
              '<button type="button" class="hrms-pro-pill-btn" data-chart-type="doughnut">Doughnut</button>' +
              '<button type="button" class="hrms-pro-pill-btn" data-chart-type="pie">Pie</button>' +
              '<button type="button" class="hrms-pro-pill-btn" data-chart-type="bar">Bar</button>' +
            '</div>' +
          '</div>' +
          '<div class="hrms-dept-body" style="display:grid;grid-template-columns:1fr 1fr;align-items:center;gap:20px;min-height:200px;">' +
            '<div style="position:relative;height:190px;width:100%;display:flex;align-items:center;justify-content:center;">' +
              '<canvas id="dash-chart-dept"></canvas>' +
            '</div>' +
            '<div id="dash-dept-list" style="display:flex;flex-direction:column;justify-content:center;">' +
              renderDeptListHtml(departments, totalDeptEmployees) +
            '</div>' +
          '</div>' +
        '</div>' +
      '</div>' +

      // 3-Column Workforce, Pending Actions & Live Highlights Grid
      '<div class="hrms-dash-3col-row">' +
        // Card 1: Today's Attendance & Workforce Status
        '<div class="hrms-dash-pro-card">' +
          '<div class="hrms-pro-card-header">' +
            '<div class="hrms-pro-card-title">' +
              '<span class="hrms-pro-card-accent-bar"></span>' +
              '<span>Today\'s Attendance &amp; Workforce Status</span>' +
            '</div>' +
            '<div style="display:flex;align-items:center;gap:6px;">' +
              '<span id="dash-att-rate-badge" style="font-size:11.5px;color:#10b981;font-weight:700;">' + (USA ? pct((d.usa.attendance || {}).clockedIn || 0, (d.usa.attendance || {}).total || 0) + '% Clocked In' : att.rate + '% Attendance') + '</span>' +
              '<button type="button" id="dash-att-opts" class="hrms-dash-opts-btn" title="Options" aria-label="Attendance card options" aria-haspopup="menu" aria-expanded="false">⋮</button>' +
            '</div>' +
          '</div>' +
          '<div style="position:relative;height:165px;"><canvas id="dash-chart-attendance"></canvas></div>' +
          '<div class="hrms-att-bottom-axis">' +
            '<div class="hrms-att-bottom-col">' +
              '<div class="hrms-att-col-icon">' +
                '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>' +
              '</div>' +
              '<div class="hrms-att-col-label">Present in Office</div>' +
            '</div>' +
            '<div class="hrms-att-bottom-col">' +
              '<div class="hrms-att-col-icon">' +
                '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>' +
              '</div>' +
              '<div class="hrms-att-col-label">Work From Home</div>' +
            '</div>' +
            '<div class="hrms-att-bottom-col">' +
              '<div class="hrms-att-col-icon">' +
                '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="4"/><circle cx="12" cy="12" r="5"/><polyline points="12 9 12 12 14 14"/></svg>' +
              '</div>' +
              '<div class="hrms-att-col-label">Late Check-in</div>' +
            '</div>' +
            '<div class="hrms-att-bottom-col">' +
              '<div class="hrms-att-col-icon">' +
                '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>' +
              '</div>' +
              '<div class="hrms-att-col-label">Leave Today</div>' +
            '</div>' +
          '</div>' +
        '</div>' +

        // Card 2: Pending Actions Requiring Review
        '<div class="hrms-dash-pro-card">' +
          '<div class="hrms-pro-card-header">' +
            '<div class="hrms-pro-card-title">' +
              '<span class="hrms-pro-card-accent-bar"></span>' +
              '<span>Pending Actions Requiring Review</span>' +
            '</div>' +
          '</div>' +
          '<div id="dash-pending-actions-list" style="display:flex;flex-direction:column;">' +
            renderPendingActionsHtml(d.pendingActions) +
          '</div>' +
        '</div>' +

        // Card 3: Live Highlights & Events
        '<div class="hrms-dash-pro-card">' +
          '<div class="hrms-pro-card-header">' +
            '<div class="hrms-pro-card-title">' +
              '<span class="hrms-pro-card-accent-bar"></span>' +
              '<span>Live Highlights &amp; Events</span>' +
            '</div>' +
            (HIDE_DEAD && !usaCanOpen('/employees/attendance') ? '' : '<a href="/employees/attendance" class="hrms-pro-pill-btn">View All</a>') +
          '</div>' +
          '<div id="dash-live-highlights-list" style="display:flex;flex-direction:column;">' +
            renderHighlightsHtml(USA ? d.usa.highlights : d.highlights) +
          '</div>' +
        '</div>' +
      '</div>' +

      // Ultra-Professional Directory & Filter Suite
      '<div class="card" style="margin-top:4px;box-shadow: 0 4px 14px rgba(0,0,0,0.03);">' +
        // Section Header
        '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;flex-wrap:wrap;gap:10px;">' +
          '<div>' +
            '<div class="card-title" style="margin-bottom:2px;">Live Employee Directory</div>' +
            '<div id="dash-employee-count" style="font-size:12px;color:var(--text2,#64748b);">Showing ' + pageInfo.start + '-' + pageInfo.end + ' of ' + filteredEmployees.length + ' matching employees (' + (d.employees || []).length + ' registered)</div>' +
          '</div>' +
          '<div style="display:flex;align-items:center;gap:10px;">' +
            '<button type="button" id="hrms-dash-reset-filters" class="btn-sm" style="font-size:11px;color:#ef4444;background:transparent;border:1px solid #fecaca;padding:5px 10px;border-radius:6px;cursor:pointer;' + (hasActiveFilters ? '' : 'display:none;') + '">✕ Reset Filters</button>' +
            (HIDE_DEAD && !usaCanOpen('/hr/hris') ? '' : '<a href="/hr/hris" class="btn-sm" style="text-decoration:none;font-size:12px;padding:6px 14px;border-radius:8px;">View Full HRIS →</a>') +
          '</div>' +
        '</div>' +

        // Professional Filter Bar
        '<div class="hrms-filter-container">' +
          '<div class="hrms-filter-row" style="margin-bottom:12px;">' +
            // Search Input with clear button
            '<div class="hrms-search-box">' +
              '<span class="hrms-search-icon">🔍</span>' +
              '<input type="text" id="hrms-dash-search" placeholder="Search by name, email, role, or location…" value="' + esc(state.searchQuery) + '">' +
              '<button type="button" class="hrms-clear-search" id="hrms-dash-clear-search" title="Clear search" style="' + (state.searchQuery ? '' : 'display:none;') + '">✕</button>' +
            '</div>' +

            // Status Filter Group
            '<div class="hrms-pill-group">' +
              '<span style="font-size:12px;font-weight:600;color:var(--text2,#64748b);margin-right:4px;">Status:</span>' +
              '<button type="button" class="hrms-filter-pill' + (state.statusFilter === 'all' ? ' active' : '') + '" data-status-filter="all">All</button>' +
              '<button type="button" class="hrms-filter-pill' + (state.statusFilter === 'active' ? ' active' : '') + '" data-status-filter="active">● Active</button>' +
              '<button type="button" class="hrms-filter-pill' + (state.statusFilter === 'inactive' ? ' active' : '') + '" data-status-filter="inactive">○ Inactive</button>' +
            '</div>' +
          '</div>' +

          // Department Quick Filter Pills
          '<div id="hrms-dept-pills" style="display:flex;align-items:center;flex-wrap:wrap;gap:6px;padding-top:10px;border-top:1px dashed var(--border,#e2e8f0);">' +
            deptPillsInner(d, departments) +
          '</div>' +
        '</div>' +

        // Table
        '<div class="table-wrap" style="overflow-x:auto;">' +
          '<table class="hrms-dir-table">' +
            '<thead>' +
              '<tr>' +
                '<th class="hrms-table-header-sortable" data-sort="employeeId" data-label="EMP ID">EMP ID ' + (state.sortColumn === 'employeeId' ? (state.sortAsc ? '▲' : '▼') : '') + '</th>' +
                '<th class="hrms-table-header-sortable" data-sort="name" data-label="EMPLOYEE">EMPLOYEE ' + (state.sortColumn === 'name' ? (state.sortAsc ? '▲' : '▼') : '') + '</th>' +
                '<th class="hrms-table-header-sortable" data-sort="department" data-label="DEPARTMENT">DEPARTMENT ' + (state.sortColumn === 'department' ? (state.sortAsc ? '▲' : '▼') : '') + '</th>' +
                '<th class="hrms-table-header-sortable" data-sort="role" data-label="DESIGNATION">DESIGNATION ' + (state.sortColumn === 'role' ? (state.sortAsc ? '▲' : '▼') : '') + '</th>' +
                '<th class="hrms-table-header-sortable" data-sort="status" data-label="STATUS">STATUS ' + (state.sortColumn === 'status' ? (state.sortAsc ? '▲' : '▼') : '') + '</th>' +
                '<th class="hrms-table-header-sortable" data-sort="location" data-label="LOCATION">LOCATION ' + (state.sortColumn === 'location' ? (state.sortAsc ? '▲' : '▼') : '') + '</th>' +
                '<th class="hrms-table-header-sortable" data-sort="joinDate" data-label="JOIN DATE">JOIN DATE ' + (state.sortColumn === 'joinDate' ? (state.sortAsc ? '▲' : '▼') : '') + '</th>' +
                '<th style="text-align:center;">ACTION</th>' +
              '</tr>' +
            '</thead>' +
            '<tbody id="dash-employee-tbody">' +
              renderTableRowsHtml(filteredEmployees.slice(pageInfo.startIndex, pageInfo.endIndex)) +
            '</tbody>' +
          '</table>' +
        '</div>' +
        '<div id="dash-employee-pagination" class="hrms-dir-pagination">' +
          renderPaginationHtml(pageInfo) +
        '</div>' +
      '</div>' +
    '</div>';

    container.innerHTML = html;
    state.mounted = true;
    usaAttAxis(d);

    wireDashboardEvents();

    loadChartJs(function () {
      initDashboardCharts(d);
    });
  }

  function updateLiveDashboard(d) {
    USA = usaOn(d);
    HIDE_DEAD = USA || indiaOn(d);
    REGION = HIDE_DEAD;
    var wrap = document.getElementById(DASHBOARD_MOUNT_ID);
    if (!wrap || !document.contains(wrap)) {
      renderFullDashboard(d);
      return;
    }

    // 1. In-place update of KPI cards
    var att = d.attendance || { present: 0, total: 1, rate: 100, wfh: 0, late: 0, onLeave: 0 };
    
    var setEl = function (id, txt) {
      var el = document.getElementById(id);
      if (el && txt !== undefined && el.textContent !== String(txt)) el.textContent = String(txt);
    };

    kpiCards(d).forEach(function (c) {
      setEl(c.id + '-label', c.label);
      setEl(c.id + '-val', c.val);
      setEl(c.id + '-sub', c.sub);
      setEl(c.id + '-trend', c.trend);
    });

    setEl('dash-att-rate-badge', USA
      ? pct((d.usa.attendance || {}).clockedIn || 0, (d.usa.attendance || {}).total || 0) + '% Clocked In'
      : att.rate + '% Attendance');
    usaAttAxis(d);

    // 2. Department Breakdown
    var departments = d.departments || [];
    var totalDeptEmployees = departments.reduce(function (s, x) { return s + x.count; }, 0) || d.totalEmployees || (REGION ? 0 : 1);
    setEl('dash-dept-subtitle', departments.length + ' Departments • ' + totalDeptEmployees + ' Total Staff');

    var deptListEl = document.getElementById('dash-dept-list');
    if (deptListEl) {
      deptListEl.innerHTML = renderDeptListHtml(departments, totalDeptEmployees);
      wireDeptListEvents();
    }
    var deptPillsEl = document.getElementById('hrms-dept-pills');
    if (deptPillsEl) {
      deptPillsEl.innerHTML = deptPillsInner(d, departments);
      wirePillClicks(deptPillsEl);
    }

    // 3. Pending Actions & Highlights
    var pendingEl = document.getElementById('dash-pending-actions-list');
    if (pendingEl) pendingEl.innerHTML = renderPendingActionsHtml(d.pendingActions);

    var highEl = document.getElementById('dash-live-highlights-list');
    if (highEl) highEl.innerHTML = renderHighlightsHtml(USA ? d.usa.highlights : d.highlights);

    // 4. Update Charts in-place without destroying canvases
    updateChartsInPlace(d);

    // 5. Update table rows
    updateEmployeeTable();
  }

  function updateChartsInPlace(d) {
    if (!window.Chart) return;
    var isDark = isDarkTheme();
    var textColor = isDark ? '#e2e8f0' : '#1e293b';
    var gridColor = isDark ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.06)';

    // Headcount Chart
    var chart1 = state.charts['headcount'];
    if (chart1 && d.headcountTrend && d.headcountTrend.length) {
      chart1.data.labels = d.headcountTrend.map(function (x) { return x.month; });
      chart1.data.datasets[0].data = d.headcountTrend.map(function (x) { return x.headcount; });
      if (chart1.data.datasets[1]) {
        chart1.data.datasets[1].data = d.headcountTrend.map(function (x) { return x.hires; });
      }
      chart1.update('none');
    } else if (document.getElementById('dash-chart-headcount')) {
      initHeadcountChart(d);
    }

    // Dept Chart
    var chart2 = state.charts['dept'];
    if (chart2 && d.departments && d.departments.length) {
      var deptLabels = d.departments.map(function (x) { return x.department; });
      var deptCounts = d.departments.map(function (x) { return x.count; });
      chart2.data.labels = deptLabels;
      chart2.data.datasets[0].data = deptCounts;
      chart2.update('none');
    } else if (document.getElementById('dash-chart-dept')) {
      initDeptChart(d);
    }

    // Attendance Chart
    var chart3 = state.charts['attendance'];
    if (chart3 && d.attendance) {
      var ser = attSeries(d);
      chart3.data.labels = ser.labels;
      chart3.data.datasets[0].data = ser.data;
      chart3.data.datasets[0].backgroundColor = ser.colors;
      chart3.update('none');
    } else if (document.getElementById('dash-chart-attendance')) {
      initAttendanceChart(d);
    }
  }

  function deptPillsInner(d, departments) {
    return '<span style="font-size:12px;font-weight:600;color:var(--text2,#64748b);margin-right:4px;">Department:</span>' +
      '<button type="button" class="hrms-filter-pill' + (state.deptFilter === 'all' ? ' active' : '') + '" data-dept-filter="all">All Departments <span class="hrms-pill-count">' + (d.employees || []).length + '</span></button>' +
      departments.map(function (dp) {
        var isAct = state.deptFilter.toLowerCase() === dp.department.toLowerCase();
        return '<button type="button" class="hrms-filter-pill' + (isAct ? ' active' : '') + '" data-dept-filter="' + esc(dp.department) + '">' +
          esc(dp.department) + ' <span class="hrms-pill-count">' + dp.count + '</span>' +
        '</button>';
      }).join('');
  }
  function wirePillClicks(root) {
    root.querySelectorAll('[data-dept-filter]').forEach(function (el) {
      el.addEventListener('click', function (e) {
        e.preventDefault();
        var targetDept = el.getAttribute('data-dept-filter');
        if (targetDept) {
          state.deptFilter = (state.deptFilter.toLowerCase() === targetDept.toLowerCase()) ? 'all' : targetDept;
          state.page = 1;
          updateEmployeeTable();
        }
      });
    });
  }

  function wireDeptListEvents() {
    document.querySelectorAll('.hrms-dept-row-item').forEach(function (el) {
      el.addEventListener('click', function (e) {
        e.preventDefault();
        var targetDept = el.getAttribute('data-dept');
        if (targetDept) {
          state.deptFilter = (state.deptFilter.toLowerCase() === targetDept.toLowerCase()) ? 'all' : targetDept;
          state.page = 1;
          updateEmployeeTable();
        }
      });
    });
  }

  function wireDashboardEvents() {
    document.querySelectorAll('[data-kpi-href]').forEach(function (card) {
      card.addEventListener('click', function () {
        goTo(card.getAttribute('data-kpi-href'));
      });
      card.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          goTo(card.getAttribute('data-kpi-href'));
        }
      });
    });

    // Search input
    var searchInput = document.getElementById('hrms-dash-search');
    if (searchInput) {
      searchInput.addEventListener('input', function (e) {
        state.searchQuery = e.target.value;
        state.page = 1;
        updateEmployeeTable();
      });
    }

    // Clear search
    var clearSearchBtn = document.getElementById('hrms-dash-clear-search');
    if (clearSearchBtn) {
      clearSearchBtn.addEventListener('click', function (e) {
        e.preventDefault();
        state.searchQuery = '';
        state.page = 1;
        if (searchInput) searchInput.value = '';
        updateEmployeeTable();
      });
    }

    // Reset filters
    var resetBtn = document.getElementById('hrms-dash-reset-filters');
    if (resetBtn) {
      resetBtn.addEventListener('click', function (e) {
        e.preventDefault();
        state.searchQuery = '';
        state.deptFilter = 'all';
        state.statusFilter = 'all';
        state.page = 1;
        if (searchInput) searchInput.value = '';
        updateEmployeeTable();
      });
    }

    // Department quick pills
    document.querySelectorAll('[data-dept-filter]').forEach(function (el) {
      el.addEventListener('click', function (e) {
        e.preventDefault();
        var targetDept = el.getAttribute('data-dept-filter');
        if (targetDept) {
          state.deptFilter = (state.deptFilter.toLowerCase() === targetDept.toLowerCase()) ? 'all' : targetDept;
          state.page = 1;
          updateEmployeeTable();
        }
      });
    });

    wireDeptListEvents();

    // Status filter pills
    document.querySelectorAll('[data-status-filter]').forEach(function (el) {
      el.addEventListener('click', function (e) {
        e.preventDefault();
        var targetStatus = el.getAttribute('data-status-filter');
        if (targetStatus) {
          state.statusFilter = targetStatus;
          state.page = 1;
          updateEmployeeTable();
        }
      });
    });

    // Department chart switcher
    document.querySelectorAll('[data-chart-type]').forEach(function (el) {
      el.addEventListener('click', function (e) {
        e.preventDefault();
        var cType = el.getAttribute('data-chart-type');
        if (cType && state.deptChartType !== cType) {
          state.deptChartType = cType;
          initDeptChart(state.data);
        }
      });
    });

    // Table header sort
    document.querySelectorAll('.hrms-table-header-sortable').forEach(function (th) {
      th.addEventListener('click', function () {
        var col = th.getAttribute('data-sort');
        if (col) {
          if (state.sortColumn === col) {
            state.sortAsc = !state.sortAsc;
          } else {
            state.sortColumn = col;
            state.sortAsc = true;
          }
          state.page = 1;
          updateEmployeeTable();
        }
      });
    });

    bindPaginationEvents();
  }

  function initHeadcountChart(d) {
    if (!window.Chart || !d || !d.headcountTrend || !d.headcountTrend.length) return;
    var ctxHeadcount = document.getElementById('dash-chart-headcount');
    if (!ctxHeadcount) return;

    if (state.charts['headcount']) {
      try { state.charts['headcount'].destroy(); } catch (_) {}
    }

    var isDark = isDarkTheme();
    var textColor = isDark ? '#e2e8f0' : '#1e293b';
    var gridColor = isDark ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.06)';

    var labels = d.headcountTrend.map(function (x) { return x.month; });
    var hires = d.headcountTrend.map(function (x) { return x.hires; });
    var total = d.headcountTrend.map(function (x) { return x.headcount; });

    state.charts['headcount'] = new Chart(ctxHeadcount, {
      type: 'line',
      data: {
        labels: labels,
        datasets: [
          {
            label: 'Total Headcount',
            data: total,
            borderColor: '#6366f1',
            backgroundColor: 'rgba(99, 102, 241, 0.12)',
            fill: true,
            tension: 0.35,
            borderWidth: 2.5,
            pointRadius: 4,
            pointBackgroundColor: '#6366f1',
            pointHoverRadius: 6
          },
          {
            label: 'New Hires',
            data: hires,
            borderColor: '#10b981',
            backgroundColor: '#10b981',
            type: 'bar',
            borderRadius: 4,
            barThickness: 16
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: { duration: 300 },
        plugins: {
          legend: {
            labels: {
              color: textColor,
              font: { size: 11, weight: 600, family: 'Inter, system-ui, sans-serif' }
            }
          },
          tooltip: {
            backgroundColor: isDark ? 'rgba(15, 23, 42, 0.95)' : 'rgba(255, 255, 255, 0.95)',
            titleColor: isDark ? '#ffffff' : '#0f172a',
            bodyColor: isDark ? '#e2e8f0' : '#334155',
            borderColor: isDark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.1)',
            borderWidth: 1,
            titleFont: { size: 12, weight: 700 },
            bodyFont: { size: 12 },
            padding: 10,
            cornerRadius: 8
          }
        },
        scales: {
          x: {
            grid: { display: false },
            ticks: {
              color: textColor,
              font: { size: 11, weight: 600, family: 'Inter, system-ui, sans-serif' }
            }
          },
          y: {
            grid: { color: gridColor, drawBorder: false },
            ticks: {
              color: textColor,
              font: { size: 11, weight: 600, family: 'Inter, system-ui, sans-serif' },
              precision: 0
            },
            beginAtZero: true
          }
        }
      }
    });
  }

  function initDeptChart(d) {
    if (!window.Chart || !d || !d.departments || !d.departments.length) return;
    var ctxDept = document.getElementById('dash-chart-dept');
    if (!ctxDept) return;

    if (state.charts['dept']) {
      try { state.charts['dept'].destroy(); } catch (_) {}
    }

    var isDark = isDarkTheme();
    var textColor = isDark ? '#e2e8f0' : '#1e293b';
    var gridColor = isDark ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.06)';
    var sliceBorderColor = isDark ? '#111827' : '#ffffff';

    var deptLabels = d.departments.map(function (x) { return x.department; });
    var deptCounts = d.departments.map(function (x) { return x.count; });
    var totalStaff = deptCounts.reduce(function (a, b) { return a + b; }, 0) || 1;
    var colorsList = deptLabels.map(function (_, i) {
      return DEPT_PALETTE[i % DEPT_PALETTE.length].color;
    });

    var chartType = state.deptChartType || 'doughnut';
    // Mark the chosen view (Doughnut / Pie / Bar) so it reads as selected, like the Active status pill.
    document.querySelectorAll('.hrms-chart-controls [data-chart-type]').forEach(function (btn) {
      var on = btn.getAttribute('data-chart-type') === chartType;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    var chartConfig = {};

    if (chartType === 'bar') {
      chartConfig = {
        type: 'bar',
        data: {
          labels: deptLabels,
          datasets: [{
            label: 'Staff Count',
            data: deptCounts,
            backgroundColor: colorsList,
            borderRadius: 6,
            barThickness: 18
          }]
        },
        options: {
          indexAxis: 'y',
          responsive: true,
          maintainAspectRatio: false,
          animation: { duration: 300 },
          plugins: {
            legend: { display: false },
            tooltip: {
              backgroundColor: isDark ? 'rgba(15, 23, 42, 0.95)' : 'rgba(255, 255, 255, 0.95)',
              titleColor: isDark ? '#ffffff' : '#0f172a',
              bodyColor: isDark ? '#e2e8f0' : '#334155',
              borderColor: isDark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.1)',
              borderWidth: 1,
              callbacks: {
                label: function (context) {
                  var val = context.raw || 0;
                  var pct = ((val / totalStaff) * 100).toFixed(1);
                  return ' ' + val + ' Employees (' + pct + '%)';
                }
              }
            }
          },
          scales: {
            x: { grid: { color: gridColor }, ticks: { color: textColor, font: { size: 10.5, weight: 600 } }, beginAtZero: true },
            y: { grid: { display: false }, ticks: { color: textColor, font: { size: 11, weight: 600 } } }
          }
        }
      };
    } else {
      chartConfig = {
        type: chartType,
        data: {
          labels: deptLabels,
          datasets: [{
            data: deptCounts,
            backgroundColor: colorsList,
            borderWidth: 2.5,
            borderColor: sliceBorderColor,
            hoverOffset: 6
          }]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          cutout: chartType === 'doughnut' ? '62%' : 0,
          animation: { duration: 300 },
          plugins: {
            legend: { display: false },
            tooltip: {
              backgroundColor: isDark ? 'rgba(15, 23, 42, 0.95)' : 'rgba(255, 255, 255, 0.95)',
              titleColor: isDark ? '#ffffff' : '#0f172a',
              bodyColor: isDark ? '#e2e8f0' : '#334155',
              borderColor: isDark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.1)',
              borderWidth: 1,
              titleFont: { size: 12, weight: 700 },
              bodyFont: { size: 12 },
              padding: 10,
              cornerRadius: 8,
              callbacks: {
                label: function (context) {
                  var val = context.raw || 0;
                  var pct = ((val / totalStaff) * 100).toFixed(1);
                  return ' ' + context.label + ': ' + val + ' Staff (' + pct + '%)';
                }
              }
            }
          }
        }
      };
    }

    state.charts['dept'] = new Chart(ctxDept, chartConfig);
  }

  function initAttendanceChart(d) {
    if (!window.Chart || !d || !d.attendance) return;
    var ctxAtt = document.getElementById('dash-chart-attendance');
    if (!ctxAtt) return;

    if (state.charts['attendance']) {
      try { state.charts['attendance'].destroy(); } catch (_) {}
    }

    var isDark = isDarkTheme();
    var textColor = isDark ? '#e2e8f0' : '#1e293b';
    var gridColor = isDark ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.06)';

    var series = attSeries(d);
    var maxVal = Math.max.apply(null, series.data.concat([2.0]));
    var yStep = maxVal > 10 ? Math.ceil(maxVal / 5) : 0.5;
    var yMax = Math.max(2.5, Math.ceil((maxVal * 1.15) / yStep) * yStep);

    state.charts['attendance'] = new Chart(ctxAtt, {
      type: 'bar',
      data: {
        labels: series.labels,
        datasets: [{
          label: 'Employees',
          data: series.data,
          backgroundColor: series.colors,
          borderRadius: { topLeft: 6, topRight: 6, bottomLeft: 0, bottomRight: 0 },
          borderSkipped: false,
          barThickness: 22,
          maxBarThickness: 26
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: { duration: 300 },
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: isDark ? 'rgba(15, 23, 42, 0.95)' : 'rgba(255, 255, 255, 0.95)',
            titleColor: isDark ? '#ffffff' : '#0f172a',
            bodyColor: isDark ? '#e2e8f0' : '#334155',
            borderColor: isDark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.1)',
            borderWidth: 1,
            titleFont: { size: 12, weight: 700 },
            bodyFont: { size: 12 },
            padding: 10,
            cornerRadius: 8,
            callbacks: {
              label: function (ctx) {
                return ' ' + ctx.label + ': ' + ctx.raw + ' employees' + (series.total ? ' (' + pct(ctx.raw, series.total) + '%)' : '');
              }
            }
          }
        },
        scales: {
          x: {
            display: false,
            grid: { display: false }
          },
          y: {
            grid: { color: gridColor, drawBorder: false },
            ticks: {
              color: textColor,
              font: { size: 11, weight: 600, family: 'Inter, system-ui, sans-serif' },
              stepSize: yStep
            },
            beginAtZero: true,
            suggestedMax: yMax
          }
        }
      }
    });
  }

  function initDashboardCharts(d) {
    initHeadcountChart(d);
    initDeptChart(d);
    initAttendanceChart(d);
  }


  /* ── Card options menu (the ⋮ on "Today's Attendance & Workforce Status").
     Delegated on document, so it keeps working after the 15 s re-render. ── */
  var cardMenu = null;
  function closeCardMenu() {
    if (!cardMenu) return;
    if (cardMenu.btn) cardMenu.btn.setAttribute('aria-expanded', 'false');
    if (cardMenu.el.parentNode) cardMenu.el.parentNode.removeChild(cardMenu.el);
    cardMenu = null;
  }
  function todayIso() {
    var t = new Date();
    return t.getFullYear() + '-' + ('0' + (t.getMonth() + 1)).slice(-2) + '-' + ('0' + t.getDate()).slice(-2);
  }
  function downloadBlob(blob, name) {
    var url = URL.createObjectURL(blob), a = document.createElement('a');
    a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.parentNode.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
  }
  function attendanceCsv() {
    var d = state.data;
    if (!d) return null;
    var sr = attSeries(d);
    var rows = [['Date', todayIso()], [], ['Status', 'Employees']];
    for (var i = 0; i < sr.labels.length; i++) rows.push([sr.labels[i], sr.data[i]]);
    rows.push([]);
    rows.push(['Total employees', sr.total != null ? sr.total : '']);
    var badge = document.getElementById('dash-att-rate-badge');
    if (badge) rows.push(['Rate', badge.textContent.trim()]);
    return rows.map(function (r) {
      return r.map(function (c) { var v = String(c == null ? '' : c); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }).join(',');
    }).join('\r\n');
  }
  function goTo(path) {
    closeCardMenu();
    if (window.__reactRouterNavigate) window.__reactRouterNavigate(path);
    else window.location.href = path;
  }
  function openCardMenu(btn) {
    closeCardMenu();
    var el = document.createElement('div');
    el.className = 'hrms-card-menu';
    el.setAttribute('role', 'menu');
    var items = [
      ['refresh', 'Refresh now'],
      ['open', 'View attendance details'],
      ['csv', 'Download as CSV'],
      ['png', 'Download chart (PNG)']
    ];
    el.innerHTML = items.map(function (it) {
      return '<button type="button" role="menuitem" data-dash-act="' + it[0] + '">' + it[1] + '</button>';
    }).join('');
    document.body.appendChild(el);
    var r = btn.getBoundingClientRect();
    var w = el.offsetWidth || 210;
    el.style.top = (r.bottom + 6) + 'px';
    el.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w)) + 'px';
    btn.setAttribute('aria-expanded', 'true');
    cardMenu = { el: el, btn: btn };
    var first = el.querySelector('button'); if (first) first.focus();
    el.addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('[data-dash-act]') : null;
      if (!b) return;
      var act = b.getAttribute('data-dash-act');
      if (act === 'refresh') {
        closeCardMenu();
        state.retryAfter = 0;
        fetchDashboardStats();
      } else if (act === 'open') {
        goTo('/employees/attendance');
      } else if (act === 'csv') {
        var csv = attendanceCsv();
        closeCardMenu();
        if (csv) downloadBlob(new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' }), 'attendance_' + todayIso() + '.csv');
      } else if (act === 'png') {
        var cv = document.getElementById('dash-chart-attendance');
        closeCardMenu();
        if (cv && cv.toBlob) {
          // Paint a solid background so the PNG is readable outside the app.
          var out = document.createElement('canvas'); out.width = cv.width; out.height = cv.height;
          var ctx = out.getContext('2d');
          ctx.fillStyle = getComputedStyle(document.body).backgroundColor || '#ffffff';
          ctx.fillRect(0, 0, out.width, out.height);
          ctx.drawImage(cv, 0, 0);
          out.toBlob(function (b2) { if (b2) downloadBlob(b2, 'attendance_chart_' + todayIso() + '.png'); });
        }
      }
    });
  }
  function ensureCardMenuStyle() {
    if (document.getElementById('hrms-card-menu-style')) return;
    var st = document.createElement('style');
    st.id = 'hrms-card-menu-style';
    st.textContent =
      '.hrms-card-menu-btn{background:none;border:0;font-size:16px;line-height:1;color:var(--text3,#94a3b8);cursor:pointer;padding:2px 6px;border-radius:6px;font-family:inherit}' +
      '.hrms-card-menu-btn:hover,.hrms-card-menu-btn[aria-expanded="true"]{background:var(--bg3,#f1f5f9);color:var(--text,#0f172a)}' +
      '.hrms-card-menu{position:fixed;z-index:10050;min-width:210px;padding:6px;border-radius:10px;background:var(--bg2,#fff);border:1px solid var(--border2,#e5e7eb);box-shadow:0 12px 30px rgba(15,23,42,.18)}' +
      '.hrms-card-menu button{display:block;width:100%;text-align:left;padding:8px 10px;border:0;border-radius:7px;background:none;color:var(--text,#0f172a);font:inherit;font-size:13px;cursor:pointer}' +
      '.hrms-card-menu button:hover,.hrms-card-menu button:focus{background:var(--bg3,#f1f5f9);outline:none}';
    document.head.appendChild(st);
  }
  ensureCardMenuStyle();
  document.addEventListener('click', function (e) {
    var btn = e.target && e.target.closest ? e.target.closest('[data-dash-menu="attendance"]') : null;
    if (btn) {
      e.preventDefault(); e.stopPropagation();
      if (cardMenu && cardMenu.btn === btn) closeCardMenu(); else openCardMenu(btn);
      return;
    }
    if (cardMenu && !cardMenu.el.contains(e.target)) closeCardMenu();
  }, true);
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && cardMenu) { var b = cardMenu.btn; closeCardMenu(); if (b) b.focus(); } });
  window.addEventListener('resize', closeCardMenu);
  window.addEventListener('scroll', closeCardMenu, true);

  function tryMount() {
    var path = window.location.pathname;
    var isDashboard = path === '/' || path === '/dashboard' || path === '' || path === '/index.html';
    var container = document.querySelector('.hrms-dash');

    if (isDashboard && container) {
      var wrap = container.querySelector('#' + DASHBOARD_MOUNT_ID);
      if (!wrap) {
        // If we have state data or cached data, mount immediately to eliminate blank screen jump
        if (state.data) {
          renderFullDashboard(state.data);
        } else {
          var cached = getCachedStats();
          if (cached) {
            state.data = cached;
            renderFullDashboard(cached);
          }
        }
        // Then fetch latest live data from server
        fetchDashboardStats();
      } else if (!state.data && !state.loading) {
        fetchDashboardStats();
      }
    }
  }

  /* The three dots on "Today's Attendance & Workforce Status". They were only
     drawn, with nothing behind them. They now open a small menu:
       - Refresh now           re-reads the dashboard numbers
       - Open Attendance       goes to the Attendance page (left out for a
                               role that cannot open it, like "View All")
       - Download chart        saves the bar chart as a PNG
     One listener on the document handles it, because the dashboard redraws
     its own HTML and a listener on the button itself would be lost. */
  function closeAttOptions() {
    var m = document.getElementById('hrms-dash-opts-menu');
    if (m && m.parentNode) m.parentNode.removeChild(m);
    var b = document.getElementById('dash-att-opts');
    if (b) b.setAttribute('aria-expanded', 'false');
  }
  function openAttOptions(btn) {
    closeAttOptions();
    var canOpen = !(HIDE_DEAD && !usaCanOpen('/employees/attendance'));
    var m = document.createElement('div');
    m.id = 'hrms-dash-opts-menu';
    m.setAttribute('role', 'menu');
    m.innerHTML =
      '<button type="button" role="menuitem" data-att-opt="refresh">↻ Refresh now</button>' +
      (canOpen ? '<button type="button" role="menuitem" data-att-opt="open">→ Open Attendance</button>' : '') +
      '<button type="button" role="menuitem" data-att-opt="png">⭳ Download chart (PNG)</button>';
    document.body.appendChild(m);
    var r = btn.getBoundingClientRect(), w = m.offsetWidth, h = m.offsetHeight;
    var left = Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8));
    var top = r.bottom + 6;
    if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 6);
    m.style.left = left + 'px';
    m.style.top = top + 'px';
    btn.setAttribute('aria-expanded', 'true');
    var first = m.querySelector('button');
    if (first) first.focus();
  }
  function runAttOption(kind) {
    if (kind === 'refresh') {
      fetchDashboardStats();
    } else if (kind === 'open') {
      window.location.href = '/employees/attendance';
    } else if (kind === 'png') {
      var chart = state.charts && state.charts['attendance'];
      var canvas = document.getElementById('dash-chart-attendance');
      try {
        var url = chart && chart.toBase64Image ? chart.toBase64Image('image/png', 1) : (canvas ? canvas.toDataURL('image/png') : '');
        if (!url) return;
        var d = new Date(), p = function (n) { return (n < 10 ? '0' : '') + n; };
        var a = document.createElement('a');
        a.href = url;
        a.download = 'attendance-today-' + d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + '.png';
        document.body.appendChild(a); a.click(); a.parentNode.removeChild(a);
      } catch (e) { console.error('[hrms-dashboard] chart download failed', e); }
    }
  }
  function wireAttOptions() {
    document.addEventListener('click', function (e) {
      var t = e.target;
      if (!t || !t.closest) return;
      var item = t.closest('#hrms-dash-opts-menu [data-att-opt]');
      if (item) { var kind = item.getAttribute('data-att-opt'); closeAttOptions(); runAttOption(kind); return; }
      var btn = t.closest('#dash-att-opts');
      if (btn) {
        e.preventDefault();
        if (document.getElementById('hrms-dash-opts-menu')) closeAttOptions(); else openAttOptions(btn);
        return;
      }
      if (!t.closest('#hrms-dash-opts-menu')) closeAttOptions();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && document.getElementById('hrms-dash-opts-menu')) {
        closeAttOptions();
        var b = document.getElementById('dash-att-opts'); if (b) b.focus();
      }
    });
    // moving on (wheel, swipe, resize) closes it, like the other floating menus
    ['wheel', 'touchmove'].forEach(function (ev) {
      document.addEventListener(ev, function (e) {
        if (e.target && e.target.closest && e.target.closest('#hrms-dash-opts-menu')) return;
        closeAttOptions();
      }, { capture: true, passive: true });
    });
    window.addEventListener('resize', closeAttOptions);
  }

  function boot() {
    tryMount();
    wireAttOptions();

    // Theme observer: update charts smoothly with zero DOM tear-down
    var themeObs = new MutationObserver(function (muts) {
      for (var i = 0; i < muts.length; i++) {
        if (muts[i].attributeName === 'data-theme' || muts[i].attributeName === 'data-theme-choice') {
          if (state.data && state.mounted) {
            initDashboardCharts(state.data);
          }
          break;
        }
      }
    });
    themeObs.observe(document.documentElement, { attributes: true });

    // Live periodic background refresh (15s) with smooth in-place update
    setInterval(function () {
      var path = window.location.pathname;
      var isDashboard = path === '/' || path === '/dashboard' || path === '' || path === '/index.html';
      if (isDashboard && document.querySelector('.hrms-dash')) {
        fetchDashboardStats();
      }
    }, 15000);

    // Instant sync on window focus / tab visibility
    window.addEventListener('focus', function () {
      var path = window.location.pathname;
      var isDashboard = path === '/' || path === '/dashboard' || path === '' || path === '/index.html';
      if (isDashboard && document.querySelector('.hrms-dash')) {
        fetchDashboardStats();
      }
    });

    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') {
        var path = window.location.pathname;
        var isDashboard = path === '/' || path === '/dashboard' || path === '' || path === '/index.html';
        if (isDashboard && document.querySelector('.hrms-dash')) {
          fetchDashboardStats();
        }
      }
    });

    // App data change events
    window.addEventListener('hrms:data-changed', function () {
      var path = window.location.pathname;
      var isDashboard = path === '/' || path === '/dashboard' || path === '' || path === '/index.html';
      if (isDashboard && document.querySelector('.hrms-dash')) {
        fetchDashboardStats();
      }
    });

    // Watch SPA navigation
    var lastPath = window.location.pathname;
    setInterval(function () {
      if (window.location.pathname !== lastPath) {
        lastPath = window.location.pathname;
        setTimeout(tryMount, 60);
      }
    }, 200);

    // DOM Mutation observer (debounced with requestAnimationFrame)
    var scheduled = false;
    var obs = new MutationObserver(function () {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(function () {
        scheduled = false;
        var path = window.location.pathname;
        var isDashboard = path === '/' || path === '/dashboard' || path === '' || path === '/index.html';
        if (isDashboard) {
          var container = document.querySelector('.hrms-dash');
          if (container && !container.querySelector('#' + DASHBOARD_MOUNT_ID)) {
            tryMount();
          }
        }
      });
    });
    obs.observe(document.body, { childList: true, subtree: true });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

})();
