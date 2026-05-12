// page-reader.js — reads live DOM to identify page state and discover elements
// Used by change detection and selector recovery

// Dump all visible interactive elements on the current page
async function readPage(page) {
  return page.evaluate(() => {
    const els = [];
    document.querySelectorAll(
      'button, a[href], input, textarea, [role="button"], [role="menuitem"], [contenteditable="true"]'
    ).forEach(el => {
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return;
      if (r.top < -200 || r.top > window.innerHeight + 200) return;
      els.push({
        tag:        el.tagName.toLowerCase(),
        role:       el.getAttribute('role')        || null,
        ariaLabel:  el.getAttribute('aria-label')  || null,
        text:       (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 80),
        id:         el.id                          || null,
        placeholder:el.getAttribute('placeholder') || null,
        type:       el.getAttribute('type')        || null,
        x:          Math.round(r.x + r.width / 2),
        y:          Math.round(r.y + r.height / 2),
      });
    });
    return { url: window.location.href, title: document.title, elements: els };
  });
}

// Identify which step of the LinkedIn posting flow we're currently in
async function getLinkedInState(page) {
  const url = page.url();
  const s = await page.evaluate(() => ({
    hasTagSearch:    !!document.querySelector('input[placeholder*="name" i], input[placeholder*="Type" i]'),
    hasMediaEditor:  !!(document.querySelector('.media-editor') || document.querySelector('[data-test-modal="image-edit"]') || document.querySelector('button[aria-label="Tag"]')),
    hasPostBtn:      !![...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Post'),
    hasNextBtn:      !![...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Next'),
    hasEditor:       !!document.querySelector('[contenteditable="true"]'),
    hasCreateBtn:    !![...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Create'),
    hasDiscardBtn:   !![...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Discard'),
    hasStartPost:    !![...document.querySelectorAll('a,button,li')].find(el => el.textContent.trim() === 'Start a post'),
  }));

  if (s.hasTagSearch)                           return 'tag_panel';
  if (s.hasMediaEditor && s.hasNextBtn)         return 'media_editor';
  if (s.hasEditor && s.hasPostBtn)              return 'composer_caption';
  if (s.hasEditor && s.hasStartPost)            return 'composer_open';
  if (s.hasDiscardBtn)                          return 'discard_dialog';
  if (s.hasCreateBtn && url.includes('/admin')) return 'admin_page';
  if (url.includes('/feed'))                    return 'feed';
  if (url.includes('/login') || url.includes('/uas/login')) return 'login';
  return 'unknown';
}

// Find an element by hints — returns the first visible match
// hints: { text, ariaLabel, placeholder, role }
async function findByHints(page, hints) {
  return page.evaluate((hints) => {
    const candidates = document.querySelectorAll(
      'button, a, input, textarea, [role="button"], [role="menuitem"], [contenteditable]'
    );
    for (const el of candidates) {
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      const label     = (el.getAttribute('aria-label') || '').toLowerCase();
      const text      = (el.textContent || '').trim().toLowerCase();
      const ph        = (el.getAttribute('placeholder') || '').toLowerCase();
      const role      = el.getAttribute('role') || '';

      if (hints.ariaLabel && label.includes(hints.ariaLabel.toLowerCase())) return { found: true, via: 'ariaLabel', ariaLabel: el.getAttribute('aria-label') };
      if (hints.text      && text === hints.text.toLowerCase())              return { found: true, via: 'exactText', text: el.textContent.trim() };
      if (hints.textContains && text.includes(hints.textContains.toLowerCase())) return { found: true, via: 'textContains' };
      if (hints.placeholder && ph.includes(hints.placeholder.toLowerCase())) return { found: true, via: 'placeholder', placeholder: el.getAttribute('placeholder') };
      if (hints.role      && role === hints.role)                            return { found: true, via: 'role' };
    }
    return { found: false };
  }, hints);
}

module.exports = { readPage, getLinkedInState, findByHints };
