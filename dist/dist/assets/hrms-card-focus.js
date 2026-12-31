/**
 * hrms-card-focus.js — connect KPI cards to their page sections and briefly
 * highlight the selected card and destination.
 */
(function () {
  'use strict';
  if (window.__hrmsCardFocus) return;
  window.__hrmsCardFocus = true;

  var TARGETS = {
    '/hr/hris': {
      'total ftes': { target: 'Employee Records', action: 'all' },
      'data completeness': { target: 'Employee Records', action: 'missing' },
      'avg tenure': { target: 'Employee Records', action: 'tenure' },
      'active roles': { target: '.oc-body', route: '/org-chart' }
    },
    '/hr/perform': {
      'my objectives': { target: '[data-okr="panel"]' },
      'my average progress': { target: '[data-okr="panel"]' },
      'my at-risk key results': { target: '[data-okr="panel"]' },
      'check-ins due this week': { target: '[data-okr="panel"]' }
    },
    '/hr/benefits': {
      'enrollment rate': { target: 'Benefits Plans' },
      'claims this month': { target: 'Claims Summary' },
      'plans active': { target: 'Benefits Plans' }
    },
    '/hr/surveys': {
      'active surveys': { target: 'Survey Campaigns', action: 'active-surveys' },
      'response rate': { target: 'Survey Campaigns', action: 'all-surveys' },
      'insights generated': { target: 'AI Sentiment Analysis' }
    }
  };

  var active = null;
  var highlightTimer = null;
  var missingOnly = false;
  var activeSurveysOnly = false;
  var sortByTenure = false;
  var originalOrder = Object.create(null);
  var nextOrder = 0;

  var style = document.createElement('style');
  style.textContent =
    '@keyframes hrms-card-focus{0%,60%{box-shadow:0 0 0 3px color-mix(in srgb,var(--hcf) 30%,transparent)}' +
    '100%{box-shadow:0 0 0 0 transparent;border-color:transparent;}}' +
    '[data-hcf]{border:2px solid color-mix(in srgb,var(--hcf) 70%,transparent);' +
    'box-shadow:0 0 0 3px color-mix(in srgb,var(--hcf) 30%,transparent);' +
    'animation:hrms-card-focus 1.8s ease-out 1 forwards;}' +
    '[data-hcf="section"]{overflow-y:auto!important;box-sizing:border-box;border-radius:14px!important;}' +
    '.stat-card[data-hcf-link]{cursor:pointer;}' +
    '.stat-card[data-hcf-link]:focus-visible{outline:2px solid var(--accent,#4f8ef7);outline-offset:2px;}' +
    '[data-hcf-filter]{cursor:pointer;}';
  document.head.appendChild(style);

  var COLOURS = { blue: '--accent', green: '--accent3', orange: '--accent4', purple: '--accent2' };
  function colourOf(card) {
    for (var c in COLOURS) if (card.classList.contains(c)) return 'var(' + COLOURS[c] + ')';
    return 'var(--accent)';
  }
  function here() { return location.pathname.replace(/\/+$/, ''); }
  function pageOf(path) {
    for (var p in TARGETS) if (path === p || path.indexOf(p + '/') === 0) return p;
    return '';
  }
  function labelOf(card) {
    var label = card.querySelector('.stat-label');
    return label ? label.textContent.trim().toLowerCase() : '';
  }
  function findSection(target) {
    if (!target) return null;
    if (/^[#.[].*/.test(target)) return document.querySelector(target);
    var titles = document.querySelectorAll('.card-title,h2,h3');
    for (var i = 0; i < titles.length; i++) {
      if (titles[i].textContent.replace(/\s+/g, ' ').trim().toLowerCase() === target.toLowerCase()) {
        return titles[i].closest('.card') || titles[i].parentElement;
      }
    }
    return null;
  }
  function unmark(el) {
    el.removeAttribute('data-hcf');
    el.style.removeProperty('--hcf');
  }
  function clear() {
    active = null;
    if (highlightTimer) window.clearTimeout(highlightTimer);
    highlightTimer = null;
    var marked = document.querySelectorAll('[data-hcf]');
    for (var i = 0; i < marked.length; i++) unmark(marked[i]);
  }
  function setMark(el, kind, colour) {
    if (!el || el.getAttribute('data-hcf') === kind) return;
    el.style.setProperty('--hcf', colour);
    el.setAttribute('data-hcf', kind);
  }
  function visibleCard(label) {
    var cards = document.querySelectorAll('.stat-card[data-hcf-link]');
    for (var i = 0; i < cards.length; i++) {
      if (labelOf(cards[i]) === label && cards[i].getClientRects().length) return cards[i];
    }
    return null;
  }
  function tagCards() {
    var page = pageOf(here());
    var cards = document.querySelectorAll('.stat-card');
    for (var i = 0; i < cards.length; i++) {
      var card = cards[i], label = labelOf(card);
      if (page && TARGETS[page][label]) {
        if (card.getAttribute('data-hcf-link') !== label) card.setAttribute('data-hcf-link', label);
        if (!card.hasAttribute('role')) {
          card.setAttribute('role', 'button');
          card.setAttribute('data-hcf-role-added', '1');
        }
        if (!card.hasAttribute('tabindex')) {
          card.setAttribute('tabindex', '0');
          card.setAttribute('data-hcf-tabindex-added', '1');
        }
      } else if (card.hasAttribute('data-hcf-link')) {
        card.removeAttribute('data-hcf-link');
        if (card.hasAttribute('data-hcf-role-added')) {
          card.removeAttribute('role');
          card.removeAttribute('data-hcf-role-added');
        }
        if (card.hasAttribute('data-hcf-tabindex-added')) {
          card.removeAttribute('tabindex');
          card.removeAttribute('data-hcf-tabindex-added');
        }
      }
    }
  }
  function addFilterChip(parent, label, name) {
    if (!parent || parent.querySelector('[data-hcf-filter="' + name + '"]')) return;
    var chip = document.createElement('div');
    chip.className = 'chip';
    chip.setAttribute('role', 'button');
    chip.setAttribute('tabindex', '0');
    chip.setAttribute('data-hcf-filter', name);
    chip.setAttribute('aria-pressed', 'false');
    chip.textContent = label;
    parent.appendChild(chip);
  }
  function ensureFilters() {
    if (here() === '/hr/hris') {
      var records = findSection('Employee Records');
      var existingChip = records && records.querySelector('.chip');
      addFilterChip(existingChip && existingChip.parentElement, 'Missing details', 'missing');
    }
    if (here() === '/hr/surveys') {
      var campaigns = findSection('Survey Campaigns');
      var badge = campaigns && campaigns.querySelector('.survey-campaign-badge');
      var firstCampaign = badge && badge.parentElement && badge.parentElement.parentElement;
      if (firstCampaign && firstCampaign.parentElement && !campaigns.querySelector('[data-hcf-filter="active-surveys"]')) {
        var chip = document.createElement('div');
        chip.className = 'chip';
        chip.setAttribute('role', 'button');
        chip.setAttribute('tabindex', '0');
        chip.setAttribute('data-hcf-filter', 'active-surveys');
        chip.setAttribute('aria-pressed', 'false');
        chip.textContent = 'Active only';
        firstCampaign.parentElement.insertBefore(chip, firstCampaign);
      }
    }
  }
  function rowIsIncomplete(row) {
    var cells = row.querySelectorAll('td');
    var fields = [0, 1, 2, 3, 4, 5];
    for (var i = 0; i < fields.length; i++) {
      var cell = cells[fields[i]];
      var value = cell ? cell.textContent.replace(/\s+/g, ' ').trim().toLowerCase() : '';
      if (!value || value === '—' || value === '-' || value === 'new' || value === 'n/a' || value === 'not provided') return true;
    }
    return false;
  }
  function rowOrder(row) {
    var cells = row.querySelectorAll('td');
    var key = row.getAttribute('data-hris-email') || (cells[0] && cells[0].textContent.trim()) || '';
    if (!Object.prototype.hasOwnProperty.call(originalOrder, key)) originalOrder[key] = nextOrder++;
    return originalOrder[key];
  }
  function tenureValue(row) {
    var cells = row.querySelectorAll('td');
    var text = cells[5] ? cells[5].textContent.trim() : '';
    var date = Date.parse(text);
    return isNaN(date) ? Number.POSITIVE_INFINITY : date;
  }
  function applyRecords() {
    var records = findSection('Employee Records');
    if (!records) return;
    var rows = records.querySelectorAll('tbody tr');
    var sortable = [];
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      if (row.querySelector('td[colspan]')) continue;
      rowOrder(row);
      row.style.display = !missingOnly || rowIsIncomplete(row) ? '' : 'none';
      sortable.push(row);
    }
    if (sortByTenure) {
      sortable.sort(function (a, b) {
        var aValue = tenureValue(a), bValue = tenureValue(b);
        return aValue === bValue ? rowOrder(a) - rowOrder(b) : aValue - bValue;
      });
      for (var j = 0; j < sortable.length; j++) sortable[j].parentElement.appendChild(sortable[j]);
    }
    var missingChip = records.querySelector('[data-hcf-filter="missing"]');
    if (missingChip) {
      missingChip.classList.toggle('active', missingOnly);
      missingChip.setAttribute('aria-pressed', String(missingOnly));
    }
  }
  function campaignRoot(badge) {
    return badge && badge.parentElement && badge.parentElement.parentElement;
  }
  function applyCampaignFilter() {
    var campaigns = findSection('Survey Campaigns');
    if (!campaigns) return;
    var badges = campaigns.querySelectorAll('.survey-campaign-badge');
    for (var i = 0; i < badges.length; i++) {
      var item = campaignRoot(badges[i]);
      if (item) item.style.display = !activeSurveysOnly || badges[i].textContent.trim().toLowerCase() === 'active' ? '' : 'none';
    }
    var activeChip = campaigns.querySelector('[data-hcf-filter="active-surveys"]');
    if (activeChip) {
      activeChip.classList.toggle('active', activeSurveysOnly);
      activeChip.setAttribute('aria-pressed', String(activeSurveysOnly));
    }
  }
  function clickAllDepartment(records) {
    var chips = records && records.querySelectorAll('.chip');
    if (!chips) return;
    for (var i = 0; i < chips.length; i++) {
      if (!chips[i].hasAttribute('data-hcf-filter') && chips[i].textContent.trim().toLowerCase() === 'all') {
        chips[i].click();
        return;
      }
    }
  }
  function applyAction(action, page) {
    if (page === '/hr/hris') {
      var records = findSection('Employee Records');
      if (action === 'all' || action === 'tenure') clickAllDepartment(records);
      missingOnly = action === 'missing';
      sortByTenure = action === 'tenure';
      applyRecords();
    } else if (page === '/hr/surveys') {
      activeSurveysOnly = action === 'active-surveys';
      applyCampaignFilter();
    }
  }
  function schedulePaint() {
    tagCards();
    ensureFilters();
    applyRecords();
    applyCampaignFilter();
    paint();
  }
  function paint() {
    var path = here();
    if (active) {
      if (active.route) {
        if (path === active.route) active.arrived = true;
        else if (active.arrived || pageOf(path) !== active.page) {
          clear();
          return;
        }
      } else if (pageOf(path) !== active.page) {
        clear();
        return;
      }
    }
    if (!active) return;

    var card = active.arrived ? null : visibleCard(active.label);
    var section = findSection(active.target);
    var marked = document.querySelectorAll('[data-hcf]');
    for (var i = 0; i < marked.length; i++) {
      if (marked[i] !== card && marked[i] !== section) unmark(marked[i]);
    }
    if (card) setMark(card, 'card', active.colour);
    if (section) {
      setMark(section, 'section', active.colour);
      if (!active.scrolled && section.scrollIntoView) {
        section.scrollIntoView({ behavior: 'smooth', block: 'center' });
        active.scrolled = true;
      }
      if (!highlightTimer) highlightTimer = window.setTimeout(clear, 1800);
    }
  }
  function inActiveTarget(target) {
    var section = active && findSection(active.target);
    return !!(section && section.contains(target));
  }
  function activate(card, event) {
    var page = pageOf(here());
    var label = labelOf(card);
    var spec = page && TARGETS[page][label];
    if (!spec) return;
    clear();
    active = { page: page, label: label, target: spec.target, route: spec.route, colour: colourOf(card) };
    if (event && event.detail) card.blur();
    if (spec.action) applyAction(spec.action, page);
    if (spec.route) {
      if (typeof window.__reactRouterNavigate === 'function') window.__reactRouterNavigate(spec.route);
      else window.location.assign(spec.route);
    }
    schedulePaint();
  }

  document.addEventListener('click', function (event) {
    var target = event.target;
    if (!target || !target.closest) return;
    var filter = target.closest('[data-hcf-filter]');
    if (filter) {
      var filterName = filter.getAttribute('data-hcf-filter');
      if (filterName === 'missing') missingOnly = !missingOnly;
      if (filterName === 'active-surveys') activeSurveysOnly = !activeSurveysOnly;
      applyRecords();
      applyCampaignFilter();
      return;
    }
    var card = target.closest('.stat-card[data-hcf-link]');
    if (card) {
      activate(card, event);
      return;
    }
    var records = findSection('Employee Records');
    if (missingOnly && records && records.contains(target) && target.closest('.chip') && !target.closest('[data-hcf-filter]')) {
      missingOnly = false;
      sortByTenure = false;
      applyRecords();
    }
    if (active && !inActiveTarget(target)) clear();
  }, true);

  document.addEventListener('keydown', function (event) {
    var target = event.target;
    if (event.key === 'Escape' && active) {
      clear();
      return;
    }
    if (!target || !target.closest) return;
    var filter = target.closest('[data-hcf-filter]');
    if (filter && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      filter.click();
      return;
    }
    var card = target.closest('.stat-card[data-hcf-link]');
    if (card && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      activate(card, event);
    }
  });

  var queued = false;
  function schedule() {
    if (queued) return;
    queued = true;
    setTimeout(function () {
      queued = false;
      schedulePaint();
    }, 30);
  }
  new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
  window.addEventListener('popstate', schedule);
  window.addEventListener('resize', schedule);
  schedule();
})();