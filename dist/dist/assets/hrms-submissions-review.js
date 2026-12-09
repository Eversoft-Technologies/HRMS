(function () {
  'use strict';

  var PATH = '/employees/submissions';
  var HASH = '#submission-queue';
  var CLASS_NAME = 'hrms-submission-review-highlight';
  var currentTarget = null;
  var scheduled = false;

  function ensureStyle() {
    if (document.getElementById('hrms-submission-review-style')) return;
    var style = document.createElement('style');
    style.id = 'hrms-submission-review-style';
    style.textContent =
      '@keyframes hrms-submission-review-pulse{0%,100%{box-shadow:0 0 0 0 rgba(49,94,234,0)}15%,65%{box-shadow:0 0 0 4px rgba(49,94,234,.28)}}' +
      '.' + CLASS_NAME + '{animation:hrms-submission-review-pulse 2.5s ease-out;scroll-margin-top:16px}';
    document.head.appendChild(style);
  }

  function findQueueCard() {
    var headings = document.querySelectorAll('h2');
    for (var i = 0; i < headings.length; i += 1) {
      if (headings[i].textContent.trim() !== 'Submission Queue') continue;
      var target = headings[i].parentElement;
      while (target && target !== document.body) {
        if (target.querySelector('table')) return target;
        target = target.parentElement;
      }
    }
    return null;
  }

  function focusQueue() {
    if (location.pathname !== PATH || location.hash !== HASH) {
      currentTarget = null;
      return;
    }
    var target = findQueueCard();
    if (!target || target === currentTarget) return;

    currentTarget = target;
    ensureStyle();
    target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    target.classList.remove(CLASS_NAME);
    void target.offsetWidth;
    target.classList.add(CLASS_NAME);
  }

  function scheduleFocus() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(function () {
      scheduled = false;
      focusQueue();
    });
  }

  function start() {
    focusQueue();
    new MutationObserver(scheduleFocus).observe(document.body, {
      childList: true,
      subtree: true
    });
    window.addEventListener('hashchange', scheduleFocus);
    window.addEventListener('popstate', scheduleFocus);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
