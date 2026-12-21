/* Mobile pager shared by My Pay, My Assets and Overtime.
 *
 * Mark a <table> (its body rows) or a card container (its direct children) with
 * data-mpg="<unique key>" and call HRMSMPager.apply(rootElement) after rendering.
 * On phones (max-width 768px) only 5 items show, with Prev / "1 / 3" / Next under them.
 * On wider screens nothing is changed. A row followed by a [data-xrow] row (an
 * expandable detail row) is treated as one item. */
(function () {
  'use strict';
  var PER = 5;
  var state = {};
  var mq = window.matchMedia('(max-width: 768px)');

  function css() {
    if (document.getElementById('hrms-mpager-css')) return;
    var s = document.createElement('style');
    s.id = 'hrms-mpager-css';
    s.textContent = [
      '.mpg-hide{display:none!important}',
      '.mpg-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:10px;font-size:12px;color:var(--text3)}',
      '.mpg-bar .mpg-nav{display:flex;align-items:center;gap:8px}',
      '.mpg-bar button{background:var(--bg3);border:1px solid var(--border2);color:var(--text);border-radius:8px;padding:6px 12px;font:inherit;font-size:12px;cursor:pointer}',
      '.mpg-bar button[disabled]{opacity:.4;cursor:default}'
    ].join('\n');
    document.head.appendChild(s);
  }

  function itemsOf(el) {
    if (el.tagName === 'TABLE') {
      var rows = [].slice.call(el.querySelectorAll(':scope > tbody > tr')).filter(function (r) { return !r.hasAttribute('data-xrow'); });
      return rows.map(function (r) {
        var n = r.nextElementSibling;
        return (n && n.hasAttribute('data-xrow')) ? [r, n] : [r];
      });
    }
    return [].slice.call(el.children).filter(function (c) { return !c.classList.contains('mpg-bar'); }).map(function (c) { return [c]; });
  }

  function anchorOf(el) {
    return el.tagName === 'TABLE' ? (el.closest('.ot-wrap,.pess-table-wrap,.as-wrap') || el) : el;
  }

  function paint(el) {
    var key = el.getAttribute('data-mpg');
    var anchor = anchorOf(el);
    var old = anchor.nextElementSibling;
    if (old && old.classList.contains('mpg-bar') && old.getAttribute('data-for') === key) old.remove();
    var items = itemsOf(el);
    var on = mq.matches && items.length > PER;
    items.forEach(function (g) { g.forEach(function (n) { n.classList.remove('mpg-hide'); }); });
    if (!on) return;
    var pages = Math.ceil(items.length / PER);
    var p = Math.min(Math.max(state[key] || 0, 0), pages - 1);
    state[key] = p;
    items.forEach(function (g, i) {
      var hide = i < p * PER || i >= (p + 1) * PER;
      g.forEach(function (n) { n.classList.toggle('mpg-hide', hide); });
    });
    var bar = document.createElement('div');
    bar.className = 'mpg-bar';
    bar.setAttribute('data-for', key);
    bar.innerHTML = '<span>' + (p * PER + 1) + '–' + Math.min((p + 1) * PER, items.length) + ' of ' + items.length + '</span>' +
      '<span class="mpg-nav"><button type="button" data-d="-1"' + (p === 0 ? ' disabled' : '') + '>Prev</button><span>' + (p + 1) + ' / ' + pages + '</span>' +
      '<button type="button" data-d="1"' + (p >= pages - 1 ? ' disabled' : '') + '>Next</button></span>';
    bar.addEventListener('click', function (ev) {
      var b = ev.target.closest('button[data-d]');
      if (!b || b.disabled) return;
      ev.stopPropagation();
      state[key] = p + (+b.getAttribute('data-d'));
      paint(el);
    });
    anchor.parentNode.insertBefore(bar, anchor.nextSibling);
  }

  function apply(root) {
    css();
    [].slice.call((root || document).querySelectorAll('[data-mpg]')).forEach(paint);
  }

  /* Reset to page 1 (for example when a filter or month changes). */
  function reset(key) { if (key) delete state[key]; else state = {}; }

  var pending = null;
  function onChange() {
    if (pending) return;
    pending = setTimeout(function () { pending = null; apply(document); }, 60);
  }
  if (mq.addEventListener) mq.addEventListener('change', onChange); else if (mq.addListener) mq.addListener(onChange);

  window.HRMSMPager = { apply: apply, reset: reset };
})();
