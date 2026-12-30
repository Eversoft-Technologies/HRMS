/*
 * hrms-attendance-ui.js
 * ---------------------------------------------------------------------------
 * All of the Organization Attendance admin view's DOM-injection sidecars in
 * one file (merged from the former hrms-attendance-monitoring.js and
 * hrms-attendance-presence-chart.js — same page, same anchor-by-heading-text
 * technique, so they live together now). Two independent, self-guarded IIFEs
 * below:
 *
 *   1. Attendance Monitoring — Requires Attention, Attendance History,
 *      Attendance % & Rates, Leave Analytics, Today's Attendance, and the
 *      Day/Week/Month Monthly Summary (with its per-employee summary popup).
 *      Also turns the employee self-view's "My Recent Attendance" into the
 *      same Attendance History UI, scoped to that employee.
 *
 *   2. Live Team Presence bar chart — turns the "Live Team Presence" status
 *      counts into an animated chart using the shared team-presence snapshot,
 *      so each person is counted in exactly one category.
 *
 * The page itself is rendered by the pre-built React bundle
 * (dist/dist/assets/index-*.js); its source is not in this repository, so —
 * same no-rebuild injection pattern as hrms-attendance-admin.js — each part
 * finds its card by heading text and enhances it in place.
 */

/* ============================================================================
 * 1. Attendance Monitoring — Requires Attention, Attendance History,
 *    Attendance % & Rates, Leave Analytics, Today's Attendance, Monthly
 *    Summary (Day/Week/Month + per-employee summary popup), and the
 *    employee self-view's Attendance History.
 *
 * Endpoints used (all already permission-gated server side):
 *   GET  /api/attendance?from=&to=[&email=]                 attendance rows
 *   GET  /api/attendance/correction/pending/                pending corrections
 *   POST /api/attendance/correction/approve/                {correctionId, reviewerNote}
 *   POST /api/attendance/correction/reject/                 {correctionId, reviewerNote}
 *   GET  /api/attendance/late-alerts/?date=                 today's late alerts
 *   POST /api/attendance/late-alerts/excuse/                {alertId, excusedBy}
 *   GET  /api/leave?status=Approved                         approved leave requests
 *
 * Identity (X-Actor-Email / Authorization) is attached automatically by
 * hrms-actor.js's window.fetch wrap; nothing here needs to add auth headers.
 * ==========================================================================*/
(function () {
  'use strict';
  if (window.__hrmsAttendanceMonitoring) return;
  window.__hrmsAttendanceMonitoring = true;

  var ROOT_ID = 'hrms-attn-mon';
  var built = null; // the DOM node, built once and reattached if React wipes it

  /* ── shared helpers (small, local copies — no cross-script coupling) ──── */
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function api(path, opts) {
    return fetch(path, Object.assign({ headers: { 'Content-Type': 'application/json' } }, opts || {}))
      .then(function (r) {
        return r.json().catch(function () { return null; }).then(function (d) {
          if (!r.ok) throw new Error((d && (d.message || d.error)) || ('HTTP ' + r.status));
          return d;
        });
      });
  }
  function actorEmail() {
    try { return (JSON.parse(localStorage.getItem('hrms_session') || '{}') || {}).email || 'admin'; }
    catch (_) { return 'admin'; }
  }
  function ymd(d) {
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  function todayStr() { return ymd(new Date()); }
  /* The same status options as the employee profile's Attendance History chips. */
  var STATUS_OPTS = [['present', 'Present'], ['late', 'Late'], ['half-day', 'Half-day'], ['absent', 'Absent'],
                     ['pending', 'Not checked in'], ['leave', 'Leave'],
                     ['working', 'Working'], ['weekend', 'Weekly off']];
  var STATUS_LABEL = { 'present': 'Present', 'late': 'Late', 'half-day': 'Half-day', 'absent': 'Absent',
                       'pending': 'Not checked in', 'leave': 'Leave',
                       'working': 'Present', 'weekend': 'Weekly off' };
  // Attendance history reflects the recorded outcome; today's live card uses
  // Working internally for an active, on-time check-in and displays it as Present.
  function recordStatus(r) {
    var st = String((r && r.status) || '').toLowerCase().replace(/^half[\s_]?day$/, 'half-day');
    var d = r && r.date ? new Date(r.date + 'T00:00:00') : null;
    if (d && (d.getDay() === 0 || d.getDay() === 6) && !(r && r.checkInTime) && (!st || st === 'absent')) return 'weekend';
    return st || 'present';
  }
  function isActivelyWorking(r) {
    return !!(r && r.checkInTime && !r.checkOutTime && r.date === todayStr());
  }
  function effStatus(r) {
    var st = String((r && r.status) || '').toLowerCase();
    if (isActivelyWorking(r)) {
      return st === 'late' || Number(r.lateMinutes) > 0 ? 'late' : 'working';
    }
    return recordStatus(r);
  }
  function isPresentOrLate(r, live) {
    var st = live ? effStatus(r) : recordStatus(r);
    return st === 'working' || st === 'present' || st === 'late';
  }
  function statusLabel(r, live) {
    var k = live ? effStatus(r) : recordStatus(r);
    if (k === 'leave') return 'Leave';
    return STATUS_LABEL[k] || (r && r.status) || '--';
  }
  function statusSelectHtml(cur) {
    return '<select class="hram-status"><option value="all">All statuses</option>' +
      STATUS_OPTS.map(function (o) { return '<option value="' + o[0] + '"' + (cur === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select>';
  }
  function daysAgoStr(n) { var d = new Date(); d.setDate(d.getDate() - n); return ymd(d); }
  function monthStartStr() { var d = new Date(); d.setDate(1); return ymd(d); }
  function hm(mins) { mins = Math.round(mins || 0); return Math.floor(mins / 60) + 'h ' + (mins % 60) + 'm'; }

  /* Check Out / Working / Break / OT cells. While a missed clock-out request
     is waiting for approval, show the requested clock-out and the hours it
     gives (marked "pending") instead of an empty check-out and 0h 0m. */
  function pendingCells(r) {
    var fmtTime = function (x) { return x || '--'; };
    var pc = r && r.pendingCorrection;
    if (!pc || r.checkOutTime) {
      var auto = r.autoCheckedOut
        ? ' <span class="hram-pending hram-auto" title="' + esc(r.note || 'Checked out automatically after leaving the office') + '">auto</span>' : '';
      return '<td' + (r.autoCheckedOut ? ' title="' + esc(r.note || '') + '"' : '') + '>' + esc(fmtTime(r.checkOutTime)) + auto + '</td>' +
        '<td>' + hm(r.workedMinutes) + '</td><td>' + hm(r.breakMinutes) + '</td>' +
        '<td>' + (r.overtimeMinutes || 0) + 'm</td>';
    }
    var tip = 'Missed clock-out request waiting for approval: ' + hm(pc.workedMinutes) + ' worked (' + hm(pc.grossMinutes) + ' gross)';
    var pill = ' <span class="hram-pending" title="' + esc(tip) + '">pending</span>';
    var nextDay = pc.requestedCheckOut && pc.requestedCheckOut.slice(0, 10) !== r.date;
    return '<td title="' + esc(tip) + '">' + esc(fmtTime(pc.requestedCheckOutTime)) + (nextDay ? ' <small>(+1)</small>' : '') + pill + '</td>' +
      '<td title="' + esc(tip) + '">' + hm(pc.workedMinutes) + '</td><td>' + hm(r.breakMinutes) + '</td>' +
      '<td>' + (pc.overtimeMinutes || 0) + 'm</td>';
  }
  (function () {
    if (document.getElementById('hram-pending-style')) return;
    var st = document.createElement('style');
    st.id = 'hram-pending-style';
    st.textContent = '.hram-pending{display:inline-block;margin-left:4px;padding:1px 6px;border-radius:99px;font-size:10px;font-weight:700;' +
      'background:rgba(245,158,11,.16);color:#b45309;vertical-align:middle;}' +
      '.hram-auto{background:rgba(239,68,68,.14);color:#b91c1c;cursor:help}';
    (document.head || document.documentElement).appendChild(st);
  })();
  function dayShort(dateStr) {
    if (!dateStr) return '--';
    var d = new Date(dateStr + 'T00:00:00');
    return isNaN(d) ? '--' : d.toLocaleDateString(undefined, { weekday: 'short' });
  }
  function initials(name) {
    return (name || '?').split(' ').filter(Boolean).slice(0, 2).map(function (p) { return p[0]; }).join('').toUpperCase();
  }
  /* Weekdays elapsed this month up to today — same definition the bundle's
     own hrWeekdays() uses for the Monthly Summary "Absent"/"Rate" math. */
  /* Working day per Settings > General (work week); Mon–Fri until it loads. */
  function isWorkDay(d) {
    if (window.HRMSCompany) return window.HRMSCompany.isWorkDay(d);
    var w = d.getDay(); return w !== 0 && w !== 6;
  }
  function weekdaysSoFar() {
    var d = new Date(), y = d.getFullYear(), m = d.getMonth(), t = d.getDate(), c = 0;
    for (var i = 1; i <= t; i++) {
      if (isWorkDay(new Date(y, m, i))) c++;
    }
    return c;
  }
  /* Weekday count within an inclusive [from, to] date range — the same
     "expected working days" denominator, generalized for the Day/Week/Month
     summary toggle. Clamped to at least 1 so a weekend-only range never
     divides by zero. */
  function weekdaysInRange(fromStr, toStr) {
    var from = new Date(fromStr + 'T00:00:00'), to = new Date(toStr + 'T00:00:00'), c = 0;
    for (var d = new Date(from); d <= to; d.setDate(d.getDate() + 1)) {
      if (isWorkDay(d)) c++;
    }
    return Math.max(1, c);
  }
  /* Date range for the Day / Week / Month summary toggle. Week starts
     Monday (standard work-week convention) and runs through today. */
  function periodRange(period) {
    var today = new Date();
    if (period === 'day') { var d = todayStr(); return { from: d, to: d }; }
    if (period === 'week') {
      var dow = today.getDay(); // 0=Sun..6=Sat
      var back = dow === 0 ? 6 : dow - 1;
      var monday = new Date(today); monday.setDate(today.getDate() - back);
      return { from: ymd(monday), to: todayStr() };
    }
    return { from: monthStartStr(), to: todayStr() };
  }
  var PERIOD_LABEL = { day: 'Day Summary', week: 'Week Summary', month: 'Monthly Summary' };
  /* Human-readable date / date-range labels for the Monthly Summary "Period"
     column and its per-employee detail modal. */
  function fmtDatePretty(dateStr) {
    if (!dateStr) return '--';
    var d = new Date(dateStr + 'T00:00:00');
    return isNaN(d) ? dateStr : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  }
  function periodLabel(fromStr, toStr) {
    if (!fromStr || !toStr) return '--';
    return fromStr === toStr ? fmtDatePretty(fromStr) : fmtDatePretty(fromStr) + ' – ' + fmtDatePretty(toStr);
  }
  /* Re-attach a live-typing input's listener so re-rendering the container
     via innerHTML (which detaches the old input) doesn't drop focus/caret —
     the bug fixed in the Attendance History search, reused everywhere else
     a search box rebuilds its own container. */
  function wireSearchInput(container, selector, onChange) {
    var input = container.querySelector(selector);
    if (!input) return;
    input.addEventListener('input', function () {
      var pos = input.selectionStart;
      onChange(input.value);
      var fresh = container.querySelector(selector);
      if (fresh) { fresh.focus(); fresh.setSelectionRange(pos, pos); }
    });
  }

  /* Same idiom as the presence-chart / admin sidecars: find a card by its
     heading text (no stable class/id in the bundle to hook into). */
  var ccCache = {};
  function cardContaining(re) {
    var hit = ccCache[re.source];
    if (hit && hit.isConnected && re.test((hit.textContent || '').slice(0, 60))) return hit;
    var els = document.querySelectorAll('.card, [class*="card"]');
    for (var i = 0; i < els.length; i++) {
      if (re.test((els[i].textContent || '').slice(0, 60))) return (ccCache[re.source] = els[i]);
    }
    return null;
  }

  /* ── Requires Attention ───────────────────────────────────────────────── */
  /* A pager for the Attendance History tables. They used to stop at the
     first 200 rows; now every row is reachable, 10 to a page, with as many
     pages as the range needs. The page goes back to 1 whenever the number of
     matching rows changes (new range, search or status filter). */
  var HIST_PAGE = 10;
  var PAGE_SIZES = [10, 25, 50];
  var histSize = HIST_PAGE;   // chosen with the "N / page" select; shared by every history table
  function sizeSelect(attr, cur, sizes) {
    return '<label class="hrms-dir-page-size"><select ' + attr + ' aria-label="Rows per page">' +
      sizes.map(function (n) { return '<option value="' + n + '"' + (n === cur ? ' selected' : '') + '>' + n + ' / page</option>'; }).join('') +
      '</select></label>';
  }
  function makePager() {
    var p = { page: 0, len: -1 };
    p.size = function () { return histSize; };
    p.start = function (list) {
      var size = histSize;
      if (list.length !== p.len) { p.len = list.length; p.page = 0; }
      var pages = Math.max(1, Math.ceil(list.length / size));
      if (p.page > pages - 1) p.page = pages - 1;
      if (p.page < 0) p.page = 0;
      return p.page * size;
    };
    p.html = function (list) {
      var size = histSize;
      if (list.length <= Math.min(size, PAGE_SIZES[0])) return '';
      var s = p.start(list), pages = Math.ceil(list.length / size);
      return '<div class="hrms-dir-pagination hrms-pg-split">' +
        '<div class="hrms-pg-count">Showing ' + (s + 1) + '–' + Math.min(s + size, list.length) + ' of ' + list.length + '</div>' +
        '<div class="hrms-dir-pagination-controls">' + sizeSelect('data-h-size', size, PAGE_SIZES) +
          '<button type="button" class="hrms-dir-page-btn" data-h-page="prev" aria-label="Previous page"' + (p.page <= 0 ? ' disabled' : '') + '>Prev</button>' +
          '<span class="hrms-dir-page-current" aria-current="page">' + (p.page + 1) + '</span>' +
          '<button type="button" class="hrms-dir-page-btn" data-h-page="next" aria-label="Next page"' + (p.page >= pages - 1 ? ' disabled' : '') + '>Next</button>' +
        '</div></div>';
    };
    p.wire = function (el, render) {
      Array.prototype.forEach.call(el.querySelectorAll('[data-h-page]'), function (b) {
        b.addEventListener('click', function () {
          if (b.disabled) return;
          p.page += b.getAttribute('data-h-page') === 'next' ? 1 : -1;
          render();
        });
      });
      Array.prototype.forEach.call(el.querySelectorAll('[data-h-size]'), function (sel) {
        sel.addEventListener('change', function () {
          var n = parseInt(sel.value, 10);
          if (PAGE_SIZES.indexOf(n) === -1) return;
          histSize = n; p.page = 0; p.len = -1;
          render();
        });
      });
    };
    return p;
  }

  function RequiresAttention() {
    var el = document.createElement('div');
    el.className = 'card hram-card hram-no-lift';
    var tab = 'approvals';
    var data = { approvals: [], late: [], missing: [], highOt: [] };
    var loaded = false;

    function pill(key, label) {
      return '<button type="button" class="hram-pill' + (tab === key ? ' active' : '') + '" data-tab="' + key + '">' +
        esc(label) + ' <span class="hram-pill-count">' + (data[key] ? data[key].length : 0) + '</span></button>';
    }

    function rowHtml(item) {
      var actions = '';
      if (item._kind === 'approvals') {
        actions = '<div class="hram-row-actions">' +
          '<button type="button" class="hram-icon-btn approve" data-approve="' + item.id + '">✓</button>' +
          '<button type="button" class="hram-icon-btn reject" data-reject="' + item.id + '">✕</button>' +
          '</div>';
      } else if (item._kind === 'late') {
        actions = '<div class="hram-row-actions"><button type="button" class="hram-icon-btn approve" data-excuse="' + item.id + '">✓</button></div>';
      }
      return '<div class="hram-attn-row">' +
        '<div class="hram-avatar">' + esc(initials(item.employee)) + '</div>' +
        '<div class="hram-attn-info"><strong>' + esc(item.employee || item.email || 'Unknown') + '</strong><small>' + esc(item._sub) + '</small></div>' +
        actions +
        '</div>';
    }

    function render() {
      var list = data[tab] || [];
      el.innerHTML =
        '<div class="card-title">Requires Attention</div>' +
        '<div class="hram-pill-row">' +
          pill('late', 'Late') + pill('missing', 'Missing') + pill('highOt', 'High OT') + pill('approvals', 'Approvals') +
        '</div>' +
        (!loaded ? '<div class="hram-empty">Loading…</div>' :
          (list.length ? list.map(rowHtml).join('') : '<div class="hram-empty">Nothing needs attention right now.</div>'));

      el.querySelectorAll('[data-tab]').forEach(function (btn) {
        btn.addEventListener('click', function () { tab = btn.getAttribute('data-tab'); render(); });
      });
      el.querySelectorAll('[data-approve]').forEach(function (btn) {
        btn.addEventListener('click', function () { act('approve', btn.getAttribute('data-approve')); });
      });
      el.querySelectorAll('[data-reject]').forEach(function (btn) {
        btn.addEventListener('click', function () { act('reject', btn.getAttribute('data-reject')); });
      });
      el.querySelectorAll('[data-excuse]').forEach(function (btn) {
        btn.addEventListener('click', function () { excuse(btn.getAttribute('data-excuse')); });
      });
    }

    function act(kind, id) {
      api('/api/attendance/correction/' + kind + '/', {
        method: 'POST', body: JSON.stringify({ correctionId: Number(id), reviewerNote: kind === 'approve' ? 'Approved' : 'Rejected' })
      }).then(load).catch(function (e) { console.error('[hrms-attendance-ui]', e); });
    }
    function excuse(id) {
      api('/api/attendance/late-alerts/excuse/', {
        method: 'POST', body: JSON.stringify({ alertId: Number(id), excusedBy: actorEmail() })
      }).then(load).catch(function (e) { console.error('[hrms-attendance-ui]', e); });
    }

    function load() {
      var today = todayStr();
      Promise.all([
        api('/api/attendance/correction/pending/').catch(function () { return []; }),
        api('/api/attendance/late-alerts/?date=' + today).catch(function () { return []; }),
        api('/api/attendance?date=' + today).catch(function () { return []; })
      ]).then(function (res) {
        var corrections = res[0] || [], alerts = res[1] || [], rows = res[2] || [];
        data.approvals = corrections.map(function (c) {
          c._kind = 'approvals';
          c._sub = (c.attendanceDate || '') + ' · ' + (c.reason || 'Correction request');
          return c;
        });
        data.late = alerts.filter(function (a) { return !a.isExcused; }).map(function (a) {
          a._kind = 'late'; a._sub = (a.lateMinutes || 0) + 'm late today';
          return a;
        });
        data.missing = rows.filter(function (r) { return r.checkIn && !r.checkOut; }).map(function (r) {
          r._kind = 'missing'; r._sub = 'Checked in, no checkout yet';
          return r;
        });
        data.highOt = rows.filter(function (r) { return (r.overtimeMinutes || 0) > 120; }).map(function (r) {
          r._kind = 'highOt'; r._sub = (r.overtimeMinutes || 0) + 'm overtime today';
          return r;
        });
        loaded = true;
        render();
      }).catch(function (e) { console.error('[hrms-attendance-ui]', e); loaded = true; render(); });
    }

    render();
    load();
    return el;
  }

  /* ── Attendance History ───────────────────────────────────────────────── */
  function AttendanceHistory() {
    var el = document.createElement('div');
    el.className = 'card hram-card hram-history hram-no-lift';
    var range = '30';
    var statusFilter = 'all';
    var customFrom = daysAgoStr(30), customTo = todayStr(), rangeErr = '';
    var hp = makePager();
    function rangeFrom() { return range === 'custom' ? customFrom : daysAgoStr(Number(range)); }
    function rangeTo() { return range === 'custom' ? customTo : todayStr(); }
    var search = '';
    var rows = [];
    var loaded = false;

    function fmtTime(t) { return t || '--'; }

    function filtered() {
      return rows.filter(function (r) {
        if (statusFilter === 'working' && !isPresentOrLate(r, false)) return false;
        if (statusFilter !== 'all' && statusFilter !== 'working' && recordStatus(r) !== statusFilter) return false;
        if (search) {
          var q = search.toLowerCase();
          // Search matches employee, email, status, location and date — not
          // just the two fields the placeholder used to advertise.
          var haystack = [r.employee, r.email, r.status, statusLabel(r), r.isWfh ? 'wfh remote' : 'office', r.date]
            .filter(Boolean).join(' ').toLowerCase();
          if (haystack.indexOf(q) === -1) return false;
        }
        return true;
      });
    }

    function exportCsv() {
      var list = filtered();
      var headers = ['Employee', 'Date', 'Day', 'Check In', 'Check Out', 'Working', 'Break', 'OT', 'Status', 'Mode'];
      var lines = [headers].concat(list.map(function (r) {
        return [r.employee, r.date, dayShort(r.date), fmtTime(r.checkInTime), fmtTime(r.checkOutTime),
          hm(r.workedMinutes), hm(r.breakMinutes), (r.overtimeMinutes || 0) + 'm', statusLabel(r), r.noCheckIn ? '--' : (r.isWfh ? 'WFH' : 'Office')];
      }));
      var csv = lines.map(function (row) {
        return row.map(function (v) { return '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"'; }).join(',');
      }).join('\n');
      var blob = new Blob([csv], { type: 'text/csv' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url; a.download = 'attendance-history.csv'; a.click();
      URL.revokeObjectURL(url);
    }

    function render() {
      var list = filtered();
      el.innerHTML =
        '<div class="hram-history-head">' +
          '<div class="card-title" style="margin:0">Attendance History</div>' +
          '<div class="hram-history-controls">' +
            '<select class="hram-range">' +
              '<option value="7"' + (range === '7' ? ' selected' : '') + '>Last 7 days</option>' +
              '<option value="30"' + (range === '30' ? ' selected' : '') + '>Last 30 days</option>' +
              '<option value="90"' + (range === '90' ? ' selected' : '') + '>Last 90 days</option>' +
            '<option value="custom"' + (range === 'custom' ? ' selected' : '') + '>Custom range</option>' +
            '</select>' +
            (range !== 'custom' ? '' :
              '<span class="hram-custom">' +
                '<input type="date" class="hram-from" value="' + esc(customFrom) + '" max="' + todayStr() + '" aria-label="From date">' +
                '<span class="hram-range-sep">to</span>' +
                '<input type="date" class="hram-to" value="' + esc(customTo) + '" max="' + todayStr() + '" aria-label="To date">' +
                '<button type="button" class="hram-btn hram-apply">Apply</button>' +
                (rangeErr ? '<span class="hram-range-err">' + esc(rangeErr) + '</span>' : '') +
              '</span>') +
            statusSelectHtml(statusFilter) +
            '<input type="text" class="hram-search" placeholder="Search by name, status, or mode" value="' + esc(search) + '" autocomplete="off" autocapitalize="off" spellcheck="false" name="hram-history-q" data-lpignore="true" data-1p-ignore>' +
            '<button type="button" class="hram-btn hram-export">Export CSV</button>' +
          '</div>' +
        '</div>' +
        (!loaded ? '<div class="hram-empty">Loading…</div>' :
          (!list.length ? '<div class="hram-empty">No attendance records for this range.</div>' :
            '<div class="hram-table-wrap"><table class="hram-table hram-tc hram-tc-emp"><thead><tr>' +
              '<th>Employee</th><th>Date</th><th>Day</th><th>Check In</th><th>Check Out</th><th>Working</th>' +
              '<th>Break</th><th>OT</th><th class="hram-th-status">Status</th><th>Mode</th>' +
            '</tr></thead><tbody>' +
            list.slice(hp.start(list), hp.start(list) + HIST_PAGE).map(function (r) {
              return '<tr>' +
                '<td class="hram-emp-cell"><div class="hram-emp-row">' +
                  '<span class="hram-avatar hram-avatar-sm">' + esc(initials(r.employee || r.email)) + '</span>' +
                  '<div class="hram-ta-identity">' +
                    '<strong>' + esc(r.employee || r.email || '') + '</strong>' +
                    '<span class="hram-ta-email">' + esc(r.email || '--') + '</span>' +
                  '</div>' +
                '</div></td>' +
                '<td>' + esc(r.date) + '</td><td>' + dayShort(r.date) + '</td>' +
                '<td>' + esc(fmtTime(r.checkInTime)) + '</td>' + pendingCells(r) +
                '<td class="hram-status-cell"><span class="hram-status-badge ' + esc(recordStatus(r)) + '">' + esc(statusLabel(r)) + '</span>' +
                  (r.leaveStatus === 'Pending' ? '<br><span class="hram-muted">Leave pending</span>' : '') + '</td>' +
                '<td>' + (r.noCheckIn ? '--' : (r.isWfh ? 'WFH' : 'Office')) + '</td><td>' + esc(r.detail || '') + '</td>' +
                '</tr>';
            }).join('') +
            '</tbody></table></div>' +
            hp.html(list)));

      hp.wire(el, render);
      var rangeSel = el.querySelector('.hram-range');
      if (rangeSel) rangeSel.addEventListener('change', function () { range = rangeSel.value; rangeErr = ''; load(); });
      var fromIn = el.querySelector('.hram-from'), toIn = el.querySelector('.hram-to'), applyBtn = el.querySelector('.hram-apply');
      if (fromIn) fromIn.addEventListener('change', function () { customFrom = fromIn.value; });
      if (toIn) toIn.addEventListener('change', function () { customTo = toIn.value; });
      if (applyBtn) applyBtn.addEventListener('click', function () {
        if (!customFrom || !customTo) { rangeErr = 'Pick both dates.'; render(); return; }
        if (customFrom > customTo) { rangeErr = 'From date must be on or before To date.'; render(); return; }
        if (customTo > todayStr()) { rangeErr = 'To date cannot be in the future.'; render(); return; }
        rangeErr = ''; load();
      });
      var statusSel = el.querySelector('.hram-status');
      if (statusSel) statusSel.addEventListener('change', function () { statusFilter = statusSel.value; render(); });
      var searchInput = el.querySelector('.hram-search');
      if (searchInput) {
        searchInput.addEventListener('input', function () {
          search = searchInput.value;
          var pos = searchInput.selectionStart;
          render();
          // render() just rebuilt the whole card via innerHTML, so the input
          // above is already detached — re-query the fresh one to restore
          // focus and caret position, or every keystroke drops focus.
          var fresh = el.querySelector('.hram-search');
          if (fresh) { fresh.focus(); fresh.setSelectionRange(pos, pos); }
        });
      }
      var exportBtn = el.querySelector('.hram-export');
      if (exportBtn) exportBtn.addEventListener('click', exportCsv);
    }

    function load() {
      loaded = false; render();
      api('/api/attendance?from=' + rangeFrom() + '&to=' + rangeTo())
        .then(function (data) {
          rows = (Array.isArray(data) ? data : []).sort(function (a, b) { return (b.date || '').localeCompare(a.date || ''); });
          loaded = true; render();
        })
        .catch(function (e) { console.error('[hrms-attendance-ui]', e); rows = []; loaded = true; render(); });
    }

    /* Someone who has checked in but not out has no stored hours yet — the
       server works them out live (row.live). Keep those figures moving while
       the table is on screen: re-ask quietly (no "Loading…" flash) and redraw
       only when a number changed and the user is not typing in the card. */
    var liveTimer = null, wasShown = false;
    function refreshLive() {
      // The page was left (card removed from the DOM): stop for good.
      if (!el.isConnected) { if (wasShown) clearInterval(liveTimer); return; }
      wasShown = true;
      if (document.hidden || !loaded) return;
      if (!rows.some(function (r) { return r.live; })) return;
      if (el.contains(document.activeElement) && /^(INPUT|SELECT)$/.test(document.activeElement.tagName)) return;
      api('/api/attendance?from=' + rangeFrom() + '&to=' + rangeTo())
        .then(function (data) {
          if (!Array.isArray(data)) return;
          var next = data.sort(function (a, b) { return (b.date || '').localeCompare(a.date || ''); });
          var sig = function (list) {
            return list.map(function (r) {
              return [r.id, r.checkOutTime, r.workedMinutes, r.breakMinutes, r.overtimeMinutes, r.live ? 1 : 0].join(':');
            }).join('|');
          };
          if (sig(next) !== sig(rows)) { rows = next; render(); }
        })
        .catch(function () { /* next tick tries again */ });
    }
    liveTimer = setInterval(refreshLive, 30000);
    window.addEventListener('hrmsAttendanceSynced', function () { setTimeout(refreshLive, 300); });
    document.addEventListener('visibilitychange', function () { if (!document.hidden) refreshLive(); });

    load();
    return el;
  }

  /* ── Attendance % & Rates + Leave Analytics ──────────────────────────── */
  function RatesAndLeave() {
    var wrap = document.createElement('div');
    wrap.className = 'grid-2 hram-grid';
    var ratesCard = document.createElement('div');
    ratesCard.className = 'card hram-card hram-no-lift';
    var leaveCard = document.createElement('div');
    leaveCard.className = 'card hram-card hram-no-lift';
    wrap.appendChild(ratesCard);
    wrap.appendChild(leaveCard);

    ratesCard.innerHTML = '<div class="card-title">Attendance % &amp; Rates</div><div class="hram-empty">Loading…</div>';
    leaveCard.innerHTML = '<div class="card-title">Leave Analytics</div><div class="hram-empty">Loading…</div>';

    function renderRates(monthRows) {
      var pres = monthRows.filter(function (r) { return r.checkIn; });
      var todayRows = monthRows.filter(function (r) { return r.date === todayStr(); });
      var todayPres = todayRows.filter(function (r) { return r.checkIn; });
      var todayRate = todayRows.length ? Math.round(todayPres.length / todayRows.length * 100) : 0;
      var monthRate = monthRows.length ? Math.round(pres.length / monthRows.length * 100) : 0;
      var avgHours = pres.length ? (pres.reduce(function (s, r) { return s + (r.workedMinutes || 0); }, 0) / pres.length / 60) : 0;
      var ot = monthRows.reduce(function (s, r) { return s + (r.overtimeMinutes || 0); }, 0);
      var avgBreak = pres.length ? (pres.reduce(function (s, r) { return s + (r.breakMinutes || 0); }, 0) / pres.length) : 0;
      var lateCount = monthRows.filter(function (r) { return (r.status || '').toLowerCase() === 'late'; }).length;
      var lateRate = monthRows.length ? Math.round(lateCount / monthRows.length * 100) : 0;

      ratesCard.innerHTML =
        '<div class="card-title">Attendance % &amp; Rates</div>' +
        '<div class="hram-ring-row">' +
          '<div class="hram-ring"><div class="hram-ring-value">' + todayRate + '%</div><div class="hram-ring-label">Today</div></div>' +
          '<div class="hram-ring"><div class="hram-ring-value">' + monthRate + '%</div><div class="hram-ring-label">This month</div></div>' +
          '<div class="hram-ring muted"><div class="hram-ring-value">--</div><div class="hram-ring-label">This quarter</div></div>' +
        '</div>' +
        '<div class="hram-caption">Quarterly view needs a wider backend date range.</div>' +
        '<div class="hram-rate-tiles">' +
          '<div class="hram-rate-tile"><div class="hram-rate-label">Avg Hours/Day</div><div class="hram-rate-value">' + avgHours.toFixed(1) + 'h</div></div>' +
          '<div class="hram-rate-tile"><div class="hram-rate-label">Overtime (Month)</div><div class="hram-rate-value warn">' + Math.round(ot) + 'm</div></div>' +
          '<div class="hram-rate-tile"><div class="hram-rate-label">Avg Break</div><div class="hram-rate-value">' + hm(avgBreak) + '</div></div>' +
          '<div class="hram-rate-tile"><div class="hram-rate-label">Late Rate</div><div class="hram-rate-value good">' + lateRate + '%</div></div>' +
        '</div>';
    }

    function renderLeave(leaves) {
      var now = new Date();
      var thisMonthKey = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0');
      var d3 = new Date(); d3.setMonth(d3.getMonth() - 3);
      var thisMonth = 0, last3 = 0, totalDays = 0;
      var monthCounts = {};
      leaves.forEach(function (l) {
        var key = (l.fromDate || '').slice(0, 7);
        totalDays += l.days || 0;
        if (key === thisMonthKey) thisMonth += l.days || 0;
        if (l.fromDate && new Date(l.fromDate) >= d3) last3 += l.days || 0;
        if (key) monthCounts[key] = (monthCounts[key] || 0) + (l.days || 0);
      });
      var months = Object.keys(monthCounts).sort().slice(-6);
      var maxDays = Math.max.apply(null, months.map(function (k) { return monthCounts[k]; }).concat([1]));

      leaveCard.innerHTML =
        '<div class="card-title">Leave Analytics</div>' +
        '<div class="hram-leave-stats">' +
          '<div><div class="hram-rate-value">' + thisMonth + '</div><div class="hram-rate-label">This month</div></div>' +
          '<div><div class="hram-rate-value">' + last3 + '</div><div class="hram-rate-label">Last 3 mo</div></div>' +
          '<div><div class="hram-rate-value">' + totalDays + '</div><div class="hram-rate-label">Total days</div></div>' +
        '</div>' +
        (!leaves.length ? '<div class="hram-empty">No approved leave yet.</div>' :
          '<div class="hram-leave-list">' + leaves.slice(0, 4).map(function (l) {
            return '<div class="hram-leave-row"><span>' + esc(l.employee || l.email) + '</span><span class="hram-muted">' +
              esc(l.fromDate) + ' → ' + esc(l.toDate) + ' · ' + esc(l.days) + 'd</span></div>';
          }).join('') + '</div>') +
        '<div class="hram-caption">Approved leave · last ' + (months.length || 0) + ' months</div>' +
        '<div class="hram-trend-row">' + months.map(function (k) {
          var h = Math.max(4, Math.round(monthCounts[k] / maxDays * 28));
          return '<div class="hram-trend-bar" style="height:' + h + 'px" title="' + k + ': ' + monthCounts[k] + 'd"></div>';
        }).join('') + '</div>';
    }

    Promise.all([
      api('/api/attendance?from=' + monthStartStr() + '&to=' + todayStr()).catch(function () { return []; }),
      api('/api/leave?status=Approved').catch(function () { return []; })
    ]).then(function (res) {
      renderRates(Array.isArray(res[0]) ? res[0] : []);
      renderLeave(Array.isArray(res[1]) ? res[1] : []);
    }).catch(function (e) {
      console.error('[hrms-attendance-ui]', e);
      ratesCard.innerHTML = '<div class="card-title">Attendance % &amp; Rates</div><div class="hram-empty">Could not load rates.</div>';
      leaveCard.innerHTML = '<div class="card-title">Leave Analytics</div><div class="hram-empty">Could not load leave data.</div>';
    });

    return wrap;
  }

  /* ── Today's Attendance (replaces "Top Attendance (This Month)") ────────
     Controls (search + status filter) are built ONCE and never rebuilt —
     only the list below them re-renders on every filter change. That's what
     lets them live inside the card's title row, right-aligned next to the
     heading, without ever losing focus mid-keystroke. */
  function TodaysAttendanceWidget() {
    var controls = document.createElement('div');
    controls.className = 'hram-ta-controls';
    var body = document.createElement('div');
    var search = '', statusFilter = 'all', rows = [], loaded = false, page = 0, userSize = 0;
    var team = [];   // /api/attendance/team snapshot: the same source as the KPI cards above
    body.className = 'hram-ta-body';

    /* 'p:*' filters (set by the KPI cards) follow the cards' own classification of
       the live team snapshot; everyone matching is listed, with their attendance
       row when they have one today. */
    function presenceRows() {
      var want = statusFilter.slice(2), byEmail = {};
      rows.forEach(function (r) { byEmail[String(r.email || '').toLowerCase()] = r; });
      return team.filter(function (t) {
        var c = presCat(t.status);
        return want === 'present' ? t.status !== 'Absent' : c === want;
      }).map(function (t) {
        return byEmail[String(t.email || '').toLowerCase()] || {
          employee: t.name, email: t.email, date: todayStr(),
          status: presCat(t.status) === 'absent' ? 'absent' : (t.status === 'On Leave' ? 'leave' : 'present')
        };
      });
    }

    function filtered() {
      var live = statusFilter.indexOf('p:') === 0;
      return (live ? presenceRows() : rows).filter(function (r) {
        if (!live && statusFilter === 'working' && !isPresentOrLate(r, true)) return false;
        if (!live && statusFilter !== 'all' && statusFilter !== 'working' && effStatus(r) !== statusFilter) return false;
        if (search) {
          var q = search.toLowerCase();
          var hay = [r.employee, r.email, r.status, statusLabel(r, true)].filter(Boolean).join(' ').toLowerCase();
          if (hay.indexOf(q) === -1) return false;
        }
        return true;
      });
    }

    function renderBody() {
      var list = filtered();
      var TA_SIZES = [5, 10, 25, 50], auto = TA_SIZES[0];
      var size = userSize || auto;
      var pages = Math.max(1, Math.ceil(list.length / size));
      if (page > pages - 1) page = pages - 1;
      if (page < 0) page = 0;
      var start = page * size, shown = list.slice(start, start + size);
      var sizeOpts = TA_SIZES;
      var pager = !list.length ? '<div class="hram-ta-pager-slot"></div>' :
        '<div class="hrms-dir-pagination hrms-pg-split">' +
          '<div class="hrms-pg-count">Showing ' + (start + 1) + '–' + (start + shown.length) + ' of ' + list.length + '</div>' +
          '<div class="hrms-dir-pagination-controls">' + sizeSelect('data-ta-size', size, sizeOpts) +
            '<button type="button" class="hrms-dir-page-btn" data-ta-page="prev" aria-label="Previous page"' + (page <= 0 ? ' disabled' : '') + '>Prev</button>' +
            '<span class="hrms-dir-page-current" aria-current="page">' + (page + 1) + '</span>' +
            '<button type="button" class="hrms-dir-page-btn" data-ta-page="next" aria-label="Next page"' + (page >= pages - 1 ? ' disabled' : '') + '>Next</button>' +
          '</div>' +
        '</div>';
      body.innerHTML = !loaded ? '<div class="hram-ta-list"><div class="hram-empty">Loading…</div></div><div class="hram-ta-pager-slot"></div>' :
        (!list.length ? '<div class="hram-ta-list"><div class="hram-empty">No attendance records for today.</div></div>' + pager :
          '<div class="hram-ta-list">' + shown.map(function (r, j) {
            var i = start + j;
            return '<div class="hram-ta-row">' +
              '<span class="hram-muted hram-ta-num">' + (i + 1) + '</span>' +
              '<span class="hram-avatar">' + esc(initials(r.employee || r.email)) + '</span>' +
              '<div class="hram-ta-identity">' +
                '<strong>' + esc(r.employee || r.email || '') + '</strong>' +
                '<span class="hram-ta-email">' + esc(r.email || '--') + '</span>' +
              '</div>' +
              '<div class="hram-ta-meta">' +
                '<span class="hram-status-badge ' + esc(effStatus(r)) + '">' + esc(statusLabel(r, true)) + '</span>' +
                (r.leaveStatus === 'Pending' ? '<span class="hram-muted">Leave pending</span>' : '') +
                '<span class="hram-muted">' + esc(r.checkInTime || '--') + ' → ' + esc(r.checkOutTime || '--') + '</span>' +
              '</div>' +
              '</div>';
          }).join('') + '</div>' + pager);
    }

    body.addEventListener('change', function (e) {
      var sel = e.target && e.target.closest ? e.target.closest('[data-ta-size]') : null;
      if (!sel) return;
      userSize = parseInt(sel.value, 10) || 0; page = 0;
      renderBody();
    });
    body.addEventListener('click', function (e) {
      var b = e.target && e.target.closest ? e.target.closest('[data-ta-page]') : null;
      if (!b || b.disabled) return;
      page += b.getAttribute('data-ta-page') === 'next' ? 1 : -1;
      renderBody();
    });
    controls.innerHTML =
      '<input type="text" class="hram-ta-search" placeholder="Search employee" autocomplete="off" autocapitalize="off" spellcheck="false" name="hram-today-q" data-lpignore="true" data-1p-ignore>' +
      '<select class="hram-ta-status">' +
        '<option value="all">All statuses</option>' +
        '<option value="present">Present</option>' +
        '<option value="working">Working</option>' +
        '<option value="late">Late</option>' +
        '<option value="pending">Not checked in</option>' +
        '<option value="leave">Leave</option>' +
        '<option value="absent">Absent</option>' +
        '<optgroup label="Live presence">' +
          '<option value="p:present">Present today</option>' +
          '<option value="p:absent">Absent today</option>' +
          '<option value="p:office">In Office</option>' +
          '<option value="p:remote">Remote</option>' +
          '<option value="p:break">On Break</option>' +
        '</optgroup>' +
      '</select>';
    controls.querySelector('.hram-ta-search').addEventListener('input', function (e) { search = e.target.value; page = 0; renderBody(); });
    controls.querySelector('.hram-ta-status').addEventListener('change', function (e) { statusFilter = e.target.value; page = 0; renderBody(); });

    function loadTeam() {
      var p = window.__hrmsTeamRows ? window.__hrmsTeamRows('soft') : api('/api/attendance/team');
      return Promise.resolve(p).then(function (t) { if (Array.isArray(t)) team = t; }).catch(function () {});
    }
    function load() {
      Promise.all([api('/api/attendance?date=' + todayStr()), loadTeam()]).then(function (res) {
        rows = Array.isArray(res[0]) ? res[0] : [];
        loaded = true; renderBody();
      }).catch(function (e) { console.error('[hrms-attendance-ui]', e); rows = []; loaded = true; renderBody(); });
    }
    function setStatus(v) {
      var sel = controls.querySelector('.hram-ta-status');
      statusFilter = v; page = 0;
      if (sel) sel.value = v;
      renderBody();
      if (v.indexOf('p:') === 0) loadTeam().then(renderBody);   // fresh counts, matching the card just clicked
    }

    renderBody(); load();
    return { controls: controls, body: body, setStatus: setStatus };
  }

  function enhanceTodaysAttendance() {
    var card = cardContaining(/Top Attendance|Today.s Attendance/i);
    if (!card) return;
    var title = card.querySelector('.card-title');
    if (!title) return;

    // Hide whatever React rendered under the title, every tick — a re-render
    // can bring its own "Top Attendance" list/empty-state back.
    Array.prototype.slice.call(card.children).forEach(function (child) {
      if (child !== title && child.id !== 'hram-today-attn') child.style.display = 'none';
    });

    if (card.querySelector('#hram-today-attn')) return; // already built

    // Build exactly one widget instance and place its two halves: controls
    // go inside the (now flex) title row, right-aligned next to the label;
    // the body goes in its own host below. Marked by our own class so later
    // ticks never rebuild the title and disturb the live controls inside it.
    title.classList.add('hram-title-row');
    title.textContent = '';
    var label = document.createElement('span');
    label.textContent = "Today's Attendance";
    title.appendChild(label);

    var widget = TodaysAttendanceWidget();
    title.appendChild(widget.controls);
    var host = document.createElement('div');
    host.id = 'hram-today-attn';
    host.__taSet = widget.setStatus;
    host.appendChild(widget.body);
    card.classList.add('hram-ta-card');
    card.appendChild(host);
  }

  /* ── KPI cards -> Today's Attendance (status) / Monthly Summary ─────────
     The cards are React's (hrAdminDash); we only add the click-through. */
  function presCat(s) {   // = the bundle's hrCat()
    if (!s || s === 'Absent') return 'absent';
    if (s === 'On Break' || s === 'In Break' || s === 'Away') return 'break';
    if (s === 'Remote') return 'remote';
    return 'office';
  }
  var CARD_GO = {
    'present today': 'p:present', 'absent today': 'p:absent', 'in office': 'p:office',
    'remote': 'p:remote', 'on break': 'p:break', 'total employees': 'all',
    'attendance rate': 'monthly', 'avg hours/day': 'monthly'
  };
  function cardGo(el) {
    var lab = el && el.querySelector('.stat-label');
    return lab ? CARD_GO[(lab.textContent || '').trim().toLowerCase()] : undefined;
  }
  function openFromCard(el) {
    var go = cardGo(el), target;
    if (!go) return;
    if (go === 'monthly') target = cardContaining(/Monthly Summary|Day Summary|Week Summary/i);
    else {
      enhanceTodaysAttendance();
      var host = document.getElementById('hram-today-attn');
      if (host && host.__taSet) host.__taSet(go);
      target = cardContaining(/Today.s Attendance/i);
    }
    if (!target) return;
    var HL = window.HRMSHighlight;   // the clicked card's accent colour on the box it opens
    if (HL) HL.apply(target, HL.accentOf(el));
    else try { target.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (_) { target.scrollIntoView(); }
  }
  function markStatCards() {
    document.querySelectorAll('.hrms-att-admin .stat-card').forEach(function (el) {
      if (el.dataset.hramGo || !cardGo(el)) return;
      el.dataset.hramGo = '1';
      el.style.cursor = 'pointer';
      el.setAttribute('role', 'link');
      el.setAttribute('tabindex', '0');
    });
  }
  document.addEventListener('click', function (e) {
    var el = e.target && e.target.closest ? e.target.closest('.hrms-att-admin .stat-card') : null;
    if (el) openFromCard(el);
  });
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    var el = e.target && e.target.closest ? e.target.closest('.hrms-att-admin .stat-card') : null;
    if (el && cardGo(el)) { e.preventDefault(); openFromCard(el); }
  });

  /* ── Monthly Summary: Day/Week/Month toggle + search + rate filter ──────
     Recomputes the same per-employee aggregate the bundle's own Monthly
     Summary table does (present/absent/late/overtime/rate), independently,
     over whichever range the toggle selects, so it can be filtered
     client-side without needing access to React's internal state.
     titleLeft (heading label + period toggle) sits left of the heading row;
     controls (search + rate filter) sit at the right — same split as
     Today's Attendance, so nothing here rebuilds on every keystroke. */
  function MonthlySummaryWidget() {
    var titleLeft = document.createElement('span');
    titleLeft.className = 'hram-title-left';
    var label = document.createElement('span');
    var periodBar = document.createElement('span');
    periodBar.className = 'hram-period-row';
    titleLeft.appendChild(label);
    titleLeft.appendChild(periodBar);

    var controls = document.createElement('div');
    controls.className = 'hram-ta-controls';
    var body = document.createElement('div');
    var search = '', rateFilter = 'all', period = 'month', rows = [], loaded = false;
    var mp = makePager();   // 10 employees a page, as many pages as needed
    var dateRange = null; // {from, to} for whichever period is currently loaded

    function filtered() {
      return rows.filter(function (a) {
        if (rateFilter === 'high' && a.rate < 90) return false;
        if (rateFilter === 'medium' && (a.rate < 75 || a.rate >= 90)) return false;
        if (rateFilter === 'low' && a.rate >= 75) return false;
        if (search && (a.name || '').toLowerCase().indexOf(search.toLowerCase()) === -1) return false;
        return true;
      });
    }

    function renderBody() {
      var list = filtered();
      var periodText = dateRange ? periodLabel(dateRange.from, dateRange.to) : '--';
      body.innerHTML = !loaded ? '<div class="hram-empty">Loading…</div>' :
        (!list.length ? '<div class="hram-empty">No attendance records for this period yet.</div>' :
          '<div class="hram-table-wrap"><table class="hram-table"><thead><tr>' +
            '<th>#</th><th>ID</th><th>Employee</th><th>Period</th>' +
          '</tr></thead><tbody>' +
          list.slice(mp.start(list), mp.start(list) + histSize).map(function (a, j) {
            var i = mp.start(list) + j;
            return '<tr class="hram-row-click" title="View ' + esc(PERIOD_LABEL[period].toLowerCase()) + ' for ' + esc(a.name || a.email || '') + '">' +
              '<td class="hram-muted">' + (i + 1) + '</td><td class="hram-strong">' + esc(a.email || '--') + '</td>' +
              '<td class="hram-strong">' + esc(a.name) + '</td><td>' + esc(periodText) + '</td></tr>';
          }).join('') + '</tbody></table></div>' +
          '<div class="hram-caption">Click an employee to view their summary for this period (present, absent, late, overtime, rate).</div>' +
          mp.html(list));

      var first = mp.start(list);
      Array.prototype.forEach.call(body.querySelectorAll('.hram-row-click'), function (tr, idx) {
        tr.addEventListener('click', function () {
          if (!dateRange) return;
          openMonthlySummaryDetail(list[first + idx], period, dateRange);
        });
      });
      mp.wire(body, renderBody);
    }

    function renderPeriodBar() {
      label.textContent = PERIOD_LABEL[period];
      periodBar.innerHTML = ['day', 'week', 'month'].map(function (p) {
        var text = p.charAt(0).toUpperCase() + p.slice(1);
        return '<button type="button" class="hram-period-btn' + (period === p ? ' active' : '') + '" data-period="' + p + '">' + text + '</button>';
      }).join('');
      Array.prototype.forEach.call(periodBar.querySelectorAll('[data-period]'), function (btn) {
        btn.addEventListener('click', function () {
          if (period === btn.getAttribute('data-period')) return;
          period = btn.getAttribute('data-period');
          renderPeriodBar();
          load();
        });
      });
    }

    controls.innerHTML =
      '<input type="text" class="hram-ms-search" placeholder="Search employee" autocomplete="off" autocapitalize="off" spellcheck="false" name="hram-ms-q" data-lpignore="true" data-1p-ignore>' +
      '<select class="hram-ms-rate">' +
        '<option value="all">All rates</option>' +
        '<option value="high">High (≥90%)</option>' +
        '<option value="medium">Medium (75–89%)</option>' +
        '<option value="low">Low (&lt;75%)</option>' +
      '</select>';
    controls.querySelector('.hram-ms-search').addEventListener('input', function (e) { search = e.target.value; renderBody(); });
    controls.querySelector('.hram-ms-rate').addEventListener('change', function (e) { rateFilter = e.target.value; renderBody(); });

    function load() {
      loaded = false; renderBody();
      var range = periodRange(period);
      dateRange = range;
      // "ID" is the company email — already on every attendance row — not
      // a separate employee-ID field (the schema's only employee_id column
      // belongs to HrVerification's candidate background checks, unrelated).
      api('/api/attendance?from=' + range.from + '&to=' + range.to).then(function (data) {
        var list = Array.isArray(data) ? data : [];
        var wd = weekdaysInRange(range.from, range.to);
        var agg = {};
        list.forEach(function (r) {
          var k = r.email; if (!k) return;
          var a = agg[k] || (agg[k] = {
            name: r.employee || k.split('@')[0], email: k, present: 0, late: 0, min: 0
          });
          if (r.checkIn) a.present++;
          if ((r.status || '').toLowerCase() === 'late') a.late++;
          a.min += (r.workedMinutes || 0);
        });
        rows = Object.keys(agg).map(function (k) {
          var a = agg[k];
          return {
            name: a.name, email: a.email, present: a.present, absent: Math.max(wd - a.present, 0), late: a.late,
            ot: Math.max(Math.round((a.min - a.present * 480) / 60), 0),
            rate: wd ? Math.round(a.present / wd * 100) : 0
          };
        }).sort(function (x, y) { return y.rate - x.rate; });
        loaded = true; renderBody();
      }).catch(function (e) { console.error('[hrms-attendance-ui]', e); rows = []; loaded = true; renderBody(); });
    }

    renderPeriodBar();
    renderBody(); load();
    return { titleLeft: titleLeft, controls: controls, body: body };
  }

  /* ── Monthly Summary: per-employee summary drill-down ────────────────────
     Opened by clicking a row in the Monthly/Week/Day Summary table. Shows
     that employee's already-computed aggregate for the exact period the
     row belongs to (present/absent/late/overtime/rate) as a stats card —
     deliberately NOT a day-by-day history dump, which is what the separate
     Attendance History card further down the page already covers. Self-
     contained overlay — closes on backdrop click, the Close button, or
     Escape. */
  function openMonthlySummaryDetail(row, period, range) {
    var existing = document.getElementById('hram-detail-overlay');
    if (existing && existing.parentNode) existing.parentNode.removeChild(existing);

    var cls = row.rate >= 90 ? 'present' : (row.rate >= 75 ? '' : 'late');
    var back = document.createElement('div');
    back.id = 'hram-detail-overlay';
    back.className = 'hram-back';
    back.innerHTML =
      '<div class="hram-modal hram-modal-narrow">' +
        '<div class="hram-modal-head">' +
          '<div><div class="hram-modal-title">' + esc(row.name || row.email || 'Employee') + '</div>' +
          '<div class="hram-modal-sub">' + esc(row.email || '') + ' · ' + esc(PERIOD_LABEL[period] || 'Summary') + ' · ' + esc(periodLabel(range.from, range.to)) + '</div></div>' +
          '<button type="button" class="hram-btn" id="hram-detail-close">Close</button>' +
        '</div>' +
        '<div class="hram-rate-tiles">' +
          '<div class="hram-rate-tile"><div class="hram-rate-label">Present</div><div class="hram-rate-value good">' + row.present + '</div></div>' +
          '<div class="hram-rate-tile"><div class="hram-rate-label">Absent</div><div class="hram-rate-value warn">' + row.absent + '</div></div>' +
          '<div class="hram-rate-tile"><div class="hram-rate-label">Late</div><div class="hram-rate-value">' + row.late + '</div></div>' +
          '<div class="hram-rate-tile"><div class="hram-rate-label">Overtime</div><div class="hram-rate-value">' + row.ot + 'h</div></div>' +
          '<div class="hram-rate-tile"><div class="hram-rate-label">Rate</div><div class="hram-rate-value"><span class="hram-status-badge ' + cls + '">' + row.rate + '%</span></div></div>' +
        '</div>' +
      '</div>';
    document.body.appendChild(back);

    function shut() {
      if (back.parentNode) back.parentNode.removeChild(back);
      document.removeEventListener('keydown', onKey);
    }
    function onKey(e) { if (e.key === 'Escape') shut(); }
    back.querySelector('#hram-detail-close').addEventListener('click', shut);
    back.addEventListener('click', function (e) { if (e.target === back) shut(); });
    document.addEventListener('keydown', onKey);
  }

  function enhanceMonthlySummary() {
    // The heading text itself now switches with the Day/Week/Month toggle,
    // so match on any of the three — otherwise switching away from "Month"
    // would make this card un-findable on the next tick.
    var card = cardContaining(/Monthly Summary|Day Summary|Week Summary/i);
    if (!card) return null;
    var title = card.querySelector('.card-title');
    if (!title) return card;

    Array.prototype.slice.call(card.children).forEach(function (child) {
      if (child !== title && child.id !== 'hram-monthly-summary') child.style.display = 'none';
    });

    if (!card.querySelector('#hram-monthly-summary')) {
      // Same atomic rebuild as Today's Attendance: clear and recreate the
      // title's label+toggle and controls together with the body, in one
      // pass, so there's never a chance of two search boxes (or two period
      // toggles) stacking up in the title.
      title.classList.add('hram-title-row');
      title.textContent = '';

      var widget = MonthlySummaryWidget();
      title.appendChild(widget.titleLeft); // label + Day/Week/Month toggle
      title.appendChild(widget.controls);  // search + rate filter, right-aligned
      var host = document.createElement('div');
      host.id = 'hram-monthly-summary';
      host.appendChild(widget.body);
      card.appendChild(host);
    }
    return card;
  }

  /* ── styles (injected once) ─────────────────────────────────────────── */
  function injectStyles() {
    if (document.getElementById('hrms-attn-mon-style')) return;
    var style = document.createElement('style');
    style.id = 'hrms-attn-mon-style';
    style.textContent =
      '.hram-card{margin-top:14px}' +
      '.hram-pill-row{display:flex;gap:8px;margin:10px 0 12px;flex-wrap:wrap}' +
      '.hram-pill{padding:6px 12px;border-radius:999px;border:1px solid var(--border2,#e5e7eb);background:var(--bg3,#f9fafb);font-size:12px;font-weight:600;color:var(--text2,#4b5563);cursor:pointer}' +
      /* Accent, not the text colour, as the active background: on the dark theme
         --text is near-white, which left white text on a white pill. */
      '.hram-pill.active{background:var(--accent,#4f8ef7);color:#fff;border-color:var(--accent,#4f8ef7)}' +
      '.hram-pill.active .hram-pill-count{opacity:.9}' +
      '.hram-pill-count{opacity:.75}' +
      '.hram-attn-row{display:flex;align-items:center;gap:10px;padding:9px 0;border-bottom:1px solid var(--border2,#f3f4f6)}' +
      '.hram-attn-row:last-child{border-bottom:none}' +
      '.hram-avatar{width:34px;height:34px;border-radius:50%;background:linear-gradient(135deg,#8b7bf0,#6d5ce8);color:#fff;display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:700;flex-shrink:0}' +
      '.hram-attn-info{display:flex;flex-direction:column;gap:2px;flex:1;min-width:0}' +
      '.hram-attn-info strong{font-size:13px;color:var(--text,#111827)}' +
      '.hram-attn-info small{font-size:11px;color:var(--text3,#6b7280)}' +
      '.hram-row-actions{display:flex;gap:6px;flex-shrink:0}' +
      '.hram-icon-btn{width:26px;height:26px;border-radius:6px;border:none;cursor:pointer;font-weight:700;font-size:12px;color:#fff}' +
      '.hram-icon-btn.approve{background:var(--success,#10b981)}' +
      '.hram-icon-btn.reject{background:var(--danger,#ef4444)}' +
      '.hram-empty{text-align:center;padding:22px 10px;color:var(--text3,#9ca3af);font-size:13px}' +
      '.hram-history-head{display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:12px}' +
      '.hram-history-controls{display:flex;gap:8px;flex-wrap:wrap}' +
      '.hram-history-controls select,.hram-history-controls input{padding:6px 9px;border:1px solid var(--border2,#d1d5db);border-radius:6px;font-size:12px;background:var(--bg,#fff);color:var(--text,#111827)}' +
      '.hram-history-controls input.hram-search{width:190px}' +
      '.hram-custom{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap}' +
      '.hram-history-controls input[type=date]{min-width:0;width:138px}' +
      'html[data-theme="dark"] .hram-history-controls input[type=date]{color-scheme:dark}' +
      '.hram-range-sep{font-size:12px;color:var(--text3,#9ca3af)}' +
      '.hram-range-err{font-size:11px;color:var(--danger,#ef4444);flex-basis:100%}' +
      '.hram-btn{padding:6px 12px;border-radius:6px;border:1px solid var(--border2,#d1d5db);background:var(--bg,#fff);color:var(--text,#111827);font-size:12px;font-weight:600;cursor:pointer}' +
      '.hram-btn:hover{background:var(--bg3,#f3f4f6)}' +
      '.hram-history-grid{overflow-x:auto!important;overflow-y:auto!important;max-height:min(480px,calc(100vh - 250px))}' +
      '.hram-grid-table{min-width:925px}' +
      '.hram-history-row{display:grid!important;grid-template-columns:205px 95px 60px 85px 95px 80px 70px 60px 100px 75px!important;align-items:center!important;min-width:925px}' +
      '.hram-grid-head{position:sticky;top:0;z-index:5;background:var(--bg3,#f9fafb);border-bottom:1px solid var(--border2,#e5e7eb)}' +
      '.hram-grid-head{height:40px}' +
      '.hram-grid-head>div{height:40px;padding:0 9px;font-size:11px;line-height:40px;font-weight:700;color:var(--text3,#6b7280);text-transform:uppercase;letter-spacing:.02em;white-space:nowrap;overflow:visible;text-overflow:clip;box-sizing:border-box}' +
      '.hram-grid-row{height:52px;min-height:52px;border-bottom:1px solid var(--border2,#f3f4f6)}' +
      '.hram-grid-row>div{height:52px;padding:0 9px;font-size:12px;line-height:52px;white-space:nowrap;overflow:hidden;text-overflow:clip;text-align:left;box-sizing:border-box}' +
      '.hram-grid-row>div:nth-child(n+3):nth-child(-n+10),.hram-grid-head>div:nth-child(n+3):nth-child(-n+10){text-align:center}' +
      '.hram-grid-row>div:nth-child(9),.hram-grid-head>div:nth-child(9){overflow:hidden!important}' +
      '.hram-table{width:100%;min-width:960px;table-layout:fixed;border-collapse:collapse;font-size:12px}.hram-table:not(:has(th:nth-child(5))){min-width:0}' +
      '.hram-table:not(:has(th:nth-child(5))) th:nth-child(1),.hram-table:not(:has(th:nth-child(5))) td:nth-child(1){width:54px;text-align:center}.hram-table:has(th:nth-child(5)) th:nth-child(1),.hram-table:has(th:nth-child(5)) td:nth-child(1){width:240px}' +
      '.hram-table:not(:has(th:nth-child(5))) th:nth-child(2),.hram-table:not(:has(th:nth-child(5))) td:nth-child(2){width:38%;text-align:left}.hram-table:has(th:nth-child(5)) th:nth-child(2),.hram-table:has(th:nth-child(5)) td:nth-child(2){width:95px}' +
      '.hram-table:not(:has(th:nth-child(5))) th:nth-child(3),.hram-table:not(:has(th:nth-child(5))) td:nth-child(3){width:24%;text-align:left}.hram-table:has(th:nth-child(5)) th:nth-child(3),.hram-table:has(th:nth-child(5)) td:nth-child(3){width:60px}' +
      '.hram-table:not(:has(th:nth-child(5))) th:nth-child(4),.hram-table:not(:has(th:nth-child(5))) td:nth-child(4){width:auto;text-align:left}.hram-table:has(th:nth-child(5)) th:nth-child(4),.hram-table:has(th:nth-child(5)) td:nth-child(4){width:85px}' +
      '.hram-table th:nth-child(5),.hram-table td:nth-child(5){width:95px}' +
      '.hram-table th:nth-child(6),.hram-table td:nth-child(6){width:80px}' +
      '.hram-table th:nth-child(7),.hram-table td:nth-child(7){width:70px}' +
      '.hram-table th:nth-child(8),.hram-table td:nth-child(8){width:60px}' +
      '.hram-table th:nth-child(9),.hram-table td:nth-child(9){width:100px}' +
      '.hram-table th:nth-child(10),.hram-table td:nth-child(10){width:75px}' +
      '.hram-table thead{background:var(--bg3,#f9fafb)}' +
      '.hram-table th{text-align:left;padding:9px;font-weight:600;color:var(--text3,#6b7280);text-transform:uppercase;font-size:10px;letter-spacing:.03em;white-space:nowrap;position:sticky;top:0;background:var(--bg3,#f9fafb);z-index:1;vertical-align:middle;box-sizing:border-box}' +
      '.hram-table td{padding:9px;border-bottom:1px solid var(--border2,#f3f4f6);white-space:nowrap;text-align:left;vertical-align:middle;box-sizing:border-box}' +
      '.hram-strong{font-weight:600;color:var(--text,#111827)}' +
      '.hram-emp-cell{white-space:normal}' +
      '.hram-emp-row{display:flex!important;align-items:center!important;justify-content:flex-start!important;gap:10px;width:100%;min-width:0;max-width:100%;height:52px;text-align:left;box-sizing:border-box}' +
      '.hram-ta-identity{text-align:left!important;display:flex!important;flex-direction:column!important;justify-content:center!important;gap:1px!important;height:52px!important;line-height:normal!important;flex:1 1 0!important;min-width:0!important}' +
      '.hram-ta-identity strong{display:block!important;width:100%!important;font-size:12.5px!important;line-height:16px!important;overflow:hidden!important;text-overflow:ellipsis!important;white-space:nowrap!important}' +
      '.hram-ta-email{display:block!important;width:100%!important;font-size:11.5px!important;line-height:15px!important;overflow:hidden!important;text-overflow:ellipsis!important;white-space:nowrap!important}' +
      '.hram-avatar-sm{width:26px;height:26px;font-size:10px;flex:0 0 26px}' +
      '.hram-table.hram-tc th,.hram-table.hram-tc td{text-align:center}.hram-table.hram-tc-emp th:first-child,.hram-table.hram-tc-emp td:first-child{text-align:left}.hram-table th.hram-th-status{text-align:center}' +
      '.hram-status-badge{display:inline-block;padding:3px 8px;border-radius:4px;font-weight:600;font-size:10px;text-transform:capitalize;background:var(--bg3,#f3f4f6);color:var(--text2,#374151)}' +
      '.hram-status-badge.late{background:#fef3c7;color:#92400e}' +
      '.hram-status-badge.present{background:#dcfce7;color:#166534}' +
      '.hram-status-badge.working{background:#dcfce7;color:#166534}' +
      '.hram-status-badge.absent{background:#fee2e2;color:#991b1b}' +
      '.hram-status-badge.leave{background:#fae8ff;color:#a21caf}' +
      '.hram-table td.hram-status-cell{text-align:center;vertical-align:middle}' +
      '.hram-status-cell{text-align:center!important;line-height:52px!important;overflow:hidden!important}' +
      '.hram-status-cell .hram-status-badge{display:inline-flex;align-items:center;justify-content:center;width:84px;height:24px;padding:0 6px;font-size:11px;box-sizing:border-box;line-height:24px;vertical-align:middle}' +
      '@media(max-width:1100px){.hram-history-controls{width:100%;align-items:center}.hram-history-controls input.hram-search{width:auto;min-width:180px;flex:1 1 200px}.hram-history-grid{max-height:min(480px,calc(100vh - 250px))}.hram-grid-table{width:100%;min-width:760px}.hram-history-row{width:100%;min-width:760px;grid-template-columns:minmax(175px,2.4fr) minmax(78px,1.05fr) minmax(42px,.55fr) minmax(58px,.8fr) minmax(64px,.9fr) minmax(60px,.85fr) minmax(50px,.7fr) minmax(38px,.55fr) minmax(78px,1fr) minmax(52px,.7fr)!important}.hram-emp-row{width:100%;min-width:0;max-width:100%}.hram-ta-identity{min-width:0;width:100%}.hram-ta-identity strong,.hram-ta-email{width:100%!important}}' +
      '.hram-caption{font-size:11px;color:var(--text3,#9ca3af);margin-top:8px}' +
      '.hram-grid{margin-top:14px}' +
      '.hram-ring-row{display:flex;gap:16px;margin-bottom:8px}' +
      '.hram-ring{width:96px;height:96px;box-sizing:border-box;flex:0 0 auto;border-radius:50%;border:6px solid var(--success,#a7f3d0);display:flex;text-align:center;flex-direction:column;align-items:center;justify-content:center}' +
      '.hram-ring.muted{border-color:var(--border2,#e5e7eb)}' +
      '.hram-ring-value{font-size:16px;font-weight:800;color:var(--text,#111827)}' +
      '.hram-ring-label{font-size:9px;font-weight:600;color:var(--text,#111827);text-transform:uppercase;margin-top:2px;white-space:nowrap}' +
      '.hram-rate-tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(100px,1fr));gap:10px;margin-top:10px}' +
      '.hram-rate-tile{background:var(--bg3,#f9fafb);border:1px solid var(--border2,#e5e7eb);border-radius:8px;padding:9px}' +
      '.hram-rate-label{font-size:10px;text-transform:uppercase;color:var(--text3,#9ca3af);margin-bottom:4px}' +
      '.hram-rate-value{font-size:17px;font-weight:700;color:var(--text,#111827)}' +
      '.hram-rate-value.good{color:#059669}.hram-rate-value.warn{color:#d97706}' +
      '.hram-leave-stats{display:flex;gap:22px;margin-bottom:12px}' +
      '.hram-leave-list{margin-bottom:10px}' +
      '.hram-leave-row{display:flex;justify-content:space-between;font-size:12px;padding:5px 0;border-bottom:1px solid var(--border2,#f3f4f6)}' +
      '.hram-muted{color:var(--text3,#9ca3af)}' +
      '.hram-trend-row{display:flex;align-items:flex-end;gap:5px;height:28px;margin-top:6px}' +
      '.hram-trend-bar{flex:1;background:var(--accent,#6366f1);border-radius:2px 2px 0 0;min-width:6px}' +
      '.hram-title-row{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}' +
      '.hram-title-left{display:flex;align-items:center;gap:10px;flex-wrap:wrap}' +
      '.hram-period-row{display:inline-flex;gap:4px;background:var(--bg3,#f3f4f6);padding:3px;border-radius:8px}' +
      '.hram-period-btn{padding:4px 10px;border:none;border-radius:6px;background:transparent;font-size:11px;font-weight:600;text-transform:none;letter-spacing:normal;color:var(--text2,#4b5563);cursor:pointer}' +
      '.hram-period-btn.active{background:var(--bg,#fff);color:var(--text,#111827);box-shadow:0 1px 2px rgba(0,0,0,.08)}' +
      '.hram-period-btn:hover:not(.active){color:var(--text,#111827)}' +
      '.hram-ta-controls{display:flex;gap:8px;flex-wrap:wrap;margin:0}' +
      '.hram-ta-controls input,.hram-ta-controls select,.hram-ms-search,.hram-ms-rate{padding:6px 9px;border:1px solid var(--border2,#d1d5db);border-radius:6px;font-size:12px;font-weight:400;text-transform:none;background:var(--bg,#fff);color:var(--text,#111827)}' +
      '.hram-ta-search{width:190px}' +
      '.hram-ms-search{width:190px}' +
      /* Fixed geometry, no JS measuring: five rows tall, the pager's slot always reserved, so the
         card never changes height while it loads, filters or pages. The Live Team Presence card
         beside it stretches to the same height (grid) and its chart fills the room. */
      '.hram-ta-card{display:flex;flex-direction:column}' +
      '.hram-ta-card>:not(.card-title):not(#hram-today-attn){display:none!important}' +
      '#hram-today-attn{flex:1 1 auto;display:flex;flex-direction:column}' +
      '.hram-ta-body{flex:1 1 auto;display:flex;flex-direction:column;min-height:0}' +
      '.hram-ta-pager-slot{min-height:44px}' +
      '.hram-ta-list{height:auto;min-height:150px;max-height:325px;flex:0 0 auto;overflow-y:auto;overscroll-behavior:auto;padding-right:16px}' +
      '.hram-ta-list .hram-empty{padding:24px 0}' +
      /* Chrome/Edge/Safari ignore ::-webkit-scrollbar once scrollbar-width is set, so the
         standard properties are only given to browsers without the pseudo-elements. */
      '.hram-ta-list::-webkit-scrollbar{width:4px}' +
      '.hram-ta-list::-webkit-scrollbar-track{background:transparent}' +
      '.hram-ta-list::-webkit-scrollbar-button{display:none;width:0;height:0}' +
      '.hram-ta-list::-webkit-scrollbar-thumb{background:#c3cde0;border-radius:4px}' +
      '.hram-ta-list::-webkit-scrollbar-thumb:hover{background:#a9b6cf}' +
      '@supports not selector(::-webkit-scrollbar){.hram-ta-list{scrollbar-width:thin;scrollbar-color:#c3cde0 transparent}}' +
      '.hram-ta-row{display:flex;align-items:center;gap:10px;height:65px;box-sizing:border-box;padding:10px 0;border-bottom:1px solid var(--border2,#f3f4f6)}' +
      '.hram-ta-row:last-child,.hram-ta-row:has(+ .hram-ta-pager){border-bottom:none}' +
      '.hram-ta-pager{display:flex;align-items:center;justify-content:space-between;gap:6px 10px;flex-wrap:wrap;margin-top:6px;padding-top:10px;border-top:1px solid var(--border2,#f3f4f6);font-size:11.5px;color:var(--text3,#6b7280)}' +
      '.hram-ta-pager-ctl{display:inline-flex;align-items:center;gap:6px}' +
      '.hram-ta-pager button{height:26px;padding:0 10px;border:1px solid var(--border2,#d1d5db);border-radius:6px;background:var(--bg,#fff);color:var(--text,#111827);font-size:11.5px;font-weight:600;cursor:pointer}' +
      '.hram-ta-pager button:disabled{opacity:.45;cursor:default}' +
      '.hram-ta-pager button:not(:disabled):hover{border-color:var(--accent,#6366f1);color:var(--accent,#6366f1)}' +
      '@media (max-width:640px){.hram-ta-pager button{height:34px;padding:0 12px}}' +
      '.hram-ta-num{width:16px;flex-shrink:0;font-size:11px;text-align:right}' +
      '.hram-ta-identity{display:flex;flex-direction:column;gap:1px;flex:1;min-width:0}' +
      '.hram-ta-identity strong{font-size:13px;font-weight:700;color:var(--text,#111827)}' +
      '.hram-ta-email{font-size:12px;color:var(--accent,#2563eb);overflow:visible;text-overflow:clip;white-space:nowrap}' +
      '.hram-ta-meta{display:flex;flex-direction:column;align-items:flex-end;gap:4px;flex-shrink:0}' +
      '.hram-row-click{cursor:pointer}' +
      '.hram-row-click:hover td{background:var(--bg3,#f9fafb)}' +
      '.hram-back{position:fixed;inset:0;background:rgba(15,23,42,.55);display:flex;align-items:center;justify-content:center;z-index:9999;padding:20px}' +
      '.hram-modal{background:var(--bg,#fff);color:var(--text,#111827);border-radius:12px;padding:20px;max-width:900px;width:100%;max-height:82vh;overflow:auto;box-shadow:0 24px 70px rgba(0,0,0,.3)}' +
      '.hram-modal-narrow{max-width:460px}' +
      '.hram-modal-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:14px}' +
      '.hram-modal-title{font-size:15px;font-weight:700;color:var(--text,#111827)}' +
      '.hram-modal-sub{font-size:12px;color:var(--text3,#6b7280);margin-top:2px}' +
      '@media (min-width:901px){.grid-2:has(>.hrms-pc-card){grid-template-columns:1fr 1.15fr!important;align-items:stretch}}' +
      '@media (max-width:900px){.hram-grid{grid-template-columns:1fr}.hram-ta-meta{display:none}}';
    document.head.appendChild(style);
  }

  /* ── Live Team Presence: narrower column only ─────────────────────────
     That card and its bar chart are entirely owned by the Live Team
     Presence section below (part 2 of this file) and never touched here.
     The only thing this part does to it is give it a smaller share of the
     grid row so its sibling ("Today's Attendance") gets more room — no
     search box (removed per feedback: it didn't belong there). */
  function enhancePresenceCard() {
    var card = cardContaining(/Live Team Presence/i);
    if (!card) return;

    // Reapplied every tick since it's a cheap inline style set on this
    // specific element instance, not a shared class.
    var parent = card.parentElement;
    if (parent && /grid-2/.test(parent.className || '')) {
      parent.style.gridTemplateColumns = '0.8fr 1.2fr';
    }

    var stale = card.querySelector('#hram-presence-search');
    if (stale) stale.remove(); // drop a previously-injected search box, if any
  }

  /* ── Employee self-view: replace "My Recent Attendance" with a proper
     Attendance History (date range + status filter + CSV export), scoped to
     the signed-in employee's own records only. Everything else on this page
     — Requires Attention, Today's Attendance, Rates, Leave Analytics, the
     Monthly Summary toggle — is admin-only content rendered by hrAdminDash;
     hrUserDash (what a plain employee sees) never has those cards to begin
     with, so enhanceMonthlySummary()'s anchor lookup fails there and tick()
     bails out before mounting any of them. This is the one thing employees
     get. */
  function EmployeeAttendanceHistoryWidget(email) {
    var el = document.createElement('div');
    var range = '30', statusFilter = 'all', rows = [], loaded = false;
    var customFrom = daysAgoStr(30), customTo = todayStr(), rangeErr = '';
    var hp = makePager();
    function rangeFrom() { return range === 'custom' ? customFrom : daysAgoStr(Number(range)); }
    function rangeTo() { return range === 'custom' ? customTo : todayStr(); }

    function filtered() {
      return rows.filter(function (r) {
        if (statusFilter === 'working' && !isPresentOrLate(r, false)) return false;
        if (statusFilter !== 'all' && statusFilter !== 'working' && recordStatus(r) !== statusFilter) return false;
        return true;
      });
    }

    function fmtTime(t) { return t || '--'; }

    function exportCsv() {
      var list = filtered();
      var headers = ['Date', 'Day', 'Check In', 'Check Out', 'Working', 'Break', 'OT', 'Status', 'Mode'];
      var lines = [headers].concat(list.map(function (r) {
        return [r.date, dayShort(r.date), fmtTime(r.checkInTime), fmtTime(r.checkOutTime),
          hm(r.workedMinutes), hm(r.breakMinutes), (r.overtimeMinutes || 0) + 'm', statusLabel(r), r.noCheckIn ? '--' : (r.isWfh ? 'WFH' : 'Office')];
      }));
      var csv = lines.map(function (row) {
        return row.map(function (v) { return '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"'; }).join(',');
      }).join('\n');
      var blob = new Blob([csv], { type: 'text/csv' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url; a.download = 'my-attendance-history.csv'; a.click();
      URL.revokeObjectURL(url);
    }

    function render() {
      var list = filtered();
      el.innerHTML =
        '<div class="hram-history-head">' +
          '<div class="card-title" style="margin:0">Attendance History</div>' +
          '<div class="hram-history-controls">' +
            '<select class="hram-range">' +
              '<option value="7"' + (range === '7' ? ' selected' : '') + '>Last 7 days</option>' +
              '<option value="30"' + (range === '30' ? ' selected' : '') + '>Last 30 days</option>' +
              '<option value="90"' + (range === '90' ? ' selected' : '') + '>Last 90 days</option>' +
            '<option value="custom"' + (range === 'custom' ? ' selected' : '') + '>Custom range</option>' +
            '</select>' +
            (range !== 'custom' ? '' :
              '<span class="hram-custom">' +
                '<input type="date" class="hram-from" value="' + esc(customFrom) + '" max="' + todayStr() + '" aria-label="From date">' +
                '<span class="hram-range-sep">to</span>' +
                '<input type="date" class="hram-to" value="' + esc(customTo) + '" max="' + todayStr() + '" aria-label="To date">' +
                '<button type="button" class="hram-btn hram-apply">Apply</button>' +
                (rangeErr ? '<span class="hram-range-err">' + esc(rangeErr) + '</span>' : '') +
              '</span>') +
            statusSelectHtml(statusFilter) +
            '<button type="button" class="hram-btn hram-export">Export CSV</button>' +
          '</div>' +
        '</div>' +
        (!loaded ? '<div class="hram-empty">Loading…</div>' :
          (!list.length ? '<div class="hram-empty">No attendance records for this range.</div>' :
            '<div class="hram-table-wrap"><table class="hram-table hram-tc"><thead><tr>' +
              '<th>Date</th><th>Day</th><th>Check In</th><th>Check Out</th><th>Working</th>' +
              '<th>Break</th><th>OT</th><th class="hram-th-status">Status</th><th>Mode</th><th>Details</th>' +
            '</tr></thead><tbody>' +
            list.slice(hp.start(list), hp.start(list) + histSize).map(function (r) {
              return '<tr>' +
                '<td class="hram-strong">' + esc(r.date) + '</td><td>' + dayShort(r.date) + '</td>' +
                '<td>' + esc(fmtTime(r.checkInTime)) + '</td>' + pendingCells(r) +
                '<td class="hram-status-cell"><span class="hram-status-badge ' + esc(recordStatus(r)) + '">' + esc(statusLabel(r)) + '</span></td>' +
                '<td>' + (r.noCheckIn ? '--' : (r.isWfh ? 'WFH' : 'Office')) + '</td>' +
                '</tr>';
            }).join('') +
            '</tbody></table></div>' + hp.html(list)));

      hp.wire(el, render);
      var rangeSel = el.querySelector('.hram-range');
      if (rangeSel) rangeSel.addEventListener('change', function () { range = rangeSel.value; rangeErr = ''; load(); });
      var fromIn = el.querySelector('.hram-from'), toIn = el.querySelector('.hram-to'), applyBtn = el.querySelector('.hram-apply');
      if (fromIn) fromIn.addEventListener('change', function () { customFrom = fromIn.value; });
      if (toIn) toIn.addEventListener('change', function () { customTo = toIn.value; });
      if (applyBtn) applyBtn.addEventListener('click', function () {
        if (!customFrom || !customTo) { rangeErr = 'Pick both dates.'; render(); return; }
        if (customFrom > customTo) { rangeErr = 'From date must be on or before To date.'; render(); return; }
        if (customTo > todayStr()) { rangeErr = 'To date cannot be in the future.'; render(); return; }
        rangeErr = ''; load();
      });
      var statusSel = el.querySelector('.hram-status');
      if (statusSel) statusSel.addEventListener('change', function () { statusFilter = statusSel.value; render(); });
      var exportBtn = el.querySelector('.hram-export');
      if (exportBtn) exportBtn.addEventListener('click', exportCsv);
    }

    function load() {
      loaded = false; render();
      api('/api/attendance/history?email=' + encodeURIComponent(email) + '&from=' + rangeFrom() +
          '&to=' + rangeTo() + '&pageSize=100')
        .then(function (data) {
          rows = (data && Array.isArray(data.results) ? data.results : []).map(function (r) {
            return {
              date: r.date,
              checkInTime: r.checkIn || '',
              checkOutTime: r.checkOut || '',
              workedMinutes: r.workedMinutes || 0,
              breakMinutes: r.breakMinutes || 0,
              overtimeMinutes: r.overtimeMinutes || 0,
              lateMinutes: r.lateMinutes || 0,
              isWfh: r.mode === 'wfh',
              status: r.status,
              noCheckIn: !r.checkIn,
              leaveStatus: r.leaveStatus || '',
              leaveType: r.leaveType || '',
              detail: r.detail || '',
            };
          }).sort(function (a, b) { return (b.date || '').localeCompare(a.date || ''); });
          loaded = true; render();
        })
        .catch(function (e) { console.error('[hrms-attendance-ui]', e); rows = []; loaded = true; render(); });
    }

    load();
    return el;
  }

  function enhanceEmployeeHistory() {
    var card = cardContaining(/My Recent (?:Time & )?Attendance|^(?:Time & )?Attendance History/i);
    if (!card) return;
    // Never touch this on the admin page — our own "Attendance History" card
    // there already has this exact same heading; only replace the personal
    // one, which the bundle always titles "My Recent Attendance" up front.
    if (card.id === ROOT_ID || card.closest('#' + ROOT_ID)) return;

    var title = card.querySelector('.card-title');
    if (!title) return;
    // The widget appended below renders its own "Attendance History" heading
    // (together with the range/status/export controls) — leaving this outer
    // title visible too just duplicated it. Every tick, since React can
    // reset inline styles on its own nodes.
    title.style.display = 'none';

    Array.prototype.slice.call(card.children).forEach(function (child) {
      if (child !== title && child.id !== 'hram-emp-history') child.style.display = 'none';
    });

    // "Only the attendance history table should be available" for the
    // employee view — hide every OTHER sibling in hrUserDash's page (the
    // stat-grid tiles etc. rendered above this card), every tick, since
    // React can re-render them back.
    var parent = card.parentElement;
    if (parent) {
      Array.prototype.slice.call(parent.children).forEach(function (sibling) {
        if (sibling !== card) sibling.style.display = 'none';
      });
    }

    if (card.querySelector('#hram-emp-history')) return; // already built
    var host = document.createElement('div');
    host.id = 'hram-emp-history';
    card.appendChild(host);
    host.appendChild(EmployeeAttendanceHistoryWidget(actorEmail()));
  }

  /* ── mount ────────────────────────────────────────────────────────────── */
  function buildOnce() {
    if (built) return built;
    injectStyles();
    var container = document.createElement('div');
    container.id = ROOT_ID;
    container.appendChild(RequiresAttention());
    container.appendChild(AttendanceHistory());
    container.appendChild(RatesAndLeave());
    built = container;
    return container;
  }

  function tick() {
    injectStyles();
    enhanceEmployeeHistory(); // no-op unless this is the personal (non-admin) attendance view
    enhancePresenceCard();
    enhanceTodaysAttendance();
    markStatCards();
    var anchor = enhanceMonthlySummary();
    if (!anchor || !anchor.parentElement) return; // not on the admin attendance view (yet)
    var node = buildOnce();
    if (node.parentElement !== anchor.parentElement || node.previousElementSibling !== anchor) {
      anchor.insertAdjacentElement('afterend', node);
    }
  }

  function start() {
    tick();
    var scheduled = false;
    new MutationObserver(function () {
      if (scheduled) return; scheduled = true;
      setTimeout(function () { scheduled = false; tick(); }, 80);
    }).observe(document.body, { childList: true, subtree: true });
    window.addEventListener('popstate', tick);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();

/* ============================================================================
 * 2. Live Team Presence bar chart — turns the "Live Team Presence" section
 *    of the Organization Attendance admin view into a proper animated bar
 *    chart. Everything else on the Attendance page (stat cards, Today's
 *    Attendance, Monthly Summary, the personal "My Attendance" view) is
 *    left completely alone — see part 1 above for that.
 *
 *    All five counts come from the shared team-presence snapshot so each
 *    employee is represented in one category only.
 * ==========================================================================*/
(function () {
  'use strict';
  if (window.__hrmsPresenceChart) return;
  window.__hrmsPresenceChart = true;

  var LABELS = ['In Office', 'Remote', 'On Break', 'Absent'];
  var COLORS = {
    'In Office': 'var(--success,#16a34a)',
    'Remote': 'var(--accent,#2563eb)',
    'On Break': 'var(--warn,#d97706)',
    'Absent': 'var(--danger,#dc2626)',
    'Leave': '#a21caf'
  };
  var CHART_ID = 'hrms-presence-chart';
  var HIDDEN_FLAG = 'hrmsPresenceOrigHidden';
  var POLL_MS = 15000;

  /* ── find the card by heading text (same idiom as the other sidecars) ── */
  var ccCache = {};
  function cardContaining(re) {
    var hit = ccCache[re.source];
    if (hit && hit.isConnected && re.test(hit.textContent || '')) return hit;
    var els = document.querySelectorAll('.card, [class*="card"]');
    for (var i = 0; i < els.length; i++) {
      if (re.test(els[i].textContent || '')) return (ccCache[re.source] = els[i]);
    }
    return null;
  }
  function presenceCard() { return cardContaining(/Live Team Presence/i); }

  /* Leaf elements only (no element children) — labels and count pills are
     always leaves, whatever class names the bundle happens to use. Excludes
     our own previously-injected chart: once it exists its <text> labels and
     values would otherwise be re-scanned as if they were fresh page content,
     poisoning every subsequent read. */
  function leaves(root) {
    var out = [];
    var all = root.querySelectorAll('*');
    var ownChart = document.getElementById(CHART_ID);
    for (var i = 0; i < all.length; i++) {
      if (ownChart && ownChart.contains(all[i])) continue;
      if (all[i].children.length === 0) out.push(all[i]);
    }
    return out;
  }

  /* Read the rendered status rows and their DOM references. The snapshot
     supplies the authoritative counts; these references let renderChart hide
     the original rows after replacing them. */
  function extractRows(card) {
    var ls = leaves(card);
    var hits = [];
    for (var i = 0; i < ls.length; i++) {
      var text = (ls[i].textContent || '').trim();
      var label = LABELS.filter(function (l) { return l.toLowerCase() === text.toLowerCase(); })[0];
      if (label) hits.push({ label: label, index: i, el: ls[i] });
    }
    if (hits.length < LABELS.length) return null; // page hasn't rendered the section (yet)

    var rows = [];
    for (var h = 0; h < hits.length; h++) {
      var start = hits[h].index + 1;
      var end = (h + 1 < hits.length) ? hits[h + 1].index : ls.length;
      var count = null, countEl = null;
      for (var j = start; j < end; j++) {
        var t = (ls[j].textContent || '').trim();
        if (/^\d+$/.test(t)) { count = parseInt(t, 10); countEl = ls[j]; break; }
      }
      if (count === null) return null; // couldn't confidently read this row — bail, leave the original UI alone
      rows.push({ label: hits[h].label, count: count, labelEl: hits[h].el, countEl: countEl });
    }
    return rows;
  }

  /* Nearest common ancestor of two elements — used per-row (label + its count
     pill) rather than across all 4 rows at once: the rows are not guaranteed
     to share one wrapper distinct from the card itself (on the real page they
     don't — each row's own small container is the only thing safe to hide). */
  function commonAncestor(card, a, b) {
    function ancestors(el) {
      var chain = [];
      while (el && el !== card.parentElement) { chain.push(el); el = el.parentElement; }
      return chain;
    }
    var chainB = ancestors(b);
    var chainA = ancestors(a);
    for (var i = 0; i < chainA.length; i++) {
      if (chainB.indexOf(chainA[i]) !== -1) return chainA[i];
    }
    return card;
  }

  /* ── chart markup ─────────────────────────────────────────────────────── */
  function buildChart(rows) {
    var TRACK_H = 140;
    var peak = Math.max.apply(null, rows.map(function (r) { return r.count; }).concat([1]));
    var maxBarPct = 90;

    var cols = rows.map(function (r) {
      var color = COLORS[r.label] || 'var(--accent,#2563eb)';
      var barPct = Math.round((r.count / peak) * maxBarPct * 10) / 10;
      return (
        '<div class="hrms-pc-col" style="--n:' + barPct + '">' +
          '<div class="hrms-pc-val">' + r.count + '</div>' +
          '<div class="hrms-pc-track">' +
            '<div class="hrms-pc-fill" style="background:' + color + ';bottom:0;height:' + barPct + '%;min-height:6px" title="' + r.label + ': ' + r.count + '"></div>' +
          '</div>' +
          '<span class="hrms-pc-chip"><i class="hrms-pc-chip-dot" style="background:' + color + '"></i><span class="hrms-pc-chip-label">' + r.label + '</span></span>' +
        '</div>'
      );
    }).join('');

    var host = document.createElement('div');
    host.id = CHART_ID;
    host.innerHTML =
      '<style>' +
        '.hrms-pc-card{display:flex;flex-direction:column}' +
        '.hrms-pc-card>:not(.card-title):not(#' + CHART_ID + '){display:none!important}' +
        '#' + CHART_ID + '{padding:10px 4px 2px;flex:1 1 auto;display:flex;flex-direction:column;}' +
        '#' + CHART_ID + ' .hrms-pc-bars{flex:1 1 auto;display:flex;align-items:stretch;gap:12px;}' +
        '#' + CHART_ID + ' .hrms-pc-col{flex:1;min-width:0;display:flex;flex-direction:column;align-items:center;gap:10px;}' +
        '#' + CHART_ID + ' .hrms-pc-val{font-family:var(--font-d,inherit);font-weight:700;font-size:16px;color:var(--text,#111827);line-height:1;}' +
        '#' + CHART_ID + ' .hrms-pc-track{position:relative;width:100%;max-width:56px;flex:1 1 auto;min-height:' + TRACK_H + 'px;}' +
        '#' + CHART_ID + ' .hrms-pc-fill{position:absolute;left:0;width:100%;border-radius:8px 8px 3px 3px;box-shadow:0 3px 8px rgba(0,0,0,.12);}' +
        '#' + CHART_ID + ' .hrms-pc-fill:hover{filter:brightness(1.08);}' +
        '#' + CHART_ID + ' .hrms-pc-chip{display:inline-flex;align-items:center;justify-content:center;gap:3px;width:100%;box-sizing:border-box;padding:4px 4px;border-radius:999px;background:var(--bg3,rgba(0,0,0,.04));border:1px solid var(--border2,rgba(0,0,0,.08));font-size:10px;font-weight:600;color:var(--text2,#374151);white-space:nowrap;overflow:hidden;}' +
        '#' + CHART_ID + ' .hrms-pc-chip-label{min-width:0;overflow:hidden;text-overflow:ellipsis;}' +
        '#' + CHART_ID + ' .hrms-pc-chip-dot{width:8px;height:8px;border-radius:50%;display:inline-block;flex-shrink:0;}' +
        '@media(min-width:641px){' +
          '#' + CHART_ID + ' .hrms-pc-bars{align-items:stretch;gap:14px;padding:0 6px;}' +
          '#' + CHART_ID + ' .hrms-pc-col{position:relative;justify-content:flex-end;gap:10px;}' +
          '#' + CHART_ID + ' .hrms-pc-track{flex:1 1 auto;min-height:190px;max-width:64px;}' +
          '#' + CHART_ID + ' .hrms-pc-val{position:absolute;left:0;right:0;text-align:center;bottom:calc(36px + max(6px, (100% - 36px) * var(--n) / 100) + 8px);}' +
        '}' +
      '</style>' +
      '<div class="hrms-pc-bars">' + cols + '</div>';
    return host;
  }

  function presenceCounts(teamRows) {
    var counts = { 'In Office': 0, 'Remote': 0, 'On Break': 0, 'Absent': 0, 'Leave': 0 };
    teamRows.forEach(function (row) {
      var status = String(row.status || '').toLowerCase().replace(/[\s_-]+/g, '');
      if (status === 'leave' || status === 'onleave') counts.Leave += 1;
      else if (status === 'absent') counts.Absent += 1;
      else if (status === 'remote') counts.Remote += 1;
      else if (status === 'inbreak' || status === 'onbreak' || status === 'away') counts['On Break'] += 1;
      else counts['In Office'] += 1;
    });
    return counts;
  }

  function updateAttendanceStats(teamRows, counts) {
    var root = document.querySelector('.hrms-att-admin');
    if (!root) return;
    var values = {
      'Present Today': teamRows.length - counts.Absent - counts.Leave,
      'Absent Today': counts.Absent,
      'In Office': counts['In Office'],
      'Remote': counts.Remote,
      'On Break': counts['On Break']
    };
    var total = teamRows.length;
    Array.prototype.forEach.call(root.querySelectorAll('.stat-card'), function (card) {
      var label = card.querySelector('.stat-label');
      var value = card.querySelector('.stat-value');
      if (!label || !value) return;
      var title = (label.textContent || '').trim();
      if (title === 'Total Employees') total = parseInt(value.textContent, 10) || total;
      if (Object.prototype.hasOwnProperty.call(values, title)) {
        var nextValue = String(values[title]);
        if (value.textContent !== nextValue) value.textContent = nextValue;
      }
    });
    Array.prototype.forEach.call(root.querySelectorAll('.stat-card'), function (card) {
      var label = card.querySelector('.stat-label');
      var value = card.querySelector('.stat-value');
      if (label && value && label.textContent.trim() === 'Attendance Rate') {
        var nextRate = (total ? Math.round((values['Present Today'] / total) * 100) : 0) + '%';
        if (value.textContent !== nextRate) value.textContent = nextRate;
      }
    });
  }

  function fetchTeamRows() {
    if (window.__hrmsTeamRows) return window.__hrmsTeamRows('soft');
    return fetch('/api/attendance/team').then(function (response) {
      if (!response.ok) throw new Error('Team presence request failed (' + response.status + ')');
      return response.json();
    });
  }

  function renderChart(card, rows) {
    var existingChart = document.getElementById(CHART_ID);

    var signature = rows.map(function (r) { return r.label + ':' + r.count; }).join('|');
    if (existingChart && existingChart.dataset.sig === signature && card.contains(existingChart)) {
      return; // nothing changed, and our chart is still in place
    }

    if (existingChart && existingChart.parentNode) existingChart.parentNode.removeChild(existingChart);
    var chart = buildChart(rows);
    chart.dataset.sig = signature;
    card.appendChild(chart);
    card.classList.add('hrms-pc-card');

    // Hide each row individually (its own label+pill container) rather than
    // hunting for one wrapper shared by all 4 — the rows aren't guaranteed to
    // share a container distinct from the card itself.
    rows.forEach(function (r) {
      if (!r.labelEl || !r.countEl) return;
      var rowEl = commonAncestor(card, r.labelEl, r.countEl);
      if (rowEl && rowEl !== card) {
        rowEl.style.display = 'none';
        rowEl.dataset[HIDDEN_FLAG] = '1';
      }
    });
  }

  /* ── mount / refresh ──────────────────────────────────────────────────── */
  function tick() {
    var card = presenceCard();
    if (!card) return;
    var baseRows = extractRows(card);
    if (!baseRows) return;

    // Draw a temporary chart while the shared team-presence request loads.
    var existingChart = document.getElementById(CHART_ID);
    if (!existingChart || !card.contains(existingChart)) {
      renderChart(card, baseRows.map(function (row) {
        return {
          label: row.label,
          count: 0,
          labelEl: row.labelEl,
          countEl: row.countEl
        };
      }).concat([{ label: 'Leave', count: 0 }]));
    }

    fetchTeamRows().then(function (teamRows) {
      if (!Array.isArray(teamRows)) return;
      var counts = presenceCounts(teamRows);
      updateAttendanceStats(teamRows, counts);
      var currentCard = presenceCard();
      if (!currentCard) return;
      var rows = extractRows(currentCard);
      if (!rows) return;
      rows = rows.map(function (row) {
        return {
          label: row.label,
          count: counts[row.label],
          labelEl: row.labelEl,
          countEl: row.countEl
        };
      });
      rows.push({ label: 'Leave', count: counts.Leave });
      renderChart(currentCard, rows);
    }).catch(function (error) {
      console.warn('[hrms-presence-chart] Could not load leave count.', error);
    });
  }

  function start() {
    tick();
    var scheduled = false;
    new MutationObserver(function () {
      if (scheduled) return; scheduled = true;
      // Plain setTimeout, not requestAnimationFrame: rAF is throttled/paused
      // on background or non-compositing tabs, which would otherwise delay
      // picking up new counts until the next 15s poll.
      setTimeout(function () { scheduled = false; tick(); }, 50);
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
    window.addEventListener('popstate', tick);
    setInterval(tick, POLL_MS);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
