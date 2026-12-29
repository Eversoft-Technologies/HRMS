/**
 * hrms-card-focus.js — when a stat card is clicked, the card and the section it
 * opens stay outlined (until a click elsewhere), and the page does not move.
 *
 * The section is kept on the same screen as the cards: it is given the height
 * left under its own top edge and scrolls inside itself. On narrow screens,
 * where sections stack, the chosen one is moved up next to the cards.
 *
 * Covers HRIS, Perform, Benefits and Surveys. Only clickable cards
 * (role="button") take part.
 */
(function () {
  'use strict';
  if (window.__hrmsCardFocus) return;
  window.__hrmsCardFocus = true;

  /* page → card label → the section that card opens */
  var TARGETS = {
    '/hr/hris': {
      'total ftes': '#hris-records',
      'data completeness': '#hris-records',
      'avg tenure': '#hris-records',
      'active roles': '#oc-body'          // opens the Org Chart page
    },
    '/hr/perform': {
      'my objectives': '[data-okr="panel"]',
      'my average progress': '[data-okr="panel"]',
      'my at-risk key results': '[data-okr="panel"]',
      'check-ins due this week': '[data-okr="panel"]'
    },
    '/hr/benefits': {
      'enrollment rate': '#benefits-plans',
      'claims this month': '#benefits-claims',
      'plans active': '#benefits-plans'
    },
    '/hr/surveys': {
      'active surveys': '#survey-campaigns',
      'response rate': '#survey-campaigns',
      'insights generated': '#survey-sentiment'
    }
  };

  var active = null;   // { page, label, selector }

  var style = document.createElement('style');
  /* Card and section get the same edge and soft ring, in the card's own colour. */
  style.textContent =
    '[data-hcf]{border:2px solid color-mix(in srgb,var(--hcf) 70%,transparent)!important;' +
    'box-shadow:0 0 0 3px color-mix(in srgb,var(--hcf) 30%,transparent)!important;}' +
    '[data-hcf="section"]{overflow-y:auto!important;box-sizing:border-box;}' +
    /* Perform's section has no padding of its own: make room for the edge, and
       pull it outwards by the same amount so the content does not move. */
    '[data-okr="panel"][data-hcf]{padding:4px 10px 10px!important;margin:0 -12px!important;border-radius:14px;}';
  document.head.appendChild(style);

  /* the colour each stat card already has */
  var COLOURS = { blue: '--accent', green: '--accent3', orange: '--accent4', purple: '--accent2' };
  function colourOf(card) {
    for (var c in COLOURS) if (card.classList.contains(c)) return 'var(' + COLOURS[c] + ')';
    return 'var(--accent)';
  }

  function here() { return location.pathname.replace(/\/+$/, ''); }
  function pageOf(path) {
    for (var p in TARGETS) if (path === p || path.indexOf(p + '/') === 0) return p;
    return '';
  }
  function labelOf(card) {
    var l = card.querySelector('.stat-label');
    return l ? l.textContent.trim().toLowerCase() : '';
  }

  function unmark(el) {
    el.removeAttribute('data-hcf');
    el.style.removeProperty('--hcf');
    if (el.__hcf) {
      el.style.maxHeight = ''; el.style.order = '';
      el.__hcf = false;
    }
  }

  /* Keep the section on the cards' screen without scrolling the page. */
  function fit(el) {
    var margin = window.innerWidth < 900 ? 70 : 16;   // the chat bar sits at the bottom on small screens
    var top = el.getBoundingClientRect().top;
    if (window.innerHeight - top < 240 && el.style.order !== '-1' &&
        el.parentElement && /grid|flex/.test(getComputedStyle(el.parentElement).display)) {
      el.style.order = '-1';
      top = el.getBoundingClientRect().top;
    }
    var max = Math.max(220, Math.round(window.innerHeight - top - margin)) + 'px';
    if (el.style.maxHeight !== max) el.style.maxHeight = max;
    el.__hcf = true;
  }

  function paint() {
    var path = here();
    if (active) {
      var onOrg = active.selector === '#oc-body' && path === '/org-chart';
      if (onOrg) active.arrived = true;
      // leaving the page drops the highlight
      else if (pageOf(path) !== active.page || (active.selector === '#oc-body' && active.arrived)) active = null;
    }
    var card = null, section = null;
    if (active) {
      var cards = document.querySelectorAll('.stat-card[role="button"]');
      for (var i = 0; i < cards.length; i++) {
        if (labelOf(cards[i]) === active.label && cards[i].getClientRects().length) { card = cards[i]; break; }
      }
      section = document.querySelector(active.selector);
    }
    var marked = document.querySelectorAll('[data-hcf]');
    for (var m = 0; m < marked.length; m++) {
      if (marked[m] !== card && marked[m] !== section) unmark(marked[m]);
    }
    if (card && card.getAttribute('data-hcf') !== 'card') {
      card.style.setProperty('--hcf', active.colour);
      card.setAttribute('data-hcf', 'card');
    }
    if (section) {
      var chart = active.selector === '#oc-body';
      var want = chart ? 'chart' : 'section';
      if (section.getAttribute('data-hcf') !== want) {
        section.style.setProperty('--hcf', active.colour);
        section.setAttribute('data-hcf', want);
      }
      if (!chart) fit(section);
    }
  }

  var queued = false;
  function schedule() {
    if (queued) return;
    queued = true;
    setTimeout(function () { queued = false; try { paint(); } catch (_) {} }, 30);
  }

  function clear() {
    active = null;
    var marked = document.querySelectorAll('[data-hcf]');
    for (var m = 0; m < marked.length; m++) unmark(marked[m]);
  }

  document.addEventListener('click', function (e) {
    var t = e.target;
    if (!t || !t.closest) return;
    var card = t.closest('.stat-card[role="button"]');
    var page = card ? pageOf(here()) : '', label = card ? labelOf(card) : '';
    if (!page || !TARGETS[page][label]) {
      // a click anywhere but the highlighted card's section removes the highlight
      if (active && !t.closest(active.selector)) clear();
      return;
    }
    clear();
    active = { page: page, label: label, selector: TARGETS[page][label], colour: colourOf(card) };
    // a mouse click must not leave the card focused (keyboard users keep focus)
    if (e.detail) card.blur();
    schedule();
  }, true);

  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && active) clear(); });

  new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
  window.addEventListener('popstate', schedule);
  window.addEventListener('resize', schedule);
})();
