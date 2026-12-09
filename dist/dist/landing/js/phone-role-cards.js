/* ============================================================================
   PHONE ROLE CARDS
   The swipeable "HRMS for every role" slides, one card per page: dots follow the
   card in view, tap a dot to go, and the row moves on every 5 seconds. A swipe or
   tap pauses it; it picks up again 8 seconds after the last touch.
   ============================================================================ */

/* Phone role cards: the dots follow the card in view, a tap on a dot goes to
   that card, and the row moves on by itself every 5 seconds. A touch pauses
   it for 8 seconds, then it carries on. Only runs where the cards are shown (phones). */
(function () {
  var track = document.getElementById('mr-track'),
    dots = document.getElementById('mr-dots');
  if (!track || !dots) return;
  var cards = track.querySelectorAll('.mr-card'),
    lastTouch = 0,
    held = false,
    timer = null;
  dots.innerHTML = Array.prototype.map
    .call(cards, function (_, i) {
      return '<button type="button" data-i="' + i + '" tabindex="-1"></button>';
    })
    .join('');
  var bs = dots.querySelectorAll('button');
  function cur() {
    var mid = track.scrollLeft + track.clientWidth / 2,
      best = 0,
      bd = 1e9;
    Array.prototype.forEach.call(cards, function (c, i) {
      var d = Math.abs(c.offsetLeft + c.offsetWidth / 2 - mid);
      if (d < bd) {
        bd = d;
        best = i;
      }
    });
    return best;
  }
  function mark() {
    var i = cur();
    Array.prototype.forEach.call(bs, function (b, j) {
      b.classList.toggle('on', j === i);
    });
  }
  function go(i) {
    var c = cards[(i + cards.length) % cards.length];
    track.scrollTo({ left: c.offsetLeft - (track.clientWidth - c.offsetWidth) / 2, behavior: 'smooth' });
  }
  var raf = 0;
  track.addEventListener(
    'scroll',
    function () {
      if (raf) return;
      raf = requestAnimationFrame(function () {
        raf = 0;
        mark();
      });
    },
    { passive: true },
  );
  dots.addEventListener('click', function (e) {
    var b = e.target.closest('button');
    if (!b) return;
    stop();
    go(Number(b.getAttribute('data-i')));
  });
  function stop() {
    lastTouch = Date.now();
  }
  ['touchstart', 'pointerdown', 'wheel'].forEach(function (ev) {
    track.addEventListener(ev, stop, { passive: true });
  });
  ['touchstart', 'pointerdown'].forEach(function (ev) {
    track.addEventListener(ev, function () { held = true; }, { passive: true });
  });
  ['touchend', 'touchcancel', 'pointerup', 'pointercancel'].forEach(function (ev) {
    track.addEventListener(ev, function () { held = false; lastTouch = Date.now(); }, { passive: true });
  });
  function shown() {
    return track.offsetParent !== null;
  }
  if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    timer = setInterval(function () {
      if (held || Date.now() - lastTouch < 8000 || !shown() || document.hidden) return;
      var r = track.getBoundingClientRect();
      if (r.bottom < 0 || r.top > window.innerHeight) return;
      go(cur() + 1);
    }, 5000);
  }
  mark();
})();
