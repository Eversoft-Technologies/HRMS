/**
 * hrms-card-highlight.js
 * KPI card click-through highlight, shared by Attendance, Check In/Out,
 * Overtime and Task Tracker. A clicked card's own accent colour is copied onto
 * the box it opens as a border + soft glow. Only one box is highlighted at a
 * time: a new click moves the highlight (and its colour) to the new target.
 *
 *   HRMSHighlight.accentOf(cardEl)          -> the card's accent colour
 *   HRMSHighlight.apply(targetEl, color[, {scroll:false}])
 *   HRMSHighlight.current()                 -> the highlighted element (or null)
 *   HRMSHighlight.handoff(key, color)       -> carry a highlight to another page
 *   HRMSHighlight.take(key)                 -> that colour, once, on the new page
 */
(function () {
  'use strict';
  if (window.HRMSHighlight) return;

  var cur = null, KEY = 'hrms_card_hl', MAX_AGE = 20000;

  function ensureCss() {
    if (document.getElementById('hrms-card-hl-css')) return;
    var s = document.createElement('style');
    s.id = 'hrms-card-hl-css';
    s.textContent =
      '.hrms-hl{border-color:var(--hrms-hl)!important;' +
      'box-shadow:0 0 0 1px var(--hrms-hl),0 0 18px color-mix(in srgb,var(--hrms-hl) 38%,transparent)!important;' +
      'transition:border-color .25s ease,box-shadow .25s ease}';
    (document.head || document.documentElement).appendChild(s);
  }

  function visible(c) { return c && c !== 'transparent' && !/^rgba\(\s*0,\s*0,\s*0,\s*0\s*\)$/.test(c); }

  /* The accent strip a card already shows: a ::before bar (React stat cards),
     else a coloured top border (WFH / Working-Overtime-Break chips). */
  function accentOf(el) {
    if (!el) return '';
    try {
      var b = getComputedStyle(el, '::before');
      if (b.content && b.content !== 'none' && visible(b.backgroundColor)) return b.backgroundColor;
      var cs = getComputedStyle(el);
      if (visible(cs.borderTopColor) && cs.borderTopColor !== cs.borderLeftColor) return cs.borderTopColor;
    } catch (_) {}
    return '';
  }

  function clear() {
    if (cur) { cur.classList.remove('hrms-hl'); cur.style.removeProperty('--hrms-hl'); }
    cur = null;
  }

  function apply(el, color, opts) {
    if (!el) return;
    ensureCss();
    if (cur && cur !== el) clear();
    cur = el;
    el.style.setProperty('--hrms-hl', color || 'var(--accent,#4f8ef7)');
    el.classList.add('hrms-hl');
    if (!opts || opts.scroll !== false) {
      try { el.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (_) { el.scrollIntoView(); }
    }
  }

  function current() { return cur && cur.isConnected ? cur : null; }

  function handoff(key, color) {
    try { sessionStorage.setItem(KEY, JSON.stringify({ key: key, color: color, at: Date.now() })); } catch (_) {}
  }
  function take(key) {
    try {
      var d = JSON.parse(sessionStorage.getItem(KEY) || 'null');
      if (!d || d.key !== key) return '';
      sessionStorage.removeItem(KEY);
      return Date.now() - d.at < MAX_AGE ? d.color : '';
    } catch (_) { return ''; }
  }

  window.HRMSHighlight = { accentOf: accentOf, apply: apply, clear: clear, current: current, handoff: handoff, take: take };
})();
