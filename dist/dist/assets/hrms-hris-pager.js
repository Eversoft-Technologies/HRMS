/**
 * hrms-hris-pager.js — pages for the HRIS "Employee Records" list (/hr/hris).
 *
 * The list used to show every employee in one long run. It now shows a page at
 * a time with the site's one pager (hrms-pager.css — the Dashboard directory's:
 * "10 / page", Prev, the current page, Next), on desktop and on phones.
 *
 * How it works (nothing in the app bundle is edited):
 *   - the table is still drawn by the app; this only marks the rows that are
 *     not on the current page with data-hp-off, and one CSS rule hides them;
 *   - whenever the app redraws the rows (a department chip, a new employee, a
 *     sort) the marks are worked out again and the list goes back to page 1;
 *   - row clicks, the Add Employee button and the chips are untouched.
 */
(function () {
  'use strict';
  if (window.__hrmsHrisPager) return;
  window.__hrmsHrisPager = true;

  var PAGE_SIZES = [10, 25, 50];
  var PAGE_SIZE = 10;
  var PAGER_ID = 'hrms-hris-pager';
  var STYLE_ID = 'hrms-hris-pager-style';
  var page = 1;
  var lastSig = '';

  function onList() { return location.pathname.replace(/\/+$/, '') === '/hr/hris'; }

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = [
      'body:has(.sidebar a.nav-item.active[href="/hr/hris"]) #root .content .card .table-wrap th{text-align:left!important;}',
      'tr[data-hp-off]{display:none !important;}'
    ].join('\n');
    document.head.appendChild(st);
  }

  /* The Employee Records card: the one whose heading says so and that holds the table. */
  function findWrap() {
    var heads = document.querySelectorAll('.content .card > .sec-head');
    for (var i = 0; i < heads.length; i++) {
      if (!/employee records/i.test(heads[i].textContent || '')) continue;
      var wrap = heads[i].parentElement.querySelector('.table-wrap');
      if (wrap && wrap.querySelector('tbody')) return wrap;
    }
    return null;
  }

  function apply() {
    var pager = document.getElementById(PAGER_ID);
    if (!onList()) { if (pager) pager.remove(); return; }
    var wrap = findWrap();
    if (!wrap) { if (pager) pager.remove(); return; }
    ensureStyle();

    var all = wrap.querySelectorAll('tbody > tr');
    var rows = [];
    for (var i = 0; i < all.length; i++) {
      if (all[i].children.length >= 3) rows.push(all[i]);        // skip the "no records" placeholder
      else if (all[i].hasAttribute('data-hp-off')) all[i].removeAttribute('data-hp-off');
    }
    var total = rows.length;

    // a different set of rows (chip, sort, add/remove) starts again from page 1
    var sig = total + '|' + (total ? (rows[0].textContent || '').slice(0, 60) : '') +
              '|' + (total ? (rows[total - 1].textContent || '').slice(0, 60) : '');
    if (sig !== lastSig) { lastSig = sig; page = 1; }

    var pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    if (page > pages) page = pages;
    var from = (page - 1) * PAGE_SIZE, to = Math.min(total, page * PAGE_SIZE);

    for (var r = 0; r < total; r++) {
      var off = r < from || r >= to;
      if (off) { if (!rows[r].hasAttribute('data-hp-off')) rows[r].setAttribute('data-hp-off', '1'); }
      else if (rows[r].hasAttribute('data-hp-off')) rows[r].removeAttribute('data-hp-off');
    }

    if (!total) { if (pager) pager.remove(); return; }

    var html = '<div class="hrms-pg-count">Showing <b>' + (from + 1) + '\u2013' + to + '</b> of <b>' + total +
               '</b> employee' + (total === 1 ? '' : 's') + '</div><div class="hrms-dir-pagination-controls">' +
               '<label class="hrms-dir-page-size"><select data-hpg-size aria-label="Rows per page">' +
               PAGE_SIZES.map(function (n) { return '<option value="' + n + '"' + (n === PAGE_SIZE ? ' selected' : '') + '>' + n + ' / page</option>'; }).join('') +
               '</select></label>' +
               '<button type="button" class="hrms-dir-page-btn" data-hpg="prev" aria-label="Previous page"' + (page <= 1 ? ' disabled' : '') + '>Prev</button>' +
               '<span class="hrms-dir-page-current" aria-current="page">' + page + '</span>' +
               '<button type="button" class="hrms-dir-page-btn" data-hpg="next" aria-label="Next page"' + (page >= pages ? ' disabled' : '') + '>Next</button></div>';

    if (!pager) {
      pager = document.createElement('div');
      pager.id = PAGER_ID;
      pager.className = 'hrms-dir-pagination hrms-pg-split';
      pager.addEventListener('click', onPagerClick);
      pager.addEventListener('change', onSizeChange);
    }
    if (pager.previousElementSibling !== wrap) wrap.parentNode.insertBefore(pager, wrap.nextSibling);
    if (pager.__html !== html) { pager.__html = html; pager.innerHTML = html; }
  }

  function onPagerClick(e) {
    var b = e.target && e.target.closest ? e.target.closest('button[data-hpg]') : null;
    if (!b || b.disabled) return;
    var v = b.getAttribute('data-hpg');
    if (v === 'prev') page = Math.max(1, page - 1);
    else if (v === 'next') page = page + 1;
    apply();
    // bring the top of the list back into view after a page change
    var wrap = findWrap();
    var card = wrap && wrap.closest('.card');
    if (card && card.getBoundingClientRect().top < 0) {
      try { card.scrollIntoView({ block: 'start', behavior: 'smooth' }); } catch (_) { card.scrollIntoView(); }
    }
  }

  function onSizeChange(e) {
    var sel = e.target && e.target.closest ? e.target.closest('select[data-hpg-size]') : null;
    if (!sel) return;
    var n = parseInt(sel.value, 10);
    if (PAGE_SIZES.indexOf(n) === -1) return;
    PAGE_SIZE = n; page = 1;
    apply();
  }

  var queued = false;
  function schedule() {
    if (queued) return;
    queued = true;
    setTimeout(function () { queued = false; try { apply(); } catch (_) {} }, 40);
  }

  new MutationObserver(function (muts) {
    for (var i = 0; i < muts.length; i++) {
      var t = muts[i].target;
      if (t && t.id === PAGER_ID) continue;
      if (t && t.closest && t.closest('#' + PAGER_ID)) continue;
      schedule();
      return;
    }
  }).observe(document.documentElement, { childList: true, subtree: true });
  window.addEventListener('popstate', schedule);
  schedule();
})();
