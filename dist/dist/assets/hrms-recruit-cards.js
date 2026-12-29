/*
 * hrms-recruit-cards.js
 * ---------------------------------------------------------------------------
 * Makes the four KPI cards at the top of the Recruit dashboard (/recruit)
 * clickable, each opening the page that matches what the card counts:
 *
 *   Open Roles        -> Job Board, "Active Jobs" quick filter   (/recruit/job-board#active-jobs)
 *   Applications      -> F2F Interview, every list reset to All  (/recruit/interview#iv-all)
 *   Avg Time to Hire  -> F2F Interview, Recently Completed filtered to Selected (#iv-selected)
 *   Offer Accepted    -> F2F Interview, Recently Completed, all outcomes (#iv-completed)
 *
 * The destination pages read the hash themselves (hrms-jobs-table.js and
 * hrms-interviews.js), so a pasted / refreshed link lands on the same view.
 * The cards belong to the pre-built React bundle, so this script only tags them
 * and delegates one click handler; it never replaces their markup.
 */
(function () {
  'use strict';

  var STYLE_ID = 'hrms-rc-style';
  var DEST = {
    'open roles': '/recruit/job-board#active-jobs',
    'open requisitions': '/recruit/job-board#active-jobs',
    'applications': '/recruit/interview#iv-all',
    'avg time to hire': '/recruit/interview#iv-selected',
    'avg time to fill': '/recruit/interview#iv-selected',
    'offer accepted': '/recruit/interview#iv-completed',
    'offers accepted': '/recruit/interview#iv-completed'
  };
  var TITLE = {
    '/recruit/job-board#active-jobs': 'Open the Job Board (active jobs)',
    '/recruit/interview#iv-all': 'Open F2F Interviews',
    '/recruit/interview#iv-selected': 'Open F2F Interviews (selected candidates)',
    '/recruit/interview#iv-completed': 'Open F2F Interviews (completed)'
  };

  function onRecruitHome() { return location.pathname.replace(/\/+$/, '') === '/recruit'; }

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = [
      '.stat-card[data-rc-go]{cursor:pointer;transition:transform .15s ease,box-shadow .15s ease,border-color .15s ease;}',
      '@media(hover:hover){.stat-card[data-rc-go]:hover{transform:translateY(-2px);border-color:var(--accent,#4f8ef7);box-shadow:0 6px 18px rgba(0,0,0,.14);}}',
      '.stat-card[data-rc-go]:focus-visible{outline:2px solid var(--accent,#4f8ef7);outline-offset:2px;}'
    ].join('');
    document.head.appendChild(st);
  }

  function labelOf(card) {
    var el = card.querySelector('.stat-label');
    return el ? (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase() : '';
  }

  function tagCards() {
    var cards = document.querySelectorAll('.stat-card');
    var on = onRecruitHome();
    for (var i = 0; i < cards.length; i++) {
      var c = cards[i];
      var dest = on ? DEST[labelOf(c)] : null;
      if (dest) {
        if (c.getAttribute('data-rc-go') !== dest) {
          c.setAttribute('data-rc-go', dest);
          c.setAttribute('role', 'link');
          c.setAttribute('tabindex', '0');
          c.setAttribute('title', TITLE[dest] || '');
        }
      } else if (c.hasAttribute('data-rc-go')) {
        c.removeAttribute('data-rc-go');
        c.removeAttribute('role');
        c.removeAttribute('tabindex');
        c.removeAttribute('title');
      }
    }
  }

  function go(dest) {
    if (typeof window.__reactRouterNavigate === 'function') window.__reactRouterNavigate(dest);
    else window.location.href = dest;
  }

  function cardFrom(target) {
    var c = target && target.closest ? target.closest('.stat-card[data-rc-go]') : null;
    return c && onRecruitHome() ? c : null;
  }

  function start() {
    ensureStyle();
    tagCards();
    document.addEventListener('click', function (e) {
      var c = cardFrom(e.target);
      if (!c) return;
      e.preventDefault();
      go(c.getAttribute('data-rc-go'));
    });
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      var c = cardFrom(e.target);
      if (!c || c !== e.target) return;
      e.preventDefault();
      go(c.getAttribute('data-rc-go'));
    });
    var scheduled = false;
    new MutationObserver(function () {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(function () { scheduled = false; tagCards(); });
    }).observe(document.body, { childList: true, subtree: true });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
