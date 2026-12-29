/*
 * hrms-recruit-cards.js
 * ---------------------------------------------------------------------------
 * Makes the four top cards on Recruit (/recruit) open the place they describe,
 * without a bundle rebuild:
 *
 *   • Open Roles        → Job Board, open jobs only (/recruit/job-board#active-jobs,
 *                         the link the Dashboard's "active job posts" row uses).
 *   • Applications      → the candidate board on this page.
 *   • Offer Accepted    → the Offer column of the candidate board.
 *   • Avg Time to Hire  → Time to Hire report: days from application to hire,
 *                         for each job (GET /api/recruit/analytics/time-to-hire).
 *
 * The bundle shows a fixed "18d" on Avg Time to Hire as soon as one candidate is
 * selected. This file replaces it with the real average from the same endpoint
 * the report uses, so the card and the report always agree.
 *
 * Kept applied by a MutationObserver. Theme-aware. Identity + auth headers are
 * attached by hrms-actor.js.
 */
(function () {
  'use strict';

  var PATH = '/recruit';
  var API = '/api/recruit/analytics/time-to-hire';
  var STYLE_ID = 'hrms-rc-style';
  var OVERLAY_ID = 'hrms-rc-overlay';
  var CARDS = {
    'Open Roles':       { act: 'roles', hint: 'Open the Job Board with open jobs only' },
    'Applications':     { act: 'board', hint: 'Go to the candidate board' },
    'Offer Accepted':   { act: 'offer', hint: 'Go to the Offer column' },
    'Avg Time to Hire': { act: 'hire',  hint: 'Open the Time to Hire report' }
  };

  // status: idle | loading | ready | error
  var report = { status: 'idle', data: null, seq: 0 };
  var wasOnPage = false;
  var lastFocus = null;

  /* ── helpers ──────────────────────────────────────────────────────────── */
  function onPage() { return location.pathname.replace(/\/+$/, '') === PATH; }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function days(v) { return typeof v === 'number' && isFinite(v) ? (Math.round(v * 10) / 10) + 'd' : '—'; }
  function plural(n, word) { return n + ' ' + word + (n === 1 ? '' : 's'); }
  function fmtDate(iso) {
    if (!iso) return '—';
    if (window.__hrmsDate) return window.__hrmsDate(String(iso).slice(0, 10));
    return String(iso).slice(0, 10);
  }
  function goTo(href) {
    if (window.__reactRouterNavigate) window.__reactRouterNavigate(href);
    else window.location.href = href;
  }

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = [
      '.stat-card[data-rc]{cursor:pointer}',
      '.stat-card[data-rc]:focus-visible{outline:2px solid var(--accent,#2563eb);outline-offset:2px}',
      '@keyframes hrms-rc-pulse{0%,100%{box-shadow:0 0 0 0 rgba(49,94,234,0)}15%,65%{box-shadow:0 0 0 4px rgba(49,94,234,.28)}}',
      '.hrms-rc-highlight{animation:hrms-rc-pulse 2.5s ease-out;border-radius:var(--radius,12px);scroll-margin-top:16px}',
      '#' + OVERLAY_ID + '{position:fixed;inset:0;z-index:9950;display:flex;align-items:center;justify-content:center;padding:20px;background:rgba(0,0,0,.5)}',
      '.hrms-rc-modal{width:860px;max-width:100%;max-height:88vh;display:flex;flex-direction:column;background:var(--bg2,#fff);color:var(--text,#111);border:1px solid var(--border2,#d1d5db);border-radius:14px;box-shadow:0 24px 70px rgba(0,0,0,.35);outline:none}',
      '.hrms-rc-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:18px 22px;border-bottom:1px solid var(--border2,#d1d5db)}',
      '.hrms-rc-title{margin:0;font-size:17px;font-weight:700}',
      '.hrms-rc-sub{margin-top:3px;font-size:12px;color:var(--text2,#4b5563)}',
      '.hrms-rc-x{flex-shrink:0;width:32px;height:32px;border:none;border-radius:50%;background:var(--bg3,#f3f4f6);color:var(--text,#111);font-size:18px;line-height:1;cursor:pointer}',
      '.hrms-rc-body{padding:18px 22px 22px;overflow-y:auto}',
      '.hrms-rc-tiles{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-bottom:16px}',
      '.hrms-rc-tile{background:var(--bg3,#f3f4f6);border:1px solid var(--border2,#d1d5db);border-radius:10px;padding:12px 14px}',
      '.hrms-rc-lbl{font-size:12px;color:var(--text2,#4b5563)}',
      '.hrms-rc-val{margin-top:4px;font-size:22px;font-weight:700}',
      '.hrms-rc-scroll{overflow-x:auto;border:1px solid var(--border2,#d1d5db);border-radius:10px}',
      '.hrms-rc-tbl{width:100%;border-collapse:collapse;font-size:13px}',
      '.hrms-rc-tbl th,.hrms-rc-tbl td{padding:10px 12px;text-align:left;white-space:nowrap;border-bottom:1px solid var(--border2,#d1d5db)}',
      '.hrms-rc-tbl tbody tr:last-child td{border-bottom:none}',
      '.hrms-rc-tbl th{font-size:12px;font-weight:600;color:var(--text2,#4b5563);background:var(--bg3,#f3f4f6)}',
      '.hrms-rc-tbl td.t{white-space:normal;min-width:180px}',
      '.hrms-rc-tbl .n{text-align:right;font-variant-numeric:tabular-nums}',
      '.hrms-rc-code{font-size:12px;color:var(--text2,#4b5563)}',
      '.hrms-rc-msg{padding:36px 16px;text-align:center;font-size:13px;color:var(--text2,#4b5563)}',
      '.hrms-rc-msg b{display:block;margin-bottom:6px;font-size:15px;color:var(--text,#111)}',
      '.hrms-rc-btn{margin-top:14px;padding:8px 16px;border:1px solid var(--border2,#d1d5db);border-radius:8px;background:var(--bg3,#f3f4f6);color:var(--text,#111);font:inherit;font-weight:600;cursor:pointer}',
      '.hrms-rc-note{margin-top:12px;font-size:12px;color:var(--text2,#4b5563)}',
      '@media(max-width:640px){#' + OVERLAY_ID + '{padding:10px}.hrms-rc-head,.hrms-rc-body{padding-left:14px;padding-right:14px}.hrms-rc-tiles{gap:8px}.hrms-rc-tile{padding:10px}.hrms-rc-val{font-size:18px}}',
      '@media(prefers-reduced-motion:reduce){.hrms-rc-highlight{animation:none;outline:2px solid var(--accent,#2563eb)}}'
    ].join('\n');
    document.head.appendChild(st);
  }

  /* ── time-to-hire data ────────────────────────────────────────────────── */
  function loadReport() {
    var seq = ++report.seq;
    if (!report.data) report.status = 'loading';
    return fetch(API)
      .then(function (r) { if (!r.ok) throw new Error('time-to-hire ' + r.status); return r.json(); })
      .then(function (d) {
        if (seq !== report.seq) return;
        report.data = d;
        report.status = 'ready';
      })
      .catch(function (error) {
        if (seq !== report.seq) return;
        console.warn('[Recruit cards] Could not load time to hire:', error);
        report.data = null;
        report.status = 'error';
      })
      .then(function () {
        if (seq !== report.seq) return;
        apply();
        renderReport();
      });
  }

  /* ── cards ────────────────────────────────────────────────────────────── */
  function setText(el, text) { if (el && el.textContent !== text) el.textContent = text; }

  function paintHireCard(card) {
    var d = report.data;
    var sub = 'Loading…';
    if (report.status === 'ready') sub = d.hires + ' hired';
    else if (report.status === 'error') sub = 'Could not load';
    setText(card.querySelector('.stat-value'), d ? days(d.avgDays) : '—');
    setText(card.querySelector('.stat-sub'), sub);
  }

  function apply() {
    if (!onPage()) return;
    var cards = document.querySelectorAll('.content .stat-grid .stat-card');
    for (var i = 0; i < cards.length; i++) {
      var label = cards[i].querySelector('.stat-label');
      var def = label && CARDS[label.textContent.trim()];
      if (!def) continue;
      if (cards[i].getAttribute('data-rc') !== def.act) {
        cards[i].setAttribute('data-rc', def.act);
        cards[i].setAttribute('role', 'button');
        cards[i].setAttribute('tabindex', '0');
        cards[i].setAttribute('title', def.hint);
      }
      if (def.act === 'hire') paintHireCard(cards[i]);
    }
  }

  function highlight(el) {
    var calm = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.classList.remove('hrms-rc-highlight');
    void el.offsetWidth;
    el.classList.add('hrms-rc-highlight');
    el.scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'start' });
    setTimeout(function () { el.classList.remove('hrms-rc-highlight'); }, 2600);
  }

  function board() { return document.querySelector('.content .kanban'); }
  function offerColumn() {
    var heads = document.querySelectorAll('.content .kanban .kanban-col-head');
    for (var i = 0; i < heads.length; i++) {
      var name = heads[i].querySelector('span');
      if (name && name.textContent.trim() === 'Offer') return heads[i].parentElement;
    }
    return null;
  }
  // Pipeline Quick View can hide the Offer column (Stage Focus). Its own Clear button resets it.
  function clearQuickView() {
    var buttons = document.querySelectorAll('.content button');
    for (var i = 0; i < buttons.length; i++) {
      if (/^clear/i.test(buttons[i].textContent.trim())) { buttons[i].click(); return true; }
    }
    return false;
  }
  function showOffer() {
    var column = offerColumn();
    if (column) { highlight(column); return; }
    if (!clearQuickView()) return;
    setTimeout(function () { var el = offerColumn(); if (el) highlight(el); }, 80);
  }

  function run(act, card) {
    if (act === 'roles') goTo('/recruit/job-board#active-jobs');
    else if (act === 'board') { var el = board(); if (el) highlight(el); }
    else if (act === 'offer') showOffer();
    else if (act === 'hire') openReport(card);
  }

  /* ── Time to Hire report ──────────────────────────────────────────────── */
  function tile(label, value) {
    return '<div class="hrms-rc-tile"><div class="hrms-rc-lbl">' + esc(label) + '</div><div class="hrms-rc-val">' + esc(value) + '</div></div>';
  }
  function reportHtml() {
    if (report.status === 'error') {
      return '<div class="hrms-rc-msg" role="alert"><b>Could not load the report</b>Check your connection and try again.' +
        '<br><button type="button" class="hrms-rc-btn" data-rc-act="retry">Try again</button></div>';
    }
    if (!report.data) return '<div class="hrms-rc-msg" role="status">Loading…</div>';
    var d = report.data;
    var jobs = d.jobs || [];
    if (!d.hires) {
      return '<div class="hrms-rc-msg"><b>No hires yet</b>' +
        'A job appears here when an application for it is moved to Hired in Job Applications.</div>';
    }
    return '<div class="hrms-rc-tiles">' +
        tile('Average', days(d.avgDays)) + tile('Hires', d.hires) + tile('Jobs with a hire', jobs.length) +
      '</div>' +
      '<div class="hrms-rc-scroll"><table class="hrms-rc-tbl"><thead><tr>' +
        '<th>Job</th><th>Department</th><th class="n">Hires</th><th class="n">Average</th>' +
        '<th class="n">Fastest</th><th class="n">Slowest</th><th>Last hire</th>' +
      '</tr></thead><tbody>' +
      jobs.map(function (j) {
        return '<tr><td class="t">' + esc(j.jobTitle || 'Untitled job') +
          (j.jobCode ? '<div class="hrms-rc-code">' + esc(j.jobCode) + '</div>' : '') + '</td>' +
          '<td>' + esc(j.department || '—') + '</td>' +
          '<td class="n">' + esc(j.hires) + '</td>' +
          '<td class="n"><b>' + esc(days(j.avgDays)) + '</b></td>' +
          '<td class="n">' + esc(days(j.minDays)) + '</td>' +
          '<td class="n">' + esc(days(j.maxDays)) + '</td>' +
          '<td>' + esc(fmtDate(j.lastHiredAt)) + '</td></tr>';
      }).join('') + '</tbody></table></div>' +
      (d.estimated
        ? '<div class="hrms-rc-note">' + esc(plural(d.estimated, 'hire')) + ' had no recorded hire date, so the date the application was last updated is used.</div>'
        : '');
  }
  function renderReport() {
    var body = document.querySelector('#' + OVERLAY_ID + ' .hrms-rc-body');
    if (body) body.innerHTML = reportHtml();
  }
  function openReport(card) {
    if (document.getElementById(OVERLAY_ID)) return;
    lastFocus = card || document.activeElement;
    var o = document.createElement('div');
    o.id = OVERLAY_ID;
    o.innerHTML = '<div class="hrms-rc-modal" role="dialog" aria-modal="true" aria-labelledby="hrms-rc-title" tabindex="-1">' +
      '<div class="hrms-rc-head"><div><h2 class="hrms-rc-title" id="hrms-rc-title">Time to Hire</h2>' +
      '<div class="hrms-rc-sub">Days from application to hire, for each job</div></div>' +
      '<button type="button" class="hrms-rc-x" data-rc-act="close" aria-label="Close">&times;</button></div>' +
      '<div class="hrms-rc-body"></div></div>';
    o.addEventListener('click', function (e) {
      var el = e.target.closest('[data-rc-act]');
      var act = el && el.getAttribute('data-rc-act');
      if (e.target === o || act === 'close') closeReport();
      else if (act === 'retry') { report.status = 'loading'; renderReport(); loadReport(); }
    });
    document.body.appendChild(o);
    renderReport();
    o.querySelector('.hrms-rc-modal').focus();
    loadReport();
  }
  function closeReport() {
    var o = document.getElementById(OVERLAY_ID);
    if (!o) return;
    o.remove();
    if (lastFocus && document.contains(lastFocus)) lastFocus.focus({ preventScroll: true });
    lastFocus = null;
  }
  // Tab stays inside the open report.
  function trapTab(e, o) {
    var items = o.querySelectorAll('button');
    var first = items[0], last = items[items.length - 1];
    var inside = Array.prototype.indexOf.call(items, document.activeElement) !== -1;
    if (e.shiftKey && (!inside || document.activeElement === first)) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && (!inside || document.activeElement === last)) { e.preventDefault(); first.focus(); }
  }

  /* ── boot ─────────────────────────────────────────────────────────────── */
  function sync() {
    var here = onPage();
    if (here && !wasOnPage) { wasOnPage = true; loadReport(); }   // fresh numbers on every visit
    if (!here && wasOnPage) { wasOnPage = false; closeReport(); }
    if (here) apply();
  }
  function start() {
    ensureStyle();
    document.addEventListener('click', function (e) {
      var card = onPage() && e.target.closest && e.target.closest('.stat-card[data-rc]');
      if (card) run(card.getAttribute('data-rc'), card);
    });
    document.addEventListener('keydown', function (e) {
      var o = document.getElementById(OVERLAY_ID);
      if (o) {
        if (e.key === 'Escape') closeReport();
        else if (e.key === 'Tab') trapTab(e, o);
        return;
      }
      if (e.key !== 'Enter' && e.key !== ' ') return;
      var el = e.target;
      if (!onPage() || !el.matches || !el.matches('.stat-card[data-rc]')) return;
      e.preventDefault();
      run(el.getAttribute('data-rc'), el);
    });
    sync();
    var scheduled = false;
    new MutationObserver(function () {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(function () { scheduled = false; sync(); });
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
    window.addEventListener('popstate', function () { setTimeout(sync, 60); });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
