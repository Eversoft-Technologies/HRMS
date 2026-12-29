/*
 * hrms-interviews.js
 * ---------------------------------------------------------------------------
 * Enhances the Interview dashboard (/recruit/interview) of the pre-built
 * (minified) React app via the repo's no-rebuild injection pattern:
 *
 *   • "Upcoming Interviews" and "Recently Completed" cards get job-board-style
 *     filters (search + status/outcome), pagination and a scrollable list.
 *     We render our own list from /api/interviews and hide the app's rows.
 *   • A note (pencil) button is added to every "Recently Completed" row AND to
 *     every "Candidate Follow-up Status" row. Clicking it opens a note editor
 *     that persists to the candidate's interview via PATCH /api/interviews/:id
 *     (the same `notes` field the app's own note modal uses).
 *
 * All our own DOM, kept mounted by a MutationObserver so it survives React
 * re-renders. Identity + auth headers are attached by hrms-actor.js.
 */
(function () {
  'use strict';

  var IV_PATH = '/recruit/interview';
  /* One pager for every list in F2F Interview, the same as the Dashboard's employee directory:
     "10 / page", Prev, the current page number, Next. The size is remembered (localStorage) and is
     also read by the app's own lists (index bundle), so all panels agree. */
  var PAGE_SIZES = [10, 25, 50];
  function loadPageSize() {
    try { var v = parseInt(localStorage.getItem('hrms_f2f_page_size'), 10); if (PAGE_SIZES.indexOf(v) !== -1) return v; } catch (_) {}
    return 10;
  }
  var PAGE = loadPageSize();
  function pagerHtml(total, page, size) {
    var pages = Math.max(1, Math.ceil(total / size));
    var from = total ? page * size + 1 : 0, to = Math.min(page * size + size, total);
    return '<div class="hrms-dir-pagination hrms-iv-dirpager">' +
      '<div class="hrms-iv-pg-count">Showing ' + from + '\u2013' + to + ' of ' + total + '</div>' +
      '<div class="hrms-dir-pagination-controls">' +
        '<label class="hrms-dir-page-size"><select data-pg="size" aria-label="Rows per page">' +
          PAGE_SIZES.map(function (n) { return '<option value="' + n + '"' + (n === size ? ' selected' : '') + '>' + n + ' / page</option>'; }).join('') +
        '</select></label>' +
        '<button type="button" class="hrms-dir-page-btn" data-pg="prev" aria-label="Previous page"' + (page <= 0 ? ' disabled' : '') + '>Prev</button>' +
        '<span class="hrms-dir-page-current" aria-current="page">' + (page + 1) + '</span>' +
        '<button type="button" class="hrms-dir-page-btn" data-pg="next" aria-label="Next page"' + (page >= pages - 1 ? ' disabled' : '') + '>Next</button>' +
      '</div></div>';
  }
  // wires a pager's three controls; size changes go through setPageSize (all lists follow)
  function wirePager(el, onPrev, onNext) {
    var prev = el.querySelector('[data-pg="prev"]'), next = el.querySelector('[data-pg="next"]'), sel = el.querySelector('[data-pg="size"]');
    if (prev) prev.addEventListener('click', onPrev);
    if (next) next.addEventListener('click', onNext);
    if (sel) sel.addEventListener('change', function () { setPageSize(Number(sel.value)); });
  }
  var STYLE_ID = 'hrms-iv-style';

  var DATA = [];            // /api/interviews cache
  var loaded = false, loading = false;
  var state = {
    up:   { q: '', status: 'All', page: 0 },
    done: { q: '', outcome: 'All', page: 0 }
  };

  /* ── helpers ──────────────────────────────────────────────────────────── */
  function onPage() { return location.pathname.replace(/\/+$/, '').indexOf(IV_PATH) === 0; }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function api(path, opts) {
    return fetch(path, opts).then(function (r) {
      return r.text().then(function (t) {
        var d = null;
        if (t) { try { d = JSON.parse(t); } catch (_) { d = t; } }
        if (!r.ok) throw new Error((d && (d.error || d.detail || d.message)) || ('Request failed (' + r.status + ')'));
        return d;
      });
    });
  }
  function session() { try { return JSON.parse(localStorage.getItem('hrms_session') || '{}') || {}; } catch (_) { return {}; } }
  function actorEmail() { return session().email || ''; }
  function actorName() { var s = session(); return s.name || s.fullName || ''; }
  function initialsOf(iv) {
    if (iv.initials) return iv.initials;
    var parts = String(iv.name || '').trim().split(/\s+/);
    return ((parts[0] || '')[0] || '') + ((parts[1] || '')[0] || '');
  }
  function findById(id) { for (var i = 0; i < DATA.length; i++) if (DATA[i].id === id) return DATA[i]; return null; }
  function findByEmail(email) {
    var e = String(email || '').trim().toLowerCase();
    if (!e) return null;
    for (var i = 0; i < DATA.length; i++) {
      if (String(DATA[i].email || '').trim().toLowerCase() === e) return DATA[i];
    }
    return null;
  }
  function findByName(name) {
    var n = String(name || '').trim().toLowerCase();
    if (!n) return null;
    for (var i = 0; i < DATA.length; i++) if (String(DATA[i].name || '').trim().toLowerCase() === n) return DATA[i];
    return null;
  }

  /* ── icons ────────────────────────────────────────────────────────────── */
  var PENCIL =
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor"' +
    ' stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';

  /* ── styles ───────────────────────────────────────────────────────────── */
  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var css = [
      // ── Email Preview as a full-height right drawer ──────────────────────
      // !important throughout: React sets these as inline styles on every
      // render, and inline styles otherwise win over a stylesheet.
      // Right-hand drawer, full viewport height.
      // ── Email Preview — centred modal (matches the design mockup) ─────────
      // The overlay centres its single child; we restore the default flex
      // behaviour React uses so the modal floats in the middle of the screen.
      '.hrms-eml-ovl{align-items:center!important;justify-content:center!important;padding:20px!important;}',
      // The modal itself: fixed width, rounded, scrollable, no drawer side-effects.
      '.hrms-eml-drawer{width:min(680px,96vw)!important;max-width:96vw!important;height:auto!important;',
      '  max-height:92vh!important;border-radius:18px!important;margin:auto!important;',
      '  display:flex!important;flex-direction:column!important;overflow:hidden!important;padding:0!important;',
      '  box-shadow:0 24px 80px rgba(0,0,0,.45)!important;animation:hrms-eml-in .22s cubic-bezier(.2,.8,.3,1);}',
      '@keyframes hrms-eml-in{from{transform:translateY(18px) scale(.97);opacity:.3}to{transform:none;opacity:1}}',
      // Scrollable body — the editor and preview sit inside this
      '.hrms-eml-body{flex:1 1 auto!important;min-height:0!important;display:flex!important;',
      '  flex-direction:column!important;overflow-y:auto!important;padding:0 18px 14px;}',
      '.hrms-eml-editcard{flex:1 1 auto!important;min-height:260px;display:flex!important;',
      '  flex-direction:column!important;}',
      '.hrms-eml-editcard .hrms-ed-area,.hrms-eml-editcard .hrms-ed-src{flex:1 1 auto!important;',
      '  min-height:260px!important;max-height:none!important;height:auto!important;}',
      '.hrms-eml-drawer .hrms-eml-card{margin:0 0 12px;}',
      '.hrms-eml-editcard{margin:0!important;}',
      '.hrms-eml-drawer .hrms-ed-area{flex:1 1 auto;max-height:none!important;}',
      // ── header: icon tile · title · outcome pill · subtitle · close ───────
      '.hrms-eml-head{flex:none;display:flex;align-items:flex-start;gap:13px;',
      '  padding:18px 20px 16px!important;border-bottom:1px solid var(--border2);margin:0!important;',
      '  background:var(--bg2);}',
      '.hrms-eml-icon{flex:none;width:42px;height:42px;border-radius:12px;display:flex;align-items:center;',
      '  justify-content:center;background:rgba(139,92,246,.15);color:#8b5cf6;}',
      '.hrms-eml-htext{flex:1;min-width:0;}',
      '.hrms-eml-h1{display:flex;align-items:center;gap:10px;font-size:17px;font-weight:800;',
      '  letter-spacing:-.01em;color:var(--text);line-height:1.2;}',
      '.hrms-eml-pill{font-size:11px;font-weight:700;padding:3px 10px;border-radius:999px;letter-spacing:.02em;',
      '  white-space:nowrap;}',
      '.hrms-eml-pill.selected{background:rgba(34,211,165,.15);color:#10b981;border:1px solid rgba(34,211,165,.3);}',
      '.hrms-eml-pill.waitlisted{background:rgba(251,146,60,.12);color:#f97316;border:1px solid rgba(251,146,60,.3);}',
      '.hrms-eml-pill.rejected{background:rgba(239,68,68,.12);color:#ef4444;border:1px solid rgba(239,68,68,.3);}',
      '.hrms-eml-sub{font-size:12px;color:var(--text3);margin-top:4px;font-weight:400;}',
      // ── field cards ─────────────────────────────────────────────────────
      '.hrms-eml-card{background:var(--bg3);border:1px solid var(--border2);border-radius:12px;',
      '  padding:11px 14px;margin:0 0 12px;}',
      '.hrms-eml-label{font-size:10.5px;font-weight:700;letter-spacing:.07em;text-transform:uppercase;',
      '  color:var(--text3);margin-bottom:6px;}',
      '.hrms-eml-to{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}',
      '.hrms-eml-chip{display:inline-flex;align-items:center;gap:8px;background:var(--bg2);',
      '  border:1px solid var(--border2);border-radius:8px;padding:6px 10px;font-size:13px;',
      '  font-weight:500;color:var(--text);}',
      '.hrms-eml-chip button{background:none;border:none;color:var(--text3);cursor:pointer;padding:0;',
      '  display:flex;align-items:center;border-radius:4px;transition:.13s;line-height:1;}',
      '.hrms-eml-chip button:hover{color:#ef4444;}',
      '.hrms-eml-count{font-size:11.5px;color:var(--text3);font-weight:500;}',
      '.hrms-eml-row{display:flex;align-items:baseline;justify-content:space-between;gap:10px;}',
      // ── editor card ─────────────────────────────────────────────────────
      '.hrms-eml-editcard{padding:0!important;overflow:hidden;margin-bottom:0;',
      '  border:1px solid var(--border2);border-radius:12px;}',
      '.hrms-eml-editcard .hrms-eml-modes{padding:0 8px;background:var(--bg2);}',
      '.hrms-eml-editcard .hrms-ed-tb{border:none!important;border-bottom:1px solid var(--border2)!important;',
      '  border-radius:0!important;background:var(--bg3)!important;}',
      '.hrms-eml-editcard .hrms-ed-area,.hrms-eml-editcard .hrms-ed-src{border:none!important;',
      '  border-radius:0!important;background:#fff!important;color:#1a1a2e!important;}',
      // The email body area should look like a real email canvas
      '.hrms-eml-editcard .hrms-ed-area{padding:20px!important;font-family:Georgia,serif!important;',
      '  font-size:14px!important;line-height:1.7!important;background:linear-gradient(135deg,#f0f2ff,#f7f0ff)!important;}',
      '.hrms-eml-subject{width:100%;box-sizing:border-box;background:var(--bg2);border:1px solid var(--border2);',
      '  border-radius:9px;padding:10px 13px;color:var(--text);font-size:13.5px;font-weight:600;outline:none;',
      '  transition:border-color .15s,box-shadow .15s;}',
      '.hrms-eml-subject:focus{border-color:var(--accent,#4f8ef7);box-shadow:0 0 0 3px rgba(79,142,247,.12);}',
      // ── template row ─────────────────────────────────────────────────────
      '.hrms-eml-tpl{display:flex;flex-wrap:wrap;align-items:center;gap:7px;margin-top:12px;}',
      '.hrms-eml-tpl select{flex:1 1 180px;min-width:0;background:var(--bg2);border:1px solid var(--border2);',
      '  border-radius:9px;padding:9px 11px;color:var(--text);font-size:13px;font-weight:500;outline:none;cursor:pointer;}',
      '.hrms-eml-tpl select:focus{border-color:var(--accent,#4f8ef7);}',
      '.hrms-eml-tpl button{display:inline-flex;align-items:center;gap:5px;background:var(--bg2);',
      '  border:1px solid var(--border2);border-radius:9px;padding:8px 12px;color:var(--text2,var(--text));',
      '  font-size:12px;font-weight:600;cursor:pointer;transition:.15s;white-space:nowrap;}',
      '.hrms-eml-tpl button:hover{border-color:var(--accent,#4f8ef7);color:var(--accent,#4f8ef7);}',
      '.hrms-eml-tpl button.danger{color:#ef4444;background:rgba(239,68,68,.07);border-color:rgba(239,68,68,.25);}',
      '.hrms-eml-tpl button.danger:hover{background:rgba(239,68,68,.13);border-color:#ef4444;color:#ef4444;}',
      // ── tab bar ─────────────────────────────────────────────────────────
      '.hrms-eml-modes{display:flex;align-items:center;gap:4px;margin-bottom:0;',
      '  border-bottom:1px solid var(--border2);background:var(--bg2);padding:0 6px;}',
      '.hrms-eml-seg{display:inline-flex;gap:0;}',
      '.hrms-eml-seg button{display:inline-flex;align-items:center;gap:6px;background:none;border:none;',
      '  border-bottom:2.5px solid transparent;border-radius:0;padding:11px 16px;color:var(--text3);',
      '  font-size:13px;font-weight:600;cursor:pointer;transition:.15s;margin-bottom:-1px;}',
      '.hrms-eml-seg button:hover{color:var(--text);}',
      '.hrms-eml-seg button.on{color:var(--accent,#4f8ef7);border-bottom-color:var(--accent,#4f8ef7);',
      '  font-weight:700;}',
      '.hrms-eml-modes button.alt{margin-left:auto;display:inline-flex;align-items:center;gap:6px;',
      '  align-self:center;background:none;border:1px solid var(--border2);border-radius:8px;',
      '  padding:6px 11px;color:var(--text2,var(--text));font-size:12px;font-weight:600;cursor:pointer;',
      '  transition:.15s;margin-right:4px;}',
      '.hrms-eml-modes button.alt:hover{color:var(--accent,#4f8ef7);border-color:var(--accent,#4f8ef7);}',
      '.hrms-eml-standalone{font-size:11px;color:var(--warning,#d97706);font-weight:600;}',
      '.hrms-eml-preview{flex:1 1 auto;width:100%;min-height:260px;border:none;background:#f1f5f9;}',
      // ── hint bar ────────────────────────────────────────────────────────
      '.hrms-eml-hint{flex:none;display:flex;align-items:center;gap:8px;font-size:11.5px;line-height:1.4;',
      '  color:var(--text2);margin:12px 0 0;padding:10px 14px;',
      '  background:rgba(59,130,246,.06);',
      '  border:1px solid rgba(59,130,246,.18);border-radius:10px;}',
      '.hrms-eml-hint svg{flex:none;color:#3b82f6;opacity:.85;}',
      '.hrms-eml-hint code{background:var(--bg2);border-radius:4px;padding:1px 5px;font-size:11px;}',
      // ── footer: React renders these buttons; restyle them in place ───────
      '.hrms-eml-drawer .hrms-eml-foot{flex:none!important;display:flex!important;gap:10px!important;',
      '  padding:14px 20px!important;align-items:center!important;',
      '  border-top:1px solid var(--border2)!important;margin:0!important;background:var(--bg2);}',
      '.hrms-eml-drawer .hrms-eml-foot button{border-radius:12px!important;font-size:13.5px!important;',
      '  font-weight:700!important;display:inline-flex!important;align-items:center!important;',
      '  justify-content:center!important;gap:8px!important;transition:.16s!important;}',
      '.hrms-eml-drawer .hrms-eml-foot button.btn-primary{flex:1!important;padding:13px 20px!important;',
      '  background:linear-gradient(135deg,#3b82f6,#4f46e5)!important;',
      '  box-shadow:0 4px 18px rgba(59,130,246,.35)!important;border:none!important;',
      '  border-radius:14px!important;color:#fff!important;}',
      '.hrms-eml-drawer .hrms-eml-foot button.btn-primary:hover:not(:disabled){transform:translateY(-1px)!important;',
      '  box-shadow:0 6px 22px rgba(59,130,246,.45)!important;}',
      '.hrms-eml-drawer .hrms-eml-foot button:not(.btn-primary){padding:13px 24px!important;',
      '  background:var(--bg3)!important;border:1px solid var(--border2)!important;',
      '  border-radius:12px!important;color:var(--text2)!important;}',
      '.hrms-eml-drawer .hrms-eml-foot button:not(.btn-primary):hover{border-color:var(--text3)!important;',
      '  color:var(--text)!important;}',
      // Keep Live Interview button visible (no drawer overlap in centered layout)
      'body:has(.hrms-eml-drawer) #hrms-live-btn{opacity:1!important;pointer-events:auto!important;}',
      // Light theme adjustments for the email canvas
      'html[data-theme="light"] .hrms-eml-editcard .hrms-ed-area{background:#fff!important;',
      '  background:linear-gradient(135deg,#f5f7ff,#faf5ff)!important;}',
      'html[data-theme="light"] .hrms-eml-drawer{background:#f4f5f7!important;}',
      'html[data-theme="light"] .hrms-eml-head{background:#ffffff!important;}',
      'html[data-theme="light"] .hrms-eml-card{background:#ffffff!important;',
      '  border-color:#e5e7eb!important;}',
      'html[data-theme="light"] .hrms-eml-chip{background:#f9fafb!important;border-color:#e5e7eb!important;}',
      'html[data-theme="light"] .hrms-eml-subject{background:#ffffff!important;border-color:#d1d5db!important;}',
      'html[data-theme="light"] .hrms-eml-editcard{border-color:#e5e7eb!important;}',
      'html[data-theme="light"] .hrms-eml-modes{background:#f9fafb!important;}',
      'html[data-theme="light"] .hrms-eml-foot{background:#ffffff!important;}',
      'html[data-theme="light"] .hrms-eml-hint{background:rgba(59,130,246,.05)!important;',
      '  border-color:rgba(59,130,246,.18)!important;color:#374151!important;}',
      '.hrms-iv-body{margin-top:4px;}',
      /* The app stretches the two cards to one height and spaces their content out, which pushed a short list
         down and left a gap under the title. Keep the content at the top and the pager at the bottom. */
      '.hrms-iv-card{justify-content:flex-start !important;}',
      '.hrms-iv-card > .hrms-iv-body{flex:1 1 auto;display:flex;flex-direction:column;}',
      '.hrms-iv-card .hrms-iv-body > .hrms-iv-scroll{flex:1 1 auto;}',
      '.hrms-iv-card .hrms-iv-body > .hrms-iv-pagerwrap{margin-top:auto;}',
      '.hrms-iv-toolbar{display:flex;gap:8px;margin-bottom:12px;padding-right:10px;box-sizing:border-box;flex-wrap:wrap;}',
      '.hrms-iv-toolbar select{flex:0 1 150px;width:150px;min-width:0;max-width:45%;box-sizing:border-box;margin-right:2px;}',
      '.hrms-iv-status-card .badge{display:inline-flex;align-items:center;justify-content:flex-start;text-align:left;width:96px;min-width:96px;height:24px;padding-left:10px;box-sizing:border-box;flex:0 0 96px;white-space:nowrap;}',
      '.hrms-iv-status-card:hover{transform:none!important;border-color:var(--border2)!important;background-color:var(--bg2)!important;box-shadow:none!important;}',
      '.hrms-iv-toolbar input,.hrms-iv-toolbar select{background:var(--bg3);border:1px solid var(--border2);border-radius:8px;padding:7px 10px;color:var(--text);font-size:12px;outline:none;}',
      '.hrms-iv-toolbar input{flex:1 1 140px;min-width:0;}',
      '.hrms-iv-toolbar input:focus,.hrms-iv-toolbar select:focus{border-color:var(--accent);}',
      '.hrms-iv-toolbar .hrms-iv-sel:hover{border-color: color-mix(in srgb, var(--accent) 55%, var(--border2, #c1c3c5)) !important; box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 30%, transparent), 0 10px 26px color-mix(in srgb, var(--accent) 28%, transparent) !important;}',
      '.content .card:has(> .card-title + .hr-toolbar) .table-wrap th:nth-child(4),.content .card:has(> .card-title + .hr-toolbar) .table-wrap td:nth-child(4){text-align:left!important;}',
      /* Six rows fit without a scrollbar; when one appears it sits in the card's
         padding, so the toolbar selects and the rows keep the same right edge. */
      '.hrms-iv-scroll{max-height:324px;overflow-y:auto;scrollbar-gutter:stable;margin-right:-12px;padding-right:12px;}',
      '.hrms-iv-row{display:flex;align-items:center;gap:10px;padding:10px 8px 10px 14px;border-left:3px solid transparent;border-bottom:1px solid var(--border2);box-sizing:border-box;}',
      '.hrms-iv-row:hover{background:color-mix(in srgb,var(--accent) 8%,transparent);border-left-color:var(--accent);box-shadow:none!important;}',
      '.hrms-iv-row:last-child{border-bottom:none;}',
      '.hrms-ai-step-icon{display:inline-flex!important;align-items:center;justify-content:center;box-sizing:border-box;width:28px;height:28px;flex:0 0 28px;background:#dbeafe;border:1px solid #0284c7;border-radius:7px;font-size:0!important;line-height:1;box-shadow:0 1px 4px rgba(2,132,199,.24);}',
      '.hrms-ai-step-icon::before{content:"";display:block;width:17px;height:17px;background:#111827;-webkit-mask-image:url("data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 24 24%22 fill=%22none%22 stroke=%22black%22 stroke-width=%222%22 stroke-linecap=%22round%22 stroke-linejoin=%22round%22%3E%3Cpath d=%22M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94L14.7 6.3z%22/%3E%3C/svg%3E");-webkit-mask-repeat:no-repeat;-webkit-mask-position:center;-webkit-mask-size:contain;mask-image:url("data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 24 24%22 fill=%22none%22 stroke=%22black%22 stroke-width=%222%22 stroke-linecap=%22round%22 stroke-linejoin=%22round%22%3E%3Cpath d=%22M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94L14.7 6.3z%22/%3E%3C/svg%3E");mask-repeat:no-repeat;mask-position:center;mask-size:contain;}',
      'html[data-theme="dark"] .hrms-ai-step-icon{background:#12304a;border-color:#38bdf8;box-shadow:0 0 0 1px rgba(56,189,248,.18),0 2px 6px rgba(0,0,0,.25);}',
      'html[data-theme="dark"] .hrms-ai-step-icon::before{background:#e0f2fe;}',
      '.hrms-ai-technical-title{position:relative;display:flex!important;align-items:center;min-height:22px;padding-left:23px!important;}',
      '.hrms-ai-technical-title::after{content:"";position:absolute;left:0;top:50%;transform:translateY(-50%);width:18px;height:18px;background:#111827;-webkit-mask-image:url("data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 24 24%22 fill=%22none%22 stroke=%22black%22 stroke-width=%222%22 stroke-linecap=%22round%22 stroke-linejoin=%22round%22%3E%3Cpath d=%22M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94L14.7 6.3z%22/%3E%3C/svg%3E");-webkit-mask-repeat:no-repeat;-webkit-mask-position:center;-webkit-mask-size:contain;mask-image:url("data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 24 24%22 fill=%22none%22 stroke=%22black%22 stroke-width=%222%22 stroke-linecap=%22round%22 stroke-linejoin=%22round%22%3E%3Cpath d=%22M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94L14.7 6.3z%22/%3E%3C/svg%3E");mask-repeat:no-repeat;mask-position:center;mask-size:contain;}',
      'html[data-theme="dark"] .hrms-ai-technical-title::after{background:#e0f2fe;}',
      '.hrms-iv-fu-row{display:grid!important;grid-template-columns:34px minmax(120px,1fr) 110px 225px 130px 28px;column-gap:12px!important;align-items:center!important;}',
      /* Keep the candidate's icon clear of the row's left edge, where the hover highlight draws its blue line. */
      '@media(min-width:761px){.hrms-iv-fu-row{padding-left:14px!important;}}',
      '.hrms-iv-fu-row>.hrms-iv-fu-score{width:110px!important;min-width:110px!important;justify-content:center!important;}',
      '.hrms-iv-fu-row>.hrms-iv-fu-outcomes{display:grid!important;grid-template-columns:repeat(3,minmax(0,1fr));gap:5px!important;width:225px;min-width:225px;}',
      '.hrms-iv-fu-row>.hrms-iv-fu-outcomes button{display:inline-flex;align-items:center;justify-content:center;width:100%!important;max-width:100%;min-width:0!important;box-sizing:border-box!important;padding:4px 1px!important;font-size:10px!important;line-height:1.2;white-space:nowrap;overflow:hidden;transition:border-color .15s ease;}',
      '@media(hover:hover){.hrms-iv-fu-row>.hrms-iv-fu-outcomes button:hover{border-color:#4f8ef7!important;}}',
      '.hrms-iv-fu-row>.hrms-iv-fu-actions{display:grid!important;grid-template-columns:repeat(2,60px);align-items:center;justify-content:end;gap:7px!important;width:127px;min-width:127px;}',
      '.hrms-iv-fu-row>.hrms-iv-fu-actions>*{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;width:60px;min-width:60px;white-space:nowrap;}',
      '.hrms-iv-fu-row>.hrms-iv-fu-actions>.hrms-iv-fu-sent{grid-column:2;}',
      '.hrms-iv-fu-row>.hrms-iv-fu-actions>.hrms-iv-fu-single{grid-column:2;}',
      '@media(max-width:760px){.hrms-iv-fu-row{grid-template-columns:34px minmax(0,1fr) 110px 28px;column-gap:8px!important;row-gap:8px;}.hrms-iv-fu-row>.hrms-iv-fu-outcomes{grid-column:2/4;grid-row:2;width:100%;min-width:0;}.hrms-iv-fu-row>.hrms-iv-fu-actions{grid-column:2/4;grid-row:3;width:127px;min-width:127px;justify-self:end;}.hrms-iv-fu-row>.hrms-iv-fu-score{grid-column:3;grid-row:1;}.hrms-iv-fu-row>.hrms-iv-fu-note{grid-column:4;grid-row:1;}}',
      '.hrms-iv-av{flex-shrink:0;width:32px;height:32px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:11.8px;font-weight:600;color:#fff;}',
      '.hrms-iv-main{flex:1;min-width:0;}',
      '.hrms-iv-screen-candidate-card > div[data-ivs-off]{display:none !important;}',
      '#hrms-iv-screen-pager{margin-top:12px;}',
      '@media (max-width:600px){#hrms-iv-screen-pager button{min-height:34px;padding:4px 14px;}}',
      '.hrms-iv-screen-candidate-card .badge{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;width:100px;height:28px;padding:4px 8px;white-space:nowrap;flex-shrink:0;}',
      '.hrms-iv-screen-row{border-left:3px solid transparent;padding-left:5px!important;box-sizing:border-box;transition:background-color .15s ease,border-left-color .15s ease;}',
      '.hrms-iv-screen-row:hover{background:color-mix(in srgb,var(--accent) 8%,transparent);border-left-color:var(--accent);box-shadow:none!important;}',
      'html[data-theme="dark"] [style*="236, 245, 255"]{background:var(--bg2,#151b2e)!important;border-color:var(--border2,#334155)!important;}',
      'html[data-theme="dark"] [style*="236, 245, 255"]>div:first-child{color:var(--text,#e6edf7)!important;}',
      'html[data-theme="dark"] [style*="236, 245, 255"]>div:last-child{color:var(--text2,#c7d2e4)!important;}',
      '.hrms-iv-nm{font-size:12px;font-weight:600;color:var(--text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.hrms-iv-sub{font-size:11px;color:var(--text3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.hrms-iv-right{text-align:right;flex-shrink:0;}',
      '.hrms-iv-when{font-size:11px;font-weight:600;color:var(--accent);}',
      '.hrms-iv-when2{font-size:10px;color:var(--text3);}',
      '.hrms-iv-note{flex-shrink:0;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:7px;border:1px solid var(--border2);background:var(--bg3);color:var(--text3);cursor:pointer;padding:0;}',
      '.hrms-iv-note:hover{border-color:var(--accent);color:var(--accent);}',
      '.hrms-iv-note.has-note{color:var(--accent);border-color:var(--accent);}',
      '.hrms-iv-fu-note{margin-left:6px;}',
      '.hrms-iv-fu-by{color:var(--text3);}',
      '.hrms-iv-cb-nm{font-size:11px;color:var(--text);}',
      '.hrms-iv-cb-no{font-size:11px;color:var(--text3);font-style:italic;}',
      '.hrms-iv-asme{font-size:11px;color:var(--text3);margin-bottom:6px;}',
      '.hrms-iv-copy{background:rgba(79,142,247,0.1);color:var(--accent);border:none;',
      'border-radius:5px;padding:3px 9px;font-size:10px;font-family:inherit;cursor:pointer;}',
      '.hrms-iv-copy:hover{background:rgba(79,142,247,0.2);}',
      '.hrms-iv-empty{font-size:12px;color:var(--text3);padding:12px 0;text-align:center;}',
      '.hrms-dir-pagination { display:flex;align-items:center;justify-content:flex-end;gap:12px;flex-wrap:wrap;min-height:70px;box-sizing:border-box;padding:16px 2px;color:var(--text2);font-size:12px;border-top:1px solid var(--border2);border-bottom:1px solid var(--border2); }',
      '.hrms-dir-pagination-controls { display:flex;align-items:center;gap:10px; }',
      '.hrms-dir-page-size select,.hrms-dir-page-btn { height:36px;color:var(--text2);background:var(--bg2);border:1px solid var(--border2);border-radius:10px;padding:0 12px;font:inherit;font-weight:600; }',
      '.hrms-dir-page-size select { min-width:112px;cursor:pointer; }',
      '.hrms-dir-page-btn { min-width:64px;cursor:pointer; }',
      '.hrms-dir-page-btn:disabled { opacity:.45;cursor:not-allowed; }',
      '.hrms-dir-page-current { display:inline-flex;align-items:center;justify-content:center;min-width:40px;height:36px;box-sizing:border-box;padding:0 12px;border-radius:10px;background:#315eea;color:#fff;font-size:13px;font-weight:700; }',
      '.hrms-iv-dirpager{justify-content:space-between;margin-top:10px;}',
      '.hrms-iv-pg-count{font-size:11.5px;color:var(--text3);}',
      '.hrms-iv-pager{display:flex;align-items:center;justify-content:center;gap:10px;margin-top:10px;font-size:11.5px;color:var(--text3);}',
      '.hrms-iv-pager button{background:var(--bg3);border:1px solid var(--border2);border-radius:7px;color:var(--text);font-size:12px;padding:4px 10px;cursor:pointer;}',
      '.hrms-iv-pager button:disabled{opacity:.45;cursor:not-allowed;}',
      /* note modal */
      '.hrms-iv-ovl{position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:99999;display:flex;align-items:center;justify-content:center;padding:20px;}',
      '.hrms-iv-modal{background:var(--bg2);border:1px solid var(--border2);border-radius:14px;padding:20px;width:min(460px,94vw);box-shadow:0 20px 60px rgba(0,0,0,.45);}',
      '.hrms-iv-modal h3{margin:0 0 4px;font-size:15px;color:var(--text);}',
      '.hrms-iv-modal .hrms-iv-msub{font-size:12px;color:var(--text3);margin-bottom:12px;}',
      '.hrms-iv-modal textarea{width:100%;box-sizing:border-box;min-height:120px;background:var(--bg3);border:1px solid var(--border2);border-radius:8px;padding:10px;color:var(--text);font:inherit;font-size:13px;resize:vertical;outline:none;}',
      '.hrms-iv-modal textarea:focus{border-color:var(--accent);}',
      '.hrms-iv-lastedit{font-size:11px;color:var(--text3);margin-top:8px;}',
      '.hrms-iv-lastedit strong{color:var(--text2,var(--text));font-weight:600;}',
      '.hrms-iv-acts{display:flex;justify-content:flex-end;gap:8px;margin-top:14px;}',
      '.hrms-iv-acts button{padding:8px 16px;font-size:12px;font-weight:600;border-radius:7px;cursor:pointer;}',
      '.hrms-iv-cancel{background:transparent;border:1px solid var(--border2);color:var(--text3);}',
      '.hrms-iv-save{background:var(--accent);border:none;color:#fff;}',
      '.hrms-iv-save:disabled{opacity:.6;cursor:not-allowed;}',
      /* Equal-width status badges in the Recently Completed rows. */
      '.hrms-iv-row .badge{min-width:88px;justify-content:center;}',
      /* brief highlight on the list a Recruit KPI card sent the user to */
      '@keyframes hrms-iv-focus{0%,60%{box-shadow:0 0 0 3px var(--accent,#4f8ef7)}100%{box-shadow:0 0 0 0 transparent}}',
      '.hrms-iv-focus{animation:hrms-iv-focus 2.4s ease-out 1;}'
    ].join('');
    var st = document.createElement('style');
    st.id = STYLE_ID; st.textContent = css;
    document.head.appendChild(st);
  }

  /* ── data ─────────────────────────────────────────────────────────────── */
  /*
   * `retryAt` breaks a feedback loop that used to hammer /api/interviews:
   * a failed load left `loaded` false, then renderAll() mutated the DOM, which
   * woke the MutationObserver below, which called tick(), which saw `!loaded`
   * and fired load() again — one request per animation frame, forever, for as
   * long as the endpoint was failing. The cooldown makes a failure quiet.
   */
  var retryAt = 0;
  function load(force) {
    if (loading || (loaded && !force)) return;
    if (Date.now() < retryAt) return;
    if (window.HRMSNet && !window.HRMSNet.ready('interviews', { background: !force })) return;
    loading = true;
    api('/api/interviews')
      .then(function (rows) {
        DATA = Array.isArray(rows) ? rows : [];
        loaded = true; retryAt = 0;
        if (window.HRMSNet) window.HRMSNet.succeeded('interviews');
      })
      .catch(function () {
        retryAt = Date.now() + 15000;
        if (window.HRMSNet) window.HRMSNet.failed('interviews');
      })
      .then(function () { loading = false; renderAll(); });
  }

  /* ── locate a card by its title ───────────────────────────────────────── */
  function cardByTitle(title) {
    var titles = document.querySelectorAll('.card-title');
    for (var i = 0; i < titles.length; i++) {
      if ((titles[i].textContent || '').trim() === title) {
        var card = titles[i].closest('.card') || titles[i].parentNode;
        if (title === 'Upcoming Interviews' || title === 'Recently Completed') {
          card.classList.add('hrms-iv-status-card');
        }
        return card;
      }
    }
    return null;
  }

  function tagTechnicalStepIcon() {
    var icons = document.querySelectorAll('span');
    for (var i = 0; i < icons.length; i++) {
      if ((icons[i].textContent || '').trim() === '\uD83D\uDD27') {
        icons[i].classList.add('hrms-ai-step-icon');
      }
    }
    var titles = document.querySelectorAll('div');
    for (var j = 0; j < titles.length; j++) {
      var title = titles[j];
      if (title.childElementCount || !/^\uD83D\uDD27\s*Technical Deep-Dive/.test((title.textContent || '').trim())) continue;
      for (var k = 0; k < title.childNodes.length; k++) {
        var textNode = title.childNodes[k];
        if (textNode.nodeType !== 3) continue;
        textNode.nodeValue = textNode.nodeValue.replace(/^\uD83D\uDD27\s*/, '');
        break;
      }
      title.classList.add('hrms-ai-technical-title');
    }
  }

  /* AI Interviewer > "Select Candidate to Screen".
   *
   * The app draws every candidate in one long run. Show FIVE at a time with
   * Prev / Next under the list. The rows stay the app's own (so Begin AI
   * Screening keeps its handler); rows that are not on the current page are
   * only marked data-ivs-off, which one CSS rule hides. When the set of
   * candidates changes the list goes back to page 1. */
  var SCREEN_PAGE = PAGE;
  var SCREEN_PAGER_ID = 'hrms-iv-screen-pager';
  var screenPage = 0, screenSig = '';

  function tagCandidateScreeningCard() {
    var card = cardByTitle('Select Candidate to Screen');
    if (!card) return;
    card.classList.add('hrms-iv-screen-candidate-card');

    var rows = [];
    for (var i = 0; i < card.children.length; i++) {
      var el = card.children[i];
      if (el.tagName !== 'DIV' || el.id === SCREEN_PAGER_ID) continue;
      var btn = el.querySelector('button');
      if (btn && /Begin AI Screening/.test(btn.textContent || '')) {
        el.classList.add('hrms-iv-screen-row');
        rows.push(el);
      }
    }
    var total = rows.length;
    var sig = total + '|' + (total ? (rows[0].textContent || '').slice(0, 50) : '') +
              '|' + (total ? (rows[total - 1].textContent || '').slice(0, 50) : '');
    if (sig !== screenSig) { screenSig = sig; screenPage = 0; }
    var pages = Math.max(1, Math.ceil(total / SCREEN_PAGE));
    if (screenPage >= pages) screenPage = pages - 1;
    if (screenPage < 0) screenPage = 0;
    var from = screenPage * SCREEN_PAGE, to = from + SCREEN_PAGE;
    for (var r = 0; r < total; r++) {
      var off = r < from || r >= to;
      if (off) { if (!rows[r].hasAttribute('data-ivs-off')) rows[r].setAttribute('data-ivs-off', '1'); }
      else if (rows[r].hasAttribute('data-ivs-off')) rows[r].removeAttribute('data-ivs-off');
    }

    var pager = document.getElementById(SCREEN_PAGER_ID);
    if (!total) { if (pager) pager.remove(); return; }
    var html = pagerHtml(total, screenPage, SCREEN_PAGE);
    if (!pager) {
      pager = document.createElement('div');
      pager.id = SCREEN_PAGER_ID;
    }
    if (pager.parentNode !== card || card.lastElementChild !== pager) card.appendChild(pager);
    if (pager.__html !== html) {
      pager.__html = html;
      pager.innerHTML = html;
      wirePager(pager,
        function () { screenPage--; tagCandidateScreeningCard(); },
        function () { screenPage++; tagCandidateScreeningCard(); });
    }
  }

  /* ── list filtering ───────────────────────────────────────────────────── */
  function itemsFor(kind) {
    var st = state[kind];
    var rows = (kind === 'up')
      ? DATA.filter(function (x) { var s = String(x.status || ''); return s === 'Scheduled' || s === 'Pending'; })
      : DATA.filter(function (x) { return String(x.status || '') === 'Completed'; });
    var q = st.q.trim().toLowerCase();
    if (q) rows = rows.filter(function (x) {
      return (String(x.name || '') + ' ' + String(x.role || '')).toLowerCase().indexOf(q) !== -1;
    });
    if (kind === 'up' && st.status !== 'All') rows = rows.filter(function (x) { return String(x.status || '') === st.status; });
    if (kind === 'done' && st.outcome !== 'All') rows = rows.filter(function (x) { return (String(x.outcome || '') || 'Pending') === st.outcome; });
    return rows;
  }

  function badgeClass(outcome) {
    return outcome === 'Selected' ? 'green'
      : outcome === 'Rejected' ? 'red'
      : (outcome === 'Waitlisted' || outcome === 'On Hold') ? 'orange' : 'blue';
  }

  /* Who scheduled this interview, for the row's second line.
   *
   * The server records the creator (created_by_email) and resolves the display
   * name from their account, so this is an identity rather than the free-text
   * `interviewer` box, which names whoever will CONDUCT the interview and is
   * usually left empty. Interviews created before the creator was recorded have
   * neither, and get nothing rather than a guess — an invented name here would
   * be indistinguishable from a real one. */
  function scheduledBy(iv) {
    var who = (iv.createdByName || '').trim()
      || (iv.createdByEmail || '').split('@')[0].trim()
      || (iv.interviewer || '').trim();
    return who ? ' · by ' + esc(who) : '';
  }

  function rowHtml(kind, iv) {
    var grad = kind === 'up' ? '135deg, var(--accent2), var(--accent)' : '135deg, var(--accent), var(--accent3)';
    var av = '<span class="hrms-iv-av" style="background:linear-gradient(' + grad + ')">' + esc(initialsOf(iv)) + '</span>';
    if (kind === 'up') {
      var right = iv.interviewDate
        ? '<div class="hrms-iv-when">' + esc(iv.interviewDate) + '</div><div class="hrms-iv-when2">' + esc(iv.time || '') + (iv.platform ? ' · ' + esc(iv.platform) : '') + '</div>'
        : '<span class="hrms-iv-when2">Not scheduled</span>';
      return '<div class="hrms-iv-row">' + av +
        '<div class="hrms-iv-main"><div class="hrms-iv-nm">' + esc(iv.name || '') + '</div>' +
        '<div class="hrms-iv-sub">' + esc(iv.role || '') + scheduledBy(iv) + '</div></div>' +
        '<div class="hrms-iv-right">' + right + '</div></div>';
    }
    var outcome = iv.outcome || 'Pending';
    var noteCls = 'hrms-iv-note' + (iv.notes ? ' has-note' : '');
    return '<div class="hrms-iv-row">' + av +
      '<div class="hrms-iv-main"><div class="hrms-iv-nm">' + esc(iv.name || '') + '</div>' +
      '<div class="hrms-iv-sub">' + esc(iv.role || '') + (iv.interviewDate ? ' · ' + esc(iv.interviewDate) : '') +
        scheduledBy(iv) + '</div></div>' +
      '<span class="badge ' + badgeClass(iv.outcome) + '">' + esc(outcome) + '</span>' +
      '<button class="' + noteCls + '" type="button" data-note="' + iv.id + '" title="' + (iv.notes ? 'Edit note' : 'Add note') + '">' + PENCIL + '</button>' +
      '</div>';
  }

  function toolbarHtml(kind) {
    var st = state[kind];
    var sel;
    if (kind === 'up') {
      sel = ['All', 'Scheduled', 'Pending'].map(function (o) {
        return '<option value="' + o + '"' + (o === st.status ? ' selected' : '') + '>' + (o === 'All' ? 'All Status' : o) + '</option>';
      }).join('');
    } else {
      sel = ['All', 'Selected', 'Rejected', 'Waitlisted', 'On Hold', 'Pending'].map(function (o) {
        return '<option value="' + o + '"' + (o === st.outcome ? ' selected' : '') + '>' + (o === 'All' ? 'All Outcomes' : o) + '</option>';
      }).join('');
    }
    return '<div class="hrms-iv-toolbar">' +
      '<input type="text" class="hrms-iv-q" placeholder="Search name or role…" value="' + esc(st.q) + '">' +
      '<select class="hrms-iv-sel">' + sel + '</select></div>';
  }

  function setPageSize(size) {
    if (PAGE_SIZES.indexOf(size) === -1) return;
    PAGE = SCREEN_PAGE = size;
    try { localStorage.setItem('hrms_f2f_page_size', String(size)); } catch (_) {}
    state.up.page = 0; state.done.page = 0; screenPage = 0;
    renderList('up'); renderList('done');
    tagCandidateScreeningCard();
  }

  /* Builds the card shell once (toolbar + list container + pager). */
  function renderShell(body, kind) {
    body.innerHTML = toolbarHtml(kind) + '<div class="hrms-iv-scroll"></div>' + '<div class="hrms-iv-pagerwrap"></div>';
    var q = body.querySelector('.hrms-iv-q');
    var sel = body.querySelector('.hrms-iv-sel');
    q.addEventListener('input', function () { state[kind].q = q.value; state[kind].page = 0; renderList(kind); });
    sel.addEventListener('change', function () {
      if (kind === 'up') state[kind].status = sel.value; else state[kind].outcome = sel.value;
      state[kind].page = 0; renderList(kind);
    });
    renderList(kind);
  }

  /* Re-renders only the list + pager (keeps the toolbar/input focused). */
  function renderList(kind) {
    var body = document.getElementById('hrms-iv-' + kind);
    if (!body) return;
    var scroll = body.querySelector('.hrms-iv-scroll');
    var pager = body.querySelector('.hrms-iv-pagerwrap');
    if (!scroll || !pager) return;
    var st = state[kind];
    var rows = itemsFor(kind);
    var total = rows.length;
    var pages = Math.max(1, Math.ceil(total / PAGE));
    if (st.page >= pages) st.page = pages - 1;
    if (st.page < 0) st.page = 0;
    var pageItems = rows.slice(st.page * PAGE, st.page * PAGE + PAGE);

    scroll.innerHTML = pageItems.length
      ? pageItems.map(function (iv) { return rowHtml(kind, iv); }).join('')
      : '<div class="hrms-iv-empty">' + (loaded ? 'No matching interviews.' : 'Loading…') + '</div>';

    pager.innerHTML = pagerHtml(total, st.page, PAGE);      // always shown, also for an empty list: both cards line up
    wirePager(pager, function () { st.page--; renderList(kind); }, function () { st.page++; renderList(kind); });

    // wire note pencils
    scroll.querySelectorAll('[data-note]').forEach(function (b) {
      b.addEventListener('click', function (e) {
        e.stopPropagation(); e.preventDefault();
        var iv = findById(Number(b.getAttribute('data-note')));
        if (iv) openNote(iv);
      });
    });
  }

  /* Hides the app's own rows and mounts our list into the card. */
  function ensureReplaced(card, kind) {
    var id = 'hrms-iv-' + kind;
    var body = document.getElementById(id);
    card.classList.add('hrms-iv-card');
    if (!body || body.parentElement !== card) {
      body = document.createElement('div');
      body.id = id; body.className = 'hrms-iv-body';
      card.appendChild(body);
      renderShell(body, kind);
    }
    // hide React's own rows / empty message (everything but title + our body)
    Array.prototype.forEach.call(card.children, function (ch) {
      if (ch === body) return;
      if (ch.classList && ch.classList.contains('card-title')) return;
      ch.style.display = 'none';
    });
  }

  /* ── Candidate Follow-up Status: add a note pencil to each row ─────────── */
  function enhanceFollowup() {
    var card = cardByTitle('Candidate Follow-up Status');
    if (!card) return;
    var avs = card.querySelectorAll('.av');
    Array.prototype.forEach.call(avs, function (av) {
      var row = av.parentElement;
      if (!row) return;
      row.classList.add('hrms-iv-fu-row');
      var main = row.children[1];
      if (row.children[2]) row.children[2].classList.add('hrms-iv-fu-score');
      if (row.children[3]) row.children[3].classList.add('hrms-iv-fu-outcomes');
      var actions = row.children[4];
      if (actions) {
        actions.classList.add('hrms-iv-fu-actions');
        Array.prototype.forEach.call(actions.children, function (action) {
          action.classList.toggle('hrms-iv-fu-sent', action.tagName === 'SPAN' && /sent/i.test(action.textContent || ''));
          action.classList.toggle('hrms-iv-fu-single', actions.children.length === 1);
        });
      }
      var name = main && main.children[0] ? (main.children[0].textContent || '').trim() : '';
      if (!name) return;
      var iv = findByName(name);
      var btn = row.querySelector('.hrms-iv-fu-note');
      if (!btn) {
        btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'hrms-iv-note hrms-iv-fu-note';
        btn.innerHTML = PENCIL;
        btn.addEventListener('click', function (e) {
          e.stopPropagation(); e.preventDefault();
          var cur = findByName(name);
          if (cur) openNote(cur);
          else if (!loaded) load(true);
        });
        row.appendChild(btn);
      }
      var has = !!(iv && iv.notes);
      btn.classList.toggle('has-note', has);
      btn.title = has ? 'Edit note' : 'Add note';

      // Who told this candidate their outcome. The mail leaves a shared
      // mailbox, so the message itself does not say.
      var sub = main && main.children[1];
      if (sub) {
        var line = sub.querySelector('.hrms-iv-fu-by');
        var by = iv ? String(iv.followupSentByName || '').trim()
          || String(iv.followupSentByEmail || '').split('@')[0].trim() : '';
        if (by) {
          if (!line) {
            line = document.createElement('span');
            line.className = 'hrms-iv-fu-by';
            sub.appendChild(line);
          }
          line.textContent = ' · sent by ' + by;
        } else if (line && line.parentNode) {
          line.parentNode.removeChild(line);
        }
      }
    });

    // Phones show the rows as one-line table rows that scroll sideways
    // (responsive.css), so they need column headings above them. Hidden on
    // desktop. Kept directly above the first row; removed when the list is empty.
    var firstRow = card.querySelector('.hrms-iv-fu-row');
    var head = card.querySelector('.hrms-iv-fu-head');
    if (!firstRow) {
      if (head) head.remove();
    } else {
      if (!head) {
        head = document.createElement('div');
        head.className = 'hrms-iv-fu-head';
        head.innerHTML = '<span>Candidate</span><span>Score</span><span>Outcome</span><span>Action</span><span>Note</span>';
      }
      if (head.nextElementSibling !== firstRow) firstRow.parentNode.insertBefore(head, firstRow);
    }
  }

  function hideAutoFollowupBanner() {
    var banners = document.querySelectorAll('.ai-insight');
    Array.prototype.forEach.call(banners, function (banner) {
      var text = (banner.textContent || '').trim();
      if (text.indexOf('Auto Follow-up:') === -1
        || text.indexOf('Personalised emails generated by Eva AI') === -1) return;
      banner.style.display = 'none';
    });
  }

  /* ── All Interview Links: recruiter attribution & candidate links ──────────
   *
   * React owns this table and leaves the "Recruiter" column empty (showing "—").
   * We populate the Recruiter column directly with who scheduled the interview
   * (creatorOf), remove any separate "Created By" column, and ensure valid
   * tokenized candidate links have a working Copy button. */
  function decorateLinksTable() {
    var card = cardByTitle('All Interview Links');
    if (!card) return;
    var table = card.querySelector('table');
    if (!table) return;

    var headRow = table.querySelector('thead tr');
    // Remove obsolete "Created By" header if present
    if (headRow) {
      var oldCbH = headRow.querySelector('.hrms-iv-cb-h');
      if (oldCbH && oldCbH.parentNode) oldCbH.parentNode.removeChild(oldCbH);
    }

    var recruiterCol = -1;
    var linkCol = -1;
    if (headRow) {
      for (var h = 0; h < headRow.cells.length; h++) {
        var thText = (headRow.cells[h].textContent || '').trim().toLowerCase();
        if (thText === 'recruiter') recruiterCol = h;
        if (thText === 'link') linkCol = h;
      }
    }

    var rows = table.querySelectorAll('tbody tr');
    Array.prototype.forEach.call(rows, function (tr) {
      if (!tr.cells || tr.cells.length < 2) return;
      // Remove obsolete "Created By" cell if present
      var oldCell = tr.querySelector('.hrms-iv-cb');
      if (oldCell && oldCell.parentNode) oldCell.parentNode.removeChild(oldCell);

      var iv = linkRowInterview(tr.cells[0].textContent);
      fixLinkCell(tr, iv, linkCol);

      // Fill the Recruiter column with who created/scheduled the interview.
      // Mutate the existing <span>'s text/style in place — never replace it
      // via innerHTML. React re-renders this whole table (every row, not
      // just the one that changed) whenever the interviews list updates —
      // generating a link, creating an interview, saving a note. If we had
      // swapped in a brand-new node here on an earlier tick, React's next
      // reconciliation tries to remove a child it thinks is still its own
      // and throws "NotFoundError: Failed to execute 'removeChild'", which
      // unmounts the whole app to a blank page. Leaving React's own node in
      // place (only its text/style changed) keeps its fiber-to-DOM mapping
      // intact, so its own re-render can still find and update it normally.
      if (recruiterCol >= 0 && tr.cells[recruiterCol]) {
        var rCell = tr.cells[recruiterCol];
        var rSpan = rCell.querySelector('span');
        if (rSpan) {
          var who = iv ? creatorOf(iv) : '';
          var label = who || (loaded ? '—' : null);
          if (label != null && rSpan.textContent !== label) rSpan.textContent = label;
          rSpan.className = 'hrms-iv-recruiter-nm';
          rSpan.style.cssText = 'font-weight:600;color:var(--text, #1e293b);background:transparent;border:none;padding:0;';
        }
      }
    });
  }

  // Same rule as the Recruiter column above: never remove or replace a node
  // React rendered for this cell (its "Not generated" <span>, or its own
  // working Copy <button> once a real link exists) — doing so is what used
  // to crash the app on the table's next re-render. We only ever hide
  // React's span (still present, still exactly what its fiber expects to
  // find) and add our own Copy button as a plain extra sibling.
  function fixLinkCell(tr, iv, linkCol) {
    if (linkCol < 0 || !tr.cells[linkCol]) return;
    var cell = tr.cells[linkCol];
    var ours = cell.querySelector('.hrms-iv-copy');
    var reactBtn = Array.prototype.filter.call(cell.querySelectorAll('button'), function (b) { return b !== ours; })[0];
    if (reactBtn) {
      // React now has its own working Copy button (a real link exists) —
      // our stand-in is no longer needed. Remove only the node we created.
      if (ours && ours.parentNode) ours.parentNode.removeChild(ours);
      return;
    }
    var url = candidateLink(iv);
    if (!url) return;                       // no token/link: nothing to offer
    if (ours) { ours.setAttribute('data-copy', url); return; }
    var text = (cell.textContent || '').trim().toLowerCase();
    var stale = iv && isStaleAppLink(iv.link);
    if (text === 'not generated' || text === '—' || text === '-' || stale) {
      var span = cell.querySelector('span');
      if (span) span.style.display = 'none';
      var btn = document.createElement('button');
      btn.type = 'button'; btn.className = 'hrms-iv-copy'; btn.setAttribute('data-copy', url);
      btn.textContent = 'Copy';
      cell.appendChild(btn);
    }
  }

  /* Who scheduled the interview a table row is showing, from the text of its
     candidate cell. Kept out of the DOM code so the part that can be wrong —
     which row maps to which interview — is testable on its own. */
  /* Which interview a table row is showing. */
  function linkRowInterview(cellText) {
    // The cell stacks the candidate's name over their email in two divs, so
    // textContent runs them together with no separator at all
    // ("srikanthsrikanth@cand.test"). Pulling out a token that merely contains
    // an @ therefore yields the name glued to the address and matches nothing;
    // the email has to be found as a substring instead.
    var t = String(cellText || '').toLowerCase();
    if (!t) return '';
    var best = null, bestLen = 0;
    for (var i = 0; i < DATA.length; i++) {
      var em = String(DATA[i].email || '').trim().toLowerCase();
      // Longest match wins: one candidate's address can be a tail of another's
      // ("a@x.com" sits inside "ba@x.com"), and the shorter one would win a
      // first-hit search on the wrong row.
      if (em && em.length > bestLen && t.indexOf(em) !== -1) { best = DATA[i]; bestLen = em.length; }
    }
    return best;
  }

  function linkRowCreator(cellText) {
    var iv = linkRowInterview(cellText);
    return iv ? creatorOf(iv) : '';
  }

  /* The candidate's interview link.
   *
   * Built against the origin currently being browsed rather than a stored
   * absolute URL: the ones that were stored are http://127.0.0.1:8000/... */
  function candidateLink(iv) {
    if (!iv) return '';
    var token = String(iv.candidateToken || '').trim();
    if (token) {
      return location.origin + '/interview-access?token=' + encodeURIComponent(token);
    }
    if (iv.link && String(iv.link).trim() && !isStaleAppLink(iv.link)) {
      return String(iv.link).trim();
    }
    if (iv.id) {
      return location.origin + '/interview-access?token=iv_' + encodeURIComponent(iv.id);
    }
    return '';
  }

  /* A stored link that points at this app on some *other* host is the same
     mistake in a different shape, so it is rebased rather than trusted. */
  function isStaleAppLink(link) {
    var l = String(link || '');
    if (!l || l.indexOf('://') === -1) return false;
    if (l.indexOf(location.origin) === 0) return false;
    return /\/(interview-access|recruiter)/i.test(l);
  }

  /* The scheduler's display name. Falls back to the email handle, then to the
     free-text interviewer box; an interview created before the creator was
     recorded shows nothing rather than a guess. */
  function creatorOf(iv) {
    return String(iv.createdByName || '').trim()
      || String(iv.createdByEmail || '').split('@')[0].trim()
      || String(iv.interviewer || '').trim()
      || '';
  }

  /* Delegated once, on the document, because the table is React's and every
     re-render replaces the buttons. */
  var copyWired = false;
  function wireCopy() {
    if (copyWired) return;
    copyWired = true;
    document.addEventListener('click', function (e) {
      var btn = e.target.closest && e.target.closest('.hrms-iv-copy');
      if (!btn) return;
      e.preventDefault(); e.stopPropagation();
      var url = btn.getAttribute('data-copy') || '';
      if (!url) return;
      var done = function () {
        var was = btn.textContent;
        btn.textContent = 'Copied';
        setTimeout(function () { btn.textContent = was; }, 1200);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url).then(done, function () { window.prompt('Copy this link:', url); });
      } else {
        window.prompt('Copy this link:', url);
      }
    }, true);
  }

  /* ── the create form says who is scheduling ─────────────────────────────
   *
   * The form has no field for it and should not have one — the server takes
   * the creator from the caller's identity, not the payload. This is the form
   * telling you which identity that will be, so a shared machine or a stale
   * session is visible before the interview is booked rather than after it is
   * credited to the wrong person. */
  function badgeCreateForm() {
    var name = actorName() || actorEmail();
    if (!name) return;
    var buttons = document.querySelectorAll('button');
    for (var i = 0; i < buttons.length; i++) {
      var b = buttons[i];
      // The toolbar button reads "+ Create Interview"; the submit inside the
      // form is the bare label.
      if ((b.textContent || '').replace(/\s+/g, ' ').trim() !== 'Create Interview') continue;
      var host = b.parentElement;
      if (!host || host.querySelector('.hrms-iv-asme')) continue;
      var tag = document.createElement('div');
      tag.className = 'hrms-iv-asme';
      tag.textContent = 'Scheduling as ' + name;
      host.insertBefore(tag, b);
    }
  }

  /* ── note editor modal ────────────────────────────────────────────────── */
  function closeNote() {
    var o = document.getElementById('hrms-iv-ovl');
    if (o && o.parentNode) o.parentNode.removeChild(o);
    document.removeEventListener('keydown', onEsc);
  }
  function onEsc(e) { if (e.key === 'Escape') closeNote(); }

  function lastEditedHtml(iv) {
    if (!iv.notesUpdatedBy && !iv.notesUpdatedAt) return '';
    var who = esc(iv.notesUpdatedBy || 'Someone');
    var when = iv.notesUpdatedAt ? ' · ' + esc(iv.notesUpdatedAt) : '';
    return '<div class="hrms-iv-lastedit" id="hrms-iv-lastedit">Last modified by <strong>' + who + '</strong>' + when + '</div>';
  }

  function openNote(iv) {
    closeNote();
    ensureStyle();
    var ovl = document.createElement('div');
    ovl.className = 'hrms-iv-ovl'; ovl.id = 'hrms-iv-ovl';
    ovl.innerHTML =
      '<div class="hrms-iv-modal">' +
        '<h3>Candidate Note</h3>' +
        '<div class="hrms-iv-msub">' + esc(iv.name || '') + (iv.role ? ' · ' + esc(iv.role) : '') + '</div>' +
        '<textarea id="hrms-iv-note-txt" placeholder="Add a note about this candidate…"></textarea>' +
        lastEditedHtml(iv) +
        '<div class="hrms-iv-acts">' +
          '<button type="button" class="hrms-iv-cancel">Cancel</button>' +
          '<button type="button" class="hrms-iv-save">Save Note</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(ovl);

    var txt = ovl.querySelector('#hrms-iv-note-txt');
    txt.value = iv.notes || '';
    txt.focus();

    ovl.addEventListener('click', function (e) { if (e.target === ovl) closeNote(); });
    ovl.querySelector('.hrms-iv-cancel').addEventListener('click', closeNote);
    document.addEventListener('keydown', onEsc);

    var saveBtn = ovl.querySelector('.hrms-iv-save');
    saveBtn.addEventListener('click', function () {
      var val = txt.value;
      saveBtn.disabled = true; saveBtn.textContent = 'Saving…';
      // Open endpoint (any user may edit); it stamps the last-modified user.
      api('/api/interviews/' + iv.id + '/note', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ notes: val, email: actorEmail(), name: actorName() })
      })
        .then(function (updated) {
          var rec = findById(iv.id);
          if (rec && updated && typeof updated === 'object') {
            rec.notes = updated.notes;
            rec.notesUpdatedBy = updated.notesUpdatedBy;
            rec.notesUpdatedByEmail = updated.notesUpdatedByEmail;
            rec.notesUpdatedAt = updated.notesUpdatedAt;
          } else if (rec) {
            rec.notes = val;
          }
          closeNote();
          renderAll();
        })
        .catch(function (err) {
          saveBtn.disabled = false; saveBtn.textContent = 'Save Note';
          alert((err && err.message) || 'Could not save the note.');
        });
    });
  }

  /* ── render everything currently on screen ────────────────────────────── */
  function renderAll() {
    if (document.getElementById('hrms-iv-up')) renderList('up');
    if (document.getElementById('hrms-iv-done')) renderList('done');
    enhanceFollowup();
  }

  /* ── Follow-up "Email Preview": make the body a rich-text editor ────────
   * The modal is rendered by the minified React bundle, so we enhance it in
   * place: swap its read-only <pre> for a contenteditable editor and take over
   * the Send button, posting the edited HTML to /api/interviews/send-followup
   * (which already wraps an HTML body in the branded template).
   * ---------------------------------------------------------------------- */
  // Anchor on the <pre> that holds the body and walk up to the modal. Matching
  // on the heading text is unreliable — it reads "📧 Email Preview — Rejected",
  // so it neither starts with nor equals "Email Preview".
  function findEmailPreview() {
    var pres = document.querySelectorAll('pre');
    for (var i = 0; i < pres.length; i++) {
      var node = pres[i].parentNode;
      for (var depth = 0; depth < 6 && node && node !== document.body; depth++) {
        if ((node.textContent || '').indexOf('Email Preview') !== -1 &&
            node.querySelector('button')) {
          return { modal: node, pre: pres[i] };
        }
        node = node.parentNode;
      }
    }
    return null;
  }

  // "📧 Email Preview — Rejected" -> "Rejected".
  // Only leaf elements: the heading's wrapper also contains the ✕ button, so
  // matching it would yield "Rejected ✕".
  function previewOutcome(modal) {
    var all = modal.querySelectorAll('div, h1, h2, h3, span');
    for (var i = 0; i < all.length; i++) {
      if (all[i].children.length) continue;
      var t = (all[i].textContent || '').trim();
      if (t.indexOf('Email Preview') !== -1 && t.indexOf('—') !== -1) {
        return t.split('—').pop().trim();
      }
    }
    return '';
  }

  // The <span> holding a labelled value ("TO: " / "SUBJECT: " sits in the
  // previous sibling).
  function labelledSpan(modal, label) {
    var spans = modal.querySelectorAll('span');
    for (var i = 0; i < spans.length; i++) {
      if ((spans[i].textContent || '').trim() === label) return spans[i].nextElementSibling;
    }
    return null;
  }

  function labelledValue(modal, label) {
    var el = labelledSpan(modal, label);
    return el ? (el.textContent || '').trim() : '';
  }

  var ICON = {
    mail: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-10 6L2 7"/></svg>',
    save: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><path d="M17 21v-8H7v8M7 3v5h8"/></svg>',
    trash: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m3 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/></svg>',
    eye: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/></svg>',
    code: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m16 18 6-6-6-6M8 6l-6 6 6 6"/></svg>',
    info: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/></svg>',
    send: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m22 2-7 20-4-9-9-4 20-7z"/></svg>',
    x: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>'
  };

  function fieldLabel(text) {
    var d = document.createElement('div');
    d.className = 'hrms-eml-label';
    d.textContent = text;
    return d;
  }

  // Initials for the recipient chip, from a name OR a bare email address.
  // Distinct from initialsOf() above, which takes an interview row.
  function chipInitials(s) {
    var parts = String(s || '').replace(/@.*$/, '').split(/[\s._-]+/).filter(Boolean);
    return ((parts[0] || '?')[0] + (parts[1] ? parts[1][0] : '')).toUpperCase();
  }

  // Replace React's "📧 Email Preview — Rejected" heading with an icon tile,
  // a title, a colour-coded outcome pill and a one-line explainer.
  function dressHeader(modal, outcome) {
    var head = null, all = modal.querySelectorAll('div');
    for (var i = 0; i < all.length; i++) {
      if (!all[i].children.length && (all[i].textContent || '').indexOf('Email Preview') !== -1) {
        head = all[i]; break;
      }
    }
    if (!head || !head.parentNode) return;
    var bar = head.parentNode;                 // holds the heading and the ✕
    bar.classList.add('hrms-eml-head');
    var tone = String(outcome || '').toLowerCase();
    head.outerHTML =
      '<span class="hrms-eml-icon">' + ICON.mail + '</span>' +
      '<span class="hrms-eml-htext">' +
        '<span class="hrms-eml-h1">Email Preview' + (outcome ? ' — ' + esc(outcome) : '') +
          (outcome ? '<span class="hrms-eml-pill ' + esc(tone) + '">' + esc(outcome) + '</span>' : '') +
        '</span>' +
        '<span class="hrms-eml-sub">Review and customize your email before sending.</span>' +
      '</span>';
  }

  function byEmail(email) {
    var e = String(email || '').trim().toLowerCase();
    if (!e) return null;
    for (var i = 0; i < DATA.length; i++) {
      if (String(DATA[i].email || '').trim().toLowerCase() === e) return DATA[i];
    }
    return null;
  }

  /* ── template picker + manager inside the drawer ───────────────────────── */
  function buildTemplateBar(bar, ed, subjInput, outcome, iv, onTemplateChange) {
    var sel = document.createElement('select');
    sel.innerHTML = '<option value="">— Select Template —</option>';
    bar.appendChild(sel);

    function mkBtn(label, title, cls, fn) {
      var b = document.createElement('button');
      b.type = 'button'; b.innerHTML = label; b.title = title;   // label carries an inline SVG
      if (cls) b.className = cls;
      b.addEventListener('click', fn);
      bar.appendChild(b);
      return b;
    }

    var templates = [];
    function current() {
      for (var i = 0; i < templates.length; i++) {
        if (String(templates[i].id) === sel.value) return templates[i];
      }
      return null;
    }

    // Placeholders are rendered server-side for this candidate, so the drawer
    // shows ready-to-send text rather than {{name}}.
    function query() {
      return '?outcome=' + encodeURIComponent(outcome || '') +
             '&name=' + encodeURIComponent((iv && iv.name) || '') +
             '&role=' + encodeURIComponent((iv && iv.role) || '');
    }

    function refresh(selectId) {
      return api('/api/email-templates' + query()).then(function (rows) {
        templates = Array.isArray(rows) ? rows : [];
        sel.innerHTML = '<option value="">— Select Template —</option>' +
          templates.map(function (t) {
            return '<option value="' + t.id + '">' + esc(t.name) +
              (t.isBuiltin ? '' : ' ★') + '</option>';
          }).join('');
        if (selectId) sel.value = String(selectId);
        return templates;
      }).catch(function () {
        sel.innerHTML = '<option value="">Templates unavailable</option>';
      });
    }

    sel.addEventListener('change', function () {
      var t = current();
      if (!t) return;
      subjInput.value = t.subject || '';
      ed.setHTML(t.body || '');
      if (onTemplateChange) onTemplateChange();
    });

    mkBtn(ICON.save + ' Save', 'Update the selected template with what is in the editor', '', function () {
      var t = current();
      if (!t) { alert('Pick a template to update, or use “Save as new”.'); return; }
      api('/api/email-templates/' + t.id, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subject: subjInput.value.trim(), body: ed.getHTML() })
      }).then(function () { refresh(t.id); flash(bar, 'Template saved'); })
        .catch(function (e) { alert('Could not save: ' + (e.message || 'unknown error')); });
    });

    mkBtn(ICON.save + ' Save as new', 'Create a new template from the current subject and body', '', function () {
      var name = window.prompt('Name for the new template');
      if (!name) return;
      api('/api/email-templates', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: name.trim(), outcome: outcome || '',
          subject: subjInput.value.trim(), body: ed.getHTML()
        })
      }).then(function (t) { refresh(t.id); flash(bar, 'Template created'); })
        .catch(function (e) { alert('Could not create: ' + (e.message || 'unknown error')); });
    });

    mkBtn(ICON.trash + ' Delete', 'Delete the selected template (built-ins reset instead)', 'danger', function () {
      var t = current();
      if (!t) { alert('Pick a template first.'); return; }
      var msg = t.isBuiltin
        ? 'Reset “' + t.name + '” to its original wording?'
        : 'Delete the template “' + t.name + '”?';
      if (!window.confirm(msg)) return;
      api('/api/email-templates/' + t.id, { method: 'DELETE' })
        .then(function () { refresh(); flash(bar, t.isBuiltin ? 'Template reset' : 'Template deleted'); })
        .catch(function (e) { alert('Could not delete: ' + (e.message || 'unknown error')); });
    });

    refresh();
  }

  function flash(anchor, text) {
    var el = document.createElement('span');
    el.style.cssText = 'font-size:12px;font-weight:600;color:var(--success,#22d3a5);margin-left:4px';
    el.textContent = text;
    anchor.appendChild(el);
    setTimeout(function () { el.remove(); }, 2200);
  }

  function enhanceEmailPreview() {
    var found = findEmailPreview();
    if (!found) return;
    var modal = found.modal, pre = found.pre;
    if (pre.dataset.hrmsEd === '1') return;
    if (!window.HRMSEditor) { console.warn('[hrms-interviews] HRMSEditor not loaded'); return; }

    var outcome = previewOutcome(modal);
    var toEmail = labelledValue(modal, 'TO:');
    var iv = byEmail(toEmail);

    // ── turn the centred modal into a full-height right drawer ────────────
    modal.classList.add('hrms-eml-drawer');
    if (modal.parentNode && modal.parentNode.classList) modal.parentNode.classList.add('hrms-eml-ovl');

    dressHeader(modal, outcome);

    // ── recipient: bare text -> avatar chip in a labelled card ────────────
    var toEl = labelledSpan(modal, 'TO:');
    if (toEl && toEl.parentNode) {
      var toRow = toEl.parentNode;
      toRow.className = 'hrms-eml-card';
      toRow.innerHTML = '';
      toRow.appendChild(fieldLabel('To'));
      var chipWrap = document.createElement('div');
      chipWrap.className = 'hrms-eml-to';
      chipWrap.innerHTML = '<span class="hrms-eml-chip">' + esc(toEmail) +
        '<button type="button" title="This is the candidate’s address and cannot be changed here">' +
        ICON.x + '</button></span>';
      toRow.appendChild(chipWrap);
      // The address comes from the interview record; removing it would leave
      // nothing to send to, so explain rather than silently doing nothing.
      chipWrap.querySelector('button').addEventListener('click', function () {
        alert('This email goes to the candidate on the interview record (' + toEmail + '), ' +
              'so the recipient cannot be changed here.');
      });
    }

    // ── subject: read-only span -> editable input ─────────────────────────
    var subjEl = labelledSpan(modal, 'SUBJECT:');
    var subjInput = document.createElement('input');
    subjInput.className = 'hrms-eml-subject';
    subjInput.value = subjEl ? (subjEl.textContent || '').trim() : '';
    subjInput.placeholder = 'Subject line';
    if (subjEl && subjEl.parentNode) {
      var subjRow = subjEl.parentNode;
      subjRow.innerHTML = '';
      // Fold Subject into the To card — one card instead of two hands ~40px of
      // height back to the editor, which is the point of the drawer.
      var host = (typeof toRow !== 'undefined' && toRow) ? toRow : subjRow;
      if (host === toRow) subjRow.style.display = 'none';
      else subjRow.className = 'hrms-eml-card';
      var head = document.createElement('div');
      head.className = 'hrms-eml-row';
      head.style.marginTop = host === toRow ? '12px' : '';
      head.appendChild(fieldLabel('Subject'));
      var counter = document.createElement('span');
      counter.className = 'hrms-eml-count';
      head.appendChild(counter);
      host.appendChild(head);
      host.appendChild(subjInput);
      // Subject lines beyond ~120 chars get truncated by most mail clients.
      function countSubject() {
        var n = subjInput.value.length;
        counter.textContent = n + '/120';
        counter.style.color = n > 120 ? '#ef4444' : '';
      }
      subjInput.addEventListener('input', countSubject);
      countSubject();
    }

    // ── body editor in place of the <pre> ─────────────────────────────────
    var ed = window.HRMSEditor.richText({
      html: esc(pre.textContent || '').replace(/\n/g, '<br>'),
      minHeight: '220px'
    });
    pre.dataset.hrmsEd = '1';
    pre.style.display = 'none';

    // Wrap editor + template bar so they can grow to fill the drawer.
    var bodyWrap = document.createElement('div');
    bodyWrap.className = 'hrms-eml-body';
    // Template row belongs with To/Subject in the upper card; the editor gets
    // its own card, with the mode tabs sitting on top of it.
    var tplBar = document.createElement('div');
    tplBar.className = 'hrms-eml-tpl';
    // `host` is the card the Subject ended up in (the To card when merged).
    if (typeof host !== 'undefined' && host) host.appendChild(tplBar);
    else bodyWrap.appendChild(tplBar);

    var editCard = document.createElement('div');
    editCard.className = 'hrms-eml-card hrms-eml-editcard';
    editCard.appendChild(ed.root);
    bodyWrap.appendChild(editCard);
    var note = document.createElement('div');
    note.className = 'hrms-eml-hint';
    note.innerHTML = ICON.info + '<span>Formatting is preserved. Templates can use ' +
      '<code>{{name}}</code>, <code>{{role}}</code>, <code>{{company}}</code>.</span>';
    bodyWrap.appendChild(note);
    pre.parentNode.insertBefore(bodyWrap, pre);

    // Live preview of the real email, rendered by the same server code the
    // send path uses — so what is shown here is what the candidate receives.
    var preview = document.createElement('iframe');
    preview.className = 'hrms-eml-preview';
    preview.style.display = 'none';
    editCard.appendChild(preview);

    var modeBar = document.createElement('div');
    modeBar.className = 'hrms-eml-modes';
    editCard.insertBefore(modeBar, ed.root);

    var seg = document.createElement('div');
    seg.className = 'hrms-eml-seg';
    modeBar.appendChild(seg);
    function mkMode(label, title, icon, parent) {
      var b = document.createElement('button');
      b.type = 'button'; b.title = title;
      b.innerHTML = (icon || '') + '<span>' + label + '</span>';
      (parent || seg).appendChild(b);
      return b;
    }
    var mEdit = mkMode('Visual', 'Visual editor');
    var mHtml = mkMode('HTML', 'Edit the raw HTML source');
    var mPrev = mkMode('Preview', 'Exactly what the candidate will receive', ICON.eye);

    // Pulls the fully-rendered email — header, footer and all — into the HTML
    // editor. Because a complete document is sent verbatim, everything in the
    // branded wrapper becomes editable from that point on.
    var mFull = mkMode('Edit full HTML',
      'Load the complete email, including the branded header and footer, for editing',
      ICON.code, modeBar);
    mFull.classList.add('alt');
    mFull.addEventListener('click', function () {
      if (ed.getHTML().trim().toLowerCase().indexOf('<!doctype') === 0) { setMode('html'); return; }
      if (!window.confirm(
        'Load the complete email — branded header, footer and all — into the HTML editor?\n\n' +
        'You will then control the whole layout, and it is sent exactly as written.')) return;
      mFull.disabled = true;
      api('/api/email-templates/preview', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          subject: subjInput.value, body: ed.getHTML(), outcome: outcome,
          name: (iv && iv.name) || '', role: (iv && iv.role) || ''
        })
      }).then(function (r) {
        // setSource, not setHTML: a complete document must bypass the visual
        // editor, whose innerHTML would strip <html>/<body>.
        ed.setSource((r && r.html) || '');
        setMode('html');
        flash(modeBar, 'Full email loaded — you now control the whole layout');
      }).catch(function (e) {
        alert('Could not load the full HTML: ' + (e.message || 'unknown error'));
      }).then(function () { mFull.disabled = false; });
    });

    var standaloneNote = document.createElement('span');
    standaloneNote.className = 'hrms-eml-standalone';
    modeBar.appendChild(standaloneNote);

    function setMode(mode) {
      [mEdit, mHtml, mPrev].forEach(function (b) { b.classList.remove('on'); });
      ed.root.style.display = mode === 'preview' ? 'none' : '';
      preview.style.display = mode === 'preview' ? '' : 'none';
      if (mode === 'preview') {
        mPrev.classList.add('on');
        renderPreview();
      } else {
        ed.setHtmlMode(mode === 'html');
        // The editor refuses to leave source mode for a complete document, so
        // reflect what it actually did rather than what we asked for.
        (ed.isHtmlMode() ? mHtml : mEdit).classList.add('on');
      }
    }

    var previewRevision = 0;
    function renderPreview() {
      var revision = ++previewRevision;
      preview.srcdoc = '<p style="font:14px sans-serif;color:#64748b;padding:16px">Rendering…</p>';
      api('/api/email-templates/preview', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          subject: subjInput.value, body: ed.getHTML(), outcome: outcome,
          name: (iv && iv.name) || '', role: (iv && iv.role) || ''
        })
      }).then(function (r) {
        if (revision !== previewRevision) return;
        preview.srcdoc = (r && r.html) || '';
        standaloneNote.textContent = r && r.standalone
          ? 'Your HTML is sent as-is (branded wrapper skipped).'
          : '';
      }).catch(function (e) {
        if (revision !== previewRevision) return;
        preview.srcdoc = '<p style="font:14px sans-serif;color:#ef4444;padding:16px">' +
          'Could not render preview: ' + esc(e.message || '') + '</p>';
      });
    }

    mEdit.addEventListener('click', function () { setMode('edit'); });
    mHtml.addEventListener('click', function () { setMode('html'); });
    mPrev.addEventListener('click', function () { setMode('preview'); });
    setMode('edit');

    buildTemplateBar(tplBar, ed, subjInput, outcome, iv, function () {
      if (preview.style.display !== 'none') renderPreview();
    });

    // Take over Send so our edited HTML is what actually goes out.
    var btns = modal.querySelectorAll('button');
    for (var i = 0; i < btns.length; i++) {
      var b = btns[i];
      var txt = (b.textContent || '');
      // Restyle the footer while we're here: React ships an emoji label.
      if (txt.indexOf('Close') !== -1 && b.dataset.hrmsFoot !== '1') {
        b.dataset.hrmsFoot = '1';
        if (b.parentNode) b.parentNode.classList.add('hrms-eml-foot');
        b.innerHTML = ICON.x + '<span>Close</span>';
      }
      if (txt.indexOf('Send This Email') === -1 || b.dataset.hrmsEd === '1') continue;
      b.dataset.hrmsEd = '1';
      if (b.parentNode) b.parentNode.classList.add('hrms-eml-foot');
      b.innerHTML = ICON.send + '<span>Send This Email</span>';
      b.addEventListener('click', function (e) {
        var btn = e.currentTarget;
        e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
        if (btn.disabled) return;
        var html = ed.getHTML().trim();
        if (!html) { alert('The email body is empty.'); return; }
        btn.disabled = true; btn.innerHTML = '<span>Sending…</span>';
        var target = byEmail(toEmail);
        var body = { outcome: outcome, subject: subjInput.value.trim(),
                     body: html, toEmail: toEmail };
        if (target) { body.interviewId = target.id; body.toName = target.name; body.role = target.role; }
        api('/api/interviews/send-followup', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
        }).then(function () {
          btn.innerHTML = '<span>Sent ✓</span>';
          load(true);
          setTimeout(function () {
            var x = modal.querySelector('button');   // the ✕ in the header
            if (x) x.click();
          }, 700);
        }).catch(function (err) {
          alert('Could not send the email: ' + (err.message || 'unknown error'));
          btn.disabled = false; btn.innerHTML = ICON.send + '<span>Send This Email</span>';
        });
      }, true);   // capture phase — runs before React's own handler
    }
  }

  /* ── deep link from the Recruit dashboard KPI cards ───────────────────── */
  /* #iv-all       Applications      → both lists reset to All
   * #iv-selected  Avg Time to Hire  → Recently Completed filtered to Selected
   * #iv-completed Offer Accepted    → Recently Completed, all outcomes
   * Applied once per hash, after both of our list cards have mounted. */
  var appliedHash = '';
  function applyHashFocus() {
    var h = location.hash;
    if (!/^#iv-(all|selected|completed)$/.test(h)) { appliedHash = ''; return; }
    if (appliedHash === h) return;
    var upBody = document.getElementById('hrms-iv-up'), doneBody = document.getElementById('hrms-iv-done');
    if (!upBody || !doneBody) return;
    appliedHash = h;
    state.up = { q: '', status: 'All', page: 0 };
    state.done = { q: '', outcome: h === '#iv-selected' ? 'Selected' : 'All', page: 0 };
    renderShell(upBody, 'up');
    renderShell(doneBody, 'done');
    if (h === '#iv-all') { window.scrollTo({ top: 0, behavior: 'smooth' }); return; }
    var card = doneBody.closest('.card') || doneBody;
    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    card.classList.remove('hrms-iv-focus');
    void card.offsetWidth;
    card.classList.add('hrms-iv-focus');
    setTimeout(function () { card.classList.remove('hrms-iv-focus'); }, 2600);
  }

  /* ── boot ─────────────────────────────────────────────────────────────── */
  function tick() {
    if (!onPage()) { appliedHash = ''; return; }
    ensureStyle();
    tagCandidateScreeningCard();
    tagTechnicalStepIcon();
    var up = cardByTitle('Upcoming Interviews');
    var done = cardByTitle('Recently Completed');
    var fu = cardByTitle('Candidate Follow-up Status');
    if (up) ensureReplaced(up, 'up');
    if (done) ensureReplaced(done, 'done');
    if (fu) enhanceFollowup();
    applyHashFocus();
    hideAutoFollowupBanner();
    decorateLinksTable();
    wireCopy();
    badgeCreateForm();
    enhanceEmailPreview();
    if ((up || done || fu) && !loaded && !loading) load(false);
  }

  function start() {
    tick();
    var scheduled = false;
    new MutationObserver(function () {
      if (scheduled) return; scheduled = true;
      requestAnimationFrame(function () { scheduled = false; tick(); });
    }).observe(document.body, { childList: true, subtree: true });
    window.addEventListener('popstate', function () { loaded = false; tick(); });
    window.addEventListener('hrmsNavigate', function () { loaded = false; tick(); });
    document.addEventListener('visibilitychange', function () { if (!document.hidden && onPage()) load(true); });
    window.addEventListener('hrmsNetOnline', function () { retryAt = 0; if (onPage()) load(true); });
    setInterval(function () { if (onPage() && (document.getElementById('hrms-iv-up') || document.getElementById('hrms-iv-done'))) load(true); }, 20000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();

  console.log('[hrms-interviews v1] loaded');
})();
