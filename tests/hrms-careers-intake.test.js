/* Exercises the pure intake helpers of hrms-careers.js (channel presets, duplicate
   key and warning, resume autofill plan, parse error text) in a stubbed browser:
     node tests/hrms-careers-intake.test.js
   The modal itself needs a real DOM and is not covered here. */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const noop = () => {};
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const win = {
  HRMSSidecar: { esc, api: () => Promise.resolve(null), register: noop, go: noop, has: () => false, current: () => null },
  addEventListener: noop,
};
const ctx = {
  window: win,
  document: { readyState: 'complete', getElementById: () => null, createElement: () => ({}), head: { appendChild: noop }, body: {}, documentElement: {} },
  location: { pathname: '/recruit/applications', origin: 'https://hr.example.com' },
  localStorage: { getItem: () => null, setItem: noop },
  MutationObserver: class { observe() {} },
  setTimeout, clearTimeout, setInterval: () => 0, clearInterval: noop,
  console, Promise, Object, Array, String, Number, JSON, Math, Date, Error, RegExp,
  encodeURIComponent, decodeURIComponent, parseInt, parseFloat, isFinite,
};
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'dist', 'dist', 'assets', 'hrms-careers.js'), 'utf8'), ctx, { filename: 'hrms-careers.js' });

let pass = 0, fail = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` (got ${JSON.stringify(got)}, want ${JSON.stringify(want)})`}`);
};
const H = win.__hrmsCareersIntake;
check('helpers exposed for the smoke test', typeof H, 'object');

// --- channel presets ---------------------------------------------------------
check('six presets', H.PRESETS.length, 6);
check('LinkedIn DM fills its label', H.presetFill('linkedin'), 'LinkedIn DM');
check('Naukri / Indeed fills its label', H.presetFill('naukri'), 'Naukri / Indeed');
check('Walk-in / Campus fills its label', H.presetFill('walkin'), 'Walk-in / Campus');
check('Agency fills its label', H.presetFill('agency'), 'Agency');
check('Resume Bank fills its label', H.presetFill('bank'), 'Resume Bank');
check('Other leaves the detail free text', H.presetFill('other'), '');
check('unknown preset fills nothing', H.presetFill('nope'), '');

// --- duplicate key -------------------------------------------------------------
check('no job: nothing to check', H.duplicateKey(0, 'a@b.com', ''), '');
check('no email and no phone: nothing to check', H.duplicateKey(5, '  ', ''), '');
check('email is case and space insensitive', H.duplicateKey(5, ' A@B.com ', ''), '5|a@b.com|');
check('phone compares digits only', H.duplicateKey(5, 'a@b.com', '+91 98765-43210'), '5|a@b.com|919876543210');
check('phone alone is enough', H.duplicateKey(5, '', '98765'), '5||98765');

// --- duplicate warning ---------------------------------------------------------
check('no matches: no warning', H.dupWarningHtml([]), '');
const warn = H.dupWarningHtml([{ id: 3, reference: 'APP-000003', status: 'screening', source: 'careers', fullName: '' }]);
check('warning names the reference', warn.indexOf('APP-000003') !== -1, true);
check('warning shows the stage label', warn.indexOf('Screening') !== -1, true);
check('warning shows the source label', warn.indexOf('Careers page') !== -1, true);
check('warning has the alert class', warn.indexOf('class="cr-warn"') !== -1, true);
const hostile = H.dupWarningHtml([{ id: 4, reference: 'APP-000004', status: 'new', source: 'manual', fullName: '<img src=x onerror=alert(1)>' }]);
check('candidate name is escaped', hostile.indexOf('<img') === -1 && hostile.indexOf('&lt;img') !== -1, true);

// --- resume autofill -----------------------------------------------------------
const parsed = { fullName: 'Parsed Name', email: 'p@x.com', phone: '+91 9', location: 'Pune', linkedinUrl: 'https://linkedin.com/in/p' };
check('empty form: every parsed field fills',
  Object.keys(H.autofillPlan({ fullName: '', email: '', phone: '', location: '', linkedinUrl: '' }, parsed)).sort(),
  ['email', 'fullName', 'linkedinUrl', 'location', 'phone']);
check('typed values are never overwritten',
  H.autofillPlan({ fullName: 'Typed Name', email: 'typed@x.com', phone: '', location: '', linkedinUrl: '' }, parsed),
  { phone: '+91 9', location: 'Pune', linkedinUrl: 'https://linkedin.com/in/p' });
check('whitespace counts as empty', H.autofillPlan({ fullName: '   ' }, { fullName: 'X' }), { fullName: 'X' });
check('nothing parsed: nothing filled', H.autofillPlan({}, {}), {});
check('extra parser keys are ignored', H.autofillPlan({}, { githubUrl: 'https://github.com/x', skills: ['js'] }), {});

// --- parse error text ----------------------------------------------------------
check('bad file: the server message is shown',
  H.parseErrorText({ status: 400, data: { code: 'BAD_RESUME', message: 'Only PDF or DOCX resumes are accepted.' } }),
  'Only PDF or DOCX resumes are accepted.');
check('too large: the server message is shown',
  H.parseErrorText({ status: 413, data: { code: 'TOO_LARGE', message: 'Resumes must be 5 MB or smaller.' } }),
  'Resumes must be 5 MB or smaller.');
check('rate limited: friendly text', /Too many resumes/.test(H.parseErrorText({ status: 429, data: {} })), true);
check('anything else: friendly text', /Fill the form in by hand/.test(H.parseErrorText(new Error('boom'))), true);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
