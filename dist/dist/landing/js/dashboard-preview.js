/* ============================================================================
   DASHBOARD PREVIEW
   Draws each role's HRMS screen in the hero preview and handles swipe,
   arrows, dots and the 5-second auto-advance.
   ============================================================================ */

/* Dashboard preview: the screen each role works in, drawn in the HRMS's own
   style. Swipe (or drag) the preview sideways, or use the arrows and dots
   under it. It also moves on by itself every few seconds until someone
   touches it. All names and numbers are sample data. */
(function () {
  var app = document.getElementById('app');
  if (!app) return;
  var pv = app.parentNode,
    sd = document.getElementById('pv-sd'),
    mn = document.getElementById('pv-mn'),
    title = document.getElementById('pv-title'),
    nav = document.getElementById('pvnav'),
    f1 = pv.querySelector('.fl.f1'),
    f2 = pv.querySelector('.fl.f2');
  if (!sd || !mn || !nav) return;
  var reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var C = {
    blue: '#3b82f6',
    green: '#10b981',
    orange: '#f59e0b',
    red: '#ef4444',
    purple: '#7c6cf2',
    teal: '#06b6d4',
  };
  function kt(l, v, s, c) {
    return (
      '<div class="kt" style="--c:' +
      c +
      '"><small>' +
      l +
      '</small><b>' +
      v +
      '</b>' +
      (s ? '<em>' + s + '</em>' : '') +
      '</div>'
    );
  }
  function ini(n, c) {
    return (
      '<i class="ini" style="--c:' +
      c +
      '">' +
      n
        .split(' ')
        .map(function (p) {
          return p[0];
        })
        .join('')
        .slice(0, 2) +
      '</i>'
    );
  }

  function vHR() {
    return (
      '<div class="k4">' +
      kt('Total employees', '148', '↑ 7 this month', C.blue) +
      kt('Monthly payroll', '₹48.2L', 'Live calculation', C.purple) +
      kt('Open positions', '9', 'Active job posts', C.teal) +
      kt('Attendance', '92%', 'On track', C.orange) +
      '</div>' +
      '<div class="r2"><div class="pc"><h6>Headcount &amp; hiring growth</h6>' +
      '<svg class="lc" viewBox="0 0 220 74" preserveAspectRatio="none"><g stroke="#eef1f6" stroke-width="1"><path d="M14 10H216M14 30H216M14 50H216M14 70H216"/></g>' +
      '<g fill="#10b981"><rect x="30" y="58" width="9" height="12" rx="2"/><rect x="68" y="52" width="9" height="18" rx="2"/><rect x="106" y="60" width="9" height="10" rx="2"/><rect x="144" y="46" width="9" height="24" rx="2"/><rect x="182" y="40" width="9" height="30" rx="2"/></g>' +
      '<path d="M16 54 C40 50,52 46,72 42 S112 36,128 30 S168 20,214 12" fill="none" stroke="#7c6cf2" stroke-width="2.2" stroke-linecap="round"/>' +
      '<g fill="#fff" stroke="#7c6cf2" stroke-width="2"><circle cx="16" cy="54" r="2.6"/><circle cx="72" cy="42" r="2.6"/><circle cx="128" cy="30" r="2.6"/><circle cx="172" cy="20" r="2.6"/><circle cx="214" cy="12" r="2.6"/></g></svg>' +
      '<div class="ax"><span>Jun</span><span>Jul</span><span>Aug</span><span>Sep</span><span>Oct</span><span>Nov</span></div></div>' +
      '<div class="pc"><h6>Department headcount</h6><div class="dn"><svg viewBox="0 0 42 42"><circle cx="21" cy="21" r="15.9155" fill="none" stroke="#7c6cf2" stroke-width="6.5" stroke-dasharray="44 56"/>' +
      '<circle cx="21" cy="21" r="15.9155" fill="none" stroke="#06b6d4" stroke-width="6.5" stroke-dasharray="32 68" stroke-dashoffset="-44"/>' +
      '<circle cx="21" cy="21" r="15.9155" fill="none" stroke="#10b981" stroke-width="6.5" stroke-dasharray="24 76" stroke-dashoffset="-76"/></svg>' +
      '<ul><li><i style="background:#7c6cf2"></i>Engineering<b>65</b></li><li><i style="background:#06b6d4"></i>Recruiting<b>47</b></li><li><i style="background:#10b981"></i>Operations<b>36</b></li></ul></div></div></div>' +
      '<div class="pc"><h6>Pending actions requiring review</h6><div class="pa">' +
      '<div><i style="background:#3b82f6"></i><b>6</b>leave requests<span class="bt">Review →</span></div>' +
      '<div><i style="background:#7c6cf2"></i><b>3</b>WFH requests<span class="bt">Review →</span></div>' +
      '<div><i style="background:#f59e0b"></i><b>2</b>attendance corrections<span class="bt">Review →</span></div></div></div>'
    );
  }
  function vEmp() {
    var d = new Date();
    return (
      '<div class="r2 eq"><div class="pc ck"><div class="clock" id="pv-clock">' +
      clock() +
      '</div>' +
      '<div class="dt">' +
      d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }) +
      '</div>' +
      '<span class="bdg g">● Checked in · 9:02 AM</span><span class="cbtn">■ Check Out</span>' +
      '<div class="m3"><div style="--c:#3b82f6"><b>6h 40m</b><small>Working</small></div><div style="--c:#f59e0b"><b>0h 0m</b><small>Overtime</small></div><div style="--c:#7c6cf2"><b>0h 35m</b><small>Break</small></div></div></div>' +
      '<div class="pc"><h6>Work from home</h6><div class="m3"><div style="--c:#f59e0b"><b>1</b><small>Pending</small></div><div style="--c:#10b981"><b>2</b><small>Approved</small></div><div style="--c:#ef4444"><b>0</b><small>Rejected</small></div></div>' +
      '<div style="margin-top:6px"><span class="bt pri">Request WFH</span></div>' +
      '<h6 class="mt">Today\'s activity log</h6><ul class="log"><li><i></i>Checked in · Office<em>9:02 AM</em></li><li><i style="--c:#f59e0b"></i>Break started<em>1:05 PM</em></li><li><i style="--c:#3b82f6"></i>Break ended<em>1:40 PM</em></li></ul></div></div>' +
      '<div class="pc"><h6>My leave balance</h6><div class="m3"><div style="--c:#10b981"><b>8</b><small>Casual</small></div><div style="--c:#3b82f6"><b>4</b><small>Sick</small></div><div style="--c:#7c6cf2"><b>12</b><small>Earned</small></div></div></div>'
    );
  }
  function vLead() {
    var rows = [
      ['Aarav Sharma', '#7c6cf2', 'Weekly status report', 'Pending', 'o'],
      ['Diya Patel', '#06b6d4', 'API test results', 'Pending', 'o'],
      ['Rohan Mehta', '#10b981', 'Client deck v2', 'Approved', 'g'],
      ['Sneha Reddy', '#f59e0b', 'Sprint demo notes', 'Changes', 'r'],
    ];
    return (
      '<div class="k4 ico">' +
      kt('Pending', '7', '', C.orange) +
      kt('Approved', '31', '', C.green) +
      kt('Changes', '3', '', C.red) +
      kt('This week', '12', '', C.blue) +
      '</div>' +
      '<div class="pc"><div class="th"><h6>Submission queue</h6><span class="srch">Search…</span></div><table><thead><tr><th>Employee</th><th>Submission</th><th>Status</th><th></th></tr></thead><tbody>' +
      rows
        .map(function (r) {
          return (
            '<tr><td class="nm">' +
            ini(r[0], r[1]) +
            r[0] +
            '</td><td>' +
            r[2] +
            '</td><td><span class="bdg ' +
            r[4] +
            '">' +
            r[3] +
            '</span></td><td><span class="bt">Review</span></td></tr>'
          );
        })
        .join('') +
      '</tbody></table></div>' +
      '<div class="pc strip2"><b>3 leave requests</b>are waiting for your approval<span class="bt ok">Approve</span><span class="bt">View</span></div>'
    );
  }
  function vRec() {
    function col(n, cnt, cls, cards) {
      return (
        '<div class="col"><span>' +
        n +
        '<i class="bdg ' +
        cls +
        '">' +
        cnt +
        '</i></span>' +
        cards
          .map(function (c) {
            return (
              '<div class="cd"><b>' + c[0] + '</b><small>' + c[1] + '</small><em>' + c[2] + '%</em></div>'
            );
          })
          .join('') +
        '</div>'
      );
    }
    return (
      '<div class="k4">' +
      kt('Open roles', '9', '4 active jobs', C.blue) +
      kt('Applications', '214', 'This month', C.green) +
      kt('Time to hire', '18d', '12 selected', C.orange) +
      kt('Offer accepted', '72%', '13 of 18', C.purple) +
      '</div>' +
      '<div class="brow"><span class="bt">☰ Filters</span><span class="bt">KPI Dashboard</span><span class="bt pri r">+ Post Job</span></div>' +
      '<div class="kb">' +
      col('Applied', 38, 'b', [
        ['Vikram N.', 'DevOps', 82],
        ['Meera I.', 'QA Analyst', 77],
        ['Arjun D.', 'Java Dev', 74],
      ]) +
      col('Screening', 21, 'o', [
        ['Ananya S.', 'Data Science', 88],
        ['Ravi K.', 'Frontend', 94],
        ['Tara B.', 'UI Design', 81],
      ]) +
      col('Interview', 9, '', [
        ['Kavya M.', 'Backend', 90],
        ['Imran K.', 'Cloud', 86],
      ]) +
      col('Offer', 5, 'g', [
        ['Priya M.', 'Product', 91],
        ['Nikhil J.', 'SRE', 87],
      ]) +
      '</div>'
    );
  }
  function vPay() {
    var rows = [
      ['Nov 2026', '138', '₹52.6L', '₹48.2L', 'Draft', 'o'],
      ['Oct 2026', '136', '₹51.9L', '₹47.6L', 'Paid', 'g'],
      ['Sep 2026', '134', '₹50.8L', '₹46.7L', 'Paid', 'g'],
    ];
    return (
      '<div class="ph"><div><b>Payroll &amp; Compensation</b><small>Monthly pay runs, pay components and employee payslips</small></div><span class="bt">↻ Refresh</span><span class="bt pri">+ Generate Pay Run</span></div>' +
      '<div class="k4 plain">' +
      kt('Pay runs', '11', 'Generated', '#6b7280') +
      kt('Gross payroll', '₹52.6L', 'This month', '#6b7280') +
      kt('Net disbursed', '<span style="color:#10b981">₹48.2L</span>', 'Net payout', '#6b7280') +
      kt('Employees', '138', 'On roll', '#6b7280') +
      '</div>' +
      '<div class="tabs"><span class="on">Pay Runs<i>11</i></span><span>Payslips<i>138</i></span><span>Compensation<i>138</i></span><span>Components<i>13</i></span></div>' +
      '<div class="pc"><table><thead><tr><th>Period</th><th>Employees</th><th>Gross</th><th>Net pay</th><th>Status</th></tr></thead><tbody>' +
      rows
        .map(function (r) {
          return (
            '<tr><td style="color:#111827;font-weight:700">' +
            r[0] +
            '</td><td>' +
            r[1] +
            '</td><td>' +
            r[2] +
            '</td><td>' +
            r[3] +
            '</td><td><span class="bdg ' +
            r[5] +
            '">' +
            r[4] +
            '</span></td></tr>'
          );
        })
        .join('') +
      '</tbody></table><div class="pgr">Showing 1–3 of 11<span class="bt">‹ Prev</span>Page 1 of 4<span class="bt">Next ›</span></div></div>'
    );
  }
  var R = [
    {
      role: 'HR',
      page: 'Dashboard',
      av: 'HR',
      view: vHR,
      menu: [
        ['Overview', ['Dashboard']],
        ['HR management', ['HRIS', 'Perform', 'Benefits', 'Surveys']],
        ['Employees', ['Attendance', 'Leave Management']],
        ['Onboarding', ['Candidates', 'Documents']],
      ],
      f1: ['92%', 'attendance today'],
      f2: 'Leave approved',
    },
    {
      role: 'Employee',
      page: 'Check In / Out',
      av: 'AS',
      view: vEmp,
      menu: [
        [
          'Employees',
          [
            'Check In / Out',
            'Attendance',
            'Task Tracker',
            'Employee Chat',
            'Work Submissions',
            'Leave Management',
          ],
        ],
        ['My pay', ['Payslips']],
      ],
      f1: ['6h 40m', 'worked today'],
      f2: 'Checked in 9:02',
    },
    {
      role: 'Team Lead',
      page: 'Work Submissions',
      av: 'TL',
      view: vLead,
      menu: [
        ['Overview', ['Dashboard']],
        [
          'Employees',
          [
            'Work Submissions',
            'Attendance',
            'Check In / Out',
            'Task Tracker',
            'Employee Chat',
            'Leave Management',
          ],
        ],
      ],
      f1: ['7', 'submissions to review'],
      f2: 'Submission approved',
    },
    {
      role: 'Recruiter',
      page: 'Recruit',
      av: 'RC',
      view: vRec,
      menu: [
        [
          'Recruit',
          ['Recruit', 'Job Board', 'Bench Sales', 'Bench Submissions', 'Resume Scoring', 'F2F Interview'],
        ],
        ['Onboarding', ['Candidates', 'Work Authorization']],
      ],
      f1: ['214', 'applications this month'],
      f2: 'Resume scored 94%',
    },
    {
      role: 'Payroll Admin',
      page: 'Payroll & Compensation',
      av: 'PA',
      view: vPay,
      menu: [
        ['Payroll', ['Payroll Run', 'Employer of Record', 'Contractor Mgmt', 'PEO']],
        ['HR management', ['Compensation']],
        ['Onboarding', ['Payroll Information']],
      ],
      f1: ['138', 'payslips this month'],
      f2: 'Pay run approved',
    },
  ];
  var cur = 0,
    busy = false,
    auto = null,
    touched = false;
  function clock() {
    var d = new Date(),
      p = function (n) {
        return (n < 10 ? '0' : '') + n;
      };
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }
  setInterval(function () {
    var t = clock();
    Array.prototype.forEach.call(document.querySelectorAll('.pvx .clock,.mr-clock'), function (c) {
      c.textContent = t;
    });
  }, 1000);
  function paintInto(sd, mn, r) {
    Array.prototype.slice.call(sd.querySelectorAll('.it,.sl')).forEach(function (n) {
      n.parentNode.removeChild(n);
    });
    sd.insertAdjacentHTML(
      'beforeend',
      r.menu
        .map(function (g) {
          return (
            '<div class="sl">' +
            g[0] +
            '</div>' +
            g[1]
              .map(function (m) {
                return (
                  '<div class="it' +
                  (m === r.page || (r.page === 'Payroll & Compensation' && m === 'Payroll Run')
                    ? ' on'
                    : '') +
                  '">' +
                  m +
                  '</div>'
                );
              })
              .join('')
          );
        })
        .join(''),
    );
    mn.innerHTML =
      '<div class="tb"><b>' +
      r.page.replace('&', '&amp;') +
      '</b><span class="srch">Search anything…</span><i class="av">' +
      r.av +
      '</i></div><div class="vw">' +
      r.view() +
      '</div>';
  }
  window.__hrmsPv = { roles: R, paintInto: paintInto }; /* the quick demo draws the same screens */
  function paint(r) {
    paintInto(sd, mn, r);
    if (f1) f1.innerHTML = '<b>' + r.f1[0] + '</b>' + r.f1[1];
    if (f2) f2.innerHTML = '<i>✓</i>' + r.f2;
  }
  function label() {
    var r = R[cur];
    if (title) title.textContent = (r.role + ' · ' + r.page).toUpperCase();
    nav.querySelector('.who').textContent = r.role;
    Array.prototype.forEach.call(nav.querySelectorAll('.dots button'), function (b, i) {
      b.classList.toggle('on', i === cur);
      b.setAttribute('aria-current', i === cur ? 'true' : 'false');
    });
  }
  function show(i, dir) {
    i = (i + R.length) % R.length;
    if (i === cur || busy) return;
    cur = i;
    label();
    app.classList.add('sw');
    if (reduce) {
      paint(R[cur]);
      return;
    }
    busy = true;
    mn.style.setProperty('--dx', (dir > 0 ? -24 : 24) + 'px');
    mn.classList.add('pv-hide');
    sd.classList.add('pv-hide');
    setTimeout(function () {
      paint(R[cur]);
      mn.classList.add('pv-jump');
      mn.style.setProperty('--dx', (dir > 0 ? 24 : -24) + 'px');
      void mn.offsetWidth;
      mn.classList.remove('pv-jump');
      mn.classList.remove('pv-hide');
      sd.classList.remove('pv-hide');
      setTimeout(function () {
        busy = false;
      }, 260);
    }, 210);
  }
  function stopAuto() {
    touched = true;
    if (auto) {
      clearInterval(auto);
      auto = null;
    }
  }
  function startAuto() {
    if (reduce || touched || auto) return;
    auto = setInterval(function () {
      if (!document.hidden) show(cur + 1, 1);
    }, 5000);
  } /* next role every 5 seconds */

  nav.innerHTML =
    '<button type="button" class="ar" data-go="-1" aria-label="Previous role">‹</button>' +
    '<span class="who" aria-live="polite"></span>' +
    '<span class="dots">' +
    R.map(function (r, i) {
      return '<button type="button" data-i="' + i + '" aria-label="' + r.role + ' screen"></button>';
    }).join('') +
    '</span>' +
    '<button type="button" class="ar" data-go="1" aria-label="Next role">›</button>';
  nav.addEventListener('click', function (e) {
    var b = e.target.closest('button');
    if (!b) return;
    stopAuto();
    if (b.hasAttribute('data-go'))
      show(cur + Number(b.getAttribute('data-go')), Number(b.getAttribute('data-go')));
    else {
      var i = Number(b.getAttribute('data-i'));
      show(i, i > cur ? 1 : -1);
    }
  });
  // swipe with a finger, or drag with the mouse
  var x0 = null,
    y0 = 0;
  app.addEventListener('pointerdown', function (e) {
    x0 = e.clientX;
    y0 = e.clientY;
  });
  window.addEventListener('pointerup', function (e) {
    if (x0 === null) return;
    var dx = e.clientX - x0,
      dy = e.clientY - y0;
    x0 = null;
    if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) * 1.3) {
      stopAuto();
      show(cur + (dx < 0 ? 1 : -1), dx < 0 ? 1 : -1);
    }
  });
  window.addEventListener('pointercancel', function () {
    x0 = null;
  });
  pv.addEventListener('mouseenter', function () {
    if (auto) {
      clearInterval(auto);
      auto = null;
    }
  });
  pv.addEventListener('mouseleave', startAuto);
  paint(R[0]);
  label();
  setTimeout(startAuto, 4500); // let the page-load animation finish first
})();
