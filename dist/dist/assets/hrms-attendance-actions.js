/*
 * hrms-attendance-actions.js
 * ---------------------------------------------------------------------------
 * Enhances the Check In / Out page (/employees/checkin) of the pre-built
 * (minified) React app via the repo's no-rebuild injection pattern.
 *
 * Layout (forced 2×2 grid):
 *     ┌ Check In (React) + Overtime ┐  ┌ Work From Home (ours) ┐
 *     └ Today's Activity Log (ours) ┘  └ Team Status Now (ours) ┘
 *
 *   • Overtime is shown inside the check-in card (not its own card).
 *   • Work From Home: request form + your requests + (for admins) approvals.
 *   • Approved WFH gets a "Switch to WFH" button that logs a remote-switch on
 *     the same channel the app's own "Switch to Remote" uses. A refusal from
 *     either button lands on our message line — the app's card has no slot of
 *     its own, so it hands us the text via 'hrmsAttendanceEventFailed'.
 *   • Activity Log and Team Status are rendered by us — columned, scrollable,
 *     each with a filter — so the app's stacked/combined card is hidden.
 *   • Retires the old floating Attendance portal button.
 *
 * React owns the check-in card, so a MutationObserver re-applies everything
 * idempotently. Our cards are appended at the END of the grid (never inserted
 * between React's nodes) and arranged with CSS `order`, which React never sets.
 * The haa- class prefix is shared with hrms-attendance-admin.js, whose rules are
 * scoped to its own overlay root (.haa-back) for exactly that reason — keep any
 * new rule on either side scoped so the two sheets cannot repaint each other.
 *
 * Endpoints are AllowAny; identity travels in `email` + the X-User-Email header
 * hrms-actor.js attaches to fetches.
 */
(function () {
  'use strict';

  var CHECKIN_PATH = '/employees/checkin';
  var ID = {
    ot:    'hrms-att-ot',       // overtime line inside the check-in card
    brk:   'hrms-att-brk',      // break-taken line inside the check-in card
    stats: 'hrms-att-stats',    // Working/Overtime/Break 3-chip row (check-in card)
    wfh:   'hrms-att-wfh',      // Work From Home card
    act:   'hrms-att-activity', // our Today's Activity Log card
    team:  'hrms-att-team',     // our Team Status Now card
    regz:  'hrms-att-regz',     // missed punches + regularization queue (full-width, top)
    style: 'hrms-att-actions-style'
  };
  var state = { actFilter: 'all', teamFilter: 'all', teamSearch: '', wfhFilter: '' };
  var wfhReviewFocusDone = false;
  var PIN_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"></path><circle cx="12" cy="10" r="3"></circle></svg>';
  var PIN_BIG = '<svg width="30" height="30" viewBox="0 0 24 24" fill="#e11d48" stroke="#fff" stroke-width="1.5"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"></path><circle cx="12" cy="10" r="3" fill="#fff"></circle></svg>';

  /* ── helpers ──────────────────────────────────────────────────────────── */
  function session() { try { return JSON.parse(localStorage.getItem('hrms_session') || '{}') || {}; } catch (_) { return {}; } }
  function actorEmail() { return session().email || ''; }
  function actorName() { var s = session(); return s.name || s.fullName || ''; }
  function pad(n) { return n < 10 ? '0' + n : '' + n; }
  function todayIso() { var d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function fmtMins(m) { m = Math.max(0, m || 0); return Math.floor(m / 60) + 'h ' + (m % 60) + 'm'; }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function onCheckinPage() { return location.pathname.replace(/\/+$/, '') === CHECKIN_PATH; }

  /*
   * The check-in page's one message line. Returns whether it was there to
   * write to, so callers can fall back to an alert rather than swallow the
   * message when our card has not been built yet.
   */
  function showAttMsg(text, kind) {
    var m = document.getElementById('haa-msg');
    if (!m) return false;
    m.textContent = text;
    m.className = 'haa-msg' + (kind ? ' ' + kind : '');
    return true;
  }

  function api(path, opts) {
    return fetch(path, opts).then(function (r) {
      return r.text().then(function (t) {
        var data = null;
        if (t) { try { data = JSON.parse(t); } catch (_) { data = t; } }
        if (!r.ok) throw new Error((data && (data.error || data.detail || data.message)) || ('Request failed (' + r.status + ')'));
        return data;
      });
    });
  }

  function removeLegacyPortal() {
    ['attendance-portal-toggle', 'attendance-portal-wrapper', 'attendance-portal-backdrop', 'attendance-portal-root']
      .forEach(function (id) { var el = document.getElementById(id); if (el && el.parentNode) el.parentNode.removeChild(el); });
  }

  /* ── styles ───────────────────────────────────────────────────────────── */
  /* The sheet is scoped to .haa-scope — the three cards this file owns.
   * hrms-attendance-admin.js uses the same haa- prefix for the Attendance
   * Settings panel and both sheets are live on this page, so unscoped rules
   * repainted each other: its .haa-tbl{background:#fff} whitened these dark
   * cards' tables, and this .haa-tbl{display:flex} flattened the panel's real
   * <table> rows. Neither sheet is global now. */
  function ensureStyle() {
    if (document.getElementById(ID.style)) return;
    var W = '#' + ID.wfh, A = '#' + ID.act, T = '#' + ID.team;
    var css = [
      /* overtime + break lines inside the check-in card */
      '#' + ID.ot + '{margin-top:14px;font-size:12px;color:var(--text3);text-align:center;}',
      '#' + ID.brk + '{margin-top:6px;font-size:12px;color:var(--text3);text-align:center;}',
      '#' + ID.ot + ' strong,#' + ID.brk + ' strong{color:var(--text);}',
      /* section titles (with optional trailing filter) */
      '.haa-scope .haa-title{font-family:var(--font-d,inherit);font-size:14px;font-weight:700;color:var(--text);margin-bottom:12px;display:flex;align-items:center;justify-content:space-between;gap:10px;}',
      /* wfh form */
      W + ' .haa-form{display:flex;flex-direction:column;gap:9px;}',
      W + ' .haa-row{display:grid;grid-template-columns:1fr 1fr;gap:9px;}',
      W + ' label{display:flex;flex-direction:column;gap:4px;font-size:11px;font-weight:600;color:var(--text3);text-transform:uppercase;letter-spacing:.4px;}',
      W + ' input,' + W + ' textarea{background:var(--bg3);border:1px solid var(--border2);border-radius:8px;padding:8px 10px;color:var(--text);font:inherit;font-size:12.5px;text-transform:none;letter-spacing:normal;font-weight:400;}',
      W + ' input:focus,' + W + ' textarea:focus{border-color:var(--accent);outline:none;}',
      W + ' textarea{min-height:44px;resize:vertical;}',
      W + ' .haa-btn{align-self:flex-start;background:var(--accent);color:#fff;border:none;border-radius:8px;padding:9px 18px;font-weight:700;font-size:12.5px;cursor:pointer;}',
      W + ' .haa-btn:disabled{opacity:.55;cursor:not-allowed;}',
      W + ' .haa-msg{font-size:11.5px;font-weight:600;min-height:14px;}',
      W + ' .haa-msg.ok{color:var(--success,#22d3a5);}',
      W + ' .haa-msg.err{color:var(--danger,#f75f4f);}',
      /* WFH request counts */
      W + ' .haa-wfh-stats{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-bottom:16px;}',
      W + ' .haa-stat{display:flex;flex-direction:column;align-items:center;gap:2px;background:var(--bg3);border:1px solid var(--border2);border-top:3px solid var(--text3);border-radius:10px;padding:12px 8px;}',
      W + ' .haa-stat{cursor:pointer;}',
      W + ' .haa-wfh-clear{margin-left:8px;font:inherit;font-size:11px;font-weight:600;color:var(--accent,#4f8ef7);background:none;border:0;cursor:pointer;padding:0;text-transform:none;letter-spacing:0;}',
      W + ' .haa-stat.pending{border-top-color:var(--warn,#f7c94f);}',
      W + ' .haa-stat.approved{border-top-color:var(--success,#22d3a5);}',
      W + ' .haa-stat.rejected{border-top-color:var(--danger,#f75f4f);}',
      W + ' .haa-stat-v{font-family:var(--font-d,inherit);font-size:22px;font-weight:800;color:var(--text);}',
      W + ' .haa-stat-l{font-size:10px;font-weight:600;text-transform:uppercase;letter-spacing:.4px;color:var(--text3);}',
      /* lists */
      '.haa-scope .haa-list-title{font-size:11px;font-weight:600;color:var(--text3);text-transform:uppercase;letter-spacing:.4px;margin:16px 0 8px;}',
      '.haa-scope .haa-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px;}',
      '.haa-scope .haa-li{display:flex;align-items:center;justify-content:space-between;gap:10px;font-size:12px;color:var(--text2);background:var(--bg3);border:1px solid var(--border2);border-radius:8px;padding:8px 12px;}',
      '.haa-scope .haa-li .haa-li-actions{display:flex;align-items:center;gap:8px;flex-shrink:0;}',
      '.haa-scope .haa-li .haa-who{color:var(--text);font-weight:600;}',
      '.haa-scope .haa-li .haa-sub{color:var(--text3);font-size:11px;}',
      '.haa-scope .haa-empty{color:var(--text2);font-size:12px;padding:14px 2px;text-align:center;}',
      '.haa-scope .haa-switch{background:var(--accent);color:#fff;border:none;border-radius:7px;padding:5px 10px;font-size:11px;font-weight:700;cursor:pointer;}',
      '.haa-scope .haa-appr-btn{border:none;border-radius:7px;padding:5px 10px;font-size:11px;font-weight:700;cursor:pointer;color:#fff;}',
      '.haa-scope .haa-appr-btn.approve{background:var(--success,#22d3a5);}',
      '.haa-scope .haa-appr-btn.reject{background:var(--danger,#f75f4f);}',
      '.haa-scope .haa-appr-btn:disabled{opacity:.55;cursor:not-allowed;}',
      /* status pills */
      '.haa-scope .haa-pill{flex-shrink:0;font-size:10.5px;font-weight:700;padding:2px 9px;border-radius:999px;text-transform:capitalize;white-space:nowrap;background:rgba(148,163,184,.16);color:var(--text2);}',
      '.haa-scope .haa-pill.pending{background:rgba(247,201,79,.16);color:var(--warn,#f7c94f);}',
      '.haa-scope .haa-pill.onleave{background:#fae8ff;color:#a21caf;}',
      '.haa-scope .haa-pill.approved,.haa-scope .haa-pill.inoffice,.haa-scope .haa-pill.available{background:rgba(34,211,165,.16);color:var(--success,#22d3a5);}',
      '.haa-scope .haa-pill.rejected,.haa-scope .haa-pill.absent,.haa-scope .haa-pill.busy,.haa-scope .haa-pill.donotdisturb{background:rgba(247,95,79,.16);color:var(--danger,#f75f4f);}',
      /* every break-type status renders as the amber "In Break" pill */
      '.haa-scope .haa-pill.onbreak,.haa-scope .haa-pill.inbreak,.haa-scope .haa-pill.away,.haa-scope .haa-pill.coffeebreak{background:rgba(247,201,79,.16);color:var(--warn,#f7c94f);}',
      '.haa-scope .haa-pill.remote,.haa-scope .haa-pill.wfh{background:rgba(79,142,247,.18);color:var(--accent,#4f8ef7);}',
      '.haa-scope .haa-pill.offline{background:rgba(148,163,184,.16);color:var(--text3,#94a3b8);}',
      '.haa-scope .haa-pill.travelling{background:rgba(6,182,212,.16);color:#06b6d4;}',
      '.haa-scope .haa-pill.inameeting,.haa-scope .haa-pill.meeting{background:rgba(139,92,246,.18);color:#8b5cf6;}',
      '.haa-scope .haa-pill.invisible{background:rgba(148,163,184,.16);color:var(--text3);}',
      W + '.haa-wfh-review-highlight{animation:haa-wfh-review-highlight 2.5s ease-out;scroll-margin-top:16px;}',
      '@keyframes haa-wfh-review-highlight{0%,100%{box-shadow:0 0 0 0 rgba(49,94,234,0)}15%,65%{box-shadow:0 0 0 4px rgba(49,94,234,.28)}}',
      /* filters */
      '.haa-scope .haa-flt{background:var(--bg3);border:1px solid var(--border2);border-radius:8px;color:var(--text);font:inherit;font-size:11.5px;font-weight:600;padding:5px 8px;cursor:pointer;}',
      '.haa-scope .haa-flt:focus{border-color:var(--accent);outline:none;}',
      /* columned + scrollable tables (activity + team share the pattern) */
      '.haa-scope .haa-tbl{display:flex;flex-direction:column;background:var(--bg3);border:1px solid var(--border2);border-radius:10px;overflow:hidden;}',
      '.haa-scope .haa-scroll{max-height:300px;overflow-y:auto;}',
      '.haa-scope .haa-head,.haa-scope .haa-tr{display:grid;align-items:center;gap:12px;padding:8px 12px;}',
      '.haa-scope .haa-head{position:sticky;top:0;background:var(--bg3);z-index:1;font-size:10px;font-weight:700;letter-spacing:.5px;text-transform:uppercase;color:var(--text3);border-bottom:1px solid var(--border2);}',
      '.haa-scope .haa-tr{border-bottom:1px solid var(--border2);font-size:12.5px;color:var(--text2);}',
      '.haa-scope .haa-tr:last-child{border-bottom:none;}',
      A + ' .haa-head,' + A + ' .haa-tr{grid-template-columns:1fr auto 1fr;}',
      A + ' .c-event{justify-self:center;text-align:center;}',
      A + ' .haa-dot{justify-self:end;}',
      T + ' .haa-head,' + T + ' .haa-tr{grid-template-columns:1fr 1fr 1fr;}',
      T + ' .c-status{justify-self:center;text-align:center;}',
      T + ' .haa-tr .c-status{justify-self:stretch;display:flex;align-items:center;justify-content:center;}',
      T + ' .haa-tr .c-status .haa-pill{display:inline-flex;align-items:center;justify-content:center;width:88px;height:24px;padding:0 6px;box-sizing:border-box;}',
      '.haa-scope .haa-tr .c-nm,.haa-scope .haa-tr .c-ev{color:var(--text);font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      T + ' .haa-tr .c-nm{display:flex;align-items:center;gap:8px;}',
      '.haa-scope .haa-avwrap{position:relative;display:inline-flex;flex-shrink:0;}',
      '.haa-scope .haa-av{width:26px;height:26px;border-radius:50%;display:flex;align-items:center;',
      'justify-content:center;color:#fff;font-size:10.5px;font-weight:700;letter-spacing:.2px;}',
      /* The dot itself is drawn by hrms-status.js; this only rings it in the
         table's own colour so it reads as sitting on the avatar. */
      '.haa-scope .haa-avwrap .hrms-presence-dot{width:9px;height:9px;border:2px solid var(--bg3);}',
      '.haa-scope .haa-tr .c-loc{color:var(--text3);font-size:11px;font-weight:400;}',
      '.haa-scope .haa-tr .c-tm{color:var(--text3);}',
      '.haa-scope .haa-tr .c-since{color:var(--text3);text-align:right;font-size:11.5px;}',
      '.haa-scope .haa-dot{width:9px;height:9px;border-radius:50%;justify-self:center;}',
      '@media(max-width:520px){' + W + ' .haa-row{grid-template-columns:1fr;}}',
      /* raise-a-ticket button row */
      '.haa-scope .haa-btnrow{display:flex;gap:10px;flex-wrap:wrap;align-items:center;}',
      '.haa-scope .haa-btn-alt{background:var(--bg3);color:var(--text);border:1px solid var(--border2);}',
      /* attendance-ticket modal */
      '.hat-back{position:fixed;inset:0;z-index:100000;background:rgba(0,0,0,.55);display:flex;align-items:flex-start;justify-content:center;padding:32px 16px;overflow:auto;}',
      '.hat-modal{background:var(--surface,#fff);color:var(--text);border:1px solid var(--border2);border-radius:16px;width:100%;max-width:560px;padding:22px;font-family:var(--font,Arial,Helvetica,sans-serif);box-shadow:0 24px 60px rgba(0,0,0,.35);}',
      '.hat-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:14px;}',
      '.hat-title{font-size:17px;font-weight:800;color:var(--text);}',
      '.hat-count{font-size:11.5px;font-weight:700;color:var(--text3);background:var(--bg3);border:1px solid var(--border2);border-radius:999px;padding:4px 11px;white-space:nowrap;}',
      '.hat-f{margin-bottom:12px;display:flex;flex-direction:column;gap:5px;}',
      '.hat-f label{font-size:11px;font-weight:700;color:var(--text3);text-transform:uppercase;letter-spacing:.4px;}',
      '.hat-req{color:var(--danger,#f75f4f);}',
      '.hat-in{background:var(--bg3);border:1px solid var(--border2);border-radius:9px;color:var(--text);font:inherit;font-size:13px;padding:9px 11px;outline:none;box-sizing:border-box;width:100%;}',
      '.hat-in:focus{border-color:var(--accent);}',
      'textarea.hat-in{min-height:64px;resize:vertical;}',
      '.hat-note{font-size:12px;color:var(--text2);background:var(--bg3);border:1px solid var(--border2);border-left:3px solid var(--accent);border-radius:8px;padding:9px 11px;margin-bottom:12px;}',
      '.hat-block{font-size:12.5px;color:var(--text2);background:var(--bg3);border:1px solid var(--border2);border-radius:9px;padding:12px 13px;margin-bottom:6px;}',
      '.hat-file{font-size:12px;color:var(--text2);}',
      '.hat-preview{margin-top:8px;}',
      '.hat-preview img{max-width:100%;max-height:180px;border-radius:9px;border:1px solid var(--border2);display:block;}',
      '.hat-mf{display:flex;justify-content:flex-end;gap:10px;margin-top:8px;}',
      '.hat-mf button{border:none;border-radius:9px;font:inherit;font-size:13px;font-weight:700;padding:9px 16px;cursor:pointer;}',
      '.hat-mf .ok{background:var(--accent);color:#fff;}',
      '.hat-mf .cx{background:rgba(127,127,127,.18);color:var(--text);}',
      '.hat-mf button:disabled{opacity:.55;cursor:not-allowed;}',
      '.hat-msg{font-size:11.5px;font-weight:600;min-height:14px;margin-top:8px;}',
      '.hat-msg.ok{color:var(--success,#22d3a5);}.hat-msg.err{color:var(--danger,#f75f4f);}',
      '.hat-reason{font-style:italic;}',
      '.hat-proofview{max-width:640px;}',
      '.hat-proofimg{max-height:70vh;overflow:auto;border-radius:10px;border:1px solid var(--border2);}',
      '.hat-proofimg img{width:100%;display:block;}',
      '.hat-loading,.hat-err{padding:20px;text-align:center;color:var(--text2);font-size:13px;}',
      '.haa-scope .haa-tr-click{cursor:pointer;}',
      '.haa-scope .haa-tr-click:hover{background:rgba(127,127,127,.10);}',
      '.hat-emp{max-width:520px;}',
      '.hat-clockrow{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin:6px 0 12px;}',
      '.hat-clock{background:var(--bg3);border:1px solid var(--border2);border-radius:10px;padding:10px 12px;}',
      '.hat-cl{font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.4px;color:var(--text3);}',
      '.hat-cv{font-size:16px;font-weight:800;color:var(--text);margin-top:2px;}',
      '.hat-hrs{display:flex;gap:18px;font-size:12px;color:var(--text3);margin-bottom:6px;}',
      '.hat-hrs b{color:var(--text);font-weight:700;}',
      '.hat-badge{font-size:10.5px;font-weight:800;padding:4px 10px;border-radius:999px;background:rgba(148,163,184,.16);color:var(--text2);white-space:nowrap;}',
      '.hat-badge.ok{background:rgba(34,197,94,.16);color:#22c55e;}',
      '.hat-log{display:grid;grid-template-columns:auto 1fr auto;gap:10px;align-items:center;font-size:12.5px;padding:7px 2px;border-bottom:1px solid var(--border2);}',
      '.hat-lt{color:var(--text);font-weight:700;white-space:nowrap;}',
      '.hat-le{color:var(--text2);}',
      '.hat-ll{color:var(--text3);font-size:11px;text-align:right;}',
      '.hat-punchlist{max-height:230px;overflow:auto;}',
      '.hat-punch{display:grid;grid-template-columns:auto 1fr auto;gap:10px;align-items:center;font-size:12.5px;padding:8px 2px;border-bottom:1px solid var(--border2);}',
      '.hat-pt{color:var(--text);font-weight:700;white-space:nowrap;}',
      '.hat-pl{color:var(--text3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.hat-pin{background:none;border:none;cursor:pointer;color:var(--accent,#4f8ef7);padding:4px;display:inline-flex;}',
      '.hat-pin:hover{opacity:.65;}',
      '.hat-empty2{color:var(--text3);font-size:12px;padding:12px 2px;text-align:center;}',
      '.hat-mapmodal{max-width:520px;}',
      '.hat-map{position:relative;height:260px;border-radius:10px;overflow:hidden;border:1px solid var(--border2);background:var(--bg3);}',
      '.hat-mkr{position:absolute;left:50%;top:50%;transform:translate(-50%,-100%);pointer-events:none;filter:drop-shadow(0 2px 3px rgba(0,0,0,.4));}',
      '.hat-mapfallback{display:flex;align-items:center;justify-content:center;height:100%;color:var(--text3);font-size:13px;}',
      '.hat-coord{font-size:11px;color:var(--text3);margin:6px 0;text-align:center;}',
      '.hat-mf a.ok{text-decoration:none;display:inline-block;}',
      '.haa-scope .haa-title-ctrls{display:flex;gap:8px;align-items:center;}',
      '.haa-scope .haa-search{background:var(--bg3);border:1px solid var(--border2);border-radius:8px;color:var(--text);font:inherit;font-size:11.5px;font-weight:500;padding:5px 9px;width:130px;max-width:42vw;text-transform:none;letter-spacing:normal;}',
      '.haa-scope .haa-search:focus{border-color:var(--accent);outline:none;}',
      '.haa-scope .haa-search::placeholder{color:var(--text3);}',
      'body.hrms-checkin-page .card,body.hrms-checkin-page .card *,body.hrms-checkin-page .haa-scope,body.hrms-checkin-page .haa-scope *{font-family:Arial,Helvetica,sans-serif!important;}',
      /* UI redesign: slim empty states (no tall blank boxes) */
      '.haa-scope .haa-empty{display:flex;align-items:center;justify-content:center;gap:8px;padding:11px 13px;font-size:12.5px;color:var(--text3);background:var(--bg3);border:1px dashed var(--border2);border-radius:10px;}',
      '.haa-scope .haa-tbl:has(.haa-empty){border:none;background:transparent;}',
      '.haa-scope .haa-tbl:has(.haa-empty) .haa-head{display:none;}',
      '.haa-scope .haa-list .haa-empty{justify-content:flex-start;text-align:left;}',
      /* UI redesign: subtle accent + polish on our cards */
      'body.hrms-checkin-page .haa-scope.card{position:relative;overflow:hidden;}',
      'body.hrms-checkin-page .haa-scope.card::before{content:"";position:absolute;left:0;top:0;bottom:0;width:3px;background:linear-gradient(180deg,var(--accent,#4f8ef7),var(--success,#22d3a5));opacity:.85;}',
      /* UI redesign: overtime + break as compact chips instead of stacked lines */
      '#' + ID.ot + ',#' + ID.brk + '{display:none;}',
      '#' + ID.stats + '{display:grid;grid-template-columns:repeat(3,1fr);gap:9px;width:100%;max-width:430px;margin:12px auto 0;}',
      '#' + ID.stats + ' .haa-ci-stat{background:var(--bg3);border:1px solid var(--border2);border-radius:11px;padding:10px 8px;text-align:center;cursor:pointer;}',
      '#' + ID.stats + ' .haa-ci-work{border-top:3px solid var(--accent,#4f8ef7);}',
      '#' + ID.stats + ' .haa-ci-ot{border-top:3px solid var(--warn,#f7c94f);}',
      '#' + ID.stats + ' .haa-ci-brk{border-top:3px solid #8b5cf6;}',
      '#' + ID.stats + ' .haa-ci-v{display:block;font-size:17px;font-weight:800;color:var(--text);font-variant-numeric:tabular-nums;}',
      '#' + ID.stats + ' .haa-ci-l{display:block;font-size:9px;font-weight:700;letter-spacing:.5px;text-transform:uppercase;color:var(--text3);margin-top:3px;}',
      /* UI redesign: compact the check-in card (remove big gaps around the clock) */
      'body.hrms-checkin-page .haa-ci-card{display:flex!important;flex-direction:column!important;align-items:stretch!important;gap:8px!important;padding:13px!important;text-align:center!important;}',
      'body.hrms-checkin-page .haa-ci-card .rowbtns,body.hrms-checkin-page .haa-ci-card [class*="flex"]{justify-content:center!important;}',
      'body.hrms-checkin-page .haa-ci-card > *{width:100%!important;max-width:430px!important;margin-left:auto!important;margin-right:auto!important;box-sizing:border-box!important;}',
      'body.hrms-checkin-page .haa-ci-card *{margin-top:0!important;margin-bottom:0!important;}',
      'body.hrms-checkin-page .haa-ci-clock{font-size:31px!important;line-height:1.03!important;letter-spacing:.5px;text-align:center!important;}',
      /* unified check-in grid and card alignment */
      'body.hrms-checkin-page{overflow-x:hidden;}'
      + 'body.hrms-checkin-page .haa-scope.card{min-width:0;box-sizing:border-box;}'
      + 'body.hrms-checkin-page .card,body.hrms-checkin-page .haa-scope.card{max-width:100%;}'
      + 'body.hrms-checkin-page .haa-scope .haa-title{min-height:20px;box-sizing:border-box;}'
      + 'body.hrms-checkin-page .haa-scope .haa-tbl{width:100%;min-width:0;}'
      + 'body.hrms-checkin-page .haa-scope .haa-scroll{width:100%;min-width:0;overflow-x:auto;}'
      + 'body.hrms-checkin-page .haa-scope .haa-li{min-width:0;box-sizing:border-box;}'
      + 'body.hrms-checkin-page .haa-scope .haa-li-actions{min-width:0;flex-wrap:wrap;}'
      + 'body.hrms-checkin-page .haa-scope input,body.hrms-checkin-page .haa-scope textarea,body.hrms-checkin-page .haa-scope button{max-width:100%;box-sizing:border-box;}'
      + '@media(max-width:900px){'
      + 'body.hrms-checkin-page .card,body.hrms-checkin-page .haa-scope.card{width:100%!important;height:auto!important;min-height:0!important;}'
      + 'body.hrms-checkin-page .haa-ci-card>*,body.hrms-checkin-page .haa-scope>*{max-width:100%!important;}'
      + '#' + ID.wfh + '{padding:13px!important;}'
      + '#' + ID.wfh + ' .haa-row{grid-template-columns:minmax(0,1fr) minmax(0,1fr)!important;}'
      + '#' + ID.wfh + ' .haa-wfh-stats{gap:6px!important;margin-bottom:12px!important;}'
      + '#' + ID.wfh + ' .haa-stat{padding:8px 3px!important;min-width:0!important;}'
      + '#' + ID.wfh + ' input,' + '#' + ID.wfh + ' textarea{width:100%!important;min-width:0!important;}'
      + '#' + ID.team + ' .haa-head,' + '#' + ID.team + ' .haa-tr{grid-template-columns:minmax(120px,1.5fr) minmax(70px,1fr) minmax(55px,.7fr)!important;}'
      + '#' + ID.act + ' .haa-head,' + '#' + ID.act + ' .haa-tr{grid-template-columns:minmax(65px,.7fr) minmax(115px,1.4fr) minmax(24px,.3fr)!important;}'
      + '#' + ID.regz + '{width:100%!important;}'
      + '#' + ID.regz + ' .hrg-row{width:100%!important;box-sizing:border-box!important;}'
      + '}',
      /* UI redesign: mobile responsiveness */
      '@media(max-width:600px){'
        + 'body.hrms-checkin-page .haa-ci-card{gap:7px;padding:11px;}'
        + 'body.hrms-checkin-page .haa-ci-clock{font-size:clamp(22px,7vw,28px)!important;}'
        + '#' + ID.stats + '{max-width:none;gap:7px;}'
        + '#' + ID.stats + ' .haa-ci-stat{padding:8px 5px;}'
        + '#' + ID.stats + ' .haa-ci-v{font-size:14px;}'
        + '.haa-scope .haa-title{font-size:13px;}'
        + '#' + ID.team + ' .haa-title{flex-wrap:wrap;row-gap:8px;}'
        + '#' + ID.team + ' .haa-title-ctrls{flex:1 1 100%;min-width:0;}'
        + '#' + ID.team + ' .haa-search{flex:1 1 auto;width:auto;max-width:none;min-width:0;}'
        + '#' + ID.team + ' .haa-flt{flex:0 0 auto;max-width:50%;}'
        + '.haa-scope .haa-scroll{max-height:220px;}'
        + '#' + ID.wfh + '{height:auto!important;min-height:0!important;}'
        + '#' + ID.wfh + ' .haa-row{grid-template-columns:minmax(0,1fr)!important;}'
        + '#' + ID.wfh + ' .haa-stat{padding:8px 3px!important;}'
        + '#' + ID.wfh + ' .haa-li-actions{width:auto;max-width:100%;}'
        + '#' + ID.regz + ' .hrg-main{flex-basis:100%!important;}'
      + '}',
      /* missed punches / regularization card (ours, full width, top row) */
      '#' + ID.regz + ' .hrg-sec + .hrg-sec{margin-top:14px;}',
      '#' + ID.regz + ' .hrg-row{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;background:var(--bg3);border:1px solid var(--border);border-left:3px solid var(--warn,#f7c94f);border-radius:10px;padding:10px 12px;margin-bottom:8px;}',
      '#' + ID.regz + ' .hrg-row.overdue{border-left-color:var(--danger,#f75f4f);}',
      '#' + ID.regz + ' .hrg-row.queue{border-left-color:var(--accent,#4f8ef7);}',
      '#' + ID.regz + ' .hrg-main{flex:1 1 260px;min-width:0;}',
      '#' + ID.regz + ' .hrg-what{font-size:13px;font-weight:700;color:var(--text);}',
      '#' + ID.regz + ' .hrg-msg{font-size:12px;color:var(--text2);margin-top:2px;}',
      '#' + ID.regz + ' .hrg-meta{font-size:11.5px;color:var(--text3);margin-top:3px;}',
      '#' + ID.regz + ' .hrg-due{font-weight:700;color:var(--warn,#f7c94f);}',
      '#' + ID.regz + ' .hrg-due.overdue{color:var(--danger,#f75f4f);}',
      '#' + ID.regz + ' .hrg-acts{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}',
      '#' + ID.regz + ' .hrg-note{background:var(--bg2);border:1px solid var(--border);border-radius:7px;color:var(--text);font:inherit;font-size:11.5px;padding:5px 8px;width:150px;max-width:100%;}',
      '#' + ID.regz + ' .hrg-note::placeholder{color:var(--text3);}',
      '#' + ID.regz + ' .hrg-btn{background:var(--accent,#4f8ef7);color:#fff;border:none;border-radius:8px;padding:7px 14px;font-size:12px;font-weight:700;cursor:pointer;}',
      '#' + ID.regz + ' .hrg-btn:disabled{opacity:.55;cursor:not-allowed;}',
      '.haa-scope .haa-pill.late,.haa-scope .haa-pill.overdue{background:rgba(247,95,79,.16);color:var(--danger,#f75f4f);}',
      '.hrg-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px;}',
      '.hrg-cur{font-size:11px;color:var(--text3);font-weight:400;text-transform:none;letter-spacing:normal;}',
      '@media(max-width:520px){.hrg-grid{grid-template-columns:1fr;}#' + ID.regz + ' .hrg-note{width:100%;}}'
    ].join('');
    var st = document.createElement('style');
    st.id = ID.style; st.textContent = css;
    document.head.appendChild(st);
  }

  /* ── locate the app's cards ───────────────────────────────────────────── */
  function cardContaining(re) {
    var els = document.querySelectorAll('.card, [class*="card"]');
    for (var i = 0; i < els.length; i++) {
      if (re.test(els[i].textContent || '')) {
        var card = els[i], p = card.parentElement;
        while (p && p.className && /(^|\s)card(\s|$)/.test(p.className)) { card = p; p = p.parentElement; }
        return card;
      }
    }
    return null;
  }
  function clockCard()    { return cardContaining(/Working hours today/i); }
  function reactActTeam() { return cardContaining(/Today.s Activity Log/i); }

  /* ── Work From Home card ──────────────────────────────────────────────── */
  function buildWfhCard() {
    var card = document.createElement('div');
    card.id = ID.wfh; card.className = 'card haa-scope';
    card.innerHTML =
      '<div class="haa-title">Work From Home</div>' +
      '<div class="haa-wfh-stats">' +
        '<div class="haa-stat pending"><span class="haa-stat-v" id="haa-c-pending">0</span><span class="haa-stat-l">Pending</span></div>' +
        '<div class="haa-stat approved"><span class="haa-stat-v" id="haa-c-approved">0</span><span class="haa-stat-l">Approved</span></div>' +
        '<div class="haa-stat rejected"><span class="haa-stat-v" id="haa-c-rejected">0</span><span class="haa-stat-l">Rejected</span></div>' +
      '</div>' +
      '<form class="haa-form" id="haa-form" autocomplete="off">' +
        '<div class="haa-row">' +
          '<label>From<input type="date" id="haa-from" required></label>' +
          '<label>To<input type="date" id="haa-to" required></label>' +
        '</div>' +
        '<label>Reason<textarea id="haa-reason" placeholder="Optional — why do you need to work from home?"></textarea></label>' +
        '<button type="submit" class="haa-btn" id="haa-submit">Request WFH</button>' +
        '<span class="haa-msg" id="haa-msg"></span>' +
      '</form>' +
      '<div class="haa-list-title">My WFH requests</div>' +
      '<ul class="haa-list" id="haa-list"><li class="haa-empty">Loading…</li></ul>' +
      '<div id="haa-approvals" style="display:none">' +
        '<div class="haa-list-title">Pending approvals (team)</div>' +
        '<ul class="haa-list" id="haa-appr-list"></ul>' +
      '</div>' +
      '<div id="haa-offsite" style="display:none">' +
        '<div class="haa-list-title">Off-site check-ins awaiting approval</div>' +
        '<ul class="haa-list" id="haa-off-list"></ul>' +
      '</div>';
    card.querySelector('#haa-from').value = todayIso();
    card.querySelector('#haa-to').value = todayIso();
    card.querySelector('#haa-form').addEventListener('submit', function (e) { e.preventDefault(); submitWfh(card); });
    return card;
  }

  /* ── our Today's Activity Log card ────────────────────────────────────── */
  function buildActivityCard() {
    var card = document.createElement('div');
    card.id = ID.act; card.className = 'card haa-scope';
    card.innerHTML =
      '<div class="haa-title">Today\'s Activity Log' +
        '<select class="haa-flt" id="haa-act-flt">' +
          '<option value="all">All events</option>' +
          '<option value="attendance">Check in / out</option>' +
          '<option value="break">Breaks</option>' +
          '<option value="remote">Remote / office</option>' +
        '</select></div>' +
      '<div class="haa-tbl">' +
        '<div class="haa-head"><span>Time</span><span class="c-event">Event</span><span></span></div>' +
        '<div class="haa-scroll"><div id="haa-act-list"><div class="haa-empty">Loading…</div></div></div>' +
      '</div>';
    card.querySelector('#haa-act-flt').addEventListener('change', function (e) { state.actFilter = e.target.value; renderActivity(); });
    return card;
  }

  /* ── our Team Status Now card ─────────────────────────────────────────── */
  function buildTeamCard() {
    var card = document.createElement('div');
    card.id = ID.team; card.className = 'card haa-scope';
    card.innerHTML =
      '<div class="haa-title">Employee Status Now' +
        '<span class="haa-title-ctrls">' +
        '<input type="text" class="haa-search" id="haa-team-search" placeholder="Search name…" autocomplete="off">' +
        '<select class="haa-flt" id="haa-team-flt">' +
          '<option value="all">All</option>' +
          '<option value="in office">In Office</option>' +
          '<option value="in break">In Break</option>' +
          '<option value="remote">Remote</option>' +
          '<option value="leave">Leave</option>' +
          '<option value="absent">Not checked in</option>' +
        '</select></span></div>' +
      '<div class="haa-tbl">' +
        '<div class="haa-head"><span>Employee</span><span class="c-status">Status</span><span style="text-align:right">Since</span></div>' +
        '<div class="haa-scroll"><div id="haa-team-list"><div class="haa-empty">Loading…</div></div></div>' +
      '</div>';
    card.querySelector('#haa-team-flt').addEventListener('change', function (e) { state.teamFilter = e.target.value; renderTeam(); });
    var tsearch = card.querySelector('#haa-team-search');
    if (tsearch) tsearch.addEventListener('input', function (e) { state.teamSearch = e.target.value; renderTeam(); });
    var tlist = card.querySelector('#haa-team-list');
    if (tlist) tlist.addEventListener('click', function (e) {
      var row = e.target.closest && e.target.closest('.haa-tr-click'); if (!row) return;
      var em = row.getAttribute('data-email'); if (em) openEmployeeDetail(em, row.getAttribute('data-name'));
    });
    return card;
  }

  /* ── overtime inside the check-in card ────────────────────────────────── */
  // otVal is cached so a re-created line restores instantly without re-fetching
  // (the check-in card re-renders on the live clock).
  var otVal = null;
  var brkVal = null;
  var workVal = null;

  /* Working / Overtime / Break totals as a compact 3-chip row inside the
     check-in card (replaces the old stacked text lines; matches the mockup).
     Values come from the single /api/attendance/today fetch below. */
  function ensureStatRow(clock) {
    var row = document.getElementById(ID.stats);
    if (!row) {
      row = document.createElement('div');
      row.id = ID.stats;
      row.className = 'haa-ci-stats';
      row.innerHTML =
        '<div class="haa-ci-stat haa-ci-work"><span class="haa-ci-v" id="haa-work-val"></span><span class="haa-ci-l">Working</span></div>' +
        '<div class="haa-ci-stat haa-ci-ot"><span class="haa-ci-v" id="haa-ot-val"></span><span class="haa-ci-l">Overtime</span></div>' +
        '<div class="haa-ci-stat haa-ci-brk"><span class="haa-ci-v" id="haa-brk-val"></span><span class="haa-ci-l">Break</span></div>';
    }
    if (row.parentElement !== clock) clock.appendChild(row); // keep it last
    var w = document.getElementById('haa-work-val'), wt = (workVal == null ? '…' : workVal); if (w && w.textContent !== wt) w.textContent = wt;
    var o = document.getElementById('haa-ot-val'),   ot = (otVal   == null ? '…' : otVal);   if (o && o.textContent !== ot) o.textContent = ot;
    var b = document.getElementById('haa-brk-val'),  bt = (brkVal  == null ? '…' : brkVal);  if (b && b.textContent !== bt) b.textContent = bt;
  }

  /* Hide the app's own "Working hours today: Xh Ym" line, now that Working is a
     chip. Scoped to the check-in card, matched tightly, re-applied each tick. */
  function hideReactWorkingLine(clock) {
    var all = clock.querySelectorAll('div, p, span');
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (el.id === ID.stats || (el.closest && el.closest('#' + ID.stats))) continue;
      var t = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (/^Working hours today[:\s]/i.test(t) && t.length < 40) { el.style.display = 'none'; return; }
    }
  }

  /* Tag the live-clock element so CSS can size it responsively. React swaps
     this node every second, so we re-tag each tick (cheap, idempotent). */
  function tagClock(clock) {
    if (clock.querySelector('.haa-ci-clock:not(.haa-tz-clock)')) return;
    var kids = clock.querySelectorAll('div, span, h1, h2, h3, p');
    for (var i = 0; i < kids.length; i++) {
      if (kids[i].children.length || kids[i].classList.contains('haa-tz-clock')) continue;
      var t = (kids[i].textContent || '').trim();
      if (/^\d{1,2}:\d{2}:\d{2}$/.test(t)) { kids[i].classList.add('haa-ci-clock'); return; }
    }
  }

  /* ── data ─────────────────────────────────────────────────────────────── */
  /* The app's own clock ticks in the browser's zone. When Settings > General
     names a different business timezone, show that clock instead (it is the
     one check-ins are stamped in) and hide React's. React swaps its clock
     node every second, so this runs on every tick; the override is a sibling
     node and survives the swap. */
  function dateLineOf(el) {
    var n = el && el.nextElementSibling;
    return (n && /^[A-Z][a-z]+day, /.test((n.textContent || '').trim())) ? n : null;
  }
  function paintTzClock(clock) {
    var C = window.HRMSCompany;
    var reactClock = clock.querySelector('.haa-ci-clock:not(.haa-tz-clock)');
    var mine = clock.querySelector('.haa-tz-clock');
    var mineDate = clock.querySelector('.haa-tz-date');
    var differs = !!(C && C.tzDiffers && C.tzDiffers());
    if (!differs || !reactClock) {
      if (mine && mine.parentNode) mine.parentNode.removeChild(mine);
      if (mineDate && mineDate.parentNode) mineDate.parentNode.removeChild(mineDate);
      if (reactClock) { reactClock.style.display = ''; var rd0 = dateLineOf(reactClock); if (rd0) rd0.style.display = ''; }
      return;
    }
    if (!mine) {
      mine = document.createElement(reactClock.tagName);
      mine.className = reactClock.className + ' haa-tz-clock';
      mine.setAttribute('style', reactClock.getAttribute('style') || '');
      mine.title = 'Business time (' + C.timezone() + ')';
      reactClock.parentNode.insertBefore(mine, reactClock);
    }
    reactClock.style.display = 'none';
    var t = C.timeString();
    if (mine.textContent !== t) mine.textContent = t;
    var rd = dateLineOf(reactClock);
    if (rd) {
      rd.style.display = 'none';
      if (!mineDate) {
        mineDate = document.createElement(rd.tagName);
        mineDate.className = (rd.className ? rd.className + ' ' : '') + 'haa-tz-date';
        mineDate.setAttribute('style', rd.getAttribute('style') || '');
        rd.parentNode.insertBefore(mineDate, rd);
      }
      var ds = C.dateString() + ' · ' + C.timezone();
      if (mineDate.textContent !== ds) mineDate.textContent = ds;
    }
  }

  // Today's row from the server. It only carries what the server has
  // stamped: workedMinutes is written at check-out, breakMinutes when a break
  // ends. While the employee is checked in the tiles must tick, so the row is
  // kept here and the live values are derived from it every second.
  var todayRec = null;
  function parseLocal(s) {
    if (!s) return NaN;
    var t = Date.parse(String(s).replace(' ', 'T'));
    return isNaN(t) ? NaN : t;
  }
  // Is a break open right now? The server says so (onBreak / breakStartedAt);
  // a response without those fields falls back to today's activity log.
  function breakState() {
    if (todayRec && typeof todayRec.onBreak === 'boolean') {
      return { on: todayRec.onBreak, since: parseLocal(todayRec.breakStartedAt) };
    }
    var on = false, since = NaN;
    (activityData || []).slice()
      .sort(function (a, b) { return parseLocal(a.at) - parseLocal(b.at); })
      .forEach(function (r) {
        var ty = String(r.type || r.event || '').toLowerCase();
        if (/break.?start/.test(ty)) { on = true; since = parseLocal(r.at); }
        else if (/break.?end/.test(ty)) { on = false; since = NaN; }
      });
    return { on: on, since: since };
  }
  // Mirrors the server's check-out maths (attendance_check_out in api/views.py):
  // working = earlier sessions + this session minus its breaks; overtime = working minus the shift's
  // threshold, which the server sends as overtimeAfterMinutes.
  function liveMinutes() {
    var rec = todayRec || {};
    var now = Date.now();
    // The server's checkedIn already means "a session is open": it stays true when
    // someone checks out and checks in again the same day, although checkOut then
    // still holds the EARLIER session's time. Also requiring !rec.checkOut left the
    // Working tile frozen at the stored minutes for the rest of that day.
    var checkedIn = !!rec.checkedIn;
    var inAt = parseLocal(rec.checkIn);
    var brk = breakState();
    var onBreak = checkedIn && brk.on;
    var brkNow = (onBreak && !isNaN(brk.since)) ? Math.max(0, (now - brk.since) / 60000) : 0;
    var breakMin = (rec.breakMinutes || 0) + brkNow;
    // Earlier sessions today (closed) + the running one minus only its own
    // breaks — the same sum the server makes at check-out.
    var prior = Number(rec.priorWorkedMinutes) || 0;
    var sessionBreak = Math.max(0, breakMin - (Number(rec.breaksBeforeSessionMinutes) || 0));
    var worked = (checkedIn && !isNaN(inAt))
      ? prior + Math.max(0, (now - inAt) / 60000 - sessionBreak)
      : (rec.workedMinutes || 0);
    var threshold = (rec.overtimeAfterMinutes != null) ? Number(rec.overtimeAfterMinutes) : 540;
    var ot;
    if (!checkedIn) {
      ot = rec.overtimeMinutes || 0;
    } else if (rec.overtimeMode === 'shift-end') {
      // Overtime = time worked after the shift's end, counting on until the
      // employee checks out. The server says how much there was when it
      // answered (rec.overtimeBaseMinutes); from then on every minute counts,
      // except while on a break — and nothing before the shift has ended.
      var endAt = parseLocal(rec.shiftEndAt);
      var from = Math.max(rec._fetchedAt || now, isNaN(endAt) ? 0 : endAt);
      ot = (Number(rec.overtimeBaseMinutes) || 0) + (onBreak ? 0 : Math.max(0, (now - from) / 60000));
    } else {
      ot = Math.max(0, worked - threshold);
    }
    return { work: Math.floor(worked), ot: Math.floor(ot), brk: Math.floor(breakMin), live: checkedIn, onBreak: onBreak };
  }
  function ensureLiveStyle() {
    if (document.getElementById('haa-live-style')) return;
    var st = document.createElement('style');
    st.id = 'haa-live-style';
    st.textContent =
      '#' + ID.stats + '.haa-live .haa-ci-work .haa-ci-l::after,' +
      '#' + ID.stats + '.haa-onbreak .haa-ci-brk .haa-ci-l::after' +
      '{content:"";display:inline-block;width:6px;height:6px;border-radius:50%;margin-left:5px;vertical-align:middle;background:#22c55e;animation:haa-live-pulse 1.6s infinite;}' +
      '#' + ID.stats + '.haa-onbreak .haa-ci-work .haa-ci-l::after{display:none;}' +
      '#' + ID.stats + '.haa-onbreak .haa-ci-brk .haa-ci-l::after{background:#f59e0b;animation-name:haa-break-pulse;}' +
      '@keyframes haa-live-pulse{0%{box-shadow:0 0 0 0 rgba(34,197,94,.5);}70%{box-shadow:0 0 0 6px rgba(34,197,94,0);}100%{box-shadow:0 0 0 0 rgba(34,197,94,0);}}' +
      '@keyframes haa-break-pulse{0%{box-shadow:0 0 0 0 rgba(245,158,11,.5);}70%{box-shadow:0 0 0 6px rgba(245,158,11,0);}100%{box-shadow:0 0 0 0 rgba(245,158,11,0);}}';
    document.head.appendChild(st);
  }
  function paintLive() {
    var v = liveMinutes();
    workVal = fmtMins(v.work); otVal = fmtMins(v.ot); brkVal = fmtMins(v.brk);
    var wel = document.getElementById('haa-work-val'); if (wel && wel.textContent !== workVal) wel.textContent = workVal;
    var oel = document.getElementById('haa-ot-val');   if (oel && oel.textContent !== otVal)   oel.textContent = otVal;
    var bel = document.getElementById('haa-brk-val');  if (bel && bel.textContent !== brkVal)  bel.textContent = brkVal;
    var row = document.getElementById(ID.stats);
    if (row) {
      ensureLiveStyle();
      row.classList.toggle('haa-live', v.live);
      row.classList.toggle('haa-onbreak', v.onBreak);
    }
  }
  // Loads today's row; paintLive() then ticks the tiles from it.
  function loadOvertime() {
    var em = actorEmail(); if (!em) return;
    api('/api/attendance/today?email=' + encodeURIComponent(em))
      .then(function (rec) {
        todayRec = Array.isArray(rec) ? (rec[0] || {}) : (rec || {});
        todayRec._fetchedAt = Date.now();
        paintLive();
      })
      .catch(function () {
        if (!todayRec) todayRec = {};
        paintLive();
      });
  }
  var activityData = [];
  function loadActivity() {
    var em = (actorEmail() || '').trim().toLowerCase();
    var url = em ? ('/api/attendance/events?email=' + encodeURIComponent(em)) : '/api/attendance/events';
    // The server already filters by ?email=. When this person has no events yet
    // (before their first check-in) the answer is simply an empty list: the old
    // fallback asked for EVERY employee's events and filtered them here, which
    // on a busy morning was the heaviest call on the page.
    api(url)
      .then(function (rows) { activityData = Array.isArray(rows) ? rows : []; })
      .then(function () { renderActivity(); })
      .catch(function () { var l = document.getElementById('haa-act-list'); if (l) l.innerHTML = '<div class="haa-empty">Could not load activity.</div>'; });
  }
  function actCategory(r) {
    var t = (r.type || r.event || '').toLowerCase();
    if (/remote|office|home|wfh/.test(t)) return 'remote';
    if (/break/.test(t)) return 'break';
    if (/check|in|out|clock/.test(t)) return 'attendance';
    return 'other';
  }
  function dotColor(c) {
    return ({ success: 'var(--success,#22d3a5)', warn: 'var(--warn,#f7c94f)', danger: 'var(--danger,#f75f4f)', accent: 'var(--accent,#4f8ef7)' })[c] || 'var(--text3)';
  }
  // Always a human activity label — never a raw slug and never the person's
  // name. Keyed on the raw type first (the field that is never polluted),
  // then any proper server label, then a humanised fallback.
  function eventLabel(r) {
    var raw = String(r.type || r.event || '').toLowerCase();
    var MAP = { 'check-in': 'Check In', 'check-out': 'Check Out', 'break-start': 'Break Start',
      'break-end': 'Break End', 'remote-switch': 'Remote Switch', 'office-switch': 'Office Switch',
      'auto-checkout-departure': 'Auto Check Out', 'hr-edit': 'HR Edit' };
    if (MAP[raw]) return MAP[raw];
    if (r.event && String(r.event).toLowerCase() !== raw) return r.event;
    return raw ? raw.replace(/[-_]/g, ' ').replace(/\b\w/g, function (c) { return c.toUpperCase(); }) : '—';
  }
  function renderActivity() {
    var l = document.getElementById('haa-act-list'); if (!l) return;
    var f = state.actFilter;
    var rows = activityData.filter(function (r) { return f === 'all' || actCategory(r) === f; });
    if (!rows.length) { l.innerHTML = '<div class="haa-empty">No matching activity today.</div>'; return; }
    l.innerHTML = rows.map(function (r) {
      var loc = r.location && r.location !== '—' ? '<div class="c-loc">' + esc(r.location) + '</div>' : '';
      return '<div class="haa-tr"><span class="c-tm">' + esc(r.time || '—') + '</span>' +
        '<span class="c-event"><span class="c-ev">' + esc(eventLabel(r)) + '</span>' + loc + '</span>' +
        '<span class="haa-dot" style="background:' + dotColor(r.color) + '"></span></div>';
    }).join('');
  }

  /* A face for each row. Nobody here has uploaded a photo, so this draws the
     same initials circle the rest of the app uses, coloured from the email so
     one person keeps one colour wherever they appear. The wrapper carries
     data-hrms-presence, which hrms-status.js paints a live dot onto: the row
     already spells the status out, and the dot makes the panel scannable. */
  function avatarInitials(name, email) {
    var src = String(name || email || '').trim();
    if (!src) return '?';
    var parts = src.split(/[\s._-]+/).filter(Boolean);
    var a = (parts[0] || '')[0] || '';
    var b = (parts.length > 1 ? parts[parts.length - 1][0] : '') || '';
    return (a + b).toUpperCase();
  }
  var AV_COLORS = ['#4f8ef7', '#7c5cfc', '#22d3a5', '#f7954f', '#f75f4f', '#06b6d4', '#8b5cf6', '#f7c94f'];
  function avatarColor(key) {
    var t = String(key || ''), h = 0;
    for (var i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) >>> 0;
    return AV_COLORS[h % AV_COLORS.length];
  }
  function avatarHtml(r) {
    var em = String(r.email || '');
    return '<span class="haa-avwrap"' + (em ? ' data-hrms-presence="' + esc(em) + '"' : '') + '>' +
      '<span class="haa-av" style="background:' + avatarColor(em || r.name) + '">' +
      esc(avatarInitials(r.name, em)) + '</span></span>';
  }

  var teamData = [];
  function loadTeam(hard) {
    // hrms-status.js owns the one shared fetch of this list (it also needs it
    // for the presence dots), so the two never ask separately.
    var get = window.__hrmsTeamRows
      ? window.__hrmsTeamRows(hard === false ? 'soft' : 'hard')
      : api('/api/attendance/team');
    get
      .then(function (rows) { teamData = Array.isArray(rows) ? rows : []; renderTeam(); })
      .catch(function () { var l = document.getElementById('haa-team-list'); if (l) l.innerHTML = '<div class="haa-empty">Could not load team status.</div>'; });
  }
  function renderTeam() {
    var l = document.getElementById('haa-team-list'); if (!l) return;
    var f = state.teamFilter;
    var q = (state.teamSearch || '').trim().toLowerCase();
    var rows = teamData.filter(function (r) {
      if (q && String(r.name || r.email || '').toLowerCase().indexOf(q) === -1) return false;
      if (f === 'all') return true;
      var s = String(r.status || '').toLowerCase();
      if (f === 'remote') return /remote|home|wfh/.test(s);
      return s.indexOf(f) !== -1;
    });
    if (!rows.length) { l.innerHTML = '<div class="haa-empty">' + (q ? 'No employee matches your search.' : 'No one matches this filter.') + '</div>'; return; }
    l.innerHTML = rows.map(function (r) {
      var status = String(r.status || 'Absent'), cls = status.toLowerCase().replace(/\s+/g, '');
      var leaveStatus = String(r.leaveStatus || '').toLowerCase();
      var approvedLeave = leaveStatus === 'approved';
      var statusLabel = approvedLeave ? 'Leave' : (status === 'Absent' ? 'Not checked in' : status);
      var statusClass = approvedLeave ? 'onleave' : (status === 'Absent' ? 'offline' : cls);
      var leaveNote = leaveStatus === 'pending'
        ? '<span class="haa-pill pending">Leave pending</span>'
        : '';
      return '<div class="haa-tr haa-tr-click" data-email="' + esc(r.email || '') + '" data-name="' + esc(r.name || r.email || '') + '"><span class="c-nm">' + avatarHtml(r) + esc(r.name || r.email || '—') + '</span>' +
        '<span class="c-status"><span class="haa-pill ' + esc(statusClass) + '">' + esc(statusLabel) + '</span>' + leaveNote + '</span>' +
        '<span class="c-since">' + esc(r.since || '—') + '</span></div>';
    }).join('');
    // Every poll and every filter change replaces these nodes, so the dots are
    // being painted onto brand-new elements each time.
    if (window.__hrmsPresence) window.__hrmsPresence.paint();
  }

  function updateWfhCounts(rows) {
    var c = { pending: 0, approved: 0, rejected: 0 };
    rows.forEach(function (r) {
      var s = String(r.status || '').toLowerCase();
      if (s in c) c[s]++;
    });
    ['pending', 'approved', 'rejected'].forEach(function (k) {
      var el = document.getElementById('haa-c-' + k); if (el) el.textContent = c[k];
    });
  }

  function loadWfh() {
    var em = actorEmail();
    var list = document.getElementById('haa-list'); if (!list) return;
    if (!em) { list.innerHTML = '<li class="haa-empty">Sign in to view your requests.</li>'; return; }
    api('/api/attendance/wfh?email=' + encodeURIComponent(em))
      .then(function (rows) {
        rows = Array.isArray(rows) ? rows : [];
        updateWfhCounts(rows);
        var wf = state.wfhFilter;
        if (wf) rows = rows.filter(function (r) { return String(r.status || 'Pending').toLowerCase() === wf; });
        if (!rows.length) { list.__haaHtml = null; list.innerHTML = '<li class="haa-empty">' + (wf ? 'No ' + wf + ' WFH requests.' : 'No WFH requests yet.') + '</li>'; return; }
        var html = (wf ? rows : rows.slice(0, 8)).map(function (r) {
          var status = String(r.status || 'Pending'), cls = status.toLowerCase().replace(/\s+/g, '');
          var approved = /approved/i.test(status);
          var range = esc(r.fromDate || '—') + ' → ' + esc(r.toDate || '—') + (r.days ? ' · ' + esc(r.days) + 'd' : '');
          return '<li class="haa-li"><span>' + range + '</span><div class="haa-li-actions">' +
            (approved ? '<button class="haa-switch" data-switch="1">Switch to WFH</button>' : '') +
            '<span class="haa-pill ' + esc(cls) + '">' + esc(status) + '</span></div></li>';
        }).join('');
        // The page re-fetches every few seconds; rebuilding identical markup would
        // replace the buttons under the pointer and can swallow a click.
        if (list.__haaHtml === html) return;
        list.__haaHtml = html;
        list.innerHTML = html;
        list.querySelectorAll('[data-switch]').forEach(function (b) { b.addEventListener('click', switchToWfh); });
      })
      .catch(function () { list.__haaHtml = null; list.innerHTML = '<li class="haa-empty">Could not load requests.</li>'; });
  }

  /* Card click-throughs: Working/Break -> Today's Activity Log (filtered),
     Overtime -> the Overtime & Comp-off page, WFH counts -> My WFH requests. */
  function smoothTo(el, color) {
    if (!el) return;
    var HL = window.HRMSHighlight;   // the clicked card's accent colour on the box it opens
    if (HL && color) { HL.apply(el, color); return; }
    try { el.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (_) { el.scrollIntoView(); }
  }
  function cardColor(el) { return window.HRMSHighlight ? window.HRMSHighlight.accentOf(el) : ''; }
  function setActFilter(v, color) {
    state.actFilter = v;
    var sel = document.getElementById('haa-act-flt'); if (sel) sel.value = v;
    renderActivity();
    smoothTo(document.getElementById(ID.act), color);
  }
  function setWfhFilter(v, color) {
    state.wfhFilter = v;
    var list = document.getElementById('haa-list');
    var title = list && list.previousElementSibling;
    if (title && title.classList.contains('haa-list-title')) {
      title.innerHTML = 'My WFH requests' + (v ? ' · ' + esc(v.charAt(0).toUpperCase() + v.slice(1)) +
        '<button type="button" class="haa-wfh-clear" data-wfh-clear="1">Show all</button>' : '');
    }
    if (list) list.__haaHtml = null;
    loadWfh();
    if (v) smoothTo(list, color);
  }
  document.addEventListener('click', function (e) {
    var t = e.target && e.target.closest ? e.target : null;
    if (!t) return;
    if (t.closest('[data-wfh-clear]')) { setWfhFilter(''); return; }
    var chip = t.closest('#' + ID.stats + ' .haa-ci-stat');
    if (chip) {
      if (chip.classList.contains('haa-ci-work')) setActFilter('all', cardColor(chip));
      else if (chip.classList.contains('haa-ci-brk')) setActFilter('break', cardColor(chip));
      else if (chip.classList.contains('haa-ci-ot')) {
        // another page: hand the colour over, hrms-overtime.js highlights "My overtime"
        if (window.HRMSHighlight) window.HRMSHighlight.handoff('ot-mine', cardColor(chip));
        if (window.HRMSSidecar && window.HRMSSidecar.go) window.HRMSSidecar.go('/attendance/overtime?tab=mine');
        else location.href = '/attendance/overtime?tab=mine';
      }
      return;
    }
    var st = t.closest('#' + ID.wfh + ' .haa-stat');
    if (st) {
      var k = ['pending', 'approved', 'rejected'].filter(function (x) { return st.classList.contains(x); })[0];
      if (k) setWfhFilter(k, cardColor(st));
    }
  });

  var isApprover = null;
  function checkApprover(cb) {
    if (isApprover !== null) { cb(isApprover); return; }
    var em = actorEmail();
    if (!em) { isApprover = false; cb(false); return; }
    api('/api/me/permissions?email=' + encodeURIComponent(em))
      .then(function (p) {
        // attendance.approve_wfh, not settings.manage: approving a day at home
        // used to require the company-configuration permission, which also
        // carries the SMTP credentials and the pay cycle. The server checks the
        // new code, so this has to as well or the panel shows buttons that 403.
        var perms = (p && Array.isArray(p.permissions)) ? p.permissions : [];
        isApprover = !!(p && (p.superAdmin || perms.indexOf('attendance.approve_wfh') !== -1));
        cb(isApprover);
      })
      .catch(function () { isApprover = false; cb(false); });
  }
  function loadApprovals() {
    var box = document.getElementById('haa-approvals'); if (!box) return;
    checkApprover(function (ok) {
      if (!ok) { box.style.display = 'none'; return; }
      api('/api/attendance/wfh')
        .then(function (rows) {
          var pending = (Array.isArray(rows) ? rows : []).filter(function (r) { return /pending/i.test(String(r.status || '')); });
          var list = document.getElementById('haa-appr-list'); if (!list) return;
          box.style.display = pending.length ? '' : 'none';
          if (!pending.length) { list.__haaHtml = null; list.innerHTML = ''; return; }
          var html = pending.map(function (r) {
            return '<li class="haa-li"><span><span class="haa-who">' + esc(r.employee || r.email || '—') + '</span>' +
              '<div class="haa-sub">' + esc(r.fromDate || '—') + ' → ' + esc(r.toDate || '—') + (r.days ? ' · ' + esc(r.days) + 'd' : '') + '</div></span>' +
              '<div class="haa-li-actions">' +
                '<button class="haa-appr-btn approve" data-appr="' + esc(r.id) + '">Approve</button>' +
                '<button class="haa-appr-btn reject" data-rej="' + esc(r.id) + '">Reject</button>' +
              '</div></li>';
          }).join('');
          if (list.__haaHtml === html) return;     // unchanged: leave the buttons alone
          list.__haaHtml = html;
          list.innerHTML = html;
          list.querySelectorAll('[data-appr]').forEach(function (b) { b.addEventListener('click', function () { decide('approve', b.getAttribute('data-appr'), b); }); });
          list.querySelectorAll('[data-rej]').forEach(function (b) { b.addEventListener('click', function () { decide('reject', b.getAttribute('data-rej'), b); }); });
        })
        .catch(function () { box.style.display = 'none'; });
    });
  }
  /* Off-site check-ins awaiting HR. A check-in from outside the office is
     recorded as Pending and the approvers are only sent a notification; the
     queue itself lived in the Attendance Settings pop-up, so nothing showed up
     on this page. Same shape as the WFH approvals above: shown to anyone who
     may decide (attendance.approve_offsite), re-fetched by the page's refresh
     and decided in place. The list is only rebuilt when it changed, so a click
     is never lost to a refresh. */
  var isOffsiteApprover = null;
  function checkOffsiteApprover(cb) {
    if (isOffsiteApprover !== null) { cb(isOffsiteApprover); return; }
    var em = actorEmail();
    if (!em) { isOffsiteApprover = false; cb(false); return; }
    api('/api/me/permissions?email=' + encodeURIComponent(em))
      .then(function (p) {
        var perms = (p && Array.isArray(p.permissions)) ? p.permissions : [];
        isOffsiteApprover = !!(p && (p.superAdmin || perms.indexOf('attendance.approve_offsite') !== -1));
        cb(isOffsiteApprover);
      })
      .catch(function () { isOffsiteApprover = false; cb(false); });
  }
  function loadOffsite() {
    var box = document.getElementById('haa-offsite'); if (!box) return;
    checkOffsiteApprover(function (ok) {
      if (!ok) { box.style.display = 'none'; return; }
      api('/api/attendance/location-reviews?status=Pending')
        .then(function (rows) {
          rows = Array.isArray(rows) ? rows : [];
          var list = document.getElementById('haa-off-list'); if (!list) return;
          box.style.display = rows.length ? '' : 'none';
          if (!rows.length) { list.__haaHtml = null; list.innerHTML = ''; return; }
          var html = rows.map(function (r) {
            var when = esc(r.date || '') + (r.checkIn ? ' · ' + esc(String(r.checkIn).slice(11, 16)) : '');
            return '<li class="haa-li"><span><span class="haa-who">' + esc(r.employee || r.email || '—') + '</span>' +
              '<div class="haa-sub">' + when + '</div>' +
              (r.reason ? '<div class="haa-sub">“' + esc(r.reason) + '”</div>' : '') + '</span>' +
              '<div class="haa-li-actions">' +
                '<button class="haa-appr-btn approve" data-oapp="' + esc(r.id) + '">Approve</button>' +
                '<button class="haa-appr-btn reject" data-orej="' + esc(r.id) + '">Reject</button>' +
              '</div></li>';
          }).join('');
          if (list.__haaHtml === html) return;
          list.__haaHtml = html;
          list.innerHTML = html;
          list.querySelectorAll('[data-oapp]').forEach(function (b) { b.addEventListener('click', function () { decideOffsite('Approved', b.getAttribute('data-oapp'), b); }); });
          list.querySelectorAll('[data-orej]').forEach(function (b) { b.addEventListener('click', function () { decideOffsite('Rejected', b.getAttribute('data-orej'), b); }); });
        })
        .catch(function () { box.style.display = 'none'; });
    });
  }
  function decideOffsite(decision, id, btn) {
    if (!id) return;
    var li = btn.closest('.haa-li');
    if (li) li.querySelectorAll('button').forEach(function (b) { b.disabled = true; });
    api('/api/attendance/location-reviews', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: Number(id), decision: decision }) })
      .then(function () { loadOffsite(); window.dispatchEvent(new CustomEvent('hrmsAttendanceSynced', { detail: {} })); })
      .catch(function () { if (li) li.querySelectorAll('button').forEach(function (b) { b.disabled = false; }); });
  }
  function decide(action, id, btn) {
    if (!id) return;
    var li = btn.closest('.haa-li');
    if (li) li.querySelectorAll('button').forEach(function (b) { b.disabled = true; });
    api('/api/attendance/wfh/' + action + '/', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId: Number(id) }) })
      .then(function () { loadApprovals(); loadWfh(); })
      .catch(function () { if (li) li.querySelectorAll('button').forEach(function (b) { b.disabled = false; }); });
  }

  /* ── actions ──────────────────────────────────────────────────────────── */
  function submitWfh(card) {
    var em = actorEmail();
    var msg = card.querySelector('#haa-msg'), btn = card.querySelector('#haa-submit');
    var fromDate = card.querySelector('#haa-from').value, toDate = card.querySelector('#haa-to').value;
    var reason = card.querySelector('#haa-reason').value;
    msg.className = 'haa-msg';
    if (!em) { msg.textContent = 'Please sign in first.'; msg.className = 'haa-msg err'; return; }
    if (!fromDate || !toDate) { msg.textContent = 'Pick both dates.'; msg.className = 'haa-msg err'; return; }
    if (toDate < fromDate) { msg.textContent = 'The end date is before the start date.'; msg.className = 'haa-msg err'; return; }
    btn.disabled = true; btn.textContent = 'Submitting…';
    api('/api/attendance/wfh/submit/', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: em, fromDate: fromDate, toDate: toDate, reason: reason }) })
      .then(function () { msg.textContent = 'Request submitted — your admin has been notified.'; msg.className = 'haa-msg ok'; card.querySelector('#haa-reason').value = ''; loadWfh(); })
      .catch(function (err) { msg.textContent = err.message || 'Could not submit the request.'; msg.className = 'haa-msg err'; })
      .then(function () { btn.disabled = false; btn.textContent = 'Request WFH'; });
  }
  function switchToWfh(e) {
    var btn = e.currentTarget, em = actorEmail(); if (!em) return;
    btn.disabled = true; btn.textContent = 'Switching…';
    api('/api/attendance/events', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: em, employee: actorName(), event: 'remote-switch', location: 'Home' }) })
      .then(function () { window.dispatchEvent(new CustomEvent('hrmsAttendanceSynced', { detail: {} })); btn.textContent = 'Working from home ✓'; setTimeout(function () { loadTeam(); loadActivity(); }, 400); })
      .catch(function (err) {
        btn.disabled = false; btn.textContent = 'Switch to WFH';
        // The server refuses remote without an approved WFH request (or the
        // attendance.remote grant). Say why instead of silently resetting.
        var m = (err && err.message) || 'Could not switch to remote.';
        if (!showAttMsg(m, 'err') && window.alert) window.alert(m);
      });
  }

  /* ---- Missed punch / Regularize (one feature: hrms-regularize.js) ----
   * The card is ours (full width, top row); its content — the entry button,
   * flagged days with deadlines, the employee's requests of every kind and
   * the manager / HR approval queue — is window.HRMSRegularize's panel, the
   * same one the Leave page shows. The old "Attendance tickets" pop-up and
   * the inline regularization form are gone: every entry point opens
   * HRMSRegularize.open(). */
  function buildRegzCard() {
    var card = document.createElement('div');
    card.id = ID.regz; card.className = 'card haa-scope';
    card.innerHTML = '<div id="hrg-mount"></div>';
    mountRegz(card);
    return card;
  }
  function mountRegz(card) {
    var el = card.querySelector('#hrg-mount');
    if (!el || el.__hrzMounted) return;
    if (window.HRMSRegularize) { el.__hrzMounted = true; window.HRMSRegularize.mount(el); return; }
    var tries = 0, t = setInterval(function () {      // the module loads (defer) before us; belt and braces
      if (window.HRMSRegularize || ++tries > 50) {
        clearInterval(t);
        if (window.HRMSRegularize && document.documentElement.contains(el)) { el.__hrzMounted = true; window.HRMSRegularize.mount(el); }
      }
    }, 100);
  }
  function loadRegz() { if (window.HRMSRegularize) window.HRMSRegularize.load(true); }
  function openTicketModal() { if (window.HRMSRegularize) window.HRMSRegularize.open({}); }

  /* --- Employee attendance detail popup (opened from Team Status) --- */
  function openEmployeeDetail(email, name) {
    if (!email) return;
    ensureStyle();
    var back = document.createElement('div');
    back.className = 'hat-back haa-scope';
    back.innerHTML = '<div class="hat-modal hat-emp"><div class="hat-loading">Loading...</div></div>';
    back.addEventListener('click', function (e) { if (e.target === back) back.remove(); });
    document.body.appendChild(back);
    api('/api/attendance/day-detail?email=' + encodeURIComponent(email))
      .then(function (d) { renderEmployeeDetail(back, d, name); })
      .catch(function (err) {
        var m = back.querySelector('.hat-modal');
        if (m) m.innerHTML = '<div class="hat-err">' + esc((err && err.message) || 'Could not load attendance.') + '</div><div class="hat-mf"><button class="cx" data-close="1">Close</button></div>';
        var c = m && m.querySelector('[data-close]'); if (c) c.onclick = function () { back.remove(); };
      });
  }

  function renderEmployeeDetail(back, d, fallbackName) {
    var m = back.querySelector('.hat-modal'); if (!m) return;
    var name = d.employee || fallbackName || d.email || 'Employee';
    var badge = d.onTime ? '<span class="hat-badge ok">ON TIME</span>'
      : (d.status ? '<span class="hat-badge">' + esc(String(d.status).toUpperCase()) + '</span>' : '');
    var logs = (d.events || []).filter(function (e) { return /check/.test(e.event || ''); }).map(function (e) {
      return '<div class="hat-log"><span class="hat-lt">' + esc(e.time || '') + '</span>' +
        '<span class="hat-le">' + esc(e.label || e.event || '') + '</span>' +
        '<span class="hat-ll">' + esc(e.location || '') + '</span></div>';
    }).join('') || '<div class="hat-empty2">No clock events for this day.</div>';
    var punches = (d.punches || []).map(function (p) {
      return '<div class="hat-punch"><span class="hat-pt">' + esc(p.time || '') + '</span>' +
        '<span class="hat-pl"' + (p.approximate ? ' title="The device reported this position only to about ' + esc(Math.round((p.accuracy || 0) / 100) / 10) + ' km, so it may not be where you were."' : '') + '>' + esc(p.label || 'Location recorded') +
          (p.approximate && !/^Approximate/.test(p.label || '') ? ' <span style="font-size:10px;font-weight:700;padding:1px 6px;border-radius:99px;background:rgba(245,158,11,.16);color:#b45309">approximate</span>' : '') + '</span>' +
        '<button class="hat-pin" data-lat="' + esc(p.latitude) + '" data-lng="' + esc(p.longitude) + '" data-label="' + esc(p.label || '') + '" data-time="' + esc(p.time || '') + '" title="View location">' + PIN_SVG + '</button></div>';
    }).join('') || '<div class="hat-empty2">No location punches recorded' + (d.isSelf ? ' yet. They are captured hourly while you are checked in.' : ' for this day.') + '</div>';

    m.innerHTML =
      '<div class="hat-head"><div><div class="hat-title">' + esc(name) + '</div>' +
        '<div class="hat-sub">' + esc(d.date || '') + (d.shift && d.shift.name ? ' &middot; ' + esc(d.shift.name) : '') +
        (d.shift && d.shift.start ? ' (' + esc(d.shift.start) + ' - ' + esc(d.shift.end) + ')' : '') + '</div></div>' +
        badge + '</div>' +
      '<div class="hat-clockrow">' +
        '<div class="hat-clock"><div class="hat-cl">Check In</div><div class="hat-cv">' + esc(d.checkIn || '--') + '</div></div>' +
        '<div class="hat-clock"><div class="hat-cl">Check Out</div><div class="hat-cv">' + esc(d.checkOut || '--') + '</div></div>' +
      '</div>' +
      '<div class="hat-hrs"><span>Effective <b>' + fmtMins(d.effectiveMinutes || 0) + '</b></span>' +
        '<span>Gross <b>' + fmtMins(d.grossMinutes || 0) + '</b></span></div>' +
      '<div class="haa-list-title">Location punch (hourly)</div><div class="hat-punchlist">' + punches + '</div>' +
      '<div class="hat-mf">' +
        (d.isSelf ? '<button class="ok" data-raise="1">Raise Request</button>' : '') +
        '<button class="cx" data-close="1">Close</button></div>';

    m.querySelector('[data-close]').onclick = function () { back.remove(); };
    var rq = m.querySelector('[data-raise]');
    if (rq) rq.onclick = function () { back.remove(); openTicketModal(); };
    m.querySelectorAll('.hat-pin').forEach(function (b) {
      b.onclick = function () {
        openLocationMap(parseFloat(b.getAttribute('data-lat')), parseFloat(b.getAttribute('data-lng')), b.getAttribute('data-label'), b.getAttribute('data-time'));
      };
    });
  }

  /* --- OSM tile preview (no external library, same idea as the admin map) --- */
  function tilePreview(lat, lng, W, H) {
    var z = 16, T = 256;
    function wx(l) { return (l + 180) / 360 * Math.pow(2, z) * T; }
    function wy(la) { var r = la * Math.PI / 180; return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * Math.pow(2, z) * T; }
    var cx = wx(lng), cy = wy(lat), left = cx - W / 2, top = cy - H / 2, max = Math.pow(2, z);
    var x0 = Math.floor(left / T), x1 = Math.floor((left + W) / T);
    var y0 = Math.floor(top / T), y1 = Math.floor((top + H) / T);
    var imgs = '';
    for (var x = x0; x <= x1; x++) {
      for (var y = y0; y <= y1; y++) {
        if (y < 0 || y >= max) continue;
        var tx = ((x % max) + max) % max;
        var tileTpl = (window.__HRMS_CONFIG__ && window.__HRMS_CONFIG__.basemapTileUrl) ||
          'https://a.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}.png';
        var tileSrc = tileTpl.replace('{z}', z).replace('{x}', tx).replace('{y}', y);
        imgs += '<img alt="" src="' + tileSrc + '" style="position:absolute;width:256px;height:256px;left:' + (x * T - left) + 'px;top:' + (y * T - top) + 'px;">';
      }
    }
    return '<div style="position:absolute;inset:0;overflow:hidden;">' + imgs + '</div><div class="hat-mkr">' + PIN_BIG + '</div>';
  }

  function openLocationMap(lat, lng, label, time) {
    if (!isFinite(lat) || !isFinite(lng)) { if (window.alert) window.alert('No coordinates for this location.'); return; }
    ensureStyle();
    var gmap = 'https://www.google.com/maps?q=' + lat + ',' + lng;
    var v = document.createElement('div'); v.className = 'hat-back haa-scope'; v.style.zIndex = '100002';
    v.innerHTML = '<div class="hat-modal hat-mapmodal"><div class="hat-head"><div class="hat-title">Location</div></div>' +
      (label || time ? '<div class="hat-sub">' + esc(label || '') + (label && time ? ' &middot; ' : '') + esc(time || '') + '</div>' : '') +
      '<div class="hat-map" id="hat-map"></div>' +
      '<div class="hat-coord">' + lat.toFixed(5) + ', ' + lng.toFixed(5) + '</div>' +
      '<div class="hat-mf"><button class="cx" data-close="1">Close</button>' +
        '<a class="ok" href="' + gmap + '" target="_blank" rel="noopener">Open in maps</a></div></div>';
    v.addEventListener('click', function (e) { if (e.target === v || (e.target.closest && e.target.closest('[data-close]'))) v.remove(); });
    document.body.appendChild(v);
    var el = v.querySelector('#hat-map');
    if (el) {
      var W = el.clientWidth || 460, H = el.clientHeight || 260;
      try { el.innerHTML = tilePreview(lat, lng, W, H); }
      catch (_) { el.innerHTML = '<div class="hat-mapfallback">Preview unavailable - use Open in maps.</div>'; }
    }
  }

  /* --- location capture: fires ~hourly WHILE the tab is open ---------------
   * A single 1-hour setInterval is unreliable: browsers suspend/coalesce long
   * timers in background tabs, and getCurrentPosition is deferred while hidden,
   * so in practice it only ran on page load (i.e. on refresh). Instead we poll
   * every 5 minutes (and whenever the tab regains focus) and actually capture
   * only if an hour has elapsed since the last stored point. The elapsed check
   * uses localStorage so it survives reloads without double-storing, and the
   * server also throttles to hourly as a backstop. Requires the tab to be open
   * (a web page cannot capture location after the tab/app is closed). */
  var HOUR_MS = 60 * 60 * 1000;
  var geoBusy = false, geoRetryAt = 0, pendingTs = 0;
  /* A first precise reading away from where the session should be is only a
     suspicion: the server answers 'away_pending' and one confirmation reading
     is taken a few minutes later, outside the hourly grid. */
  var confirmAt = 0, confirming = false;
  function lastTsKey() { return 'hrms_loc_ts_' + (actorEmail() || ''); }
  function getLastTs() { try { return parseInt(localStorage.getItem(lastTsKey()) || '0', 10) || 0; } catch (_) { return 0; } }
  function setLastTs(t) { try { localStorage.setItem(lastTsKey(), String(t)); } catch (_) {} }

  /* The precise reading, not the first one. getCurrentPosition with
     enableHighAccuracy:false (and a 10-minute cache) answered with a WiFi/IP
     estimate kilometres out, and the reverse-geocoder then named whichever
     town that estimate landed in — someone at the same desk all evening was
     logged in two different towns. Watch for up to 12 s, keep the tightest
     fix, stop early once it is good (<= 50 m). */
  var PRECISE_M = 500;
  function bestFix(budget) {
    return new Promise(function (resolve) {
      var best = null, id = null, done = false;
      function finish() { if (done) return; done = true; try { if (id !== null) navigator.geolocation.clearWatch(id); } catch (_) {} resolve(best); }
      setTimeout(finish, budget + 1000);
      try {
        id = navigator.geolocation.watchPosition(function (p) {
          var acc = p.coords.accuracy;
          if (best && !(acc < best.accuracy)) return;
          best = { lat: p.coords.latitude, lng: p.coords.longitude, accuracy: acc };
          if (acc <= 50) finish();
        }, function () { if (!best) finish(); }, { enableHighAccuracy: true, maximumAge: 0, timeout: budget });
      } catch (_) { finish(); }
    });
  }

  function captureLocation() {
    var em = actorEmail();
    if (!em || !navigator.geolocation) { geoBusy = false; return; }
    bestFix(12000).then(function (pos) {
      if (!pos) { geoBusy = false; geoRetryAt = Date.now() + 10 * 60 * 1000; return; }
      var lat = pos.lat, lng = pos.lng, acc = pos.accuracy;
      var send = function (label) {
        api('/api/attendance/location-punch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: em, latitude: lat, longitude: lng, accuracy: acc, label: label || '' }) })
          .then(function (r) {
            var wasConfirm = confirming; confirming = false;
            if (r && r.stored && !wasConfirm) setLastTs(pendingTs || Date.now());
            else if (r && r.reason === 'not_checked_in') geoRetryAt = Date.now() + 30 * 60 * 1000;
            if (r && (r.state === 'away_pending' || (r.reason === 'too_soon' && r.recheckInMs))) {
              confirmAt = Date.now() + (r.recheckInMs || 300000);
              setTimeout(maybeCapture, (r.recheckInMs || 300000) + 500);
            } else if (r && r.stored) {
              confirmAt = 0;
            }
            if (r && r.state === 'away' && r.message) locationAlert('You appear to be elsewhere', r.message);
            if (r && r.state === 'ok') document.querySelectorAll('.haa-loc-alert').forEach(function (x) { x.remove(); });
          })
          .catch(function () {})
          .then(function () { geoBusy = false; });
      };
      // Only a precise reading gets a place name; the server labels the rest
      // "Approximate location".
      if (!(acc <= PRECISE_M)) { send(''); return; }
      try {
        fetch('https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=14&lat=' + lat + '&lon=' + lng, { headers: { 'Accept': 'application/json' } })
          .then(function (r) { return r.json(); })
          .then(function (j) { var a = (j && j.address) || {}; var city = a.city || a.town || a.village || a.suburb || a.county || ''; send([city, a.state || ''].filter(Boolean).join(', ')); })
          .catch(function () { send(''); });
      } catch (_) { send(''); }
    });
  }

  /* A banner that stays until dismissed (the bell gets the same message). */
  function locationAlert(title, body) {
    var el = document.createElement('div');
    el.className = 'haa-loc-alert';
    el.setAttribute('role', 'alert');
    el.setAttribute('style', 'position:fixed;bottom:24px;right:24px;z-index:100003;background:#7c2d12;color:#fff;padding:13px 16px;border-radius:10px;max-width:380px;' +
      "font-family:'Segoe UI',Arial,sans-serif;box-shadow:0 10px 34px rgba(0,0,0,.35);font-size:12.5px;line-height:1.5;");
    el.innerHTML = '<div style="display:flex;gap:10px;align-items:flex-start"><div style="flex:1"><div style="font-weight:700;font-size:13px;margin-bottom:3px">' + esc(title) + '</div>' + esc(body) + '</div>' +
      '<button type="button" aria-label="Dismiss" style="background:none;border:none;color:#fff;font-size:16px;cursor:pointer;line-height:1">&times;</button></div>';
    el.querySelector('button').addEventListener('click', function () { el.remove(); });
    document.body.appendChild(el);
  }

  function maybeCapture() {
    var em = actorEmail(); if (!em || geoBusy) return;
    var now = Date.now();
    if (now < geoRetryAt) return;
    if (confirmAt && now >= confirmAt) {               // the confirmation reading
      confirmAt = 0; confirming = true; geoBusy = true;
      captureLocation();
      return;
    }
    var last = getLastTs();
    // Fixed hourly cadence anchored to the first punch: a capture is due a
    // whole hour after the PREVIOUS SCHEDULED time, and we store that
    // scheduled time (not the completion time), so GPS/network latency and
    // the coarse 5-min poll cannot accumulate into drift (1h20m, etc.). Real
    // spacing stays >= 60 min, so the server's 55-min throttle is satisfied.
    if (last && (now - last) < HOUR_MS) return;        // not yet an hour since the last slot
    geoBusy = true;
    // The grid slot this capture represents: the first lands now; later ones
    // advance by whole hours from the last slot, snapping forward (never into
    // the future) if the tab was hidden across several hours.
    pendingTs = last ? Math.min(last + HOUR_MS * Math.floor((now - last) / HOUR_MS), now) : now;
    captureLocation();
  }

  var trackingStarted = false;
  function startLocationTracking() {
    if (trackingStarted || !actorEmail()) return;
    trackingStarted = true;
    setTimeout(maybeCapture, 5000);                 // first sample shortly after load
    setInterval(maybeCapture, 5 * 60 * 1000);       // re-check every 5 min; stores hourly
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') maybeCapture();
    });
    window.addEventListener('focus', maybeCapture);
  }

  function appendOrdered(grid, node, order) {
    if (node.parentElement !== grid) grid.appendChild(node);
  }
  function focusWfhCard() {
    if (!onCheckinPage() || location.hash !== '#' + ID.wfh) {
      wfhReviewFocusDone = false;
      return;
    }
    if (wfhReviewFocusDone) return;
    var card = document.getElementById(ID.wfh);
    if (!card) return;
    wfhReviewFocusDone = true;
    card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    card.classList.remove('haa-wfh-review-highlight');
    void card.offsetWidth;
    card.classList.add('haa-wfh-review-highlight');
  }
  function ensureLayout() {
    if (!onCheckinPage()) {
      wfhReviewFocusDone = false;
      document.body.classList.remove('hrms-checkin-page');
      [ID.wfh, ID.act, ID.team, ID.ot, ID.brk, ID.stats, ID.regz].forEach(function (id) { var el = document.getElementById(id); if (el && el.parentNode) el.parentNode.removeChild(el); });
      return;
    }
    var clock = clockCard();
    if (!clock) return;
    var grid = clock.parentElement;
    if (!grid) return;

    ensureStyle();
    if (!document.body.classList.contains('hrms-checkin-page')) document.body.classList.add('hrms-checkin-page');
    var haaNarrow = window.innerWidth <= 900;
    // Write only when something differs: every style/class write is a DOM
    // mutation that wakes the page-wide observers (this one, the chat dock,
    // the presence chart...), which used to keep this page busy forever.
    if (grid.style.display !== 'grid') grid.style.display = 'grid';
    if (grid.style.columnCount) grid.style.removeProperty('column-count');
    if (grid.style.gap !== '14px') grid.style.gap = '14px';

    // Overtime + break totals inside the check-in card (restored from cache; fetched once).
    if (!clock.classList.contains('haa-ci-card')) clock.classList.add('haa-ci-card');
    tagClock(clock);
    paintTzClock(clock);
    ensureStatRow(clock);
    hideReactWorkingLine(clock);
    if (otVal === null || brkVal === null || workVal === null) loadOvertime();

    // Hide the app's combined Activity+Team card (we render our own two).
    var reactCard = reactActTeam();
    if (reactCard && reactCard !== clock) reactCard.style.display = 'none';

    // Our three cards, appended at the end, arranged by CSS order:
    //   Check In (10) | Today's Activity Log (20)
    //   Work From Home (30) | Team Status Now (40)
    var act = document.getElementById(ID.act), freshAct = false;
    if (!act) { act = buildActivityCard(); freshAct = true; }
    appendOrdered(grid, act, '20');

    var wfh = document.getElementById(ID.wfh), freshWfh = false;
    if (!wfh) { wfh = buildWfhCard(); freshWfh = true; }
    appendOrdered(grid, wfh, '30');

    var team = document.getElementById(ID.team), freshTeam = false;
    if (!team) { team = buildTeamCard(); freshTeam = true; }
    appendOrdered(grid, team, '40');

    // Desktop: Check In and Activity occupy the left column, WFH is alongside
    // them on the right, and Missed Punch / Regularize is placed last as a
    // full-width card at the bottom of the page.
    var regz = document.getElementById(ID.regz), freshRegz = false;
    if (!regz) { regz = buildRegzCard(); freshRegz = true; }
    appendOrdered(grid, regz, '50');
    mountRegz(regz);

    var layoutSig = (haaNarrow ? 'n' : 'd') + [clock, act, wfh, team, regz].map(function (e) { return e.parentElement === grid ? 1 : 0; }).join('');
    var layoutDirty = grid.__haaSig !== layoutSig || grid.__haaClock !== clock || grid.style.display !== 'grid' || !clock.style.order && haaNarrow;
    if (!layoutDirty) { /* already laid out */ }
    else if (haaNarrow) {
      grid.__haaSig = layoutSig; grid.__haaClock = clock;
      grid.style.gridTemplateColumns = 'minmax(0,1fr)';
      grid.style.gridAutoRows = 'auto';
      grid.style.alignItems = 'start';
      [clock, act, wfh, team, regz].forEach(function (el) {
        el.style.gridColumn = '1';
        el.style.gridRow = '';
        el.style.alignSelf = 'stretch';
        el.style.width = '100%';
        el.style.maxWidth = '100%';
        el.style.minWidth = '0';
        el.style.boxSizing = 'border-box';
        el.style.height = '';
        el.style.marginBottom = '';
      });
      clock.style.order = '10';
      act.style.order = '20';
      wfh.style.order = '30';
      team.style.order = '40';
      regz.style.order = '50';
    } else {
      grid.__haaSig = layoutSig; grid.__haaClock = clock;
      grid.style.gridTemplateColumns = 'minmax(0,1fr) minmax(0,1fr)';
      grid.style.gridAutoRows = 'auto';
      grid.style.alignItems = 'stretch';
      [clock, act, wfh, team, regz].forEach(function (el) {
        var keep = (el === wfh || el === regz);
        if (!keep && el.style.width) el.style.width = '';
        if (!keep && el.style.maxWidth) el.style.maxWidth = '';
        if (el.style.minWidth) el.style.minWidth = '';
        if (el.style.boxSizing) el.style.boxSizing = '';
        if (el.style.breakInside) el.style.breakInside = '';
        if (el.style.webkitColumnBreakInside) el.style.webkitColumnBreakInside = '';
      });
      clock.style.order = ''; clock.style.marginBottom = ''; clock.style.gridColumn = '1'; clock.style.gridRow = '1'; clock.style.alignSelf = 'start';
      act.style.order = ''; act.style.marginBottom = ''; act.style.gridColumn = '1'; act.style.gridRow = '2'; act.style.alignSelf = 'stretch';
      team.style.order = ''; team.style.marginBottom = ''; team.style.gridColumn = '1'; team.style.gridRow = '3'; team.style.alignSelf = 'stretch';
      wfh.style.order = ''; wfh.style.marginBottom = ''; wfh.style.gridColumn = '2'; wfh.style.gridRow = '1 / span 3'; wfh.style.alignSelf = 'stretch'; wfh.style.width = '100%'; wfh.style.maxWidth = '100%'; wfh.style.height = '100%';
      regz.style.order = ''; regz.style.marginBottom = ''; regz.style.gridColumn = '1 / -1'; regz.style.gridRow = '4'; regz.style.alignSelf = 'stretch'; regz.style.width = '100%'; regz.style.maxWidth = '100%';
    }

    if (freshWfh) { loadWfh(); loadApprovals(); loadOffsite(); }
    if (freshAct) { loadActivity(); }
    if (freshTeam) { loadTeam(); }
    if (freshRegz) { /* HRMSRegularize.mount() loads it */ }
    focusWfhCard();
  }

  /* ── boot ─────────────────────────────────────────────────────────────── */
  function tick() { removeLegacyPortal(); ensureLayout(); }
  function start() {
    tick();
    var scheduled = false;
    new MutationObserver(function () {
      if (scheduled) return; scheduled = true;
      requestAnimationFrame(function () { scheduled = false; tick(); });
    }).observe(document.body, { childList: true, subtree: true });
    window.addEventListener('popstate', tick);
    var _rz; window.addEventListener('resize', function () { clearTimeout(_rz); _rz = setTimeout(function () { if (onCheckinPage()) ensureLayout(); }, 150); });
    // One check-in fires several events within moments of each other
    // (hrmsCheckinToggle, hrmsAttendanceSynced, hrmsContextUpdate, the click
    // handler below), and each used to run its own full set of requests. Collect
    // what is wanted for 300 ms and fetch each thing once.
    var refreshNeed = {}, refreshTimer = null;
    function refreshSoon(parts, delay) {
      parts.forEach(function (p) { refreshNeed[p] = true; });
      if (refreshTimer) return;
      refreshTimer = setTimeout(function () {
        var n = refreshNeed; refreshNeed = {}; refreshTimer = null;
        if (n.ot) loadOvertime();
        if (n.wfh) loadWfh();
        if (n.appr) loadApprovals();
        if (n.off) loadOffsite();
        if (n.act) loadActivity();
        if (n.team) loadTeam();
      }, delay || 300);
    }
    window.addEventListener('hrmsAttendanceSynced', function () { refreshSoon(['ot', 'wfh', 'appr', 'off', 'act', 'team']); });
    window.addEventListener('hrmsContextUpdate', function () { refreshSoon(['ot', 'wfh', 'appr', 'off', 'act', 'team']); });
    // The app's own Switch to Remote / Switch to Office post the same
    // remote-switch event our button does, and the server refuses it without
    // an approved WFH request. That card has nowhere to print the reason, so
    // it hands it to us; preventDefault() tells it we displayed the message
    // and it should not alert on top of us.
    window.addEventListener('hrmsAttendanceEventFailed', function (e) {
      var msg = (e.detail && e.detail.message) || 'Could not complete that action.';
      if (onCheckinPage() && showAttMsg(msg, 'err')) e.preventDefault();
    });
    // Check-in toggled (topbar switch) → refresh totals + team status + activity.
    window.addEventListener('hrmsCheckinToggle', function () { refreshSoon(['ot', 'team', 'act']); });
    function refreshLive() {
      if (document.hidden || !onCheckinPage()) return;
      if (document.getElementById(ID.team)) { loadTeam(false); loadActivity(); loadOvertime(); }
    }
    // Requests and approvals change when someone ELSE acts (an approver decides,
    // an employee asks). They were only fetched when the page opened, so every
    // change needed a reload. Poll them while the page is visible, and refresh
    // everything the moment the tab is shown again.
    function refreshRequests() {
      if (document.hidden || !onCheckinPage() || !document.getElementById(ID.wfh)) return;
      loadWfh(); loadApprovals(); loadOffsite();
    }
    // Every browser used to poll in step (15 s and 5 s timers), so a crowd that
    // signed in together hit the server together. Same cadence, randomised per
    // browser and per round; the team list comes from the shared fetch in
    // hrms-status.js, so the 15 s round costs one cached request.
    function every(fn, base, spread) {
      (function loop() { setTimeout(function () { fn(); loop(); }, base + Math.random() * spread); })();
    }
    every(refreshLive, 15000, 6000);
    every(refreshRequests, 10000, 4000);
    document.addEventListener('visibilitychange', function () { if (!document.hidden) { refreshRequests(); refreshLive(); } });
    window.addEventListener('focus', function () { refreshRequests(); refreshLive(); });
    // Missed punches / regularizations: re-fetch every minute (the server
    // throttles detection to once a minute anyway), countdown every 30 s.
    function refreshRegz() { if (!document.hidden && onCheckinPage()) loadRegz(); }
    /* (HRMSRegularize polls + ticks its own countdowns while mounted) */
    window.addEventListener('focus', refreshRegz);
    window.addEventListener('hrmsAttendanceSynced', refreshRegz);
    // Tick the Working / Overtime / Break tiles once a second while checked
    // in, and refresh right after a Break / Remote / Office button in the
    // app's own card is used (the 30s poll is too slow to feel live).
    setInterval(function () {
      if (!onCheckinPage()) return;
      if (todayRec && document.getElementById(ID.stats)) paintLive();
      var ck = clockCard(); if (ck) paintTzClock(ck);
    }, 1000);
    document.addEventListener('click', function (e) {
      if (!onCheckinPage()) return;
      var btn = e.target && e.target.closest ? e.target.closest('button') : null;
      if (btn && /break|remote|office|check|clock/i.test(btn.textContent || '')) {
        setTimeout(function () { refreshSoon(['ot', 'act']); }, 1200);
      }
    }, true);
    startLocationTracking();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
