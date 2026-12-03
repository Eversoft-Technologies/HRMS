/* hrms-location-picker.js — shared searchable multi-select for locations.
 *
 * Used by Job Postings (and, next, Staffing / Client Assignments and
 * Timesheets / Work Submissions) so every screen offers the same control.
 *
 *   HRMSLocations.region()            -> 'usa' | 'india' | 'all'   (from the signed-in role)
 *   HRMSLocations.options(base)       -> list of location names for that region
 *   HRMSLocations.parse(str|array)    -> array of trimmed names
 *   HRMSLocations.mount(host, opts)   -> { get(), set(arr), destroy() }
 *       opts: { values:[], options:[], placeholder:'', input: <hidden input to mirror CSV into> }
 *
 * Values are stored as a plain comma-separated string ("Texas, Florida"), so
 * existing text columns keep working without a schema change.
 *
 * Region rules: Recruiter (USA) sees the 52 US locations only; Recruiter
 * (India) sees Remote plus the Indian IT locations only (no foreign places);
 * everyone else (admin / HR) sees both. Wherever a list is not complete (India,
 * admin/HR) the user can type a custom location - see allowCustom.
 */
(function () {
  'use strict';
  if (window.HRMSLocations) return;

  var US = [
    'Alabama', 'Alaska', 'Arizona', 'Arkansas', 'California', 'Colorado', 'Connecticut', 'Delaware',
    'Florida', 'Georgia', 'Hawaii', 'Idaho', 'Illinois', 'Indiana', 'Iowa', 'Kansas', 'Kentucky',
    'Louisiana', 'Maine', 'Maryland', 'Massachusetts', 'Michigan', 'Minnesota', 'Mississippi',
    'Missouri', 'Montana', 'Nebraska', 'Nevada', 'New Hampshire', 'New Jersey', 'New Mexico',
    'New York', 'North Carolina', 'North Dakota', 'Ohio', 'Oklahoma', 'Oregon', 'Pennsylvania',
    'Rhode Island', 'South Carolina', 'South Dakota', 'Tennessee', 'Texas', 'Utah', 'Vermont',
    'Virginia', 'Washington', 'West Virginia', 'Wisconsin', 'Wyoming',
    'District of Columbia', 'Puerto Rico'
  ];
  // Indian IT locations: the metros, the IT/ITeS hubs and the established tier-2 centres.
  // Anything not listed here is typed in as a custom location.
  var INDIA_IT = [
    'Bengaluru', 'Hyderabad', 'Chennai', 'Pune', 'Mumbai', 'Navi Mumbai', 'Thane',
    'Delhi NCR', 'New Delhi', 'Noida', 'Greater Noida', 'Gurugram', 'Faridabad', 'Ghaziabad',
    'Kolkata', 'Ahmedabad', 'Gandhinagar', 'Vadodara', 'Surat',
    'Kochi', 'Thiruvananthapuram', 'Kozhikode', 'Coimbatore', 'Madurai', 'Tiruchirappalli',
    'Mysuru', 'Mangaluru', 'Hubballi', 'Belagavi',
    'Visakhapatnam', 'Vijayawada', 'Tirupati', 'Warangal',
    'Chandigarh', 'Mohali', 'Jaipur', 'Indore', 'Bhopal', 'Nagpur', 'Nashik', 'Lucknow', 'Kanpur',
    'Bhubaneswar', 'Guwahati', 'Patna', 'Ranchi', 'Raipur', 'Dehradun', 'Goa', 'Puducherry'
  ];
  // Offered to admin / HR only, on top of the India and US lists (never to Recruiter (India)).
  var ABROAD = ['Remote \u2014 India', 'Remote \u2014 Global', 'London', 'Singapore', 'Dubai'];


  // Well-known MNCs / end clients for the Post Job "Client Name" picker (every region).
  // Anything not listed is typed in as a custom company.
  var CLIENTS = [
    'Eversoft Technologies',
    // IT services & consulting
    'Tata Consultancy Services (TCS)', 'Infosys', 'Wipro', 'HCLTech', 'Tech Mahindra', 'Cognizant', 'Accenture',
    'Capgemini', 'IBM', 'LTIMindtree', 'Mphasis', 'Hexaware', 'Persistent Systems', 'Coforge', 'Cyient', 'Zensar',
    'Birlasoft', 'Sonata Software', 'Mastek', 'Virtusa', 'EPAM Systems', 'Genpact', 'DXC Technology', 'Kyndryl',
    'NTT DATA', 'Fujitsu', 'Hitachi', 'NEC', 'Atos', 'CGI', 'Unisys', 'Conduent', 'Concentrix', 'Tata Elxsi',
    'Deloitte', 'PwC', 'EY (Ernst & Young)', 'KPMG', 'McKinsey & Company', 'Boston Consulting Group', 'Bain & Company',
    'Thoughtworks', 'Globant', 'Endava', 'Nagarro', 'Publicis Sapient', 'Slalom', 'Perficient', 'Insight Enterprises',
    'SAIC', 'Leidos', 'Booz Allen Hamilton', 'CACI', 'GDIT', 'Maximus',
    // Technology
    'Microsoft', 'Google', 'Amazon', 'Amazon Web Services (AWS)', 'Meta', 'Apple', 'Oracle', 'SAP', 'Salesforce',
    'Adobe', 'Intel', 'Cisco', 'Dell Technologies', 'HP Inc.', 'Hewlett Packard Enterprise', 'VMware', 'Broadcom',
    'Qualcomm', 'NVIDIA', 'AMD', 'Texas Instruments', 'Micron', 'Samsung', 'Sony', 'Siemens', 'Bosch', 'Honeywell',
    'General Electric', 'Philips', 'Schneider Electric', 'ABB', 'Nokia', 'Ericsson', 'Motorola Solutions', 'Intuit',
    'ServiceNow', 'Workday', 'Snowflake', 'Databricks', 'Atlassian', 'Cloudera', 'Citrix', 'NetApp', 'Juniper Networks',
    'Palo Alto Networks', 'Fortinet', 'CrowdStrike', 'Zoom', 'Twitter / X', 'LinkedIn', 'Uber', 'Lyft', 'Airbnb', 'Netflix',
    'Tesla', 'PayPal', 'eBay', 'Zebra Technologies', 'Xerox', 'Verizon', 'AT&T', 'T-Mobile', 'Comcast', 'Charter Communications',
    'Bharti Airtel', 'Reliance Jio', 'Vodafone Idea',
    // Banking, financial services & insurance
    'JPMorgan Chase', 'Bank of America', 'Wells Fargo', 'Citi', 'Goldman Sachs', 'Morgan Stanley', 'American Express',
    'Capital One', 'Visa', 'Mastercard', 'Fidelity Investments', 'State Street', 'BNY Mellon', 'Barclays', 'HSBC',
    'Deutsche Bank', 'UBS', 'Standard Chartered', 'U.S. Bancorp', 'Truist', 'PNC', 'Discover Financial', 'Citizens',
    'Northern Trust', 'Charles Schwab', 'Vanguard', 'BlackRock', 'Prudential Financial', 'MetLife', 'AIG', 'Allstate',
    'State Farm', 'Travelers', 'Liberty Mutual', 'Nationwide', 'Aflac', 'Lincoln Financial', 'Fannie Mae', 'Freddie Mac',
    'HDFC Bank', 'ICICI Bank', 'Axis Bank', 'State Bank of India', 'Kotak Mahindra Bank', 'Bajaj Finserv',
    // Healthcare & pharma
    'UnitedHealth Group', 'CVS Health', 'Cigna', 'Elevance Health (Anthem)', 'Humana', 'Kaiser Permanente', 'HCA Healthcare',
    'Centene', 'Pfizer', 'Johnson & Johnson', 'Novartis', 'Merck', 'Roche', 'AstraZeneca', 'GSK', 'Sanofi', 'Abbott',
    'Medtronic', 'Bristol Myers Squibb', 'Eli Lilly', 'AbbVie', 'Amgen', 'Cerner', 'Epic Systems', 'McKesson', 'Cardinal Health',
    'Sun Pharma', "Dr. Reddy's Laboratories", 'Cipla', 'Apollo Hospitals',
    // Retail, consumer & logistics
    'Walmart', 'Target', 'Costco', 'The Home Depot', "Lowe's", 'Best Buy', 'Kroger', 'Albertsons', 'Walgreens', 'Nike',
    'Procter & Gamble', 'Unilever', 'Nestl\u00e9', 'PepsiCo', 'The Coca-Cola Company', 'Mondelez', 'Starbucks', "McDonald's",
    'Disney', 'FedEx', 'UPS', 'DHL', 'Flipkart', 'Paytm', 'Zomato', 'Swiggy', 'Reliance Industries', 'Tata Motors', 'Mahindra',
    'Larsen & Toubro', 'ITC', 'Infosys BPM',
    // Automotive, aerospace, energy & industrial
    'Ford', 'General Motors', 'Toyota', 'Honda', 'Stellantis', 'Boeing', 'Lockheed Martin', 'RTX (Raytheon)',
    'Northrop Grumman', 'General Dynamics', 'Airbus', 'Delta Air Lines', 'American Airlines', 'United Airlines',
    'ExxonMobil', 'Chevron', 'Shell', 'BP', 'ConocoPhillips', 'Caterpillar', 'John Deere', '3M', 'Dow', 'DuPont'
  ];

  function roleName() { try { return String(localStorage.getItem('hrms_role_name') || '').trim(); } catch (_) { return ''; } }
  function region() {
    var r = roleName();
    if (r === 'Recruiter (USA)') return 'usa';
    if (r === 'Recruiter (India)') return 'india';
    return 'all';
  }
  function dedupe(list) {
    var seen = {}, out = [];
    list.forEach(function (s) { s = String(s || '').trim(); if (s && !seen[s.toLowerCase()]) { seen[s.toLowerCase()] = 1; out.push(s); } });
    return out;
  }
  // 'Remote' is offered in every region, listed first.
  var REMOTE = 'Remote';
  function isForeign(name) {
    var n = String(name || '').trim().toLowerCase();
    if (!n) return false;
    if (ABROAD.some(function (a) { return a.toLowerCase() === n; })) return true;
    return US.some(function (u) { return u.toLowerCase() === n; });
  }
  function options(base) {
    var r = region();
    if (r === 'usa') return [REMOTE].concat(US);
    var admin = (base && base.length) ? base : [];
    if (r === 'india') {
      // Admin-added Indian locations are kept; anything foreign or "Remote - ..." is dropped.
      return dedupe([REMOTE].concat(INDIA_IT, admin.filter(function (b) {
        return !isForeign(b) && !/^remote\b/i.test(String(b).trim());
      })));
    }
    return dedupe([REMOTE].concat(admin.length ? admin : INDIA_IT.concat(ABROAD), US));
  }
  function parse(v) {
    if (Array.isArray(v)) return dedupe(v);
    return dedupe(String(v == null ? '' : v).split(','));
  }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

  function ensureStyle() {
    if (document.getElementById('hlp-style')) return;
    var st = document.createElement('style'); st.id = 'hlp-style';
    st.textContent = [
      '.hlp{position:relative;width:100%;}',
      '.hlp-box{display:flex;flex-wrap:wrap;align-items:center;gap:6px;min-height:42px;padding:6px 10px;border:1px solid var(--border2,#334155);border-radius:9px;background:var(--bg3,#1e293b);cursor:text;box-sizing:border-box;}',
      '.hlp-box.open{border-color:var(--accent,#3b82f6);box-shadow:0 0 0 3px rgba(59,130,246,.15);}',
      '.hlp-chip{display:inline-flex;align-items:center;gap:6px;background:var(--accent,#3b82f6);color:#fff;border-radius:999px;padding:3px 6px 3px 11px;font-size:12px;font-weight:600;}',
      '.hlp-chip button{background:rgba(255,255,255,.25);border:none;color:#fff;cursor:pointer;font-size:12px;line-height:1;width:16px;height:16px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;padding:0;}',
      '.hlp-search{flex:1 1 120px;min-width:90px;border:none;outline:none;background:transparent;color:var(--text,#e2e8f0);font-size:14px;padding:4px 2px;}',
      '.hlp-panel{position:fixed;z-index:100003;background:var(--bg2,#0f172a);border:1px solid var(--border2,#334155);border-radius:10px;box-shadow:0 14px 40px rgba(0,0,0,.35);display:none;flex-direction:column;overflow:hidden;}',
      '.hlp-panel.on{display:flex;}',
      '.hlp-list{overflow-y:auto;max-height:240px;padding:4px;}',
      '.hlp-opt{display:flex;align-items:center;gap:10px;padding:8px 10px;border-radius:7px;cursor:pointer;font-size:14px;color:var(--text,#e2e8f0);user-select:none;}',
      '.hlp-opt:hover,.hlp-opt.act{background:var(--bg3,#1e293b);}',
      '.hlp-opt .hlp-tick{width:16px;height:16px;border:1.5px solid var(--border2,#475569);border-radius:4px;display:inline-flex;align-items:center;justify-content:center;font-size:11px;color:#fff;flex:0 0 auto;}',
      '.hlp-opt.sel .hlp-tick{background:var(--accent,#3b82f6);border-color:var(--accent,#3b82f6);}',
      '.hlp-empty{padding:14px;text-align:center;font-size:13px;color:var(--text3,#94a3b8);}',
      '.hlp-foot{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 12px;border-top:1px solid var(--border2,#334155);font-size:12px;color:var(--text3,#94a3b8);}',
      '.hlp-opt.cust{color:var(--accent,#3b82f6);font-weight:600;}',
      '.hlp-opt.cust .hlp-tick{border-style:dashed;}',
      '.hlp-foot button{background:none;border:none;color:var(--accent,#3b82f6);cursor:pointer;font-size:12px;font-weight:600;padding:0;}'
    ].join('\n');
    document.head.appendChild(st);
  }

  function mount(host, opts) {
    opts = opts || {};
    ensureStyle();
    var all = dedupe(opts.options || []);
    var vals = parse(opts.values);
    var hidden = opts.input || null;
    var placeholder = opts.placeholder || 'Search and select locations…';
    var allowCustom = opts.allowCustom != null ? !!opts.allowCustom : region() !== 'usa';
    var noun = opts.noun || 'location';           // wording for the custom row (location / company)
    var single = !!opts.single;                   // pick one value (Client Name) instead of many
    if (single && vals.length > 1) vals = vals.slice(0, 1);
    var activeIdx = 0, filtered = all.slice(), rows = [];

    host.innerHTML = '<div class="hlp"><div class="hlp-box"></div></div>';
    var box = host.querySelector('.hlp-box');
    var search = document.createElement('input');
    search.type = 'text'; search.className = 'hlp-search'; search.setAttribute('autocomplete', 'off');
    search.placeholder = placeholder;
    var panel = document.createElement('div'); panel.className = 'hlp-panel';
    panel.innerHTML = '<div class="hlp-list"></div><div class="hlp-foot"><span class="hlp-count"></span><button type="button" class="hlp-clear">Clear all</button></div>';
    document.body.appendChild(panel);
    var list = panel.querySelector('.hlp-list'), count = panel.querySelector('.hlp-count');

    function sync() {
      if (hidden) hidden.value = vals.join(', ');
      host._hlpVals = vals.slice();
      host.dispatchEvent(new Event('change', { bubbles: true }));
      if (opts.onChange) opts.onChange(vals.slice());
    }
    function drawChips() {
      box.innerHTML = vals.map(function (v, i) { return '<span class="hlp-chip">' + esc(v) + '<button type="button" data-rm="' + i + '" aria-label="Remove ' + esc(v) + '">×</button></span>'; }).join('');
      box.appendChild(search);
      search.placeholder = vals.length ? 'Search…' : placeholder;
      box.querySelectorAll('[data-rm]').forEach(function (b) {
        b.addEventListener('mousedown', function (e) { e.preventDefault(); });
        b.addEventListener('click', function (e) { e.stopPropagation(); vals.splice(+b.getAttribute('data-rm'), 1); drawChips(); drawList(); sync(); });
      });
    }
    // The text typed into the search box, cleaned up, when it is not already an option or a
    // chosen value - this is what "Add custom location" would add. Commas are not allowed
    // because the value is stored as a comma-separated string.
    function customCandidate() {
      if (!allowCustom) return '';
      var t = search.value.replace(/,/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
      if (!t) return '';
      var low = t.toLowerCase();
      var known = all.concat(vals).some(function (o) { return o.toLowerCase() === low; });
      return known ? '' : t;
    }
    function drawList() {
      var q = search.value.trim().toLowerCase();
      filtered = all.filter(function (o) { return !q || o.toLowerCase().indexOf(q) !== -1; });
      var cand = customCandidate();
      rows = filtered.map(function (o) { return { v: o, custom: false }; });
      if (cand) rows.push({ v: cand, custom: true });
      if (activeIdx >= rows.length) activeIdx = Math.max(0, rows.length - 1);
      list.innerHTML = rows.length ? rows.map(function (row, i) {
        var on = vals.indexOf(row.v) !== -1;
        if (row.custom) return '<div class="hlp-opt cust' + (i === activeIdx ? ' act' : '') + '" data-i="' + i + '"><span class="hlp-tick">+</span>Add custom ' + noun + ': &ldquo;' + esc(row.v) + '&rdquo;</div>';
        return '<div class="hlp-opt' + (on ? ' sel' : '') + (i === activeIdx ? ' act' : '') + '" data-i="' + i + '"><span class="hlp-tick">' + (on ? '\u2713' : '') + '</span>' + esc(row.v) + '</div>';
      }).join('') : '<div class="hlp-empty">No matching ' + noun + '</div>';
      if (allowCustom && !q && rows.length) list.insertAdjacentHTML('beforeend', '<div class="hlp-empty">Not in the list? Type the ' + noun + ' and choose \u201cAdd custom ' + noun + '\u201d.</div>');
      count.textContent = vals.length + ' selected';
      list.querySelectorAll('.hlp-opt').forEach(function (el) {
        el.addEventListener('mousedown', function (e) { e.preventDefault(); var row = rows[+el.getAttribute('data-i')]; if (row) toggle(row.v); });
      });
    }
    function toggle(name) {
      if (!name) return;
      if (single) {                       // one value: choosing replaces, choosing again clears
        vals = vals.indexOf(name) === -1 ? [name] : [];
        search.value = ''; activeIdx = 0;
        drawChips(); sync(); close();
        return;
      }
      var i = vals.indexOf(name);
      if (i === -1) vals.push(name); else vals.splice(i, 1);
      if (i === -1 && all.indexOf(name) === -1) { search.value = ''; activeIdx = 0; }   // custom value added
      drawChips(); drawList(); sync();
      search.focus();
    }
    function place() {
      var r = box.getBoundingClientRect();
      var below = window.innerHeight - r.bottom, h = Math.min(330, panel.scrollHeight || 300);
      panel.style.left = r.left + 'px'; panel.style.width = r.width + 'px';
      if (below < h + 12 && r.top > below) { panel.style.top = ''; panel.style.bottom = (window.innerHeight - r.top + 6) + 'px'; }
      else { panel.style.bottom = ''; panel.style.top = (r.bottom + 6) + 'px'; }
    }
    function open() { if (panel.classList.contains('on')) return; panel.classList.add('on'); box.classList.add('open'); drawList(); place(); }
    function close() { panel.classList.remove('on'); box.classList.remove('open'); search.value = ''; activeIdx = 0; drawList(); }

    box.addEventListener('mousedown', function (e) { if (e.target !== search && !e.target.closest('[data-rm]')) { e.preventDefault(); search.focus(); } });
    search.addEventListener('focus', open);
    search.addEventListener('input', function () { activeIdx = 0; open(); drawList(); });
    search.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowDown') { e.preventDefault(); open(); activeIdx = Math.min(rows.length - 1, activeIdx + 1); drawList(); scrollAct(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); activeIdx = Math.max(0, activeIdx - 1); drawList(); scrollAct(); }
      else if (e.key === 'Enter') { e.preventDefault(); if (panel.classList.contains('on') && rows[activeIdx]) toggle(rows[activeIdx].v); }
      else if (e.key === 'Escape') { e.stopPropagation(); close(); search.blur(); }
      else if (e.key === 'Backspace' && !search.value && vals.length) { vals.pop(); drawChips(); drawList(); sync(); search.focus(); }
    });
    function scrollAct() { var a = list.querySelector('.act'); if (a && a.scrollIntoView) a.scrollIntoView({ block: 'nearest' }); }
    panel.querySelector('.hlp-clear').addEventListener('mousedown', function (e) { e.preventDefault(); vals = []; drawChips(); drawList(); sync(); });
    function onDocDown(e) { if (!host.contains(e.target) && !panel.contains(e.target)) close(); }
    function onReflow() { if (panel.classList.contains('on')) { if (!document.body.contains(host)) { destroy(); return; } place(); } }
    document.addEventListener('mousedown', onDocDown, true);
    window.addEventListener('resize', onReflow);
    window.addEventListener('scroll', onReflow, true);
    // The host lives inside a modal that React/our scripts can tear down; never leave the panel behind.
    var gone = new MutationObserver(function () { if (!document.body.contains(host)) destroy(); });
    gone.observe(document.body, { childList: true, subtree: true });
    function destroy() {
      document.removeEventListener('mousedown', onDocDown, true);
      window.removeEventListener('resize', onReflow); window.removeEventListener('scroll', onReflow, true);
      gone.disconnect(); if (panel.parentNode) panel.parentNode.removeChild(panel);
    }

    drawChips(); drawList();
    if (hidden) hidden.value = vals.join(', ');
    host._hlpVals = vals.slice();
    return {
      get: function () { return vals.slice(); },
      set: function (v) { vals = parse(v); drawChips(); drawList(); sync(); },
      destroy: destroy
    };
  }

  window.HRMSLocations = { US: US, CLIENTS: dedupe(CLIENTS), region: region, options: options, parse: parse, mount: mount };
})();
