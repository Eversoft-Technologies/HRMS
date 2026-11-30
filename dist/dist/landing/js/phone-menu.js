/* ============================================================================
   PHONE MENU
   Header menu button on phones: opens the links, closes on choice, Escape,
   outside tap or a wider window.
   ============================================================================ */

/* Phone menu: the button in the header opens the links and "Book a demo".
   Choosing a link, pressing Escape, tapping outside or widening the window
   closes it. */
(function () {
  var btn = document.getElementById('navbtn'),
    nav = document.getElementById('mnav');
  if (!btn || !nav) return;
  function set(open) {
    nav.hidden = !open;
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  }
  btn.addEventListener('click', function (e) {
    e.stopPropagation();
    set(nav.hidden);
  });
  nav.addEventListener('click', function (e) {
    if (e.target.closest('a,button')) set(false);
  });
  document.addEventListener('click', function (e) {
    if (!nav.hidden && !e.target.closest('#mnav')) set(false);
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && !nav.hidden) {
      set(false);
      btn.focus();
    }
  });
  window.addEventListener('resize', function () {
    if (window.innerWidth > 1020) set(false);
  });
})();
