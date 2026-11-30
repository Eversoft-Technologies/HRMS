/* ============================================================================
   DEPTH AND SCROLL MOTION
   Dashboard tilt (scroll and pointer), badge and pane parallax, module-card
   highlight, photo drift, how-it-works highlight and closing-band reveal.
   ============================================================================ */

/* v4: the dashboard's pose (it lies back as the page scrolls and follows the
   pointer), depth parallax for the badges and glass panes, the moving
   highlight on the module cards, the photo stack drifting with the scroll,
   the highlight that walks along the three steps, and the closing band's
   lines rising into focus. Skipped when reduced motion is requested. */
(function () {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  var hero = document.querySelector('.hero'),
    pv = document.querySelector('.preview');
  if (hero && pv) {
    var mx = 0,
      my = 0,
      fls = hero.querySelectorAll('.fl'),
      panes = hero.querySelectorAll('.pane');
    var pose = function () {
      var p = Math.min(1, window.scrollY / 460);
      pv.style.setProperty('--sy', (-9 * (1 - p) + mx * 8).toFixed(2) + 'deg');
      pv.style.setProperty('--sx', (4 + p * 18 - my * 6).toFixed(2) + 'deg');
    };
    window.addEventListener('scroll', pose, { passive: true });
    hero.addEventListener('mousemove', function (e) {
      var r = hero.getBoundingClientRect();
      mx = (e.clientX - r.left) / r.width - 0.5;
      my = (e.clientY - r.top) / r.height - 0.5;
      pose();
      fls.forEach(function (f, i) {
        var k = (i + 1) * 18;
        f.style.translate = (mx * k).toFixed(1) + 'px ' + (my * k).toFixed(1) + 'px';
      });
      panes.forEach(function (c, i) {
        var k = ((i % 3) + 1) * 18;
        c.style.translate = (-mx * k).toFixed(1) + 'px ' + (-my * k).toFixed(1) + 'px';
      });
    });
    hero.addEventListener('mouseleave', function () {
      mx = my = 0;
      pose();
      fls.forEach(function (f) {
        f.style.translate = '';
      });
      panes.forEach(function (c) {
        c.style.translate = '';
      });
    });
    pose();
  }
  document.querySelectorAll('.mod').forEach(function (el) {
    /* the tilt itself comes from the page's own script */
    el.addEventListener('mouseenter', function () {
      el.classList.add('live');
    });
    el.addEventListener('mouseleave', function () {
      el.classList.remove('live');
    });
    el.addEventListener('mousemove', function (e) {
      var r = el.getBoundingClientRect();
      el.style.setProperty('--mx', (((e.clientX - r.left) / r.width) * 100).toFixed(1) + '%');
      el.style.setProperty('--my', (((e.clientY - r.top) / r.height) * 100).toFixed(1) + '%');
    });
  });
  /* the photo stack: each layer drifts a different amount with the scroll */
  var pic = document.querySelector('.pic');
  if (pic) {
    var drift = function () {
      var r = pic.getBoundingClientRect(),
        vh = window.innerHeight;
      if (r.bottom < -80 || r.top > vh + 80) return;
      var k = Math.max(-1, Math.min(1, (r.top + r.height / 2 - vh / 2) / vh));
      pic.style.setProperty('--drift1', (k * -20).toFixed(1) + 'px');
      pic.style.setProperty('--drift2', (k * 36).toFixed(1) + 'px');
      pic.style.setProperty('--drift3', (k * -48).toFixed(1) + 'px');
    };
    window.addEventListener('scroll', drift, { passive: true });
    drift();
  }
  /* the steps: once they are on screen a highlight walks 1 -> 2 -> 3 */
  var steps = document.getElementById('steps');
  if (steps && 'IntersectionObserver' in window) {
    var sts = steps.querySelectorAll('.st'),
      at = -1,
      walk = null;
    var tick = function () {
      if (steps.classList.contains('pre') || document.hidden) return;
      steps.classList.add('walked');
      at = (at + 1) % sts.length;
      sts.forEach(function (s, i) {
        s.classList.toggle('now', i === at);
      });
    };
    new IntersectionObserver(
      function (es) {
        if (es[0].isIntersecting) {
          if (!walk) {
            walk = setInterval(tick, 1700);
            setTimeout(tick, 900);
          }
        } else if (walk) {
          clearInterval(walk);
          walk = null;
        }
      },
      { threshold: 0.4 },
    ).observe(steps);
  }
  var para = document.querySelector('.para');
  if (
    para &&
    'IntersectionObserver' in window &&
    para.getBoundingClientRect().top > window.innerHeight * 0.9
  ) {
    para.classList.add('w3d');
    var po = new IntersectionObserver(
      function (es) {
        if (!es[0].isIntersecting) return;
        po.disconnect();
        para.classList.add('in');
        setTimeout(function () {
          para.classList.remove('w3d', 'in');
        }, 1700);
      },
      { threshold: 0.35 },
    ); /* then hand the button back its own hover */
    po.observe(para);
  }
})();
