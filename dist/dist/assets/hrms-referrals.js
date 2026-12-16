/**
 * hrms-referrals.js  v1
 * "Refer a candidate" panel on the employee Dashboard (/ and /dashboard).
 *
 * Lists the open roles from GET /api/public/careers/jobs. For the role picked it shows the
 * employee's referral link from GET /api/recruit/jobs/<id>/referral-link (any signed-in user;
 * no recruiter permission is needed and no recruiter endpoint is called). Anyone who applies
 * through the link is recorded as a Referral under the employee.
 *
 * Mount: the panel sits right after .hrms-dash (as its sibling), never inside it, so React's own
 * children of .hrms-dash are not touched. Nothing
 * React-owned is removed or replaced. hrms-dashboard.js can rewrite .hrms-dash, so the panel
 * is put back whenever it is missing.
 *
 * index.html (after the React bundle):
 *   <script defer src="/assets/hrms-referrals.js?v=1"></script>
 */
(function () {
  'use strict';
  if (window.HRMSReferrals) return;
  window.HRMSReferrals = { sync: sync };

  var ROOT_ID = 'hrms-referrals-panel';
  var STYLE_ID = 'hrms-referrals-style';
  var SC = null;
  var jobs = null;      // open roles, cached across re-mounts (null until loaded)
  var jobId = '';       // the role whose link is showing
  var linkSeq = 0;      // drops answers for a role that is no longer selected
  var bodyEl = null;    // the panel's body element, for stale-response checks
  var queued = false;

  function esc(s) { return SC.esc(s); }
  function api(url) { return SC.api(url); }
  function onDashboard() {
    var p = String(location.pathname || '').replace(/\/+$/, '');
    return p === '' || p === '/dashboard' || p === '/index.html';
  }

  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var css = [
      '.hrv{margin-top:20px;background:var(--bg2);border:1px solid var(--border2);border-radius:12px;padding:18px 20px;color:var(--text)}',
      '.hrv-h{font-size:15px;font-weight:700;margin:0 0 4px}',
      '.hrv-sub{font-size:12.5px;color:var(--text3);line-height:1.5;margin-bottom:14px}',
      '.hrv-lbl{display:block;font-size:11px;font-weight:600;color:var(--text3);text-transform:uppercase;letter-spacing:.6px;margin:0 0 5px}',
      '.hrv-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:10px;align-items:center;margin-bottom:12px}',
      '.hrv select,.hrv-link{width:100%;box-sizing:border-box;background:var(--bg);border:1px solid var(--border2);border-radius:8px;color:var(--text);padding:8px 10px;font:inherit;font-size:13px}',
      '.hrv-link{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12px}',
      '.hrv-btn{background:var(--accent);color:#fff;border:none;border-radius:8px;padding:8px 14px;font:inherit;font-size:13px;font-weight:600;cursor:pointer;white-space:nowrap}',
      '.hrv-msg{font-size:12.5px;color:var(--text3);margin-top:8px;line-height:1.5}',
      '.hrv-err{color:var(--danger)}',
      '@media (max-width:640px){.hrv-row{grid-template-columns:1fr}}'
    ].join('\n');
    var st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = css;
    document.head.appendChild(st);
  }

  function setMsg(el, text, bad) {
    if (!el) return;
    el.textContent = text || '';
    el.className = 'hrv-msg' + (bad ? ' hrv-err' : '');
  }

  function panelHtml() {
    return '<h3 class="hrv-h" id="hrv-h">Refer a candidate</h3>' +
      '<div class="hrv-sub">Know someone who fits an open role? Share your referral link. Anyone who applies through it is recorded as a referral under your name.</div>' +
      '<div data-hrv="body"><div class="hrv-msg">Loading open roles…</div></div>';
  }

  function loadLink(body) {
    var seq = ++linkSeq;
    var url = body.querySelector('[data-hrv="url"]'), msg = body.querySelector('[data-hrv="msg"]');
    url.value = '';
    setMsg(msg, 'Preparing your link…', false);
    api('/api/recruit/jobs/' + encodeURIComponent(jobId) + '/referral-link').then(function (d) {
      if (seq !== linkSeq || bodyEl !== body) return;
      var link = (d && d.url) || '';
      url.value = link;
      setMsg(msg, link ? '' : 'No link came back. Try again in a moment.', !link);
    }).catch(function (e) {
      if (seq !== linkSeq || bodyEl !== body) return;
      url.value = '';
      setMsg(msg, (e && e.message) || 'Could not create the link.', true);
    });
  }

  function copyLink(body) {
    var input = body.querySelector('[data-hrv="url"]'), btn = body.querySelector('[data-hrv="copy"]');
    if (!input || !input.value) return;
    var done = function () {
      btn.textContent = 'Copied!';
      setTimeout(function () { btn.textContent = 'Copy link'; }, 1500);
    };
    var fallback = function () {
      input.focus();
      input.select();
      try { document.execCommand('copy'); } catch (_) {}
      done();
    };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(input.value).then(done, fallback);
    else fallback();
  }

  function drawRoles(body) {
    if (!jobs.length) {
      body.innerHTML = '<div class="hrv-msg">No open roles right now. Check back soon.</div>';
      return;
    }
    if (!jobs.some(function (j) { return String(j.id) === String(jobId); })) jobId = String(jobs[0].id);
    body.innerHTML =
      '<label class="hrv-lbl" for="hrv-job">Open role</label>' +
      '<div class="hrv-row"><select id="hrv-job" data-hrv="job">' + jobs.map(function (j) {
        return '<option value="' + esc(j.id) + '">' + esc(j.title + (j.code ? ' (' + j.code + ')' : '')) + '</option>';
      }).join('') + '</select>' +
      '<button type="button" class="hrv-btn" data-hrv="copy">Copy link</button></div>' +
      '<label class="hrv-lbl" for="hrv-url">Your referral link</label>' +
      '<input id="hrv-url" class="hrv-link" readonly data-hrv="url" value="">' +
      '<div class="hrv-msg" data-hrv="msg"></div>';
    var sel = body.querySelector('[data-hrv="job"]');
    sel.value = jobId;
    sel.addEventListener('change', function () { jobId = sel.value; loadLink(body); });
    body.querySelector('[data-hrv="copy"]').addEventListener('click', function () { copyLink(body); });
    loadLink(body);
  }

  function loadRoles(body) {
    api('/api/public/careers/jobs').then(function (d) {
      if (bodyEl !== body) return;
      jobs = ((d && d.jobs) || []).filter(function (j) { return j && j.id != null; });
      drawRoles(body);
    }).catch(function (e) {
      if (bodyEl !== body) return;
      body.innerHTML = '<div class="hrv-msg hrv-err">' + esc((e && e.message) || 'Referral links are unavailable right now.') + '</div>';
    });
  }

  /* Put the panel at the end of .hrms-dash when we are on the Dashboard; take it away elsewhere. */
  function sync() {
    var host = document.querySelector('.hrms-dash');
    var existing = document.getElementById(ROOT_ID);
    if (!host || !onDashboard()) {
      if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
      bodyEl = null;
      return;
    }
    if (existing && existing.parentNode === host.parentNode) return;
    if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
    injectStyle();
    var root = document.createElement('section');
    root.id = ROOT_ID;
    root.className = 'hrv';
    root.setAttribute('aria-labelledby', 'hrv-h');
    root.innerHTML = panelHtml();
    host.parentNode.insertBefore(root, host.nextSibling);
    bodyEl = root.querySelector('[data-hrv="body"]');
    if (jobs) drawRoles(bodyEl);
    else loadRoles(bodyEl);
  }

  function schedule() {
    if (queued) return;
    queued = true;
    setTimeout(function () { queued = false; sync(); }, 30);
  }

  function boot() {
    SC = window.HRMSSidecar;
    if (!SC) return false;
    new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
    window.addEventListener('popstate', schedule);
    setInterval(sync, 500);      // SPA route changes do not always touch the DOM
    sync();
    return true;
  }
  if (!boot()) {
    var tries = 0;
    var t = setInterval(function () { if (boot() || ++tries > 100) clearInterval(t); }, 100);
  }
})();
