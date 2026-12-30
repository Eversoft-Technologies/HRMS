/**
 * hrms-bench-team.js — "Team" bar for the Bench Sales Recruiter.
 *
 * That role runs both recruiter teams (USA and India), so on every Recruit page it
 * gets one bar: All teams | USA | India. The choice is sent to the server on every
 * API call as the X-Hrms-Team header, which narrows lists, KPIs and files to that
 * team and files any new record under it (see api/region.py, team_lens). "All
 * teams" shows both and asks to pick a team before adding something, because a
 * record with no team would be invisible to both teams' recruiters.
 *
 * It does nothing for any other role. The header is ignored by the server for
 * anyone but a Bench Sales Recruiter, so this is a convenience, not a gate.
 * The same choice drives the dashboard switch (sessionStorage 'hrms_bench_region').
 */
(function () {
  'use strict';
  if (window.__hrmsBenchTeam) return;
  window.__hrmsBenchTeam = true;

  var ROLE = 'Bench Sales Recruiter';
  var KEY = 'hrms_bench_region';

  function isBench() { try { return localStorage.getItem('hrms_role_name') === ROLE; } catch (_) { return false; } }
  function team() {
    var v = '';
    try { v = sessionStorage.getItem(KEY) || ''; } catch (_) {}
    return v === 'usa' || v === 'india' ? v : 'all';
  }

  /* ---- send the chosen team with every API call ---- */
  var nativeFetch = window.fetch ? window.fetch.bind(window) : null;
  if (nativeFetch) {
    window.fetch = function (input, init) {
      try {
        var url = typeof input === 'string' ? input : (input && input.url) || '';
        var t = team();
        if (isBench() && t !== 'all' && /^(\/|https?:\/\/[^/]+\/)api\//.test(url) &&
            (url.charAt(0) === '/' || url.indexOf(location.origin) === 0)) {
          if (typeof Request !== 'undefined' && input instanceof Request) {
            var h = new Headers(input.headers); h.set('X-Hrms-Team', t);
            return nativeFetch(new Request(input, { headers: h }), init);
          }
          init = init || {};
          var hh = new Headers(init.headers || {}); hh.set('X-Hrms-Team', t);
          init.headers = hh;
        }
      } catch (_) {}
      return nativeFetch(input, init);
    };
  }

  /* ---- the bar ---- */
  var BAR_ID = 'hrms-bench-team-bar';
  var STYLE_ID = 'hrms-bench-team-style';
  var OPTS = [['all', 'All teams'], ['usa', 'USA'], ['india', 'India']];

  function css() {
    if (document.getElementById(STYLE_ID)) return;
    var st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = [
      '#' + BAR_ID + '{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:8px 24px;border-bottom:1px solid var(--border2,var(--border,rgba(128,128,128,.25)));background:var(--bg2,transparent);}',
      '#' + BAR_ID + ' .hbt-lb{font-size:11px;font-weight:700;letter-spacing:.5px;text-transform:uppercase;color:var(--text2,#8a93a6);}',
      '#' + BAR_ID + ' .hbt-seg{display:inline-flex;gap:3px;padding:3px;border:1px solid var(--border2,var(--border,rgba(128,128,128,.3)));border-radius:9px;}',
      '#' + BAR_ID + ' button{border:0;cursor:pointer;padding:5px 14px;border-radius:6px;font:600 12.5px/1.2 inherit;font-family:inherit;background:transparent;color:var(--text2,#8a93a6);}',
      '#' + BAR_ID + ' button[aria-selected="true"]{background:var(--accent,#2563eb);color:#fff;}',
      '#' + BAR_ID + ' .hbt-hint{font-size:12px;color:var(--text2,#8a93a6);}',
      '@media(max-width:600px){#' + BAR_ID + '{padding:8px 14px;gap:8px;}#' + BAR_ID + ' .hbt-hint{flex-basis:100%;}}'
    ].join('');
    document.head.appendChild(st);
  }

  function hint(t) {
    return t === 'all' ? 'Showing USA + India. Pick a team to add a new record.'
      : 'Showing the ' + (t === 'usa' ? 'USA' : 'India') + ' team. New records are added to this team.';
  }

  function build(t) {
    var bar = document.createElement('div');
    bar.id = BAR_ID;
    bar.setAttribute('data-team', t);
    bar.innerHTML = '<span class="hbt-lb">Team</span><div class="hbt-seg" role="tablist" aria-label="Recruiter team">' +
      OPTS.map(function (o) {
        return '<button type="button" role="tab" data-team-opt="' + o[0] + '" aria-selected="' + (o[0] === t) + '">' + o[1] + '</button>';
      }).join('') + '</div><span class="hbt-hint">' + hint(t) + '</span>';
    return bar;
  }

  document.addEventListener('click', function (e) {
    var b = e.target && e.target.closest ? e.target.closest('#' + BAR_ID + ' [data-team-opt]') : null;
    if (!b) return;
    var v = b.getAttribute('data-team-opt');
    if (v === team()) return;
    try { sessionStorage.setItem(KEY, v); } catch (_) {}
    location.reload();   // every list on the page asks the server again, now for this team
  });

  function sync() {
    var bar = document.getElementById(BAR_ID);
    var want = isBench() && /^\/recruit(\/|$)/.test(location.pathname);
    if (!want) { if (bar) bar.remove(); return; }
    var top = document.querySelector('.main > .topbar') || document.querySelector('.topbar');
    if (!top || !top.parentNode) return;
    var t = team();
    if (bar && bar.getAttribute('data-team') === t && bar.previousElementSibling === top) return;
    if (bar) bar.remove();
    css();
    top.parentNode.insertBefore(build(t), top.nextSibling);
  }

  setInterval(sync, 500);
  sync();
})();
