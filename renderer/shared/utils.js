// renderer/shared/utils.js — small helpers shared across hub.html, wizard.html,
// and any other renderer page. Loaded via <script src="shared/utils.js"></script>.
// Exposes a single `AgentLoopShared` global to avoid polluting window further.
//
// Keep this file tiny — it must load fast and have no dependencies.

(function (root) {
  'use strict';

  // HTML-escape a string for safe inline interpolation. Returns '' for null/undefined.
  // Covers the five characters that can break out of an attribute or text node.
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }

  // Domain → platform key used by main process to open the right embedded
  // browser tab (linkedin.com → 'linkedin', etc). Falls back to the first
  // label of the domain when there's no explicit mapping.
  const PLATFORM_MAP = {
    'linkedin.com':  'linkedin',
    'eventbrite.com':'eventbrite',
    'instagram.com': 'instagram',
    'facebook.com':  'facebook',
    'x.com':         'twitter',
    'youtube.com':   'youtube',
  };
  function platformKeyForDomain(domain) {
    if (!domain) return '';
    return PLATFORM_MAP[domain] || String(domain).split('.')[0];
  }

  root.AgentLoopShared = { esc, platformKeyForDomain, PLATFORM_MAP };
})(window);
