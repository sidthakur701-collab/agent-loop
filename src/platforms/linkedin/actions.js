// LinkedIn actions — powered by Patchright via CDP
// Clean Playwright API replaces all raw JS injection + sendInputEvent
const fs = require('fs');
const path = require('path');
const { getLinkedInPage, getBrowser } = require('../../playwright-bridge');
const human = require('../../../core/human');

const COMPANY_ID = '31243157';
const ADMIN_URL = `https://www.linkedin.com/company/${COMPANY_ID}/admin/dashboard/?createPageAssets=true`;

// ── Action router ─────────────────────────────────────────────────

async function execute(webContents, action, payload) {
  switch (action) {
    case 'open_composer':    return openComposer();
    case 'post_spotlight':   return postSpotlight(payload);
    case 'scroll_page':      return scrollPage(payload);
    case 'search_people':    return searchPeople(payload);
    case 'get_company_id':   return navigateTo(payload.slug);
    case 'get_profile_name': return getProfileName(payload.profileUrl);
    case 'type_text':        return typeText(payload.text);
    case 'human_click':      return humanClickCoords(payload);
    case 'status':           return { ready: true, url: webContents.getURL() };
    case 'queue_file':       return { ok: true }; // handled by Patchright file chooser now
    case 'raw_inject':       return webContents.executeJavaScript(payload.script); // debug only
    default: throw new Error(`Unknown LinkedIn action: ${action}`);
  }
}

// ── Navigation ────────────────────────────────────────────────────

async function navigateTo(slug) {
  const page = await getLinkedInPage();
  const url = slug.startsWith('http')
    ? slug
    : `https://www.linkedin.com/company/${slug}/admin/`;
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle');
  const match = page.url().match(/\/company\/(\d+)\//);
  return { id: match?.[1] || slug, url: page.url() };
}

// ── Open post composer ────────────────────────────────────────────

async function openComposer() {
  const page = await getLinkedInPage();

  // ── Step 1: Verify we're on LinkedIn. If not, go to feed ──────
  if (!page.url().includes('linkedin.com')) {
    await page.goto('https://www.linkedin.com/feed/', { waitUntil: 'networkidle' });
  }

  // ── Step 2: Read the feed like a human ────────────────────────
  // Only if we're actually on the feed — don't skip it
  if (page.url().includes('/feed')) {
    console.log('[composer] Reading feed like a human...');
    await idleDrift(page, 2000 + Math.random() * 2000);
    const feedScrolls = 2 + Math.floor(Math.random() * 3);
    for (let i = 0; i < feedScrolls; i++) {
      await page.mouse.wheel(0, 120 + Math.random() * 150);
      await human.delay(800, 2000); // reading each post
    }
    await idleDrift(page, 800 + Math.random() * 800);
  }

  // ── Step 3: Navigate to company public page (natural path) ────
  // Go to company page first — not the admin URL directly
  const companyUrl = `https://www.linkedin.com/company/${COMPANY_ID}/`;
  if (!page.url().includes(`/company/${COMPANY_ID}`)) {
    console.log('[composer] Navigating to company page...');
    await page.goto(companyUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle');
  }

  // ── Step 4: Read company page before acting ───────────────────
  console.log('[composer] Reading company page...');
  await idleDrift(page, 1500 + Math.random() * 1500);
  await page.mouse.wheel(0, 100 + Math.random() * 120); // scroll to see content
  await human.delay(600, 1200);
  await page.mouse.wheel(0, -(60 + Math.random() * 60)); // scroll back up slightly

  // ── Step 5: Click Admin view (takes us to admin panel naturally)
  const adminBtn = page.locator('a, button').filter({ hasText: /admin view|go to admin/i }).first();
  const hasAdminBtn = await adminBtn.isVisible().catch(() => false);
  if (hasAdminBtn) {
    console.log('[composer] Clicking Admin view button...');
    await human.delay(400, 800);
    await adminBtn.click();
    await page.waitForLoadState('networkidle');
  } else {
    // Already on admin or navigate directly
    if (!page.url().includes('/admin')) {
      await page.goto(ADMIN_URL, { waitUntil: 'networkidle' });
    }
  }
  await idleDrift(page, 1200 + Math.random() * 1200);

  // ── Step 6: Verify +Create button exists ──────────────────────
  const createBtn = page.getByRole('button', { name: 'Create', exact: true });
  await createBtn.waitFor({ state: 'visible', timeout: 10000 });
  console.log('[composer] ✅ Create button found');

  // Human reads the dashboard before clicking
  await page.mouse.wheel(0, 60 + Math.random() * 80);
  await idleDrift(page, 800 + Math.random() * 600);

  await createBtn.click();
  await human.delay(1400, 2200);

  // ── Step 7: Read dropdown before clicking Start a post ────────
  const startPost = page.locator('a').filter({ hasText: 'Start a post' }).first();
  await startPost.waitFor({ state: 'visible', timeout: 6000 });

  // Human scans the dropdown options (mouse drifts over them)
  const items = page.locator('[role="dialog"] a');
  const count = await items.count();
  if (count > 1) {
    // Hover over 1-2 other options before landing on Start a post
    const driftOver = Math.min(1 + Math.floor(Math.random() * 2), count - 1);
    for (let i = 1; i <= driftOver; i++) {
      const item = items.nth(i);
      const box = await item.boundingBox().catch(() => null);
      if (box) {
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await human.delay(200, 500);
      }
    }
  }
  await human.delay(300, 600);
  console.log('[composer] ✅ Start a post visible — clicking');
  await startPost.click();
  await human.delay(1500, 2500);

  // ── Step 8: Verify post composer opened (not a comment box) ───
  const editor = page.locator('[contenteditable="true"]').first();
  await editor.waitFor({ state: 'visible', timeout: 10000 });
  const editorRect = await editor.boundingBox();
  if (!editorRect || editorRect.width < 200) {
    throw new Error('Editor too small — not the post composer');
  }

  console.log('[composer] ✅ Post composer open');
  return { composerOpen: true, url: page.url() };
}

// ── Human idle drift using Playwright mouse.move ─────────────────
// Overrides human.js idleDrift for Patchright context
async function idleDrift(page, durationMs) {
  const end = Date.now() + durationMs;
  let cx = 600 + Math.random() * 200;
  let cy = 400 + Math.random() * 200;
  while (Date.now() < end) {
    const tx = Math.max(100, Math.min(1340, cx + (Math.random() - 0.5) * 120));
    const ty = Math.max(80,  Math.min(820,  cy + (Math.random() - 0.5) * 80));
    await page.mouse.move(tx, ty, { steps: 4 + Math.floor(Math.random() * 4) });
    cx = tx; cy = ty;
    await human.delay(200, 800);
    if (Date.now() >= end) break;
  }
}

// ── Type text ─────────────────────────────────────────────────────

async function typeText(text) {
  const page = await getLinkedInPage();
  await page.keyboard.type(text, { delay: 65 + Math.random() * 55 });
  return { typed: true };
}

// ── Human click at coordinates ────────────────────────────────────

async function humanClickCoords({ x, y, fromX = 400, fromY = 400 }) {
  const page = await getLinkedInPage();
  const steps = 8 + Math.floor(Math.random() * 6);
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const mx = Math.round(fromX + (x - fromX) * t + (Math.random() - 0.5) * 20);
    const my = Math.round(fromY + (y - fromY) * t + (Math.random() - 0.5) * 20);
    await page.mouse.move(mx, my);
    await human.delay(8, 25);
  }
  await human.delay(60, 160);
  await page.mouse.click(x, y);
  return { clicked: true, x, y };
}

// ── Post spotlight ────────────────────────────────────────────────

async function postSpotlight({ imagePath, caption, profileUrl }) {
  const page = await getLinkedInPage();

  // Fetch real LinkedIn display name first
  let profileInfo = null;
  if (profileUrl) {
    try { profileInfo = await getProfileName(profileUrl); } catch {}
    console.log('[spotlight] Profile:', profileInfo?.name);
  }

  // Open composer
  await openComposer();

  // Upload image
  if (imagePath) {
    console.log('[spotlight] Uploading image...');
    const addMedia = page.locator('button[aria-label="Add media"]');
    await addMedia.waitFor({ state: 'visible', timeout: 8000 });

    // Patchright handles file chooser natively — no DataTransfer injection needed
    const [fileChooser] = await Promise.all([
      page.waitForEvent('filechooser', { timeout: 8000 }),
      addMedia.click(),
    ]);
    await fileChooser.setFiles(imagePath);
    console.log('[spotlight] ✅ File set via Playwright file chooser');

    // Wait for Next
    const nextBtn = page.getByRole('button', { name: 'Next' });
    await nextBtn.waitFor({ state: 'visible', timeout: 15000 });
    await human.delay(600, 1000);
    await nextBtn.click();
    await human.delay(1500, 2500);
    console.log('[spotlight] ✅ Next clicked');
  }

  // Type caption
  console.log('[spotlight] Typing caption...');
  const editor = page.locator('[contenteditable="true"]').first();
  await editor.waitFor({ state: 'visible', timeout: 8000 });
  await editor.click();
  await page.keyboard.type(caption, { delay: 65 + Math.random() * 50 });
  await human.delay(1000, 2000);

  // Post
  console.log('[spotlight] Posting...');
  await human.delay(1500, 2500);
  const postBtn = page.getByRole('button', { name: 'Post', exact: true });
  await postBtn.waitFor({ state: 'visible', timeout: 8000 });
  await postBtn.click();
  await human.delay(2000, 3000);

  return { posted: true, name: profileInfo?.name };
}

// ── Scroll page ───────────────────────────────────────────────────

async function scrollPage({ count } = {}) {
  const page = await getLinkedInPage();
  const scrollCount = count || (1 + Math.floor(Math.random() * 10));

  for (let i = 0; i < scrollCount; i++) {
    await page.mouse.wheel(0, 80 + Math.floor(Math.random() * 120));
    await human.delay(500, 1500);
  }
  await human.delay(600, 1400);
  const upCount = 1 + Math.floor(Math.random() * scrollCount);
  for (let i = 0; i < upCount; i++) {
    await page.mouse.wheel(0, -(60 + Math.floor(Math.random() * 80)));
    await human.delay(300, 800);
  }
  return { scrolledDown: scrollCount, scrolledUp: upCount };
}

// ── Search people ─────────────────────────────────────────────────

async function searchPeople({ query }) {
  const page = await getLinkedInPage();
  await page.goto(`https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(query)}`);
  await page.waitForLoadState('networkidle');
  await human.delay(1000, 2000);
  await page.mouse.wheel(0, 300);

  const results = await page.$$eval('.reusable-search__result-container', cards =>
    cards.slice(0, 10).map(card => ({
      name: card.querySelector('.entity-result__title-text')?.textContent?.trim() || '',
      title: card.querySelector('.entity-result__primary-subtitle')?.textContent?.trim() || '',
      profileUrl: card.querySelector('a[href*="/in/"]')?.href || '',
    })).filter(r => r.name)
  );
  return { results };
}

// ── Get profile name ──────────────────────────────────────────────

async function getProfileName(profileUrl) {
  const browser = await getBrowser();
  const ctx = browser.contexts()[0];
  const page = await ctx.newPage();
  try {
    await page.goto(profileUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle');
    await human.delay(2000, 3000);
    const name = await page.$eval('h1', el => el.innerText?.trim()).catch(() => null);
    const headline = await page.$eval('.text-body-medium.break-words', el => el.innerText?.trim()).catch(() => null);
    return { name, headline, url: page.url() };
  } finally {
    await page.close();
  }
}

module.exports = { execute };
