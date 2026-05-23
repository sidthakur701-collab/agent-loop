'use strict';
// path-executor.js — walks a site-memory "tiny" path for a task.
// Levels can navigate (homepage/page) or act (action). Selectors with
// fallbacks. Token interpolation: {companyId}, {companyPageUrl}, etc.

const siteMemory = require('./site-memory');

function resolveTokens(str, tokens) {
  return String(str).replace(/\{(\w+)\}/g, (_, k) => (tokens[k] != null ? tokens[k] : `{${k}}`));
}

async function evalFallback(page, fallback, tokens) {
  const script = resolveTokens(fallback, tokens);
  return page.evaluate(new Function(`return (${script})`)).catch(() => null);
}

async function clickStep(page, h, step, tokens) {
  const selector = resolveTokens(step.selector || '', tokens);
  const fallback = step.fallback ? resolveTokens(step.fallback, tokens) : null;
  const waitMs   = step.waitMs || 5000;

  // 1. Wait for the Playwright locator to be visible — confirms the UI is ready.
  let visible = false;
  try {
    const loc = page.locator(selector).first();
    visible = await loc.isVisible({ timeout: waitMs }).catch(() => false);
  } catch (_) {}

  // 2. PREFER fallback (page-side eval + .click()) when present.
  //    Reason: Playwright locator + bezier click lands at the element's
  //    geometric center, which can fall on an adjacent element when the
  //    selector matches a parent/wrapper. Page-side .click() targets the
  //    exact node returned by the fallback expression. Exact menuitems
  //    are reliable; bezier on wrappers is not.
  if (fallback) {
    try {
      const clicked = await page.evaluate(`(function(){
        const el = (${fallback});
        if (!el) return false;
        el.click();
        return true;
      })()`).catch(() => false);
      if (clicked) return true;
    } catch (_) {}
  }

  // 3. Fall back to bezier click via Playwright locator (preserves human-like
  //    movement when no exact-match fallback is provided).
  if (visible) {
    try {
      const loc = page.locator(selector).first();
      await h.clickLocatorPage(page, loc);
      return true;
    } catch (_) {}
  }

  return false;
}

async function dismissBlocking(page, h, selectors) {
  if (!selectors?.length) return;
  for (const sel of selectors) {
    try {
      const loc = page.locator(sel).first();
      if (await loc.isVisible({ timeout: 1500 }).catch(() => false)) {
        await h.clickLocatorPage(page, loc);
        await h.delay(600, 1000);
      }
    } catch (_) {}
  }
}

// LinkedIn-specific: ?share=true overlay must be dismissed before opening composer
async function dismissShareBanner(page, h) {
  for (let i = 0; i < 5; i++) {
    if (!(await page.url()).includes('share=true')) break;
    const btn = page.getByRole('button', { name: 'Dismiss' }).first();
    if (await btn.isVisible({ timeout: 3000 }).catch(() => false)) {
      await h.clickLocatorPage(page, btn);
      await h.delay(2000, 3000);
      continue;
    }
    const dismissed = await page.evaluate(() => {
      const b = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Dismiss');
      if (b) { b.click(); return true; } return false;
    }).catch(() => false);
    if (dismissed) { await h.delay(2000, 3000); continue; }
    await h.delay(1500, 2000);
  }
}

async function run(page, context, h) {
  const { domain = 'linkedin.com', taskName, companyId, companyPageUrl } = context;
  if (!taskName) throw new Error('path-executor: context.taskName is required');

  const tinyPath = siteMemory.getTinyPath(domain, taskName);
  if (!tinyPath) throw new Error(`path-executor: no tiny memory for "${domain}" task "${taskName}"`);

  const tokens     = { companyId, companyPageUrl };
  const currentUrl = await page.url();
  console.log(`[path] ${domain}/${taskName} — ${tinyPath.length} levels`);

  // Shortcut: already on admin page → run only the action level
  if (companyId && currentUrl.includes(`/company/${companyId}/admin/`)) {
    console.log('[path] Already on admin page — action level only');
    const action = tinyPath.find(l => l.type === 'action' && l.navigateTo?.length);
    if (action) {
      await dismissShareBanner(page, h);
      await dismissBlocking(page, h, action.dismiss);
      console.log(`[path] Level ${action.level}: ${action.name}`);
      for (const step of action.navigateTo) {
        console.log(`[path]   → ${step.name}`);
        const ok = await clickStep(page, h, step, tokens);
        if (!ok) {
          if (step.optional) { console.log('[path]   (optional, skipping)'); continue; }
          throw new Error(`path-executor: could not find "${step.name}"`);
        }
        console.log(`[path]   ✓ ${step.name}`);
        const d = step.delayAfterMs || 3000;
        await h.delay(d * 0.75, d * 1.25);
      }
    }
    return;
  }

  // Level 1 requires the homepage — navigate if not already there
  const level1 = tinyPath.find(l => l.type === 'homepage');
  if (level1?.url && !currentUrl.includes(new URL(level1.url).pathname.replace(/\/$/, ''))) {
    console.log(`[path] → ${level1.url}`);
    await page.evaluate(u => window.location.replace(u), level1.url);
    await h.delay(4000, 6000);
  }

  for (let i = 0; i < tinyPath.length; i++) {
    const level     = tinyPath[i];
    const nextLevel = tinyPath[i + 1];
    if (!level.navigateTo?.length) continue;

    if (level.type === 'action') await dismissShareBanner(page, h);
    console.log(`[path] Level ${level.level}: ${level.name}`);
    await dismissBlocking(page, h, level.dismiss);

    for (const step of level.navigateTo) {
      console.log(`[path]   → ${step.name}`);
      const ok = await clickStep(page, h, step, tokens);
      if (!ok) {
        if (step.optional) { console.log('[path]   (optional, skipping)'); continue; }
        throw new Error(`path-executor: could not find "${step.name}" (level ${level.level})`);
      }
      console.log(`[path]   ✓ ${step.name}`);
      const d = step.delayAfterMs || 3000;
      await h.delay(d * 0.75, d * 1.25);
    }

    // Level transition: if next level has a URL, jump to it
    if (nextLevel?.url && nextLevel.type !== 'action') {
      const target = resolveTokens(nextLevel.url, tokens);
      console.log(`[path] → ${target}`);
      await page.evaluate(u => window.location.replace(u), target);
      // Wait for the URL to actually change to a /admin/ path, not just a
      // blind sleep. LinkedIn's SPA sometimes redirects or stalls; without
      // this check Level 3 fires before the admin DOM exists.
      const expectedPathFragment = target.replace(/^https?:\/\/[^/]+/, '');
      const arrived = await page.waitForFunction(
        (frag) => window.location.pathname.startsWith(frag.split('?')[0].replace(/\/+$/, '').slice(0, 40)),
        expectedPathFragment,
        { timeout: 20000 }
      ).then(() => true).catch(() => false);
      if (!arrived) console.log('[path] WARN: URL did not reach', target);
      // Extra settle for the admin SPA to render Create
      await h.delay(3500, 5500);
    }
  }

  const finalUrl = await page.url();
  if (companyId && !finalUrl.includes(`/company/${companyId}`)) {
    throw new Error(`path-executor: wrong page — ${finalUrl}`);
  }
  console.log(`[path] ✓ ${finalUrl.slice(0, 80)}`);
}

module.exports = { run, resolveTokens };
