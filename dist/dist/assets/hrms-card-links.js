/*
 * hrms-card-links.js
 * ---------------------------------------------------------------------------
 * Card → destination links for Recruit (spec: "HRMS card redirects, selected
 * pages"). Three jobs:
 *
 *  1. F2F Interview (/recruit/interview): the stat cards open the matching tab /
 *     list. The tabs are React state in the bundle, so a card sets a one-shot
 *     intent (window.__hrmsF2F = {tab, outcome, email, shared, sort}) that the
 *     tab components read when they mount, then clicks the real tab button.
 *       Total Interviews / Total Candidates -> Schedule & Links
 *       Links Shared                        -> Schedule & Links, link-shared only
 *       Follow-ups Sent                     -> Follow-up Emails
 *       Interviews Scheduled                -> Upcoming Interviews list
 *       Completed                           -> Recently Completed list
 *       Offers Extended (both cards)        -> Offers list (modal built here)
 *
 *  2. window.__hrmsGo(spec): one entry point for the KPI dashboards (their cards
 *     are our own DOM) to open another page already filtered:
 *       f2f:<tab>[:key=val,...]   cc:<kind>   jobs:<kind>   ws:<status>   bs:<kind>
 *
 *  3. The Offers list itself (candidates whose interview outcome is Selected).
 */
(function () {
  'use strict';

  var F2F = '/recruit/interview';
  var TAB_LABEL = { dashboard: 'Dashboard', schedule: 'Schedule & Links', followup: 'Follow-up Emails', recordings: 'Recordings' };

  function path() { return location.pathname.replace(/\/+$/, ''); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function nav(p) {
    if (typeof window.__reactRouterNavigate === 'function') window.__reactRouterNavigate(p);
    else window.location.href = p;
  }
  function waitFor(test, done, ms) {
    var t0 = Date.now();
    (function poll() {
      var r = test();
      if (r) return done(r);
      if (Date.now() - t0 < (ms || 6000)) setTimeout(poll, 100);
    })();
  }
  function flash(el) {
    if (!el) return;
    el.classList.remove('hrms-iv-focus'); void el.offsetWidth; el.classList.add('hrms-iv-focus');
    setTimeout(function () { el.classList.remove('hrms-iv-focus'); }, 2600);
  }

  /* ── F2F tabs ─────────────────────────────────────────────────────────── */
  function tabBtn(label) {
    var bs = document.querySelectorAll('.content button');
    for (var i = 0; i < bs.length; i++) if ((bs[i].textContent || '').trim() === label) return bs[i];
    return null;
  }
  function isActiveTab(b) { return /accent/.test(b.style.background || ''); }
  function revealTabs(btn) { setTimeout(function () { try { btn.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (_) {} }, 60); }

  function goF2F(intent) {
    var label = TAB_LABEL[intent.tab] || TAB_LABEL.dashboard;
    if (path() !== F2F) {
      // The page reads the intent while it mounts (initial tab + filters).
      window.__hrmsF2F = intent;
      nav(F2F);
      waitFor(function () { return tabBtn('Dashboard'); }, function () {
        var b = tabBtn(label);
        if (b && !isActiveTab(b)) { window.__hrmsF2F = intent; b.click(); }
        if (b) revealTabs(b);
      });
      return;
    }
    var btn = tabBtn(label);
    if (!btn) return;
    // Re-clicking the open tab would keep its old filters, so bounce through
    // Dashboard to remount it with the new ones.
    if (isActiveTab(btn)) { var d = tabBtn('Dashboard'); if (d && d !== btn) d.click(); }
    window.__hrmsF2F = intent;
    btn.click();
    revealTabs(btn);
  }

  function scrollToList(kind) {
    var body = document.getElementById(kind === 'up' ? 'hrms-iv-up' : 'hrms-iv-done');
    var card = body && (body.closest('.card') || body);
    if (!card) {
      var want = kind === 'up' ? 'Upcoming Interviews' : 'Recently Completed';
      var ts = document.querySelectorAll('.card-title');
      for (var i = 0; i < ts.length; i++) if ((ts[i].textContent || '').trim() === want) { card = ts[i].closest('.card'); break; }
    }
    if (!card) return;
    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    flash(card);
  }

  var F2F_CARD = {
    'total interviews':     function () { goF2F({ tab: 'schedule' }); },
    'links shared':         function () { goF2F({ tab: 'schedule', shared: 1 }); },
    'total candidates':     function () { goF2F({ tab: 'schedule' }); },
    'follow-ups sent':      function () { goF2F({ tab: 'followup' }); },
    'interviews scheduled': function () { scrollToList('up'); },
    'completed':            function () { scrollToList('done'); },
    'offers extended':      function () { openOffers(); }
  };
  var F2F_TITLE = {
    'total interviews': 'Open Schedule & Links', 'links shared': 'Open Schedule & Links (link shared only)',
    'total candidates': 'Open Schedule & Links', 'follow-ups sent': 'Open Follow-up Emails',
    'interviews scheduled': 'Go to Upcoming Interviews', 'completed': 'Go to Recently Completed',
    'offers extended': 'Open the Offers list'
  };

  function labelOf(card) {
    var el = card.querySelector('.stat-label');
    return el ? (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase() : '';
  }
  function tagF2FCards() {
    var cards = document.querySelectorAll('.content .stat-grid .stat-card');
    var on = path() === F2F;
    for (var i = 0; i < cards.length; i++) {
      var c = cards[i], key = on ? labelOf(c) : '';
      if (key && F2F_CARD[key]) {
        if (c.getAttribute('data-cl') !== key) {
          c.setAttribute('data-cl', key); c.setAttribute('role', 'link'); c.setAttribute('tabindex', '0'); c.setAttribute('title', F2F_TITLE[key]);
        }
      } else if (c.hasAttribute('data-cl')) {
        c.removeAttribute('data-cl'); c.removeAttribute('role'); c.removeAttribute('tabindex'); c.removeAttribute('title');
      }
    }
  }

  /* ── Offers list ──────────────────────────────────────────────────────── */
  var OFFERS_ID = 'hrms-offers-modal', STYLE_ID = 'hrms-cl-style';
  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var st = document.createElement('style'); st.id = STYLE_ID;
    st.textContent = [
      '.stat-card[data-cl]{cursor:pointer;transition:transform .15s ease,box-shadow .15s ease,border-color .15s ease;}',
      '@media(hover:hover){.stat-card[data-cl]:hover{transform:translateY(-2px);border-color:var(--accent,#4f8ef7);box-shadow:0 6px 18px rgba(0,0,0,.14);}}',
      '.stat-card[data-cl]:focus-visible{outline:2px solid var(--accent,#4f8ef7);outline-offset:2px;}',
      '@keyframes hrms-iv-focus{0%,60%{box-shadow:0 0 0 3px var(--accent,#4f8ef7)}100%{box-shadow:0 0 0 0 transparent}}',
      '.hrms-iv-focus{animation:hrms-iv-focus 2.4s ease-out 1;}',
      '#' + OFFERS_ID + '{position:fixed;inset:0;z-index:700;background:rgba(0,0,0,.6);display:flex;align-items:center;justify-content:center;padding:18px;}',
      '#' + OFFERS_ID + ' .of-box{background:var(--bg2,#fff);color:var(--text,#111);border:1px solid var(--border2,#ddd);border-radius:14px;width:980px;max-width:100%;max-height:88vh;display:flex;flex-direction:column;box-shadow:0 20px 60px rgba(0,0,0,.35);}',
      '#' + OFFERS_ID + ' .of-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:16px 20px;border-bottom:1px solid var(--border2,#ddd);}',
      '#' + OFFERS_ID + ' .of-ttl{font-family:var(--font-d,inherit);font-size:16px;font-weight:700;}',
      '#' + OFFERS_ID + ' .of-sub{font-size:11px;color:var(--text3,#888);margin-top:2px;}',
      '#' + OFFERS_ID + ' .of-x{background:transparent;border:none;color:var(--text3,#888);font-size:24px;line-height:1;cursor:pointer;padding:2px 8px;border-radius:6px;}',
      '#' + OFFERS_ID + ' .of-x:hover{background:var(--bg3,#eee);color:var(--text,#111);}',
      '#' + OFFERS_ID + ' .of-bar{padding:12px 20px 0;}',
      '#' + OFFERS_ID + ' .of-q{width:100%;box-sizing:border-box;background:var(--bg3,#f3f4f6);border:1px solid var(--border2,#ddd);border-radius:8px;padding:8px 11px;color:var(--text,#111);font-size:12px;outline:none;}',
      '#' + OFFERS_ID + ' .of-body{padding:12px 20px 18px;overflow:auto;}',
      '#' + OFFERS_ID + ' table{width:100%;border-collapse:collapse;font-size:12px;}',
      '#' + OFFERS_ID + ' th{text-align:left;font-size:10.5px;text-transform:uppercase;letter-spacing:.5px;color:var(--text3,#888);padding:9px 10px;border-bottom:1px solid var(--border2,#ddd);white-space:nowrap;position:sticky;top:0;background:var(--bg2,#fff);}',
      '#' + OFFERS_ID + ' td{padding:10px;border-bottom:1px solid var(--border2,#ddd);vertical-align:middle;}',
      '#' + OFFERS_ID + ' .of-c{text-align:center;}',
      '#' + OFFERS_ID + ' .of-nm{font-weight:600;}',
      '#' + OFFERS_ID + ' .of-em{font-size:10.5px;color:var(--text3,#888);}',
      '#' + OFFERS_ID + ' .of-pill{display:inline-block;min-width:96px;text-align:center;border-radius:999px;padding:3px 10px;font-size:10.5px;font-weight:700;}',
      '#' + OFFERS_ID + ' .of-pill.wait{background:rgba(168,85,247,.14);color:#a855f7;}',
      '#' + OFFERS_ID + ' .of-pill.sent{background:rgba(34,197,94,.14);color:#16a34a;}',
      '#' + OFFERS_ID + ' .of-pill.unsent{background:rgba(245,158,11,.16);color:#d97706;}',
      '#' + OFFERS_ID + ' .of-empty{text-align:center;padding:46px 12px;color:var(--text3,#888);}',
      '#' + OFFERS_ID + ' .of-empty b{display:block;color:var(--text,#111);font-size:15px;margin-bottom:6px;}'
    ].join('');
    document.head.appendChild(st);
  }

  function closeOffers() {
    var m = document.getElementById(OFFERS_ID);
    if (m) m.remove();
    document.removeEventListener('keydown', onOffersKey);
  }
  function onOffersKey(e) { if (e.key === 'Escape') closeOffers(); }

  function openOffers() {
    ensureStyle(); closeOffers();
    var m = document.createElement('div'); m.id = OFFERS_ID;
    m.innerHTML = '<div class="of-box" role="dialog" aria-label="Offers Extended">' +
      '<div class="of-head"><div><div class="of-ttl">Offers Extended</div><div class="of-sub" id="of-sub">Candidates with an offer and its status</div></div><button class="of-x" type="button" aria-label="Close">&times;</button></div>' +
      '<div class="of-bar"><input class="of-q" id="of-q" type="search" placeholder="Search name, role or email..."></div>' +
      '<div class="of-body" id="of-body"><div class="of-empty">Loading offers...</div></div></div>';
    document.body.appendChild(m);
    m.addEventListener('click', function (e) { if (e.target === m || (e.target.closest && e.target.closest('.of-x'))) closeOffers(); });
    document.addEventListener('keydown', onOffersKey);

    var rows = [];
    function draw() {
      var body = document.getElementById('of-body'); if (!body) return;
      var q = ((document.getElementById('of-q') || {}).value || '').trim().toLowerCase();
      var shown = rows.filter(function (r) { return !q || (String(r.name || '') + ' ' + String(r.role || '') + ' ' + String(r.email || '')).toLowerCase().indexOf(q) !== -1; });
      document.getElementById('of-sub').textContent = rows.length
        ? shown.length + ' of ' + rows.length + ' candidate' + (rows.length === 1 ? '' : 's') + ' with an offer'
        : 'Candidates with an offer and its status';
      if (!rows.length) { body.innerHTML = '<div class="of-empty"><b>No offers extended yet</b>Candidates with an offer and its status will appear here once an interview outcome is set to Selected.</div>'; return; }
      if (!shown.length) { body.innerHTML = '<div class="of-empty">No offers match your search.</div>'; return; }
      body.innerHTML = '<table><thead><tr><th>Candidate</th><th>Role</th><th>Recruiter</th><th>Interview</th><th class="of-c">Score</th><th class="of-c">Offer Status</th><th class="of-c">Offer Email</th></tr></thead><tbody>' +
        shown.map(function (r) {
          var when = r.interviewDate ? ((window.__hrmsDate ? window.__hrmsDate(r.interviewDate) : r.interviewDate) + (r.time ? ' ' + r.time : '')) : '-';
          return '<tr><td><div class="of-nm">' + esc(r.name) + '</div><div class="of-em">' + esc(r.email) + '</div></td>' +
            '<td>' + esc(r.role || '-') + '</td><td>' + esc(r.interviewer || '-') + '</td><td>' + esc(when) + '</td>' +
            '<td class="of-c">' + (Number(r.score) > 0 ? esc(r.score) + '/100' : '-') + '</td>' +
            '<td class="of-c"><span class="of-pill wait">Awaiting sign</span></td>' +
            '<td class="of-c"><span class="of-pill ' + (r.emailSent ? 'sent' : 'unsent') + '">' + (r.emailSent ? 'Sent' : 'Not sent') + '</span></td></tr>';
        }).join('') + '</tbody></table>';
    }
    m.querySelector('#of-q').addEventListener('input', draw);
    fetch('/api/interviews').then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (d) {
        var all = Array.isArray(d) ? d : (d && d.results) || [];
        rows = all.filter(function (x) { return x && x.outcome === 'Selected'; });   // same rule as the card count
        draw();
      })
      .catch(function () {
        var body = document.getElementById('of-body');
        if (body) body.innerHTML = '<div class="of-empty"><b>Could not load offers</b>Please try again.</div>';
      });
  }
  window.__hrmsOpenOffers = openOffers;

  /* ── cross-page entry point for the KPI dashboards ───────────────────── */
  function go(spec) {
    var p = String(spec || '').split(':');
    var kind = p[0], arg = p[1] || '', rest = p.slice(2).join(':');
    if (kind === 'f2f') {
      var intent = { tab: arg };
      rest.split(',').forEach(function (kv) { var i = kv.indexOf('='); if (i > 0) intent[kv.slice(0, i)] = kv.slice(i + 1); });
      return goF2F(intent);
    }
    var target = null;
    if (kind === 'cc') target = '/recruit/resume-scoring#rs-' + arg;
    else if (kind === 'jobs') target = '/recruit/job-board#jb-' + arg;
    else if (kind === 'ws') target = '/recruit/bench-submissions#ws-' + encodeURIComponent(arg || 'all');
    else if (kind === 'bs') target = '/recruit/bench-sales#bs-' + arg;
    if (!target) return;
    nav(target);
    // pushState does not fire hashchange; the destination modules listen for it.
    setTimeout(function () { try { window.dispatchEvent(new HashChangeEvent('hashchange')); } catch (_) {} }, 50);
  }
  window.__hrmsGo = go;

  /* ── wiring ───────────────────────────────────────────────────────────── */
  function onActivate(e) {
    var c = e.target && e.target.closest ? e.target.closest('.stat-card[data-cl]') : null;
    if (!c || path() !== F2F) return;
    if (e.type === 'keydown' && ((e.key !== 'Enter' && e.key !== ' ') || e.target !== c)) return;
    var fn = F2F_CARD[c.getAttribute('data-cl')];
    if (!fn) return;
    e.preventDefault();
    fn();
  }
  function start() {
    ensureStyle(); tagF2FCards();
    document.addEventListener('click', onActivate);
    document.addEventListener('keydown', onActivate);
    var scheduled = false;
    new MutationObserver(function () {
      if (scheduled) return; scheduled = true;
      requestAnimationFrame(function () { scheduled = false; tagF2FCards(); });
    }).observe(document.body, { childList: true, subtree: true });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
