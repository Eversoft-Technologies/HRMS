/* ============================================================================
   PHONE ROLE CARDS
   The swipeable "HRMS for every role" slides: dots follow the card in view,
   tap a dot to go, 5-second auto-advance.
   ============================================================================ */

/* Phone role cards: the dots follow the card in view, a tap on a dot goes to
   that card, and the row moves on by itself every 5 seconds until it is
   touched. Only runs where the cards are shown (phones). */
(function () {
  var track = document.getElementById('mr-track'),
    dots = document.getElementById('mr-dots');
  if (!track || !dots) return;
  var cards = track.querySelectorAll('.mr-card'),
    touched = false,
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
    touched = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }
  ['touchstart', 'pointerdown', 'wheel'].forEach(function (ev) {
    track.addEventListener(ev, stop, { passive: true });
  });
  function shown() {
    return track.offsetParent !== null;
  }
  if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    timer = setInterval(function () {
      if (touched || !shown() || document.hidden) return;
      var r = track.getBoundingClientRect();
      if (r.bottom < 0 || r.top > window.innerHeight) return;
      go(cur() + 1);
    }, 5000);
  }
  mark();
})();
