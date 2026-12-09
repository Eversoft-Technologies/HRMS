/* ============================================================================
   PAGE BEHAVIOUR
   Count-up numbers, reveal on scroll, header and progress bar, back-to-top,
   parallax and tilt. The Sign in buttons are plain links to the /login page.
   ============================================================================ */

(function () {
  var reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  // count-up
  function count(el) {
    var end = +el.dataset.c,
      s = el.dataset.s || '',
      t0 = performance.now();
    if (reduce) {
      el.textContent = end + s;
      return;
    }
    (function f(now) {
      var p = Math.min(1, (now - t0) / 1600),
        v = Math.round(end * (1 - Math.pow(1 - p, 4)));
      el.textContent = v + (p === 1 ? s : '');
      if (p < 1) requestAnimationFrame(f);
    })(t0);
  }
  // reveal on scroll (only for things below the first screen)
  var io = new IntersectionObserver(
    function (es) {
      es.forEach(function (e) {
        if (!e.isIntersecting) return;
        var t = e.target;
        io.unobserve(t);
        requestAnimationFrame(function () {
          t.classList.remove('pre');
          t.querySelectorAll('[data-c]').forEach(count);
        });
      });
    },
    { threshold: 0.15 },
  );
  var vh = window.innerHeight;
  document.querySelectorAll('.rv').forEach(function (el) {
    if (el.getBoundingClientRect().top > vh * 0.92 && !reduce) {
      el.classList.add('pre');
      io.observe(el);
    }
  });
  document.querySelectorAll('.app [data-c]').forEach(function (el) {
    setTimeout(function () {
      count(el);
    }, 900);
  });
  // header, progress, back-to-top, parallax
  var hdr = document.getElementById('hdr'),
    prog = document.getElementById('prog'),
    top = document.getElementById('totop'),
    pbg = document.getElementById('pbg'),
    ticking = false;
  function onScroll() {
    var y = window.scrollY,
      max = document.documentElement.scrollHeight - vh;
    hdr.classList.toggle('scrolled', y > 20);
    prog.style.transform = 'scaleX(' + (max > 0 ? y / max : 0) + ')';
    top.classList.toggle('show', y > 700);
    if (!reduce && pbg) {
      var r = pbg.parentNode.getBoundingClientRect();
      pbg.style.transform = 'translateY(' + (r.top + r.height / 2 - vh / 2) * -0.18 + 'px)';
    }
    ticking = false;
  }
  window.addEventListener(
    'scroll',
    function () {
      if (!ticking) {
        ticking = true;
        requestAnimationFrame(onScroll);
      }
    },
    { passive: true },
  );
  onScroll();
  top.addEventListener('click', function () {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });
  // tilt on hover (product preview and module cards)
  function tilt(el, amt) {
    if (reduce) return;
    el.addEventListener('mousemove', function (e) {
      var r = el.getBoundingClientRect(),
        x = (e.clientX - r.left) / r.width - 0.5,
        y = (e.clientY - r.top) / r.height - 0.5;
      el.style.transform = 'perspective(1000px) rotateY(' + x * amt + 'deg) rotateX(' + -y * amt + 'deg)';
    });
    el.addEventListener('mouseleave', function () {
      el.style.transform = '';
    });
  }
  tilt(document.getElementById('app'), 8);
  document.querySelectorAll('.mod').forEach(function (m) {
    tilt(m, 10);
  });
})();
