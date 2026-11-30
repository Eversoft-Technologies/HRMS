/* ============================================================================
   PHONE SECTIONS
   Role tabs show one card at a time and "Inside HRMS" tiles open on tap
   (phones only).
   ============================================================================ */

/* Phones: the role tabs show one role card at a time, and the "Inside HRMS"
   tiles open and close when tapped. On wider screens none of this does
   anything: all the cards show and the tabs are hidden. */
(function () {
  var phone = window.matchMedia('(max-width:620px)');
  var tabs = document.getElementById('rtabs'),
    cards = document.querySelectorAll('.svc .sv'),
    at = 0;
  function show(i) {
    at = i;
    Array.prototype.forEach.call(cards, function (c, j) {
      c.classList.toggle('show', j === i);
      if (j === i) c.classList.remove('pre');
    });
    if (tabs)
      Array.prototype.forEach.call(tabs.querySelectorAll('button'), function (b, j) {
        b.classList.toggle('on', j === i);
        b.setAttribute('aria-selected', j === i ? 'true' : 'false');
      });
  }
  if (tabs)
    tabs.addEventListener('click', function (e) {
      var b = e.target.closest('button');
      if (!b) return;
      show(Number(b.getAttribute('data-i')));
      var r = b.getBoundingClientRect(),
        w = tabs.getBoundingClientRect();
      tabs.scrollTo({
        left: tabs.scrollLeft + r.left - w.left - (w.width - r.width) / 2,
        behavior: 'smooth',
      });
    });
  function sync() {
    if (phone.matches) show(at);
    else
      Array.prototype.forEach.call(cards, function (c) {
        c.classList.remove('show');
      });
  }
  sync();
  if (phone.addEventListener) phone.addEventListener('change', sync);
  var fts = document.querySelector('#inside .fts');
  if (fts)
    fts.addEventListener('click', function (e) {
      if (!phone.matches) return;
      var f = e.target.closest('.ft');
      if (f) f.classList.toggle('open');
    });
})();
