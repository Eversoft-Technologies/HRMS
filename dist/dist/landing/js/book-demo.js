/* ============================================================================
   BOOK A DEMO
   Opens the booking pop-up, validates the three fields and sends the request
   (to data-endpoint if set, otherwise as an email to HR).
   ============================================================================ */

/* Book a demo: opens the booking pop-up, checks the three fields and sends the
   request. If the form has a data-endpoint (the address that saves bookings),
   the details are posted there. Until one is set, it opens the visitor's email
   app with the request addressed to mourya@eversoftit.com, ready to send. */
(function () {
  var modal = document.getElementById('book'),
    form = document.getElementById('bk-form'),
    done = document.getElementById('bk-done');
  if (!modal || !form) return;
  var F = {
    name: document.getElementById('bk-name'),
    email: document.getElementById('bk-email'),
    phone: document.getElementById('bk-phone'),
  };
  var fail = document.getElementById('bk-fail'),
    btn = document.getElementById('bk-submit'),
    last = null;
  var TO = 'mourya@eversoftit.com';
  function err(k, msg) {
    var e = document.getElementById('bk-' + k + '-e');
    e.textContent = msg || '';
    F[k].classList.toggle('bad', !!msg);
    F[k].setAttribute('aria-invalid', msg ? 'true' : 'false');
    return !msg;
  }
  function check(k) {
    var v = F[k].value.trim();
    if (k === 'name') return err(k, v.length < 2 ? 'Please enter your name.' : '');
    if (k === 'email')
      return err(k, !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v) ? 'Please enter a valid email address.' : '');
    if (!v) return err(k, ''); // the phone number is optional: it is only checked when something is typed
    var digits = v.replace(/\D/g, '');
    return err(
      k,
      !/^[+\d][\d\s().-]*$/.test(v) || digits.length < 7 || digits.length > 15
        ? 'Please enter a valid phone number, or leave it empty.'
        : '',
    );
  }
  function open() {
    last = document.activeElement;
    form.hidden = false;
    done.hidden = true;
    fail.textContent = '';
    btn.disabled = false;
    btn.textContent = 'Book my demo';
    modal.hidden = false;
    document.body.style.overflow = 'hidden';
    setTimeout(function () {
      F.name.focus();
    }, 60);
  }
  function close() {
    modal.hidden = true;
    document.body.style.overflow = '';
    if (last && last.focus) last.focus();
  }
  function thanks(sentByEmailApp) {
    var first = F.name.value.trim().split(/\s+/)[0];
    document.getElementById('bk-done-h').textContent = sentByEmailApp
      ? 'Almost done, ' + first
      : 'Thank you, ' + first + '!';
    document.getElementById('bk-done-p').textContent = sentByEmailApp
      ? 'Your email app has opened with the request to ' +
        TO +
        '. Press send there and our team will contact you.'
      : 'Your demo request is in. Our team will contact you at ' +
        F.email.value.trim() +
        ' to arrange a time.';
    form.hidden = true;
    done.hidden = false;
    form.reset();
    var d = done.querySelector('button');
    if (d) d.focus();
  }
  Object.keys(F).forEach(function (k) {
    F[k].addEventListener('blur', function () {
      if (F[k].value.trim()) check(k);
    });
    F[k].addEventListener('input', function () {
      if (F[k].classList.contains('bad')) check(k);
    });
  });
  form.addEventListener('submit', function (e) {
    e.preventDefault();
    fail.textContent = '';
    var ok = ['name', 'email', 'phone'].map(check);
    if (ok.indexOf(false) > -1) {
      F[['name', 'email', 'phone'][ok.indexOf(false)]].focus();
      return;
    }
    var data = {
      name: F.name.value.trim(),
      email: F.email.value.trim(),
      phone: F.phone.value.trim(),
      source: 'landing-page',
    };
    var endpoint = form.getAttribute('data-endpoint');
    if (endpoint) {
      btn.disabled = true;
      btn.textContent = 'Sending…';
      fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      })
        .then(function (r) {
          if (!r.ok) throw new Error(r.status);
          thanks(false);
        })
        .catch(function () {
          btn.disabled = false;
          btn.textContent = 'Book my demo';
          fail.textContent = 'Sorry, that did not go through. Please try again, or email ' + TO + '.';
        });
    } else {
      var body =
        'Please book an HRMS demo for me.\n\nName: ' +
        data.name +
        '\nEmail: ' +
        data.email +
        '\nPhone: ' +
        (data.phone || 'not given') +
        '\n';
      window.location.href =
        'mailto:' +
        TO +
        '?subject=' +
        encodeURIComponent('HRMS demo request - ' + data.name) +
        '&body=' +
        encodeURIComponent(body);
      thanks(true);
    }
  });
  Array.prototype.forEach.call(document.querySelectorAll('[data-book]'), function (b) {
    b.addEventListener('click', open);
  });
  modal.addEventListener('click', function (e) {
    if (e.target === modal || e.target.closest('[data-book-close]')) close();
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && !modal.hidden) close();
  });
  if (location.hash === '#book') open();
})();
