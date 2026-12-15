/*
 * hrms-ats.js — My Interviews (/my-interviews) & ATS Interview / Setup UI
 * ---------------------------------------------------------------------------
 * Companion to hrms-careers.js:
 *   - Registers /my-interviews with window.HRMSSidecar
 *   - Exposes window.HRMSAts.setup(meta) for Hiring setup modal
 *   - Exposes window.HRMSAts.drawer(container, app, opts) for application drawer
 *     (interviews with round picker, reschedule/cancel, scorecard consensus,
 *      hiring decision, and the offer panel)
 */
(function () {
  'use strict';

  var BASE = '/my-interviews';
  var STYLE_ID = 'hrms-ats-style';
  var SC = null;

  var REC_LABEL = { strong_yes: 'Strong Yes', yes: 'Yes', mixed: 'Mixed', no: 'No' };
  var REC_CLS = { strong_yes: 'ats-c-ok', yes: 'ats-c-ok', mixed: 'ats-c-warn', no: 'ats-c-bad' };
  var DEC_LABEL = { strong_hire: 'Strong Hire', hire: 'Hire', hold: 'Hold', no_hire: 'No Hire' };
  var ST_LABEL = { scheduled: 'Scheduled', completed: 'Completed', cancelled: 'Cancelled', pending: 'Pending', 'in progress': 'In Progress' };
  var OFFER_LABEL = { draft: 'Draft', pending_approval: 'Pending approval', approved: 'Approved', sent: 'Sent to candidate', signed: 'Accepted', declined: 'Declined' };
  var OFFER_CLS = { draft: 'ats-c-mut', pending_approval: 'ats-c-warn', approved: 'ats-c-ok', sent: 'ats-c-acc', signed: 'ats-c-ok', declined: 'ats-c-bad' };
  var APPROVAL_LABEL = { pending: 'Pending', approved: 'Approved', rejected: 'Rejected' };

  var ivState = {
    root: null,
    tab: 'upcoming',
    scope: 'mine',
    q: '',
    data: null,
    token: 0
  };

  function esc(s) {
    if (SC && SC.esc) return SC.esc(s);
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function api(url, opts) {
    if (SC && SC.api) return SC.api(url, opts);
    return Promise.reject(new Error('HRMSSidecar is not loaded'));
  }

  function fmtDate(iso) {
    if (!iso) return 'Not scheduled';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) +
      ' · ' + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  }

  function money(n, cur) {
    var v = Number(n || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return (cur ? cur + ' ' : '') + v;
  }

  function splitList(s) {
    return String(s || '').split(',').map(function (x) { return x.trim(); }).filter(Boolean);
  }

  function errHtml(msg) {
    return '<div class="ats-err">' + esc(msg) + '</div>';
  }

  function notifyFlash(prefix, n) {
    var parts = [];
    if (n) {
      parts.push(n.panel ? n.panel + ' panel email' + (n.panel === 1 ? '' : 's') + ' sent' : 'no panel emails sent');
      if (n.candidate) parts.push('candidate emailed');
    }
    var text = prefix + (parts.length ? ' ' + parts.join(', ') + '.' : '');
    if (n && n.errors && n.errors.length) text += ' Issues: ' + n.errors.join('; ');
    return { kind: n && n.errors && n.errors.length ? 'err' : 'ok', text: text };
  }

  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var css = [
      '.ats-page{max-width:1280px;margin:0 auto;color:var(--text)}',
      '.ats-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;margin-bottom:16px;flex-wrap:wrap}',
      '.ats-h1{font-size:20px;font-weight:700;margin:0}',
      '.ats-sub{font-size:13px;color:var(--text3);margin-top:4px}',
      '.ats-btns{display:flex;gap:8px;flex-wrap:wrap;align-items:center}',
      '.ats-btn{display:inline-flex;align-items:center;gap:6px;padding:7px 12px;border:1px solid var(--border2);border-radius:8px;color:var(--text2);text-decoration:none;font-size:13px;background:var(--bg2);cursor:pointer;font-family:inherit}',
      '.ats-btn:hover{border-color:var(--accent);color:var(--accent)}',
      '.ats-btn[disabled]{opacity:.6;cursor:progress}',
      '.ats-tabs{display:flex;gap:4px;border-bottom:1px solid var(--border2);margin-bottom:14px;overflow-x:auto}',
      '.ats-tab{background:none;border:none;border-bottom:2px solid transparent;padding:9px 12px;font-size:13px;font-weight:600;color:var(--text3);cursor:pointer;font-family:inherit;margin-bottom:-1px;white-space:nowrap}',
      '.ats-tab.on{color:var(--accent);border-bottom-color:var(--accent)}',
      '.ats-tab i{font-style:normal;font-weight:600;font-size:11px;margin-left:5px;padding:1px 7px;border-radius:999px;background:var(--bg3);color:var(--text2)}',
      '.ats-bar{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-bottom:14px}',
      '.ats-bar .input-field{width:auto;min-width:160px;padding:7px 10px}',
      '.ats-bar .ats-search{flex:1;min-width:220px}',
      '.ats-list{display:grid;gap:10px}',
      '.ats-card{background:var(--bg2);border:1px solid var(--border2);border-radius:10px;padding:14px 16px;display:flex;justify-content:space-between;align-items:flex-start;gap:14px;flex-wrap:wrap}',
      '.ats-card:hover{border-color:var(--accent)}',
      '.ats-title{font-weight:700;font-size:14px;margin-bottom:3px}',
      '.ats-meta{font-size:12.5px;color:var(--text3);display:flex;gap:10px;flex-wrap:wrap;margin-top:4px}',
      '.ats-badge{display:inline-block;padding:2px 9px;border-radius:999px;font-size:11px;font-weight:600;white-space:nowrap}',
      '.ats-c-ok{color:var(--success);background:color-mix(in srgb,var(--success) 13%,transparent)}',
      '.ats-c-warn{color:var(--warn);background:color-mix(in srgb,var(--warn) 15%,transparent)}',
      '.ats-c-bad{color:var(--danger);background:color-mix(in srgb,var(--danger) 13%,transparent)}',
      '.ats-c-acc{color:var(--accent);background:color-mix(in srgb,var(--accent) 13%,transparent)}',
      '.ats-c-mut{color:var(--text2);background:var(--bg3)}',
      '.ats-empty{padding:40px 14px;text-align:center;color:var(--text3);font-size:13px}',
      '.ats-err{padding:10px 12px;border-radius:8px;color:var(--danger);background:color-mix(in srgb,var(--danger) 10%,transparent);font-size:13px;margin-bottom:12px}',
      '.ats-ok{padding:10px 12px;border-radius:8px;color:var(--success);background:color-mix(in srgb,var(--success) 12%,transparent);font-size:13px;margin-bottom:12px}',
      '.ats-modal-bg{position:fixed;inset:0;background:rgba(0,0,0,.48);display:flex;align-items:center;justify-content:center;z-index:1010;padding:16px}',
      '.ats-modal{background:var(--bg2);border:1px solid var(--border2);border-radius:12px;width:100%;max-width:680px;max-height:90vh;overflow:auto;padding:22px;color:var(--text)}',
      '.ats-modal h3{margin:0 0 14px;font-size:16px}',
      '.ats-field{margin-bottom:12px}',
      '.ats-field label{display:block;font-size:11px;font-weight:700;color:var(--text3);text-transform:uppercase;letter-spacing:.6px;margin-bottom:5px}',
      '.ats-row2{display:grid;grid-template-columns:1fr 1fr;gap:12px}',
      '.ats-check{display:flex;align-items:center;gap:8px;font-size:13px;margin-bottom:8px;cursor:pointer}',
      '.ats-sec-box{border:1px solid var(--border2);border-radius:8px;padding:10px 12px;margin-bottom:8px;background:var(--bg)}',
      '.ats-iframe{width:100%;height:360px;border:1px solid var(--border2);border-radius:8px;background:#fff;margin-top:10px}',
      '@media (max-width:640px){.ats-row2{grid-template-columns:1fr}}'
    ].join('\n');
    var st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = css;
    document.head.appendChild(st);
  }

  function badge(text, cls) {
    return '<span class="ats-badge ' + (cls || 'ats-c-mut') + '">' + esc(text) + '</span>';
  }

  function statusBadge(st) {
    var k = String(st || '').toLowerCase();
    var cls = k === 'completed' || k === 'selected' ? 'ats-c-ok'
      : k === 'cancelled' || k === 'rejected' ? 'ats-c-bad'
      : k === 'scheduled' ? 'ats-c-acc' : 'ats-c-warn';
    return badge(ST_LABEL[k] || st || 'Scheduled', cls);
  }

  /* ── Scorecard modal ───────────────────────────────────────────────────── */
  function openScorecardModal(iv, onSaved) {
    injectStyle();
    var comps = (iv.competencies && iv.competencies.length) ? iv.competencies : ['Technical Skills', 'Problem Solving', 'Communication'];
    var mine = iv.myScorecard || {};
    var ratings = Object.assign({}, mine.ratings || {});

    var bg = document.createElement('div');
    bg.className = 'ats-modal-bg';
    bg.innerHTML =
      '<div class="ats-modal" role="dialog" aria-modal="true">' +
        '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">' +
          '<h3 style="margin:0">Interview Scorecard</h3>' +
          '<button type="button" class="ats-btn" data-sc="close" style="padding:3px 9px">×</button>' +
        '</div>' +
        '<div class="ats-sub" style="margin-bottom:14px">' + esc(iv.title) + ' · ' + esc(iv.candidateName) +
          (iv.jobTitle ? ' (' + esc(iv.jobTitle) + ')' : '') + '</div>' +
        '<div data-sc="msg"></div>' +
        '<div class="ats-field"><label>Competency ratings (1–5)</label>' +
          comps.map(function (c) {
            var val = ratings[c] || 4;
            return '<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:6px 0;border-bottom:1px dashed var(--border)">' +
              '<span style="font-size:13px">' + esc(c) + '</span>' +
              '<select class="input-field" style="width:140px;padding:5px 8px" data-rate="' + esc(c) + '">' +
                [5, 4, 3, 2, 1].map(function (n) {
                  return '<option value="' + n + '"' + (Number(val) === n ? ' selected' : '') + '>' + n + ' / 5</option>';
                }).join('') +
              '</select>' +
            '</div>';
          }).join('') +
        '</div>' +
        '<div class="ats-field"><label>Overall recommendation</label>' +
          '<select class="input-field" data-sc="rec">' +
            [['strong_yes', 'Strong Yes'], ['yes', 'Yes'], ['mixed', 'Mixed'], ['no', 'No']].map(function (o) {
              return '<option value="' + o[0] + '"' + ((mine.recommendation || 'yes') === o[0] ? ' selected' : '') + '>' + o[1] + '</option>';
            }).join('') +
          '</select>' +
        '</div>' +
        '<div class="ats-field"><label>Strengths</label>' +
          '<textarea class="input-field" rows="3" data-sc="str" placeholder="Key strengths observed…">' + esc(mine.strengths || '') + '</textarea>' +
        '</div>' +
        '<div class="ats-field"><label>Concerns / Risks</label>' +
          '<textarea class="input-field" rows="2" data-sc="con" placeholder="Any gaps or areas to probe further…">' + esc(mine.concerns || '') + '</textarea>' +
        '</div>' +
        (iv.status === 'scheduled' ? '<label class="ats-check"><input type="checkbox" data-sc="complete" checked> Mark interview as completed</label>' : '') +
        '<div class="ats-btns" style="margin-top:14px">' +
          '<button type="button" class="btn-primary" data-sc="save">Save scorecard</button>' +
          '<button type="button" class="ats-btn" data-sc="close">Cancel</button>' +
        '</div>' +
      '</div>';

    document.body.appendChild(bg);
    function close() { if (bg.parentNode) bg.parentNode.removeChild(bg); }
    bg.addEventListener('click', function (e) { if (e.target === bg) close(); });
    bg.querySelectorAll('[data-sc="close"]').forEach(function (b) { b.addEventListener('click', close); });
    bg.querySelector('[data-sc="save"]').addEventListener('click', function () {
      var btn = bg.querySelector('[data-sc="save"]');
      var payloadRatings = {};
      bg.querySelectorAll('[data-rate]').forEach(function (s) {
        payloadRatings[s.getAttribute('data-rate')] = Number(s.value);
      });
      var compEl = bg.querySelector('[data-sc="complete"]');
      btn.disabled = true; btn.textContent = 'Saving…';
      api('/api/recruit/ats/interviews/' + iv.id + '/scorecard', {
        method: 'POST',
        body: {
          ratings: payloadRatings,
          recommendation: bg.querySelector('[data-sc="rec"]').value,
          strengths: bg.querySelector('[data-sc="str"]').value,
          concerns: bg.querySelector('[data-sc="con"]').value,
          markCompleted: !!(compEl && compEl.checked)
        }
      }).then(function () {
        close();
        if (onSaved) onSaved();
      }).catch(function (e) {
        btn.disabled = false; btn.textContent = 'Save scorecard';
        bg.querySelector('[data-sc="msg"]').innerHTML = errHtml(e.message);
      });
    });
  }

  /* ── /my-interviews Sidecar Page ───────────────────────────────────────── */
  function filteredList(data) {
    var list = (data && data.interviews) || [];
    var tab = ivState.tab;
    var q = (ivState.q || '').trim().toLowerCase();
    return list.filter(function (item) {
      if (tab === 'upcoming' && (item.source !== 'ats' || item.status !== 'scheduled')) return false;
      if (tab === 'scorecard' && (item.source !== 'ats' || item.status === 'cancelled' || !!item.myScorecard)) return false;
      if (tab === 'completed' && (item.source !== 'ats' || item.status !== 'completed')) return false;
      if (tab === 'f2f' && item.source !== 'f2f') return false;
      if (!q) return true;
      return [item.candidateName, item.candidateEmail, item.jobTitle, item.jobCode, item.title, item.roundName]
        .join(' ').toLowerCase().indexOf(q) >= 0;
    });
  }

  function renderMyInterviews() {
    var root = ivState.root;
    if (!root) return;
    var data = ivState.data || { interviews: [], counts: {} };
    var c = data.counts || {};
    var items = filteredList(data);
    var tabs = [
      ['upcoming', 'Upcoming', c.upcoming || 0],
      ['scorecard', 'Needs scorecard', c.needsScorecard || 0],
      ['completed', 'Completed', c.completed || 0],
      ['f2f', 'F2F / Scheduled Links', c.f2f || 0],
      ['all', 'All', c.total || 0]
    ];

    var listHtml = items.length ? '<div class="ats-list">' + items.map(function (item) {
      var isAts = item.source === 'ats';
      var when = isAts ? fmtDate(item.startAt) : ((item.interviewDate || 'Unscheduled') + (item.interviewTime ? ' · ' + item.interviewTime : ''));
      var scBadge = '';
      if (isAts && item.myScorecard) {
        var r = item.myScorecard.recommendation;
        scBadge = badge('Your scorecard: ' + (REC_LABEL[r] || r), REC_CLS[r] || 'ats-c-mut');
      } else if (isAts && item.status !== 'cancelled') {
        scBadge = badge('Scorecard pending', 'ats-c-warn');
      } else if (!isAts && item.outcome) {
        scBadge = badge(item.outcome, item.outcome === 'Selected' ? 'ats-c-ok' : item.outcome === 'Rejected' ? 'ats-c-bad' : 'ats-c-mut');
      }

      var actions = '';
      if (isAts && item.canSubmitScorecard) {
        actions += '<button type="button" class="btn-primary btn-sm" data-iv-sc="' + item.id + '">' +
          (item.myScorecard ? 'Edit scorecard' : 'Submit scorecard') + '</button>';
      }
      if (isAts && item.applicationId) {
        actions += '<button type="button" class="ats-btn" data-iv-app="' + item.applicationId + '">Open application</button>';
      }
      if (!isAts && item.link) {
        actions += '<a class="ats-btn" href="' + esc(item.link) + '" target="_blank" rel="noopener noreferrer">Open link ↗</a>';
      }

      return '<div class="ats-card">' +
        '<div>' +
          '<div class="ats-title">' + esc(item.candidateName || 'Candidate') +
            (item.jobTitle ? ' <span style="font-weight:500;color:var(--text3)">· ' + esc(item.jobTitle) + (item.jobCode ? ' (' + esc(item.jobCode) + ')' : '') + '</span>' : '') +
          '</div>' +
          '<div style="font-size:13px">' + esc(item.title) + '</div>' +
          '<div class="ats-meta">' +
            '<span>' + esc(when) + '</span>' +
            (item.durationMinutes ? '<span>' + item.durationMinutes + ' min</span>' : '') +
            (item.candidateEmail ? '<span>' + esc(item.candidateEmail) + '</span>' : '') +
            (item.panel && item.panel.length ? '<span>Panel: ' + esc(item.panel.join(', ')) + '</span>' : '') +
          '</div>' +
        '</div>' +
        '<div style="display:flex;flex-direction:column;align-items:flex-end;gap:8px">' +
          '<div class="ats-btns">' + statusBadge(item.status) + scBadge + '</div>' +
          (actions ? '<div class="ats-btns">' + actions + '</div>' : '') +
        '</div>' +
      '</div>';
    }).join('') + '</div>' :
      '<div class="card ats-empty">' +
        (ivState.tab === 'upcoming' && (c.total || 0) === 0
          ? 'No interviews are assigned to you yet. Interviews scheduled from <a href="/recruit/applications" data-iv-back="1">Job Applications</a> or F2F Interviews will appear here.'
          : 'No interviews match this tab or search filter.') +
      '</div>';

    root.innerHTML =
      '<div class="ats-page">' +
        '<div class="ats-head">' +
          '<div><h1 class="ats-h1">My Interviews</h1>' +
          '<div class="ats-sub">Your upcoming interview schedule, scorecards to submit, and F2F interview links.</div></div>' +
          '<div class="ats-btns">' +
            '<a class="ats-btn" href="/recruit/applications" data-iv-back="1">← Job Applications</a>' +
            '<a class="ats-btn" href="/recruit/interview">F2F Interviews</a>' +
            '<button type="button" class="ats-btn" data-iv-refresh="1">Refresh</button>' +
          '</div>' +
        '</div>' +
        '<div class="ats-tabs" role="tablist">' +
          tabs.map(function (t) {
            return '<button type="button" role="tab" class="ats-tab' + (ivState.tab === t[0] ? ' on' : '') + '" data-iv-tab="' + t[0] + '">' +
              esc(t[1]) + '<i>' + t[2] + '</i></button>';
          }).join('') +
        '</div>' +
        '<div class="ats-bar">' +
          '<input class="input-field ats-search" type="search" placeholder="Search candidate, job or title" value="' + esc(ivState.q) + '" data-iv-q="1">' +
          (data.canViewAll
            ? '<select class="input-field" data-iv-scope="1"><option value="mine"' + (ivState.scope === 'mine' ? ' selected' : '') + '>My interviews</option><option value="all"' + (ivState.scope === 'all' ? ' selected' : '') + '>All team interviews</option></select>'
            : '') +
        '</div>' +
        '<div data-iv-body="1">' + listHtml + '</div>' +
      '</div>';

    root.querySelectorAll('[data-iv-tab]').forEach(function (b) {
      b.addEventListener('click', function () { ivState.tab = b.getAttribute('data-iv-tab'); renderMyInterviews(); });
    });
    var qEl = root.querySelector('[data-iv-q]');
    if (qEl) qEl.addEventListener('input', function () {
      ivState.q = qEl.value;
      var curPos = qEl.selectionStart;
      renderMyInterviews();
      var nextQ = root.querySelector('[data-iv-q]');
      if (nextQ) { nextQ.focus(); try { nextQ.setSelectionRange(curPos, curPos); } catch (_) {} }
    });
    var scEl = root.querySelector('[data-iv-scope]');
    if (scEl) scEl.addEventListener('change', function () { ivState.scope = scEl.value; loadMyInterviews(); });
    root.querySelectorAll('[data-iv-back]').forEach(function (a) {
      a.addEventListener('click', function (e) { if (SC) { e.preventDefault(); SC.go('/recruit/applications'); } });
    });
    var rf = root.querySelector('[data-iv-refresh]');
    if (rf) rf.addEventListener('click', loadMyInterviews);

    root.querySelectorAll('[data-iv-app]').forEach(function (b) {
      b.addEventListener('click', function () { if (SC) SC.go('/recruit/applications/' + b.getAttribute('data-iv-app')); });
    });
    root.querySelectorAll('[data-iv-sc]').forEach(function (b) {
      b.addEventListener('click', function () {
        var id = Number(b.getAttribute('data-iv-sc'));
        var iv = ((ivState.data && ivState.data.interviews) || []).filter(function (x) { return x.source === 'ats' && x.id === id; })[0];
        if (iv) openScorecardModal(iv, loadMyInterviews);
      });
    });
  }

  function loadMyInterviews() {
    var root = ivState.root;
    if (!root) return;
    var tk = ++ivState.token;
    api('/api/recruit/my-interviews?scope=' + encodeURIComponent(ivState.scope)).then(function (d) {
      if (tk !== ivState.token || !ivState.root) return;
      ivState.data = d;
      if (ivState.tab === 'upcoming' && !(d.counts && d.counts.upcoming) && (d.counts && d.counts.f2f)) {
        ivState.tab = 'all';
      }
      renderMyInterviews();
    }).catch(function (e) {
      if (tk !== ivState.token || !ivState.root) return;
      root.innerHTML = '<div class="ats-page"><div class="ats-head"><h1 class="ats-h1">My Interviews</h1>' +
        '<a class="ats-btn" href="/recruit/applications" data-iv-back="1">← Job Applications</a></div>' +
        '<div class="ats-err">' + esc(e.message) + '</div></div>';
      var bk = root.querySelector('[data-iv-back]');
      if (bk) bk.addEventListener('click', function (ev) { if (SC) { ev.preventDefault(); SC.go('/recruit/applications'); } });
    });
  }

  function mountMyInterviews(root) {
    injectStyle();
    ivState.root = root;
    root.innerHTML = '<div class="ats-page"><div class="ats-head"><h1 class="ats-h1">My Interviews</h1></div><div class="card ats-empty">Loading interviews…</div></div>';
    loadMyInterviews();
  }
  function unmountMyInterviews() {
    ivState.root = null;
    ivState.token++;
  }

  /* ── Hiring setup modal (HRMSAts.setup) ────────────────────────────────── */
  function openSetup(meta) {
    injectStyle();
    var bg = document.createElement('div');
    bg.className = 'ats-modal-bg';
    bg.innerHTML = '<div class="ats-modal" role="dialog" aria-modal="true"><h3>Hiring Setup &amp; ATS Rules</h3><div class="ats-empty">Loading…</div></div>';
    document.body.appendChild(bg);
    function close() { if (bg.parentNode) bg.parentNode.removeChild(bg); }
    bg.addEventListener('click', function (e) { if (e.target === bg) close(); });

    api('/api/recruit/ats/setup').then(function (data) {
      var s = data.settings || {};
      var jobs = data.jobs || [];
      var canEdit = !(meta && meta.canEdit === false);
      var m = bg.querySelector('.ats-modal');
      m.innerHTML =
        '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">' +
          '<h3 style="margin:0">Hiring Setup &amp; ATS Rules</h3>' +
          '<button type="button" class="ats-btn" data-st="close" style="padding:3px 9px">×</button>' +
        '</div>' +
        '<div data-st="msg"></div>' +
        '<div class="ats-sec-box">' +
          '<label class="ats-check"><input type="checkbox" data-st="blind"' + (s.blindByDefault ? ' checked' : '') + (canEdit ? '' : ' disabled') + '> Enable blind review by default</label>' +
          '<label class="ats-check"><input type="checkbox" data-st="autoko"' + (s.autoRejectKnockouts ? ' checked' : '') + (canEdit ? '' : ' disabled') + '> Auto-reject applicants who fail knockout questions</label>' +
          '<div class="ats-field" style="margin-bottom:0"><label>Duplicate detection window (days)</label>' +
            '<input class="input-field" type="number" min="0" max="3650" data-st="dupdays" value="' + esc(s.duplicateWindowDays != null ? s.duplicateWindowDays : 90) + '"' + (canEdit ? '' : ' disabled') + '>' +
          '</div>' +
        '</div>' +
        (jobs.length ? '<div class="ats-field" style="margin-top:12px"><label>Configure job hiring manager &amp; interview rounds</label>' +
          '<select class="input-field" data-st="job">' +
            '<option value="">Global settings only</option>' +
            jobs.map(function (j) { return '<option value="' + j.id + '">' + esc(j.title + (j.code ? ' (' + j.code + ')' : '')) + '</option>'; }).join('') +
          '</select>' +
          '<div data-st="jobbox" style="margin-top:10px"></div>' +
        '</div>' : '') +
        '<div class="ats-btns" style="margin-top:14px">' +
          (canEdit ? '<button type="button" class="btn-primary" data-st="save">Save setup</button>' : '') +
          '<button type="button" class="ats-btn" data-st="close">Close</button>' +
        '</div>';

      m.querySelectorAll('[data-st="close"]').forEach(function (b) { b.addEventListener('click', close); });
      var jobSel = m.querySelector('[data-st="job"]');
      var jobBox = m.querySelector('[data-st="jobbox"]');
      var currentRounds = [];

      function renderJobBox() {
        if (!jobSel || !jobBox) return;
        var jid = Number(jobSel.value);
        var job = jobs.filter(function (x) { return x.id === jid; })[0];
        if (!job) { jobBox.innerHTML = ''; currentRounds = []; return; }
        currentRounds = (job.rounds || []).map(function (r) { return Object.assign({}, r); });
        jobBox.innerHTML =
          '<div class="ats-field"><label>Hiring manager email</label>' +
            '<input class="input-field" type="email" data-st="hm" value="' + esc(job.hiringManagerEmail || '') + '" placeholder="manager@company.com">' +
          '</div>' +
          '<div class="ats-field"><label>Interview rounds</label><div data-st="rlist"></div>' +
            (canEdit ? '<button type="button" class="ats-btn" data-st="radd" style="margin-top:6px">+ Add round</button>' : '') +
          '</div>';
        function drawRounds() {
          var rl = jobBox.querySelector('[data-st="rlist"]');
          rl.innerHTML = currentRounds.map(function (r, idx) {
            return '<div class="ats-sec-box">' +
              '<div class="ats-row2">' +
                '<input class="input-field" data-rn="' + idx + '" placeholder="Round name (e.g. Technical)" value="' + esc(r.name || '') + '">' +
                '<input class="input-field" type="number" min="15" max="240" data-rd="' + idx + '" value="' + esc(r.durationMinutes || 45) + '">' +
              '</div>' +
              '<div style="display:flex;gap:8px;margin-top:6px">' +
                '<input class="input-field" data-rp="' + idx + '" placeholder="Default panel emails (comma-separated)" value="' + esc((r.defaultPanel || []).join(', ')) + '">' +
                (canEdit ? '<button type="button" class="ats-btn" data-rx="' + idx + '">Remove</button>' : '') +
              '</div>' +
            '</div>';
          }).join('') || '<div class="ats-sub">No rounds configured yet.</div>';
          rl.querySelectorAll('[data-rn]').forEach(function (i) { i.addEventListener('input', function () { currentRounds[+i.getAttribute('data-rn')].name = i.value; }); });
          rl.querySelectorAll('[data-rd]').forEach(function (i) { i.addEventListener('input', function () { currentRounds[+i.getAttribute('data-rd')].durationMinutes = Number(i.value) || 45; }); });
          rl.querySelectorAll('[data-rp]').forEach(function (i) { i.addEventListener('input', function () { currentRounds[+i.getAttribute('data-rp')].defaultPanel = i.value.split(',').map(function (s) { return s.trim(); }).filter(Boolean); }); });
          rl.querySelectorAll('[data-rx]').forEach(function (b) { b.addEventListener('click', function () { currentRounds.splice(+b.getAttribute('data-rx'), 1); drawRounds(); }); });
        }
        drawRounds();
        var radd = jobBox.querySelector('[data-st="radd"]');
        if (radd) radd.addEventListener('click', function () { currentRounds.push({ name: '', durationMinutes: 45, defaultPanel: [] }); drawRounds(); });
      }
      if (jobSel) jobSel.addEventListener('change', renderJobBox);

      var save = m.querySelector('[data-st="save"]');
      if (save) save.addEventListener('click', function () {
        save.disabled = true; save.textContent = 'Saving…';
        var body = {
          settings: {
            blindByDefault: m.querySelector('[data-st="blind"]').checked,
            autoRejectKnockouts: m.querySelector('[data-st="autoko"]').checked,
            duplicateWindowDays: Number(m.querySelector('[data-st="dupdays"]').value) || 0
          }
        };
        if (jobSel && jobSel.value) {
          body.jobPlan = {
            jobId: Number(jobSel.value),
            hiringManagerEmail: (jobBox.querySelector('[data-st="hm"]') || {}).value || '',
            rounds: currentRounds
          };
        }
        api('/api/recruit/ats/setup', { method: 'PUT', body: body }).then(function () {
          save.disabled = false; save.textContent = 'Save setup';
          m.querySelector('[data-st="msg"]').innerHTML = '<div class="ats-ok">ATS setup saved.</div>';
        }).catch(function (e) {
          save.disabled = false; save.textContent = 'Save setup';
          m.querySelector('[data-st="msg"]').innerHTML = errHtml(e.message);
        });
      });
    }).catch(function (e) {
      bg.querySelector('.ats-modal').innerHTML = '<h3>Hiring Setup</h3>' + errHtml(e.message) +
        '<button type="button" class="ats-btn" onclick="this.closest(\'.ats-modal-bg\').remove()">Close</button>';
    });
  }

  /* ── Application drawer section (HRMSAts.drawer) ───────────────────────── */
  function interviewCardHtml(iv) {
    var scList = (iv.scorecards || []).map(function (s) {
      return '<div style="font-size:12px;margin-top:4px">' +
        badge(REC_LABEL[s.recommendation] || s.recommendation, REC_CLS[s.recommendation] || 'ats-c-mut') + ' ' +
        esc(s.interviewerEmail) + (s.strengths ? ' — ' + esc(s.strengths) : '') +
      '</div>';
    }).join('');
    var canAct = iv.status === 'scheduled';
    var actions = canAct
      ? '<div style="margin-top:10px;border-top:1px dashed var(--border2);padding-top:8px">' +
          '<div class="ats-row2">' +
            '<div class="ats-field" style="margin-bottom:6px"><label>Reschedule to</label>' +
              '<input class="input-field" type="datetime-local" data-ivr-start="' + iv.id + '"></div>' +
            '<div style="display:flex;align-items:flex-end;margin-bottom:12px">' +
              '<button type="button" class="ats-btn" data-ivr-go="' + iv.id + '">Reschedule</button></div>' +
          '</div>' +
          '<div class="ats-row2">' +
            '<div class="ats-field" style="margin-bottom:6px"><label>Cancel reason (required)</label>' +
              '<input class="input-field" data-ivc-reason="' + iv.id + '" placeholder="Why is this cancelled?"></div>' +
            '<div style="display:flex;align-items:flex-end;margin-bottom:12px">' +
              '<button type="button" class="ats-btn" data-ivc-go="' + iv.id + '">Cancel interview</button></div>' +
          '</div>' +
          '<label class="ats-check" style="margin:0"><input type="checkbox" data-iv-notify="' + iv.id + '"> Notify candidate by email</label>' +
          '<div data-iv-msg="' + iv.id + '" style="margin-top:6px"></div>' +
        '</div>'
      : '';
    return '<div class="ats-sec-box">' +
      '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">' +
        '<strong>' + esc(iv.title) + (iv.roundName && iv.roundName !== iv.title ? ' <span class="ats-sub">· ' + esc(iv.roundName) + '</span>' : '') + '</strong>' +
        '<div class="ats-btns">' + statusBadge(iv.status) +
          (iv.canSubmitScorecard ? '<button type="button" class="ats-btn" data-dr-sc="' + iv.id + '" style="padding:2px 8px;font-size:11.5px">' + (iv.myScorecard ? 'Edit scorecard' : 'Scorecard') + '</button>' : '') +
        '</div>' +
      '</div>' +
      '<div class="ats-meta">' + esc(fmtDate(iv.startAt)) + ' · ' + iv.durationMinutes + ' min' +
        (iv.panel && iv.panel.length ? ' · Panel: ' + esc(iv.panel.join(', ')) : '') +
      '</div>' +
      (iv.status === 'cancelled' && iv.cancelReason ? '<div class="ats-sub">Cancelled: ' + esc(iv.cancelReason) + '</div>' : '') +
      scList +
      actions +
    '</div>';
  }

  function scorecardSummaryHtml(sum) {
    if (!sum || !sum.submitted) return '<div class="ats-sub">No submitted scorecards yet.</div>';
    var rec = sum.recommendations || {};
    var comps = (sum.competencies || []).map(function (c) {
      return '<div style="display:flex;justify-content:space-between;gap:8px;font-size:13px;padding:3px 0">' +
        '<span>' + esc(c.name) + '</span>' +
        '<span><b>' + Number(c.average).toFixed(1) + '</b> / 5 <span class="ats-sub">(' + c.count + ' rating' + (c.count === 1 ? '' : 's') + ')</span></span>' +
      '</div>';
    }).join('');
    return '<div class="ats-sec-box">' +
      '<div class="ats-sub" style="margin-top:0">' + sum.submitted + ' submitted scorecard' + (sum.submitted === 1 ? '' : 's') + '</div>' +
      '<div class="ats-btns" style="margin:6px 0">' +
        ['strong_yes', 'yes', 'mixed', 'no'].map(function (k) {
          return badge(REC_LABEL[k] + ': ' + (rec[k] || 0), REC_CLS[k]);
        }).join('') +
      '</div>' +
      (comps || '<div class="ats-sub">No competency ratings yet.</div>') +
    '</div>';
  }

  function decisionHtml(dec, canEdit) {
    var current = dec
      ? '<div style="font-size:12.5px;margin-bottom:8px"><b>Current decision:</b> ' +
        badge(DEC_LABEL[dec.rating] || dec.rating, 'ats-c-acc') +
        (dec.decidedBy ? ' recorded by ' + esc(dec.decidedBy) : '') +
        (dec.decidedAt ? ' on ' + esc(fmtDate(dec.decidedAt)) : '') +
        (dec.note ? '<div class="ats-sub">' + esc(dec.note) + '</div>' : '') +
      '</div>'
      : '<div class="ats-sub" style="margin-bottom:8px">No hiring decision recorded yet.</div>';
    if (!canEdit) return '<div class="ats-sec-box"><div style="font-weight:700;margin-bottom:6px">Hiring decision</div>' + current + '</div>';
    var opts = ['strong_hire', 'hire', 'hold', 'no_hire'].map(function (k) {
      return '<option value="' + k + '"' + (dec && dec.rating === k ? ' selected' : '') + '>' + DEC_LABEL[k] + '</option>';
    }).join('');
    return '<div class="ats-sec-box"><div style="font-weight:700;margin-bottom:6px">Hiring decision</div>' + current +
      '<div class="ats-row2">' +
        '<div class="ats-field"><label>Decision</label><select class="input-field" data-dec="rating">' + opts + '</select></div>' +
        '<div class="ats-field"><label>Note</label><input class="input-field" data-dec="note" value="' + esc(dec ? dec.note : '') + '" placeholder="Reason or summary"></div>' +
      '</div>' +
      '<button type="button" class="btn-primary btn-sm" data-dec="save">Save decision</button>' +
      '<div data-dec="msg" style="margin-top:6px"></div>' +
    '</div>';
  }

  function offerPanelHtml(o) {
    var offer = o.offer;
    var band = o.band;
    var chain = o.approvalChain || [];
    var canManage = !!o.canManage;
    var canApprove = !!o.canApprove;
    var st = offer ? offer.status : '';
    var editable = canManage && (!offer || offer.status === 'draft');

    var bandTxt = band
      ? 'Approved band: ' + (band.min != null ? money(band.min, band.currency) : 'no minimum') + ' – ' +
        (band.max != null ? money(band.max, band.currency) : 'no maximum')
      : 'No salary band set for this job (set it in Hiring Setup).';

    var chainHtml = (offer && offer.approvals && offer.approvals.length)
      ? offer.approvals.map(function (s, i) {
          var cls = s.status === 'approved' ? 'ats-c-ok' : s.status === 'rejected' ? 'ats-c-bad' : 'ats-c-warn';
          return '<div style="font-size:13px;padding:2px 0">' + (i + 1) + '. ' + esc(s.email) + ' ' +
            badge(APPROVAL_LABEL[s.status] || s.status, cls) + '</div>';
        }).join('')
      : (chain.length
          ? '<div class="ats-sub">Approval chain: ' + esc(chain.join(' → ')) + '</div>'
          : '<div class="ats-sub">No approval chain configured. A submitted offer is approved automatically.</div>');

    var summary = offer
      ? '<div class="ats-meta" style="margin:6px 0">' +
          '<span>' + esc(offer.designation || 'No designation') + '</span>' +
          '<span>Annual CTC ' + esc(money(offer.annualCtc, offer.currency)) + '</span>' +
          (offer.startDate ? '<span>Start ' + esc(offer.startDate) + '</span>' : '') +
        '</div>'
      : '';

    var timeline = offer ? [
      offer.sentAt ? 'Sent ' + esc(fmtDate(offer.sentAt)) : '',
      offer.viewedAt ? 'Viewed ' + esc(fmtDate(offer.viewedAt)) : '',
      offer.signedAt ? 'Accepted by ' + esc(offer.signedName) + ' on ' + esc(fmtDate(offer.signedAt)) : '',
      offer.status === 'declined' ? 'Declined' + (offer.declinedReason ? ': ' + esc(offer.declinedReason) : '') : ''
    ].filter(Boolean).join(' · ') : '';

    var form = editable
      ? '<div class="ats-sec-box" style="margin-top:8px">' +
          '<div class="ats-row2">' +
            '<div class="ats-field"><label>Designation</label><input class="input-field" data-of="designation" value="' + esc(offer ? offer.designation : '') + '"></div>' +
            '<div class="ats-field"><label>Currency</label><input class="input-field" data-of="currency" value="' + esc(offer ? offer.currency : (band ? band.currency : '')) + '"></div>' +
          '</div>' +
          '<div class="ats-row2">' +
            '<div class="ats-field"><label>Base salary</label><input class="input-field" type="number" min="0" step="0.01" data-of="base" value="' + esc(offer ? offer.baseSalary : '') + '"></div>' +
            '<div class="ats-field"><label>Bonus</label><input class="input-field" type="number" min="0" step="0.01" data-of="bonus" value="' + esc(offer ? offer.bonus : '') + '"></div>' +
          '</div>' +
          '<div class="ats-row2">' +
            '<div class="ats-field"><label>Annual CTC</label><input class="input-field" type="number" min="0" step="0.01" data-of="ctc" value="' + esc(offer ? offer.annualCtc : '') + '"></div>' +
            '<div class="ats-field"><label>Start date</label><input class="input-field" type="date" data-of="start" value="' + esc(offer && offer.startDate ? offer.startDate : '') + '"></div>' +
          '</div>' +
          '<div class="ats-field"><label>Benefits summary</label><textarea class="input-field" rows="2" maxlength="3000" data-of="benefits">' + esc(offer ? offer.benefitsSummary : '') + '</textarea></div>' +
          '<div class="ats-field"><label>Band exception reason (only if CTC is outside the band; at least 10 characters)</label>' +
            '<input class="input-field" data-of="exception" placeholder="Why this CTC is justified"></div>' +
          '<button type="button" class="ats-btn" data-of="save">Save offer draft</button>' +
        '</div>'
      : '';

    var isCurrent = !!(offer && offer.status === 'pending_approval' && o.currentApprover && o.userEmail &&
      String(o.currentApprover).toLowerCase() === String(o.userEmail).toLowerCase());
    var acts = [];
    if (offer && canManage && offer.status === 'draft') acts.push('<button type="button" class="btn-primary btn-sm" data-of="submit">Submit for approval</button>');
    if (isCurrent && canApprove) acts.push('<button type="button" class="btn-primary btn-sm" data-of="approve">Approve</button>');
    if (offer && canManage && offer.status === 'approved') acts.push('<button type="button" class="btn-primary btn-sm" data-of="send">Send to candidate</button>');
    if (offer && canManage && offer.status === 'sent') acts.push('<button type="button" class="ats-btn" data-of="resend">Resend link</button>');
    if (offer) acts.push('<button type="button" class="ats-btn" data-of="preview">Preview letter</button>');
    var rejectHtml = (isCurrent && canApprove)
      ? '<div class="ats-field" style="margin-top:10px"><label>Rejection note (required)</label>' +
          '<textarea class="input-field" rows="2" data-of="rnote"></textarea>' +
          '<button type="button" class="ats-btn" data-of="reject" style="margin-top:6px">Reject and return to draft</button></div>'
      : '';
    var waiting = (offer && offer.status === 'pending_approval' && o.currentApprover)
      ? '<div class="ats-sub" style="margin-top:6px">Waiting for ' + esc(o.currentApprover) + ' to approve.</div>'
      : '';

    if (!offer && !canManage) {
      return '<div class="ats-sec-box"><div style="font-weight:700;margin-bottom:6px">Offer</div>' +
        '<div class="ats-sub">No offer has been prepared yet.</div></div>';
    }

    return '<div class="ats-sec-box">' +
      '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">' +
        '<div style="font-weight:700">Offer</div>' +
        '<div class="ats-btns">' +
          (offer ? badge(OFFER_LABEL[st] || st, OFFER_CLS[st] || 'ats-c-mut') : badge('Not started', 'ats-c-mut')) +
          (offer && offer.bandExceeded ? badge('Outside approved band', 'ats-c-warn') : '') +
        '</div>' +
      '</div>' +
      '<div class="ats-sub">' + esc(bandTxt) + '</div>' +
      summary +
      (timeline ? '<div class="ats-sub" style="margin-bottom:6px">' + timeline + '</div>' : '') +
      (offer && offer.bandNote ? '<div class="ats-sub" style="margin-bottom:6px">' + esc(offer.bandNote) + '</div>' : '') +
      chainHtml + waiting +
      form +
      (acts.length ? '<div class="ats-btns" style="margin-top:10px">' + acts.join('') + '</div>' : '') +
      rejectHtml +
      '<div data-of="msg" style="margin-top:6px"></div>' +
      '<div data-of="preview-out"></div>' +
    '</div>';
  }

  function renderDrawerAts(container, app, opts, flash) {
    if (!container || !app || !app.id) return;
    injectStyle();
    opts = opts || {};
    var base = '/api/recruit/applications/' + app.id;
    Promise.all([
      api(base + '/ats' + (opts.blind ? '?blind=1' : '')),
      api(base + '/offer').catch(function () { return null; })
    ]).then(function (res) {
      paintDrawer(container, app, opts, res[0], res[1], flash || null);
    }).catch(function (e) {
      container.innerHTML = '<div class="cr-sec">' + errHtml(e.message) + '</div>';
    });
  }

  function paintDrawer(container, app, opts, data, offerData, flash) {
    var base = '/api/recruit/applications/' + app.id;
    var ivs = data.interviews || [];
    var rounds = data.rounds || [];
    var canEdit = !!data.canEdit;
    var onChange = opts.onChange || function () {};
    var reload = function (msg) {
      renderDrawerAts(container, app, opts, msg);
      onChange();
    };

    var flashHtml = flash
      ? (flash.kind === 'err' ? '<div class="ats-err">' : '<div class="ats-ok">') + esc(flash.text) + '</div>'
      : '';

    var ivHtml = ivs.map(interviewCardHtml).join('') ||
      '<div class="ats-sub" style="margin-bottom:8px">No ATS interviews scheduled yet.</div>';

    var roundOpts = rounds.map(function (r) {
      return '<option value="' + r.id + '">' + esc(r.name) + ' (' + r.durationMinutes + ' min)</option>';
    }).join('');
    var schedForm = canEdit
      ? '<div data-dr="sched-form" style="display:none;margin-bottom:12px" class="ats-sec-box">' +
          '<div data-dr="smsg"></div>' +
          (rounds.length
            ? '<div class="ats-field"><label>Interview round</label><select class="input-field" data-dr="round">' +
                '<option value="">Custom interview</option>' + roundOpts + '</select></div>'
            : '') +
          '<div class="ats-row2">' +
            '<div class="ats-field"><label>Title / Round</label><input class="input-field" data-dr="title" value="Technical Interview"></div>' +
            '<div class="ats-field"><label>Date &amp; Time</label><input class="input-field" type="datetime-local" data-dr="start"></div>' +
          '</div>' +
          '<div class="ats-row2">' +
            '<div class="ats-field"><label>Duration (min)</label><input class="input-field" type="number" min="15" max="240" value="45" data-dr="dur"></div>' +
            '<div class="ats-field"><label>Panel emails</label><input class="input-field" placeholder="interviewer@company.com" data-dr="panel"></div>' +
          '</div>' +
          '<div class="ats-field"><label>Competencies (comma-separated)</label>' +
            '<input class="input-field" placeholder="Technical Skills, Communication" data-dr="comp"></div>' +
          '<label class="ats-check"><input type="checkbox" data-dr="notify"> Notify candidate by email</label>' +
          '<button type="button" class="btn-primary btn-sm" data-dr="save-sched">Schedule interview</button>' +
        '</div>'
      : '';

    var decHtml = decisionHtml(data.decision, canEdit);
    var offerHtml = offerData ? offerPanelHtml(Object.assign({ userEmail: '' }, offerData)) : '';

    container.innerHTML =
      '<div class="cr-sec">' +
        flashHtml +
        '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">' +
          '<h3 style="margin:0">Interviews &amp; Decision</h3>' +
          (canEdit ? '<button type="button" class="ats-btn" data-dr="toggle-sched" style="padding:3px 9px;font-size:12px">+ Schedule interview</button>' : '') +
        '</div>' +
        schedForm +
        ivHtml +
        '<div style="margin-top:12px"><div style="font-weight:700;margin-bottom:6px">Scorecard consensus</div>' +
          scorecardSummaryHtml(data.scorecardSummary) + '</div>' +
        decHtml +
        offerHtml +
      '</div>';

    var q = function (sel) { return container.querySelector(sel); };
    var qa = function (sel) { return container.querySelectorAll(sel); };

    /* schedule */
    var tg = q('[data-dr="toggle-sched"]');
    var fm = q('[data-dr="sched-form"]');
    if (tg && fm) tg.addEventListener('click', function () { fm.style.display = fm.style.display === 'none' ? '' : 'none'; });

    var rsel = q('[data-dr="round"]');
    if (rsel) rsel.addEventListener('change', function () {
      var r = rounds.filter(function (x) { return String(x.id) === rsel.value; })[0];
      if (!r) return;
      q('[data-dr="title"]').value = r.name;
      q('[data-dr="dur"]').value = r.durationMinutes;
      q('[data-dr="comp"]').value = (r.competencies || []).join(', ');
      q('[data-dr="panel"]').value = (r.defaultPanel || []).join(', ');
    });

    var sv = q('[data-dr="save-sched"]');
    if (sv) sv.addEventListener('click', function () {
      var smsg = q('[data-dr="smsg"]');
      sv.disabled = true; sv.textContent = 'Scheduling…';
      api(base + '/interviews', {
        method: 'POST',
        body: {
          roundId: rsel && rsel.value ? Number(rsel.value) : null,
          title: q('[data-dr="title"]').value,
          startAt: q('[data-dr="start"]').value || null,
          durationMinutes: Number(q('[data-dr="dur"]').value) || 45,
          competencies: splitList(q('[data-dr="comp"]').value),
          panel: q('[data-dr="panel"]').value,
          notifyCandidate: !!q('[data-dr="notify"]').checked
        }
      }).then(function (iv) {
        reload(notifyFlash('Interview scheduled.', iv.notified));
      }).catch(function (e) {
        sv.disabled = false; sv.textContent = 'Schedule interview';
        smsg.innerHTML = errHtml(e.message);
      });
    });

    /* reschedule / cancel per interview */
    qa('[data-ivr-go]').forEach(function (b) {
      b.addEventListener('click', function () {
        var id = b.getAttribute('data-ivr-go');
        var msg = q('[data-iv-msg="' + id + '"]');
        var val = q('[data-ivr-start="' + id + '"]').value;
        if (!val) { msg.innerHTML = errHtml('Pick the new date and time first.'); return; }
        var notify = !!q('[data-iv-notify="' + id + '"]').checked;
        b.disabled = true;
        api('/api/recruit/ats/interviews/' + id, {
          method: 'PATCH',
          body: { startAt: val, notifyCandidate: notify }
        }).then(function (iv) {
          reload(notifyFlash('Interview rescheduled.', iv.notified));
        }).catch(function (e) {
          b.disabled = false;
          msg.innerHTML = errHtml(e.message);
        });
      });
    });
    qa('[data-ivc-go]').forEach(function (b) {
      b.addEventListener('click', function () {
        var id = b.getAttribute('data-ivc-go');
        var msg = q('[data-iv-msg="' + id + '"]');
        var reason = String(q('[data-ivc-reason="' + id + '"]').value || '').trim();
        if (!reason) { msg.innerHTML = errHtml('Enter a cancellation reason first.'); return; }
        var notify = !!q('[data-iv-notify="' + id + '"]').checked;
        b.disabled = true;
        api('/api/recruit/ats/interviews/' + id, {
          method: 'PATCH',
          body: { status: 'cancelled', cancelReason: reason, notifyCandidate: notify }
        }).then(function (iv) {
          reload(notifyFlash('Interview cancelled.', iv.notified));
        }).catch(function (e) {
          b.disabled = false;
          msg.innerHTML = errHtml(e.message);
        });
      });
    });

    /* scorecards */
    qa('[data-dr-sc]').forEach(function (b) {
      b.addEventListener('click', function () {
        var id = Number(b.getAttribute('data-dr-sc'));
        var iv = ivs.filter(function (x) { return x.id === id; })[0];
        if (iv) openScorecardModal(iv, function () { reload({ kind: 'ok', text: 'Scorecard saved.' }); });
      });
    });

    /* decision */
    var ds = q('[data-dec="save"]');
    if (ds) ds.addEventListener('click', function () {
      ds.disabled = true;
      api(base + '/decision', {
        method: 'POST',
        body: { rating: q('[data-dec="rating"]').value, note: q('[data-dec="note"]').value }
      }).then(function () {
        reload({ kind: 'ok', text: 'Hiring decision recorded.' });
      }).catch(function (e) {
        ds.disabled = false;
        q('[data-dec="msg"]').innerHTML = errHtml(e.message);
      });
    });

    /* offer */
    if (!offerData) return;
    var om = function (html) { var m = q('[data-of="msg"]'); if (m) m.innerHTML = html; };
    var of = function (name) { return q('[data-of="' + name + '"]'); };

    var saveBtn = of('save');
    if (saveBtn) saveBtn.addEventListener('click', function () {
      saveBtn.disabled = true;
      api(base + '/offer', {
        method: 'POST',
        body: {
          designation: of('designation').value,
          currency: of('currency').value,
          baseSalary: of('base').value,
          bonus: of('bonus').value,
          annualCtc: of('ctc').value,
          startDate: of('start').value || null,
          benefitsSummary: of('benefits').value,
          bandExceptionReason: of('exception').value
        }
      }).then(function (r) {
        reload({
          kind: 'ok',
          text: r.bandExceeded
            ? 'Offer draft saved. The CTC is outside the approved band, so approval will be required.'
            : 'Offer draft saved.'
        });
      }).catch(function (e) {
        saveBtn.disabled = false;
        om(errHtml(e.message));
      });
    });

    var simpleAction = function (name, url, okText) {
      var b = of(name);
      if (!b) return;
      b.addEventListener('click', function () {
        b.disabled = true;
        api(base + url, { method: 'POST', body: {} }).then(function (r) {
          reload({ kind: 'ok', text: okText(r) });
        }).catch(function (e) {
          b.disabled = false;
          om(errHtml(e.message));
        });
      });
    };
    simpleAction('submit', '/offer/submit', function (r) { return r.message || 'Submitted for approval.'; });
    simpleAction('approve', '/offer/approve', function (r) {
      return r.complete ? 'Offer approved. It can now be sent to the candidate.' : 'Your approval is recorded. The next approver has been notified.';
    });

    var rejectBtn = of('reject');
    if (rejectBtn) rejectBtn.addEventListener('click', function () {
      var note = String(of('rnote').value || '').trim();
      if (!note) { om(errHtml('Enter a rejection note first.')); return; }
      rejectBtn.disabled = true;
      api(base + '/offer/reject', { method: 'POST', body: { note: note } }).then(function () {
        reload({ kind: 'ok', text: 'Offer rejected and returned to draft.' });
      }).catch(function (e) {
        rejectBtn.disabled = false;
        om(errHtml(e.message));
      });
    });

    var sendOffer = function (name, resend) {
      var b = of(name);
      if (!b) return;
      b.addEventListener('click', function () {
        b.disabled = true;
        api(base + '/offer/send', { method: 'POST', body: { resend: resend } }).then(function (r) {
          if (r.emailed) {
            reload({ kind: 'ok', text: 'Offer emailed to the candidate.' });
          } else {
            reload({
              kind: 'err',
              text: 'The offer link is ready, but the email failed' + (r.emailError ? ' (' + r.emailError + ')' : '') +
                '. Use Resend link to try again.'
            });
          }
        }).catch(function (e) {
          b.disabled = false;
          om(errHtml(e.message));
        });
      });
    };
    sendOffer('send', false);
    sendOffer('resend', true);

    var pv = of('preview');
    if (pv) pv.addEventListener('click', function () {
      api(base + '/offer/preview').then(function (r) {
        var out = of('preview-out');
        if (out) out.innerHTML = '<iframe class="ats-iframe" title="Offer letter preview" sandbox="" srcdoc="' + esc(r.html) + '"></iframe>';
      }).catch(function (e) {
        om(errHtml(e.message));
      });
    });
  }

  window.HRMSAts = {
    setup: openSetup,
    drawer: renderDrawerAts
  };

  function boot() {
    SC = window.HRMSSidecar;
    if (!SC) return false;
    SC.register({ base: BASE, title: 'My Interviews', mount: mountMyInterviews, update: mountMyInterviews, unmount: unmountMyInterviews });
    return true;
  }
  if (!boot()) {
    var tries = 0;
    var t = setInterval(function () { if (boot() || ++tries > 50) clearInterval(t); }, 100);
  }
})();
