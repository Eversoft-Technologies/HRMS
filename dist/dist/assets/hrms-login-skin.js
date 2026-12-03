/* ============================================================================
   hrms-login-skin.js - the extra pieces of the landing page's sign-in design.

   hrms-login-skin.css restyles the existing /login screen. Three things in that design are not in
   the login markup, so this script adds them, and nothing else:

     1. the blue-green brand panel on the left (logo, headline, three facts, back-to-home link);
     2. a role dropdown with coloured badges, in place of the plain list. The real <select> stays
        in the page (hidden) and is kept in step, so the login code reads and writes it as before;
     3. the line "Secured with one-time email codes" under the Google button.

   Pop-up mode: the landing page shows this same screen in a frame (/login?embed=1) as its
   sign-in pop-up. In that mode (html.hrms-embed) the script also adds the round close button,
   tells the landing page to close on close / outside click / Escape, and sends the whole window
   to the app once the sign-in has finished. Opened on its own, /login hands over to the landing
   page with the pop-up open.

   The login logic is never touched: no request, no handler and no field value is changed here.
   The script only reacts when the .auth-card exists, so it does nothing on any other page, and
   it re-adds its pieces if the login screen re-renders (for example Sign in <-> Sign up).
   ============================================================================ */
(function () {
  'use strict';

  var LOGO = '/logo.jpg';
  var ROLE_META = {
    'Employee': ['EM', '#3b82f6'],
    'Team Lead': ['TL', '#06b6d4'],
    'Manager': ['MG', '#0ea5a4'],
    'HR Executive': ['HE', '#8b5cf6'],
    'HR Manager': ['HM', '#7c3aed'],
    'Recruiter (India)': ['RI', '#f59e0b'],
    'Recruiter (USA)': ['RU', '#f97316'],
    'Payroll Admin': ['PA', '#10b981'],
    'IT Admin': ['IT', '#64748b'],
    'Super Admin': ['SA', '#ef4444'],
  };
  var FALLBACK = '#4f8ef7';

  function meta(name) {
    var m = ROLE_META[name];
    if (m) return m;
    var parts = String(name).replace(/[^A-Za-z ]/g, '').trim().split(/\s+/);
    var ini = (parts[0] ? parts[0][0] : '') + (parts[1] ? parts[1][0] : parts[0] ? parts[0][1] || '' : '');
    return [ini.toUpperCase() || '?', FALLBACK];
  }

  /* ---- 1. brand panel ---- */
  function ensurePanel(card) {
    if (card.querySelector(':scope > .hrms-mside')) return;
    var p = document.createElement('div');
    p.className = 'hrms-mside';
    p.innerHTML =
      '<div class="hm-brand"><img src="' + LOGO + '" alt="EverSoft" />EverSoft <b>HRMS</b></div>' +
      '<blockquote>One sign&#8209;in for your whole workday.</blockquote>' +
      '<ul>' +
      '<li><b>9</b>Roles, each with its own access</li>' +
      '<li><b>30+</b>Screens in one place</li>' +
      '<li><b>2</b>Offices · Charlotte &amp; Hyderabad</li>' +
      '</ul>' +
      '<a class="hm-back" href="/landing/">&larr; Back to home</a>';
    card.insertBefore(p, card.firstChild);
    /* the side panel (with its Back to home link) is hidden on phones, so give them a link of their own */
    if (!card.querySelector(':scope > .hm-home')) {
      var h = document.createElement('a');
      h.className = 'hm-home';
      h.href = '/landing/';
      h.innerHTML = '&larr; Back to home';
      card.appendChild(h);
    }
  }

  /* ---- 3. "Secured with one-time email codes" ---- */
  function ensureSecure(card) {
    var form = card.querySelector('form');
    /* the sign-up form has the role field too, but is told apart by its Full Name field */
    var isLogin = !!(form && form.querySelector('#auth-role') && !form.querySelector('#auth-name'));
    var note = card.querySelector('.hrms-secure');
    if (isLogin && !note) {
      note = document.createElement('p');
      note.className = 'hrms-secure';
      note.textContent = 'Secured with one-time email codes';
      form.appendChild(note);
    } else if (!isLogin && note) {
      note.remove();
    }
  }

  /* ---- 2. role dropdown ---- */
  var closeTimer = 0;
  function setSelect(sel, value) {
    var d = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
    d.set.call(sel, value);
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function optionList(sel) {
    var out = [];
    for (var i = 0; i < sel.options.length; i++) {
      if (sel.options[i].value) out.push(sel.options[i].value);
    }
    return out;
  }
  function paintButton(sel, btn) {
    var ico = btn.querySelector('.hrms-rico'),
      txt = btn.querySelector('.hrms-rtxt'),
      v = sel.value;
    if (v) {
      var m = meta(v);
      btn.classList.add('has');
      ico.textContent = m[0];
      ico.style.setProperty('--c', m[1]);
      txt.textContent = v;
    } else {
      btn.classList.remove('has');
      ico.textContent = '';
      ico.style.removeProperty('--c');
      txt.textContent = 'Select your role';
    }
    var pop = btn.parentNode.querySelector('.hrms-rolepop');
    if (pop) {
      var opts = pop.querySelectorAll('.hrms-ropt');
      for (var i = 0; i < opts.length; i++) {
        opts[i].setAttribute('aria-selected', opts[i].getAttribute('data-v') === v ? 'true' : 'false');
      }
    }
  }
  function buildPop(sel, pop) {
    var names = optionList(sel);
    var key = names.join('|');
    if (pop.getAttribute('data-key') === key) return;
    pop.setAttribute('data-key', key);
    pop.innerHTML = '';
    names.forEach(function (name, i) {
      var o = document.createElement('button');
      o.type = 'button';
      o.className = 'hrms-ropt';
      o.setAttribute('role', 'option');
      o.setAttribute('aria-selected', 'false');
      o.setAttribute('data-v', name);
      o.style.setProperty('--c', meta(name)[1]);
      o.style.setProperty('--k', i);
      o.innerHTML = '<span class="hrms-dot" aria-hidden="true"></span>';
      var b = document.createElement('span');
      b.textContent = name;
      o.appendChild(b);
      pop.appendChild(o);
    });
  }
  function openPop(btn, pop) {
    clearTimeout(closeTimer);
    pop.classList.remove('closing');
    pop.scrollTop = 0;
    pop.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
    var cur = pop.querySelector('[aria-selected="true"]') || pop.querySelector('.hrms-ropt');
    if (cur) cur.focus();
  }
  function closePop(btn, pop, focus) {
    btn.setAttribute('aria-expanded', 'false');
    if (focus) btn.focus();
    if (pop.hidden) return;
    clearTimeout(closeTimer);
    pop.classList.add('closing');
    closeTimer = setTimeout(function () {
      pop.hidden = true;
      pop.classList.remove('closing');
    }, 170);
  }
  function ensureRole(card) {
    var sel = card.querySelector('#auth-role');
    if (!sel) return;
    var row = sel.parentNode;
    var btn = row.querySelector('.hrms-rolebtn');
    var pop = row.querySelector('.hrms-rolepop');
    if (!btn) {
      row.classList.add('hrms-rolef');
      sel.classList.add('hrms-rolenative');
      sel.setAttribute('tabindex', '-1');
      sel.setAttribute('aria-hidden', 'true');
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'hrms-rolebtn';
      btn.setAttribute('aria-haspopup', 'listbox');
      btn.setAttribute('aria-expanded', 'false');
      btn.innerHTML =
        '<span class="hrms-rico" aria-hidden="true"></span><span class="hrms-rtxt">Select your role</span>' +
        '<svg class="hrms-rchev" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>';
      pop = document.createElement('div');
      pop.className = 'hrms-rolepop';
      pop.setAttribute('role', 'listbox');
      pop.hidden = true;
      row.appendChild(btn);
      row.appendChild(pop);

      btn.addEventListener('click', function () {
        pop.hidden ? openPop(btn, pop) : closePop(btn, pop);
      });
      btn.addEventListener('keydown', function (e) {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          openPop(btn, pop);
        }
      });
      pop.addEventListener('click', function (e) {
        var o = e.target.closest('.hrms-ropt');
        if (!o) return;
        setSelect(sel, o.getAttribute('data-v'));
        paintButton(sel, btn);
        closePop(btn, pop, true);
      });
      pop.addEventListener('keydown', function (e) {
        var opts = pop.querySelectorAll('.hrms-ropt');
        var i = Array.prototype.indexOf.call(opts, document.activeElement);
        var go = function (n) {
          e.preventDefault();
          if (opts.length) opts[(n + opts.length) % opts.length].focus();
        };
        if (e.key === 'ArrowDown' || e.key === 'ArrowRight') go(i + 1);
        else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') go(i - 1);
        else if (e.key === 'Home') go(0);
        else if (e.key === 'End') go(opts.length - 1);
        else if (e.key === 'Escape') {
          e.stopPropagation();
          closePop(btn, pop, true);
        } else if (e.key === 'Tab') closePop(btn, pop);
      });
    }
    buildPop(sel, pop);
    paintButton(sel, btn);
  }

  /* a click anywhere else closes an open dropdown */
  document.addEventListener('click', function (e) {
    var pop = document.querySelector('.hrms-rolepop');
    if (!pop || pop.hidden) return;
    if (e.target.closest('.hrms-rolef')) return;
    var btn = pop.parentNode.querySelector('.hrms-rolebtn');
    if (btn) closePop(btn, pop);
  });

  /* ---- pop-up mode (inside the landing page's sign-in frame) ---- */
  var EMBED = window.top !== window.self && document.documentElement.classList.contains('hrms-embed');
  function signedIn() {
    try {
      return !!(localStorage.getItem('hrms_session') || localStorage.getItem('hrms_token'));
    } catch (e) {
      return false;
    }
  }
  function tellParent(type) {
    try {
      window.parent.postMessage({ type: type }, location.origin);
    } catch (e) {}
  }
  /* signed in: the whole window goes to the app, not just the frame */
  function leaveIfSignedIn() {
    if (!EMBED || !signedIn()) return false;
    try {
      window.top.location.replace('/');
    } catch (e) {}
    return true;
  }
  function ensureClose(card) {
    if (!EMBED) return;
    if (!card.querySelector(':scope > .hrms-lclose')) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'hrms-lclose';
      b.setAttribute('aria-label', 'Close');
      b.textContent = '×';
      b.addEventListener('click', function () {
        tellParent('hrms-login-close');
      });
      card.appendChild(b);
    }
    var back = card.querySelector('.hm-back');
    if (back && !back.getAttribute('data-wired')) {
      back.setAttribute('data-wired', '1');
      back.addEventListener('click', function (e) {
        e.preventDefault();
        tellParent('hrms-login-close');
      });
    }
  }
  if (EMBED) {
    document.addEventListener('click', function (e) {
      if (e.target.classList && e.target.classList.contains('auth-wrap')) tellParent('hrms-login-close');
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') tellParent('hrms-login-close');
    });
    /* the landing page says the pop-up was opened: play the entrance again */
    window.addEventListener('message', function (e) {
      if (e.origin !== location.origin || !e.data || e.data.type !== 'hrms-login-open') return;
      var card = document.querySelector('.auth-wrap .auth-card');
      if (!card) return;
      card.style.animation = 'none';
      void card.offsetWidth;
      card.style.animation = '';
    });
    setInterval(leaveIfSignedIn, 400);
  }

  /* ---- signing in on the stand-alone /login page ----
     The server sends /login a light page without the app's sidecar scripts, so once the session
     exists the window must do a full load of "/" (React's own client-side jump to the dashboard
     would leave those scripts missing). */
  if (!EMBED && location.pathname.replace(/\/+$/, '') === '/login') {
    var leaving = false;
    setInterval(function () {
      if (leaving || !signedIn()) return;
      leaving = true;
      location.replace('/');
    }, 250);
  }

  /* ---- keep everything in place as the login screen renders ---- */
  /* ---- Back button on Sign Up / Forgot password ----
     Those forms are not pages of their own (React swaps them inside /login), so the browser's
     or phone's Back button used to leave the login page altogether. Opening one of them now adds a
     history step (#signup / #forgot) and Back returns to the sign-in form. A link to
     /login#signup opens the sign-up form directly. */
  var KINDS = { signup: /create your account/i, forgot: /reset your password/i };
  function currentKind(card) {
    var t = ((card.querySelector('.auth-title') || {}).textContent || '').trim();
    for (var k in KINDS) if (KINDS[k].test(t)) return k;
    return /welcome back/i.test(t) ? 'login' : 'other';
  }
  function clickByText(card, re) {
    var bs = card.querySelectorAll('button[type="button"]');
    for (var i = 0; i < bs.length; i++) {
      if (re.test((bs[i].textContent || '').trim())) { bs[i].click(); return true; }
    }
    return false;
  }
  /* a clear way back at the top of the Sign Up / Forgot password forms (on a phone the
     "Already have an account? Sign In" link is a long scroll away) */
  function ensureBackLink(card, kind) {
    var old = card.querySelector(':scope > .hm-backin');
    if (kind !== 'signup' && kind !== 'forgot') {
      if (old) old.remove();
      return;
    }
    if (old) return;
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'hm-backin';
    b.innerHTML = '&larr; Back to sign in';
    b.addEventListener('click', function () {
      if (location.hash === '#signup' || location.hash === '#forgot') history.back();
      else clickByText(card, /^(back to )?sign in$/i);
    });
    var title = card.querySelector('.auth-title');
    card.insertBefore(b, title || card.firstChild);
  }
  var lastKind = null,
    openedFromHash = false;
  function syncHistory(card) {
    if (EMBED || location.pathname.replace(/\/+$/, '') !== '/login') return;
    var kind = currentKind(card),
      want = location.hash.replace('#', '');
    if (lastKind === null && !openedFromHash && (want === 'signup' || want === 'forgot') && kind === 'login') {
      openedFromHash = true; // arrived on /login#signup: show that form
      clickByText(card, want === 'signup' ? /^sign up$/i : /^forgot password\?$/i);
      lastKind = kind;
      return;
    }
    if (kind !== lastKind) {
      if ((kind === 'signup' || kind === 'forgot') && want !== kind) location.hash = kind; // adds a history step
      else if (kind === 'login' && (want === 'signup' || want === 'forgot') && lastKind && lastKind !== 'login') history.back();
      lastKind = kind;
    }
  }
  window.addEventListener('popstate', function () {
    var card = document.querySelector('.auth-wrap .auth-card');
    if (!card || EMBED) return;
    var want = location.hash.replace('#', '');
    var kind = currentKind(card);
    // Back from the sign-up / forgot form: go to the sign-in form
    if ((kind === 'signup' || kind === 'forgot') && want !== kind) {
      lastKind = 'login';
      clickByText(card, /^(back to )?sign in$/i);
    }
  });

  var observer = null,
    queued = false;
  function run() {
    queued = false;
    if (leaveIfSignedIn()) return;
    var card = document.querySelector('.auth-wrap .auth-card');
    if (!card) return;
    if (observer) observer.disconnect();
    try {
      syncHistory(card);
      ensureBackLink(card, currentKind(card));
      ensurePanel(card);
      ensureRole(card);
      ensureSecure(card);
      ensureClose(card);
    } catch (e) {
      /* never break the sign-in screen over decoration */
    } finally {
      watch();
    }
  }
  function watch() {
    if (observer) observer.observe(document.body, { childList: true, subtree: true });
  }
  function schedule() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(run);
  }
  function start() {
    observer = new MutationObserver(schedule);
    watch();
    run();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
