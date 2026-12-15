(function () {
  'use strict';
  if (window.__hrmsEmployeeNameSuggest) return;
  window.__hrmsEmployeeNameSuggest = true;

  var INPUT_SELECTOR = 'input.input-field[placeholder="e.g. John Doe"]';
  var PANEL_ID = 'hrms-employee-name-suggest-panel';
  var employees = null;
  var loadPromise = null;
  var activeInput = null;
  var activeIndex = -1;

  function escapeHtml(value) {
    return String(value || '').replace(/[&<>"']/g, function (char) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char];
    });
  }

  function employeeName(employee) {
    employee = employee || {};
    return String(employee.name || '').trim() ||
      [employee.firstName, employee.lastName].filter(Boolean).join(' ').trim();
  }

  function loadEmployees() {
    if (employees) return Promise.resolve(employees);
    if (loadPromise) return loadPromise;
    loadPromise = fetch('/api/employees', { headers: { Accept: 'application/json' } })
      .then(function (response) {
        if (!response.ok) throw new Error('Employee list request failed (HTTP ' + response.status + ').');
        return response.json();
      })
      .then(function (rows) {
        if (!Array.isArray(rows)) throw new Error('Employee list response was not an array.');
        employees = rows;
        return employees;
      })
      ['catch'](function (error) {
        loadPromise = null;
        throw error;
      });
    return loadPromise;
  }

  function panel() {
    var current = document.getElementById(PANEL_ID);
    if (current) return current;
    current = document.createElement('div');
    current.id = PANEL_ID;
    current.setAttribute('role', 'listbox');
    current.setAttribute('aria-label', 'Employee name suggestions');
    document.body.appendChild(current);
    return current;
  }

  function positionPanel(input, list) {
    var rect = input.getBoundingClientRect();
    var width = Math.min(Math.max(rect.width, 260), window.innerWidth - 24);
    var left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
    var height = Math.min(list.scrollHeight || 240, 260);
    var top = rect.bottom + 6;
    if (top + height > window.innerHeight - 8 && rect.top > height + 12) {
      top = rect.top - height - 6;
    }
    list.style.width = width + 'px';
    list.style.left = left + 'px';
    list.style.top = Math.max(8, top) + 'px';
  }

  function closePanel() {
    var list = document.getElementById(PANEL_ID);
    if (list) list.remove();
    if (activeInput) {
      activeInput.setAttribute('aria-expanded', 'false');
      activeInput.removeAttribute('aria-activedescendant');
      activeInput.removeAttribute('aria-controls');
      activeInput.removeAttribute('role');
      activeInput.removeAttribute('aria-autocomplete');
    }
    activeInput = null;
    activeIndex = -1;
  }

  function setInputValue(input, value) {
    var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    input.__hrmsEmployeeNameSelecting = true;
    try {
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    } finally {
      input.__hrmsEmployeeNameSelecting = false;
    }
  }

  function matchingEmployees(query) {
    var terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    var seen = Object.create(null);
    return employees.filter(function (employee) {
      var name = employeeName(employee);
      if (!name || !terms.every(function (term) { return name.toLowerCase().indexOf(term) !== -1; })) return false;
      var key = name.toLowerCase();
      if (seen[key]) return false;
      seen[key] = true;
      return true;
    }).slice(0, 8);
  }

  function markActive(list) {
    var options = list.querySelectorAll('[role="option"]');
    for (var i = 0; i < options.length; i++) {
      var selected = i === activeIndex;
      options[i].setAttribute('aria-selected', selected ? 'true' : 'false');
      if (selected) {
        activeInput.setAttribute('aria-activedescendant', options[i].id);
        options[i].scrollIntoView({ block: 'nearest' });
      }
    }
  }

  function render(input, query, rows) {
    if (activeInput !== input) return;
    var list = panel();
    activeIndex = -1;
    input.removeAttribute('aria-activedescendant');
    if (rows === null) {
      list.innerHTML = '<div class="hrms-ename-status">Loading employee names…</div>';
    } else if (rows.error) {
      list.innerHTML = '<div class="hrms-ename-status">Could not load employee names. <button type="button" data-ename-retry>Try again</button></div>';
      console.error('[employee name suggestions]', rows.error);
    } else if (!rows.length) {
      list.innerHTML = '<div class="hrms-ename-status">No matching employee names.</div>';
    } else {
      list.innerHTML = '<div class="hrms-ename-heading">EMPLOYEES</div>' + rows.map(function (employee, index) {
        var name = employeeName(employee);
        var email = String(employee.email || '');
        return '<button type="button" class="hrms-ename-option" id="hrms-ename-option-' + index +
          '" role="option" aria-selected="false" data-ename="' + escapeHtml(name) + '">' +
          '<span>' + escapeHtml(name) + '</span>' +
          (email ? '<small>' + escapeHtml(email) + '</small>' : '') + '</button>';
      }).join('');
    }
    input.setAttribute('aria-expanded', 'true');
    positionPanel(input, list);
  }

  function showSuggestions(input) {
    var query = input.value.trim();
    if (!query) { closePanel(); return; }
    activeInput = input;
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-controls', PANEL_ID);
    render(input, query, null);
    loadEmployees().then(function () {
      if (activeInput === input && input.value.trim() === query) {
        render(input, query, matchingEmployees(query));
      }
    })['catch'](function (error) {
      if (activeInput === input && input.value.trim() === query) render(input, query, { error: error });
    });
  }

  function selectOption(button) {
    if (!activeInput) return;
    var input = activeInput;
    var name = button.getAttribute('data-ename') || '';
    closePanel();
    setInputValue(input, name);
  }

  function attach(input) {
    if (input.__hrmsEmployeeNameSuggest) return;
    input.__hrmsEmployeeNameSuggest = true;
    input.setAttribute('autocomplete', 'off');
    input.addEventListener('focus', function () {
      if (input.value.trim()) showSuggestions(input);
    });
    input.addEventListener('input', function () {
      if (input.__hrmsEmployeeNameSelecting) return;
      if (input.value.trim()) showSuggestions(input);
      else closePanel();
    });
    input.addEventListener('keydown', function (event) {
      if (activeInput !== input) return;
      var list = document.getElementById(PANEL_ID);
      if (!list) return;
      var options = list.querySelectorAll('[role="option"]');
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        if (!options.length) return;
        event.preventDefault();
        activeIndex = event.key === 'ArrowDown'
          ? Math.min(activeIndex + 1, options.length - 1)
          : Math.max(activeIndex - 1, 0);
        markActive(list);
      } else if (event.key === 'Enter' && activeIndex >= 0 && options[activeIndex]) {
        event.preventDefault();
        options[activeIndex].click();
      } else if (event.key === 'Escape') {
        event.stopPropagation();
        closePanel();
      }
    });
    input.addEventListener('blur', function () {
      setTimeout(function () {
        if (activeInput === input && !document.getElementById(PANEL_ID).contains(document.activeElement)) {
          closePanel();
        }
      }, 0);
    });
  }

  var style = document.createElement('style');
  style.textContent =
    '#' + PANEL_ID + '{position:fixed;z-index:10001;max-height:260px;overflow:auto;padding:6px;background:var(--bg2,#141a24);border:1px solid var(--border2,#293244);border-radius:10px;box-shadow:0 16px 40px -12px rgba(0,0,0,.5);}' +
    '.hrms-ename-heading{padding:4px 8px 8px;margin-bottom:4px;border-bottom:1px solid var(--border2,#293244);font-size:10px;font-weight:700;letter-spacing:.09em;color:var(--text3,#8993a4);}' +
    '.hrms-ename-option{display:flex;align-items:center;justify-content:space-between;gap:12px;width:100%;padding:8px 10px;border:0;border-radius:7px;background:transparent;color:var(--text,#e8ebf0);font:inherit;text-align:left;cursor:pointer;}' +
    '.hrms-ename-option:hover,.hrms-ename-option[aria-selected="true"]{background:var(--bg3,#202a3a);}' +
    '.hrms-ename-option small{flex-shrink:0;color:var(--text3,#8993a4);font-size:11px;}' +
    '.hrms-ename-status{padding:8px 10px;color:var(--text3,#8993a4);font-size:12px;}' +
    '.hrms-ename-status button{border:0;background:none;color:var(--accent,#6c8cff);font:inherit;cursor:pointer;}';
  document.head.appendChild(style);

  document.addEventListener('mousedown', function (event) {
    var list = document.getElementById(PANEL_ID);
    if (activeInput && event.target !== activeInput && !(list && list.contains(event.target))) closePanel();
    if (event.target.closest && event.target.closest('#' + PANEL_ID + ' [data-ename-retry]')) {
      loadPromise = null;
      if (activeInput) showSuggestions(activeInput);
    }
    if (event.target.closest && event.target.closest('#' + PANEL_ID + '[role="listbox"]')) event.preventDefault();
  });

  document.addEventListener('click', function (event) {
    var option = event.target.closest ? event.target.closest('#' + PANEL_ID + ' [data-ename]') : null;
    if (option) selectOption(option);
  });

  window.addEventListener('resize', function () {
    var list = document.getElementById(PANEL_ID);
    if (activeInput && list) positionPanel(activeInput, list);
  });
  window.addEventListener('scroll', function () {
    var list = document.getElementById(PANEL_ID);
    if (activeInput && list) positionPanel(activeInput, list);
  }, true);

  function scan() {
    document.querySelectorAll(INPUT_SELECTOR).forEach(attach);
    if (activeInput && !document.contains(activeInput)) closePanel();
  }
  var observer = new MutationObserver(scan);
  observer.observe(document.documentElement, { childList: true, subtree: true });
  scan();
})();
