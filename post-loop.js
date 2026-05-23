// post-loop.js — full posting loop with human behaviour + safety timeouts
const { chromium } = require('patchright');
const human        = require('./src/human');
const pageReader   = require('./src/page-reader');
const selectorStore= require('./src/selector-store');
const log          = require('./src/logger');
const fs   = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const LOG_FILE      = path.join(__dirname, 'posted-log.json');
const POSTS_ROOT    = process.env.POSTS_ROOT || path.join(require('os').homedir(), 'Projects', 'linkedin-posts');
const STEP_TIMEOUT  = 20000; // 20s per element wait — skip person if exceeded

const MAX_CONSECUTIVE_FAILS = 3;  // stop loop if 3 in a row fail
const MAX_TOTAL_SKIPS       = 6;  // stop loop if total skips hit this

// ── macOS notification ─────────────────────────────────────────────
function notify(title, message) {
  try {
    const safe = (s) => s.replace(/"/g, '\\"').replace(/'/g, "'").slice(0, 100);
    execSync(`osascript -e 'display notification "${safe(message)}" with title "${safe(title)}"'`);
  } catch (_) {}
}

// ── CDP blip detection ─────────────────────────────────────────────
function isCDPBlip(err) {
  return /Target page|context or browser has been closed|Execution context was destroyed|net::ERR|cdp/i.test(err?.message || '');
}

// Persist attempted set to disk so restarts don't retry failed people
const today = new Date().toISOString().slice(0, 10);
const ATTEMPTED_FILE = path.join(__dirname, `.loop-attempted-${today}.json`);

function loadAttempted() {
  try {
    if (fs.existsSync(ATTEMPTED_FILE)) return new Set(JSON.parse(fs.readFileSync(ATTEMPTED_FILE)));
  } catch (_) {}
  return new Set();
}
function saveAttempted(set) {
  try { fs.writeFileSync(ATTEMPTED_FILE, JSON.stringify([...set])); } catch (_) {}
}

// Clean up attempted files older than today on startup
try {
  fs.readdirSync(__dirname)
    .filter(f => f.startsWith('.loop-attempted-') && !f.includes(today))
    .forEach(f => fs.unlinkSync(path.join(__dirname, f)));
} catch (_) {}

// ── URL helpers ───────────────────────────────────────────────────
// Extract the LinkedIn slug (the /in/SLUG part) — strips UTM params,
// skipRedirect, trailing slashes, and any copy-paste corruption.
function extractSlug(url) {
  if (!url) return null;
  const m = url.match(/linkedin\.com\/in\/([^/?&#\s]+)/i);
  return m ? m[1].toLowerCase() : null;
}
// Store a clean canonical URL so the log stays readable
function normalizeUrl(url) {
  const slug = extractSlug(url);
  return slug ? `https://www.linkedin.com/in/${slug}/` : url;
}

// ── Log helpers ───────────────────────────────────────────────────
function loadLog() {
  if (!fs.existsSync(LOG_FILE)) return { posted: [] };
  return JSON.parse(fs.readFileSync(LOG_FILE, 'utf8'));
}
// Match by slug — immune to URL noise, UTM params, skipRedirect, etc.
function isPosted(url) {
  const slug    = extractSlug(url);
  const normUrl = normalizeUrl(url);
  return loadLog().posted.some(p => {
    if (slug && extractSlug(p.url) === slug) return true;       // person /in/ URL match
    if (!slug && normalizeUrl(p.url) === normUrl) return true;  // company or other URL match
    return false;
  });
}
function markPosted(url, name, folder, verified = true) {
  const postedData = loadLog();
  postedData.posted.push({
    url:      normalizeUrl(url),
    name,
    postedAt: new Date().toISOString().slice(0, 10),
    folder,
    verified,
  });
  fs.writeFileSync(LOG_FILE, JSON.stringify(postedData, null, 2));
  log.info(`[log] Saved${verified ? '' : ' (UNVERIFIED — check LinkedIn)'}: ${name}`);
}

// ── HUD helpers ───────────────────────────────────────────────────
let _hudTotal = 0, _hudPosted = 0;

async function hudUpdate(payload) {
  await sendCommand({ platform: 'linkedin', action: 'hud_update', payload: {
    ...payload, posted: _hudPosted, total: _hudTotal,
  }}).catch(() => {});
  // Mirror status into an in-page banner so the user has visibility even
  // when the HUD window can't render (e.g., macOS accessory activation policy).
  if (_currentPage) {
    pageBanner(_currentPage, payload).catch(() => {});
  }
}

// In-page status banner — injected as a floating div in the top-right of the
// LinkedIn page. Works regardless of macOS activation policy because it lives
// inside LinkedIn's DOM, not as a separate Electron window.
let _currentPage = null;
async function pageBanner(page, payload) {
  try {
    await page.evaluate((data) => {
      let el = document.getElementById('loop-status-banner');
      if (!el) {
        el = document.createElement('div');
        el.id = 'loop-status-banner';
        el.style.cssText = [
          'position:fixed', 'top:80px', 'right:16px', 'z-index:2147483647',
          'background:rgba(8,13,5,0.92)', 'color:#c5f37a',
          'padding:10px 14px', 'border-radius:10px',
          'font:13px -apple-system,BlinkMacSystemFont,sans-serif',
          'box-shadow:0 4px 16px rgba(0,0,0,0.4)',
          'min-width:240px', 'max-width:300px',
          'border:1px solid rgba(120,200,90,0.25)',
          'backdrop-filter:blur(10px)',
          '-webkit-backdrop-filter:blur(10px)',
          'pointer-events:none'
        ].join(';') + ';';
        document.body.appendChild(el);
      }
      const { type, person, step, posted, total, countdown, label } = data || {};
      let lines = [];
      const head = total ? `Agent Loop · ${posted || 0}/${total}` : 'Agent Loop';
      lines.push(`<div style="opacity:0.55;font-size:11px;letter-spacing:0.3px">${head}</div>`);
      if (person) lines.push(`<div style="font-weight:600;margin-top:2px">${person}</div>`);
      if (step) lines.push(`<div style="margin-top:2px;opacity:0.85">${step}</div>`);
      if (type === 'pause_between') {
        lines.push(`<div data-loop-cd="${countdown || 0}" style="margin-top:4px;opacity:0.7;font-variant-numeric:tabular-nums">Next post in: ${countdown || 0}s</div>`);
      } else if (type === 'countdown') {
        lines.push(`<div data-loop-cd="${countdown || 0}" style="margin-top:4px;opacity:0.7;font-variant-numeric:tabular-nums">${label || '⏳'}: ${countdown || 0}s</div>`);
      } else if (type === 'paused') {
        lines.push(`<div style="margin-top:4px;color:#ffb86c">⏸ paused</div>`);
      }
      el.innerHTML = lines.join('');
      // Live decrement of countdown without round-trips
      if (window.__loopCDInterval) clearInterval(window.__loopCDInterval);
      const cdEl = el.querySelector('[data-loop-cd]');
      if (cdEl) {
        let n = parseInt(cdEl.getAttribute('data-loop-cd'), 10) || 0;
        window.__loopCDInterval = setInterval(() => {
          n = Math.max(0, n - 1);
          cdEl.setAttribute('data-loop-cd', String(n));
          cdEl.textContent = cdEl.textContent.replace(/[0-9]+s/, n + 's');
          if (n === 0) clearInterval(window.__loopCDInterval);
        }, 1000);
      }
    }, payload);
  } catch (_) {}
}

async function checkLoopControl(page, stepLabel = '') {
  const r = await sendCommand({ platform: 'linkedin', action: 'loop_control' });
  if (!r.ok) return;
  if (r.result?.stop) throw new Error('STOPPED by user via HUD');
  if (r.result?.paused) {
    const where = stepLabel ? ` (paused at: ${stepLabel})` : '';
    log.info(`[hud] Paused by user${where}`);
    await hudUpdate({ type: 'paused' });
    await showPauseBanner(page, '⏸  Paused — press Resume in the HUD to continue');
    // Wait until resumed or stopped
    while (true) {
      await human.delay(500, 500);
      const r2 = await sendCommand({ platform: 'linkedin', action: 'loop_control' });
      if (r2.result?.stop) {
        await hidePauseBanner(page);
        throw new Error('STOPPED by user via HUD');
      }
      if (!r2.result?.paused) {
        await hidePauseBanner(page);
        log.info(`[hud] Resumed — continuing from: ${stepLabel || 'current step'}`);
        await hudUpdate({ type: 'resumed' });
        break;
      }
    }
  }
}

// ── HTTP helper — talks to Loop command server ──────────────────
async function sendCommand(cmd) {
  try {
    const res = await fetch('http://127.0.0.1:3847/command', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify(cmd),
    });
    return await res.json();
  } catch (_) { return { ok: false }; }
}

// ── Cursor guard — detects user mouse movement, pauses with banner ─
let _cursorRefX = null, _cursorRefY = null;

async function initCursorRef() {
  const r = await sendCommand({ platform: 'linkedin', action: 'cursor_status' });
  if (r.ok) { _cursorRefX = r.result?.cursor?.x ?? null; _cursorRefY = r.result?.cursor?.y ?? null; }
}

async function showPauseBanner(page, msg) {
  await page.evaluate((m) => {
    if (document.getElementById('loop-pause-banner')) return;
    const b = document.createElement('div');
    b.id = 'loop-pause-banner';
    b.style.cssText = [
      'position:fixed', 'top:0', 'left:0', 'right:0', 'z-index:2147483647',
      'background:#e8470a', 'color:#fff', 'padding:14px 20px',
      'text-align:center', 'font:500 15px/1.4 -apple-system,sans-serif',
      'letter-spacing:0.3px', 'box-shadow:0 3px 24px rgba(0,0,0,0.35)',
    ].join(';');
    b.textContent = m;
    document.body.appendChild(b);
  }, msg).catch(() => {});
}

async function hidePauseBanner(page) {
  await page.evaluate(() => document.getElementById('loop-pause-banner')?.remove()).catch(() => {});
}

async function checkCursorGuard(page) {
  // Disabled — the cursor-position reporting via sendInputEvent on macOS
  // unavoidably moves the OS cursor for Bezier paths, so this guard fires
  // false positives during normal automation. The pause banner annoys the
  // user more than it protects. If we need this back, switch to pure CDP
  // Input.dispatchMouseEvent in human.js first (no OS cursor movement).
  return;
  try {
    const r1 = await sendCommand({ platform: 'linkedin', action: 'cursor_status' });
    if (!r1.ok || !r1.result?.cursor) return;
    const { x: x1, y: y1 } = r1.result.cursor;
    const b = r1.result.bounds;

    // Cursor outside Loop → user is in another app, can't interfere.
    if (b && (x1 < b.x || x1 > b.x + b.width || y1 < b.y || y1 > b.y + b.height)) return;

    await human.delay(800, 800);
    const r2 = await sendCommand({ platform: 'linkedin', action: 'cursor_status' });
    if (!r2.ok || !r2.result?.cursor) return;
    const { x: x2, y: y2 } = r2.result.cursor;

    const moved = Math.hypot(x2 - x1, y2 - y1);
    if (moved < 150) return; // cursor at rest → no user activity. 150px in 800ms
                              // filters Bezier-path tail movements and trackpad jitter;
                              // only deliberate user mouse-drag clears this threshold.

    // Confirm by sampling AGAIN — user activity should persist, transient blips shouldn't
    await human.delay(400, 400);
    const r3 = await sendCommand({ platform: 'linkedin', action: 'cursor_status' });
    if (!r3.ok || !r3.result?.cursor) return;
    const { x: x3, y: y3 } = r3.result.cursor;
    const moved2 = Math.hypot(x3 - x2, y3 - y2);
    if (moved2 < 80) return; // user stopped moving — was probably a momentary blip

    log.warn(`[cursor] User moving mouse (${Math.round(moved)}px + ${Math.round(moved2)}px sustained) — pausing`);
    await showPauseBanner(page, '⏸  Automation paused — keep your mouse still to resume');

    // Wait until cursor stays still for 2 seconds
    let prevX = x, prevY = y, stillMs = 0;
    while (stillMs < 2000) {
      await human.delay(300, 300);
      const r2 = await sendCommand({ platform: 'linkedin', action: 'cursor_status' });
      if (!r2.ok) break;
      const c = r2.result.cursor;
      const d = Math.hypot(c.x - prevX, c.y - prevY);
      stillMs = d < 8 ? stillMs + 300 : 0;
      prevX = c.x; prevY = c.y;
    }

    await hidePauseBanner(page);
    _cursorRefX = prevX; _cursorRefY = prevY;
    log.info('[cursor] Mouse still — resuming');
  } catch (_) {} // never block automation if guard errors
}

// ── Safe step: wraps any async op, throws a labelled error on timeout ─
async function safeStep(label, fn, ms = STEP_TIMEOUT) {
  return Promise.race([
    fn(),
    new Promise((_, rej) => setTimeout(() => rej(new Error(`TIMEOUT: ${label} (${ms}ms)`)), ms)),
  ]);
}

// ── Diagnose a failed step ────────────────────────────────────────
// Called when safeStep throws — reads live page state and checks miss counter.
// Logs all visible elements so selector changes can be spotted immediately.
async function diagnose(page, stepLabel) {
  try {
    const state = await pageReader.getLinkedInState(page);
    const snap  = await pageReader.readPage(page);
    const changeDetected = selectorStore.recordMiss('linkedin', stepLabel);

    log.error(`\n[diagnose] ❌ Step failed: ${stepLabel}`);
    log.error(`[diagnose] Page state: ${state} | URL: ${snap.url.slice(0, 80)}`);
    log.raw(`[diagnose] Visible elements (${snap.elements.length}):`);
    snap.elements.forEach(el => {
      const id    = el.id         ? `#${el.id}`          : '';
      const label = el.ariaLabel  ? `[aria="${el.ariaLabel}"]` : '';
      const text  = el.text       ? `"${el.text.slice(0, 50)}"` : '';
      log.raw(`  <${el.tag}> ${id}${label} ${text}`.trimEnd());
    });

    if (changeDetected) {
      log.warn(`\n⚠️  [CHANGE DETECTED] "${stepLabel}" has failed ${selectorStore.get('linkedin', stepLabel)?.consecutiveMisses} times in a row.`);
      log.warn(`⚠️  LinkedIn may have changed their UI. Check the element list above and update the selector.`);
    }
  } catch (e) {
    log.error(`[diagnose] Could not read page: ${e.message.slice(0, 60)}`);
  }
}

// ── Get next unposted person ──────────────────────────────────────
function getNextPerson(attempted = new Set()) {
  const today = new Date().toISOString().slice(0,10);
  const folder = path.join(POSTS_ROOT, today);
  if (!fs.existsSync(folder)) return null;

  const files = fs.readdirSync(folder)
    .filter(f => f.endsWith('.txt') && !f.startsWith('00-'))
    .sort();

  for (const file of files) {
    const content = fs.readFileSync(path.join(folder, file), 'utf8');
    const urlMatch = content.match(/LINKEDIN URL:\s*(https?:\/\/\S+)/i);
    if (!urlMatch) continue;
    const url = urlMatch[1].trim();
    if (isPosted(url)) { log.info(`[skip] Already posted: ${file}`); continue; }
    if (attempted.has(url)) { log.info(`[skip] Already attempted this run: ${file}`); continue; }

    const nameMatch = content.match(/NAME:\s*(.+)/i);
    const captionMatch = content.match(/CAPTION:\s*([\s\S]+?)(?=TAGGING:|$)/i);
    const imgFile = file.replace('.txt', '.jpg');
    const imgPath = path.join(folder, imgFile);

    return {
      name: nameMatch?.[1]?.trim(),
      url,
      caption: captionMatch?.[1]?.trim(),
      imagePath: fs.existsSync(imgPath) ? imgPath : null,
      folder,
      file,
    };
  }
  return null;
}

// ── Click Discard on "Save this post as a draft?" dialog ─────────
// Called proactively at every stage — browser can reopen and land on this dialog.
async function discardDraftDialog(page, timeoutMs = 2000) {
  // Try locator first (Playwright-aware)
  const btn = page.locator('button').filter({ hasText: /^Discard$/ }).first();
  if (await btn.isVisible({ timeout: timeoutMs }).catch(() => false)) {
    await human.clickLocatorPage(page, btn).catch(() => {});
    await human.delay(800, 1200);
    log.info('[reset] Discarded open draft');
    return true;
  }
  // Fallback: direct DOM click (catches cases where locator context misses the element)
  const clicked = await page.evaluate(() => {
    const b = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Discard');
    if (b) { b.click(); return true; }
    return false;
  }).catch(() => false);
  if (clicked) {
    await human.delay(800, 1200);
    log.info('[reset] Discarded open draft (DOM fallback)');
    return true;
  }
  return false;
}

// ── Escape any open dialog/modal ──────────────────────────────────
async function escapeOut(page) {
  // 1. "Save this post as a draft?" may already be showing (browser reopened, or
  //    automation pressed Escape earlier). Click Discard immediately if visible.
  await discardDraftDialog(page, 1500);

  // 2. Click "Dismiss" if LinkedIn is showing a post-share confirmation overlay
  const dismissBtn = page.getByRole('button', { name: 'Dismiss' }).first();
  if (await dismissBtn.isVisible({ timeout: 1000 }).catch(() => false)) {
    await human.clickLocatorPage(page, dismissBtn).catch(() => {});
    await human.delay(600, 900);
    log.info('[reset] Dismissed share confirmation');
  }

  // 3. Press Escape — may open "Save draft / Discard?" dialog on open composer
  try { await page.keyboard.press('Escape'); await human.delay(800, 1200); } catch (_) {}

  // 4. Click Discard if dialog appeared from the Escape press
  const discarded = await discardDraftDialog(page, 2000);
  if (!discarded) {
    // No draft dialog — press Escape one more time to close any remaining overlay
    try { await page.keyboard.press('Escape'); await human.delay(400, 700); } catch (_) {}
  }
}

// ── One-time click-based navigation: home → Me dropdown → Tablon Community → Posts ─
// LinkedIn's bot detection treats rapid programmatic URL navigation as a signal.
// We do this once at loop start; subsequent posts stay on the admin page and just
// click Create again, mimicking how a human admin works.
async function navigateToAdminViaClicks(page) {
  log.info('[nav] Click-based navigation to Tablon admin page');
  const url = page.url();

  // Case A: already on Tablon admin area — done. The Create button is present
  // on /admin/dashboard/, /admin/page-posts/, and other admin sub-pages.
  if (url.includes('/company/31243157/admin/')) {
    log.info('[nav] Already in admin area — skipping nav');
    await dismissShareBannerIfPresent(page);
    return;
  }

  // Case C: cold start — not in admin, not on /feed/. One-time direct nav to /feed/
  // (this only happens on first ever invocation of the loop per session).
  if (!url.includes('linkedin.com/feed')) {
    log.info('[nav] Going to LinkedIn home first (one-time cold start)');
    await page.evaluate(() => { window.location.replace('https://www.linkedin.com/feed/'); }).catch(() => {});
    await human.delay(5000, 7000);
  }
  await human.delay(2500, 4000);

  // 1. Click Me dropdown
  const meDropdown = page.locator(
    'button.global-nav__primary-link-me-menu-trigger, ' +
    '[data-control-name="nav.settings_me"], ' +
    'header button[aria-label*="Me" i], ' +
    '.global-nav__me button'
  ).first();
  await safeStep('me-dropdown-visible', () => meDropdown.waitFor({ state: 'visible', timeout: 10000 }));
  await human.delay(1000, 2000);
  await human.clickLocatorPage(page, meDropdown);
  log.success('[nav] ✅ Clicked Me dropdown');
  await human.delay(2500, 4000);

  // 2. Click Tablon Community
  const tablonLink = page.locator('a[href*="/company/31243157"]').first();
  await safeStep('tablon-link-visible', () => tablonLink.waitFor({ state: 'visible', timeout: 10000 }));
  await human.delay(1000, 2000);
  await human.clickLocatorPage(page, tablonLink);
  log.success('[nav] ✅ Clicked Tablon Community');
  await human.delay(6000, 9000);

  if (!page.url().includes('/company/31243157')) {
    throw new Error(`Click nav failed — landed on ${page.url()}`);
  }
  log.success(`[nav] Landed: ${page.url()}`);
}

// ── Dismiss the ?share=true overlay that LinkedIn shows after each post ─
async function dismissShareBannerIfPresent(page) {
  if (!page.url().includes('share=true')) return;
  log.info('[share] dismissing share banner');
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!page.url().includes('share=true')) break;
    const dismissBtn = page.getByRole('button', { name: 'Dismiss' }).first();
    if (await dismissBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
      await human.clickLocatorPage(page, dismissBtn).catch(() => {});
      await human.delay(2000, 3000);
    } else {
      await human.delay(1500, 2500);
    }
  }
}

// ── Return to a clean admin page ─────────────────────────────────
async function resetToAdminPage(page) {
  await escapeOut(page);
  const adminUrl = 'https://www.linkedin.com/company/31243157/admin/page-posts/published/';
  // Two-step navigation to break ?share=true SPA state:
  // 1. Go to LinkedIn feed (clears the share confirmation overlay)
  await page.evaluate(() => { window.location.replace('https://www.linkedin.com/feed/'); }).catch(() => {});
  await human.delay(3000, 4000);
  // 2. Now go to admin page
  await page.evaluate((url) => { window.location.replace(url); }, adminUrl).catch(() => {});
  await human.delay(5000, 7000);

  // Post-nav guard: LinkedIn's SPA re-adds ?share=true every time the admin page loads
  // after a recent post. Dismiss it HERE (on the freshly-loaded admin page) rather than
  // re-navigating — repeated navigations just trigger it again.
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!page.url().includes('share=true')) break;
    log.warn(`[reset] ?share=true on admin page (attempt ${attempt + 1}) — dismissing`);
    const dismissBtn2 = page.getByRole('button', { name: 'Dismiss' }).first();
    if (await dismissBtn2.isVisible({ timeout: 3000 }).catch(() => false)) {
      await human.clickLocatorPage(page, dismissBtn2).catch(() => {});
      await human.delay(2000, 3000);
    } else {
      // No button visible — just wait, do NOT call history.replaceState as it
      // triggers LinkedIn's SPA router and destroys the execution context
      await human.delay(2000, 3000);
    }
  }

  const url = page.url();
  log.info(`[reset] landed: ${url.slice(0, 100)}`);
  await page.evaluate(() => window.scrollTo(0, 0));
  await human.delay(1000, 1500);
}

// ── Tag person in image ───────────────────────────────────────────
// Returns true if Add was successfully clicked (tag panel auto-closes → don't call exitTagPanel)
// Returns false if we're still in the tag panel (caller must call exitTagPanel)
async function tagPersonInImage(page, profileUrl, realName, headline) {
  try {
    if (!realName) { log.info('[tag] No name, skipping'); return false; }
    log.info(`[tag] Tagging: ${realName}`);
  await hudUpdate({ type: 'step', person: realName, step: 'Tagging in image...' }).catch(() => {});

    const tagBtn = page.locator('button').filter({ hasText: /^\s*Tag\s*$/ }).first();
    if (!await tagBtn.isVisible().catch(() => false)) {
      log.info('[tag] Tag button not visible, skipping');
      return false;
    }
    await human.clickLocatorPage(page, tagBtn);
    await human.delay(1200, 1800);

    // Click face area with Bezier mouse
    const imageEl = page.locator('img[class*="media"], canvas, .media-editor img').first();
    const imgBox = await imageEl.boundingBox().catch(() => null);
    if (imgBox) {
      await human.clickPage(page, imgBox.x + imgBox.width * 0.45, imgBox.y + imgBox.height * 0.3);
      await human.delay(1200, 1800);
    }

    // Type name in search
    const searchInput = page.locator('input[placeholder*="name"], input[placeholder*="Type"]').first();
    if (!await searchInput.isVisible().catch(() => false)) {
      log.info('[tag] Search input not visible');
      return false; // still in tag panel → caller exits
    }
    await human.clickLocatorPage(page, searchInput);
    await human.typePage(page, realName);
    // Drift mouse while LinkedIn loads tag results — check for pause signal mid-wait
    const tagWaitMs = 20000 + Math.random() * 3000;
    await hudUpdate({ type: 'countdown', person: realName, step: 'Waiting for tag results...', countdown: Math.round(tagWaitMs / 1000), label: 'results in' }).catch(() => {});
    await Promise.race([
      human.idleDriftPage(page, tagWaitMs),
      (async () => {
        const end = Date.now() + tagWaitMs;
        while (Date.now() < end) {
          await human.delay(1500, 1500);
          await checkLoopControl(page).catch(() => {});
        }
      })(),
    ]);

    // Get result texts for headline matching
    const resultSel = '[role="option"], li[class*="result"], li[class*="selectable"]';
    const results = await page.locator(resultSel).evaluateAll(els => els.map(el => ({
      text: el.textContent || '',
      html: el.innerHTML  || '',
    }))).catch(() => []);
    const texts = results.map(r => r.text);
    const htmls  = results.map(r => r.html);
    log.info(`[tag] ${texts.length} result(s) for "${realName}"`);

    if (texts.length === 0) {
      log.info('[tag] No results');
      return false;
    }

    const nameLower = realName.toLowerCase();
    const slug      = extractSlug(profileUrl);
    let bestIdx  = -1;
    let bestReason = '';

    // Priority 1 — slug in innerHTML (works if LinkedIn renders profile hrefs in tag results)
    if (slug) {
      const idx = htmls.findIndex(h => h.includes(`/in/${slug}`));
      if (idx >= 0) { bestIdx = idx; bestReason = `slug(${slug})`; }
    }

    // Priority 2 — Exact display name match (Voyager canonical name = LinkedIn display name)
    // The Voyager name IS the person's display name. If only one result starts with exactly
    // that name (followed by a non-letter: degree badge, separator, etc.), that's our person.
    // If multiple results share the exact name, fall through to headline matching.
    if (bestIdx === -1) {
      const voyagerNorm = nameLower.replace(/\s+/g, ' ').trim();
      const exactMatches = [];
      for (let i = 0; i < texts.length; i++) {
        const tNorm = texts[i].replace(/\s+/g, ' ').trim().toLowerCase();
        if (!tNorm.startsWith(voyagerNorm)) continue;
        // After the name must be end-of-string or a non-letter (degree, bullet, pipe, digit)
        const afterName = tNorm.slice(voyagerNorm.length).trimStart();
        if (!afterName || /^[^a-z]/.test(afterName)) exactMatches.push(i);
      }
      if (exactMatches.length === 1) {
        bestIdx = exactMatches[0]; bestReason = 'exact-name';
        log.info(`[tag] Exact name match at idx=${bestIdx}`);
      }
      // If 0 or multiple exact matches → fall through to headline
    }

    // Priority 3 — Voyager headline word match (only when multiple share the same display name)
    // Threshold: at least 4 significant words OR 25% of headline words, whichever is higher.
    if (bestIdx === -1 && headline) {
      const headWords = headline.toLowerCase().split(/\s+/).filter(w => w.length > 3);
      const minMatches = Math.min(Math.max(4, Math.ceil(headWords.length * 0.25)), headWords.length);
      for (let i = 0; i < texts.length; i++) {
        const t = texts[i].toLowerCase();
        if (!t.includes(nameLower)) continue;
        const matches = headWords.filter(w => t.includes(w)).length;
        if (matches >= minMatches) {
          bestIdx = i; bestReason = `headline(${matches}/${headWords.length})`; break;
        }
      }
    }

    // Priority 4 — unique 1st-degree connection with name match
    if (bestIdx === -1) {
      const firstDeg = texts
        .map((t, i) => ({ t, i }))
        .filter(({ t }) => t.toLowerCase().includes(nameLower) && t.includes('1st'));
      if (firstDeg.length === 1) { bestIdx = firstDeg[0].i; bestReason = 'unique-1st'; }
    }

    // Priority 5 — single result with name match
    if (bestIdx === -1 && texts.length === 1 && texts[0].toLowerCase().includes(nameLower)) {
      bestIdx = 0; bestReason = 'single-result';
    }

    // Priority 6 — exactly one result has a degree badge (any degree) + name match
    // Catches cases like Ezra Goldman where Voyager fails but only one result has a connection
    if (bestIdx === -1) {
      const connected = texts
        .map((t, i) => ({ t, i }))
        .filter(({ t }) => t.toLowerCase().includes(nameLower) && /\b(1st|2nd|3rd)\b/.test(t));
      if (connected.length === 1) { bestIdx = connected[0].i; bestReason = 'unique-connected'; }
    }

    if (bestIdx === -1) {
      log.info(`[tag] No confident match among ${texts.length} result(s) — skipping tag`);
      texts.forEach((t, i) => log.info(`  [tag result ${i}] ${t.trim().slice(0, 100)}`));
      await searchInput.fill('').catch(() => {});
      await human.delay(500, 800);
      return false;
    }
    log.info(`[tag] Match idx=${bestIdx} (${bestReason}) among ${texts.length} results`);

    // Click result with Bezier mouse
    try {
      await human.clickLocatorPage(page, page.locator(resultSel).nth(bestIdx));
    } catch (e) {
      log.warn('[tag] Result click failed');
      return false;
    }
    await human.delay(1000, 1500);

    const addBtn = page.getByRole('button', { name: 'Add' });
    const addEnabled = await addBtn.isEnabled({ timeout: 8000 }).catch(() => false);
    if (addEnabled) {
      await human.clickLocatorPage(page, addBtn).catch(() => {});
      await human.delay(1000, 1500);
      log.success(`[tag] ✅ Tagged (${bestReason}): ${realName}`);
      // LinkedIn auto-closes tag panel after Add → return true (don't call exitTagPanel)
      return true;
    } else {
      log.warn(`[tag] Add button disabled (restricted)`);
      return false; // still in tag panel → caller exits
    }
  } catch (e) {
    log.error(`[tag] Error: ${e.message.slice(0, 80)}`);
    return false;
  }
}

// ── Return from tag panel to media editor ────────────────────────
async function exitTagPanel(page) {
  // Tag panel state hierarchy: editor → face-selection → search-results.
  // Depending on where we got stuck (Add disabled after picking, or just
  // browsing results), 1 or 2 Backs may be needed. Click Back until the
  // editor's Next button is visible, max 3 attempts.
  const backSel = 'button[aria-label="Back"], button[aria-label="Go back"]';
  const nextBtnLoc = page.getByRole('button', { name: 'Next' });
  for (let i = 0; i < 3; i++) {
    if (await nextBtnLoc.isVisible({ timeout: 800 }).catch(() => false)) return;
    await human.delay(500, 800);
    const backBtn = page.locator(backSel).first();
    if (!(await backBtn.isVisible({ timeout: 1500 }).catch(() => false))) break;
    await human.clickLocatorPage(page, backBtn).catch(() => {});
    log.info(`[tag] Back ${i + 1} → exiting tag panel`);
    await human.delay(900, 1300);
  }
}

// ── Post one person ───────────────────────────────────────────────
async function postPerson(page, person) {
  log.info(`\nPosting: ${person.name}`);

  // 0. Fetch real LinkedIn name + headline BEFORE opening composer (clean page context)
  // Normalize URL: linkedin.com → www.linkedin.com (avoids CORS block from www. page)
  const normalizedUrl = person.url.replace('https://linkedin.com/', 'https://www.linkedin.com/');
  let realLinkedInName = null;
  let profileHeadline = null;
  try {
    // Get JSESSIONID from Electron's persist:linkedin partition — the only reliable source
    // (HttpOnly cookies are invisible to JS and to Patchright's CDP cookie context)
    const csrfRes  = await sendCommand({ platform: 'linkedin', action: 'get_csrf' });
    const jsession = csrfRes.ok ? (csrfRes.result?.csrfToken || '') : '';

    log.info(`[voyager] csrf=${jsession ? 'present' : 'MISSING'}`);
    await human.delay(1200, 2000); // let page settle before hitting Voyager API

    const profileData = await safeStep('fetch-profile', () => page.evaluate(async ({ url, csrfToken }) => {
      // Try Voyager API — with one retry on 429/503 (rate limit / temporary error)
      const slug = url.split('/in/')[1]?.replace(/\//g, '').split('?')[0] || '';
      const voyagerFetch = () => fetch(`/voyager/api/identity/dash/profiles?q=memberIdentity&memberIdentity=${slug}`, {
        credentials: 'include',
        headers: {
          'Accept':                    'application/vnd.linkedin.normalized+json+2.1',
          'csrf-token':                csrfToken,
          'x-restli-protocol-version': '2.0.0',
          'x-li-lang':                 'en_US',
        }
      });
      try {
        let apiRes = await voyagerFetch();
        // Retry once on rate-limit or temporary server error
        if (apiRes.status === 429 || apiRes.status === 503) {
          await new Promise(r => setTimeout(r, 3000));
          apiRes = await voyagerFetch();
        }
        if (!apiRes.ok) return { voyagerStatus: apiRes.status };
        const data = await apiRes.json();
        const p = (data?.included || []).find(x => x.headline !== undefined);
        if (p) return { name: `${p.firstName || ''} ${p.lastName || ''}`.trim(), headline: p.headline || null };
        return { voyagerStatus: 200, voyagerEmpty: true };
      } catch (e) { return { voyagerError: e.message }; }
      // Fallback: fetch profile HTML and parse meta tags
      try {
        const res = await fetch(url, { credentials: 'include', headers: { Accept: 'text/html' } });
        const html = await res.text();
        const ogMatch    = html.match(/property="og:title" content="([^"]+)"/);
        const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
        const titleRaw   = (titleMatch ? titleMatch[1] : '').replace(/\s*\|\s*LinkedIn\s*$/i, '').trim();
        return {
          og:    ogMatch   ? ogMatch[1].trim()                              : null,
          title: titleRaw && titleRaw !== 'LinkedIn' ? titleRaw            : null,
        };
      } catch (_) { return null; }
    }, { url: normalizedUrl, csrfToken: jsession }), 20000);

    // Voyager API returns { name, headline } directly
    // Voyager failure returns { voyagerStatus, voyagerError, voyagerEmpty }
    // HTML fallback returns { og, title } with format "Name - Headline | LinkedIn"
    if (profileData?.voyagerStatus || profileData?.voyagerError) {
      log.warn(`[voyager] failed — status=${profileData.voyagerStatus || 'n/a'} error=${profileData.voyagerError || 'none'} empty=${profileData.voyagerEmpty || false}`);
    }
    if (profileData?.headline !== undefined && !profileData?.voyagerStatus) {
      realLinkedInName = profileData.name || null;
      profileHeadline = profileData.headline || null;
    } else {
      const rawFull = profileData?.og || profileData?.title || '';
      const ogParts = rawFull.split(' | ')[0].split(' - ');
      realLinkedInName = ogParts[0].trim() || null;
      profileHeadline = ogParts.slice(1).join(' - ').trim() || null;
    }

    if (realLinkedInName) log.info(`[name] ${realLinkedInName}${profileHeadline ? ` | ${profileHeadline}` : ''} (from LinkedIn URL)`);
    else {
      realLinkedInName = person.name || null;
      log.info(`[name] URL fetch empty, using txt name as fallback: ${realLinkedInName}`);
    }
  } catch (e) {
    // Fall back to txt NAME field so tagging still has a chance
    realLinkedInName = person.name || null;
    log.warn(`[name] fetch failed (${e.message.slice(0,40)}), using txt name: ${realLinkedInName}`);
  }

  // 1. Stay on admin page; just dismiss any leftover ?share=true banner.
  // navigateToAdminViaClicks() is called ONCE at run() start — subsequent posts
  // never leave the admin page, so no programmatic URL navigation between posts.
  await hudUpdate({ type: 'step', person: realLinkedInName || person.name, step: 'Preparing...' });
  await checkLoopControl(page);
  await dismissShareBannerIfPresent(page);
  // Safety: if we somehow drifted off the admin area (rare), recover via click nav
  if (!page.url().includes('/company/31243157/admin/')) {
    log.warn(`[post] off admin area (${page.url()}) — re-navigating via clicks`);
    await safeStep('renav', () => navigateToAdminViaClicks(page), 60000);
  }

  // 2. Click +Create
  await hudUpdate({ type: 'step', person: realLinkedInName || person.name, step: 'Opening composer...' });
  await checkLoopControl(page);
  log.info(`[post] current URL: ${page.url().slice(0, 90)}`);
  // Wait for Create button while actively clearing any blocking dialogs that appear during the wait.
  // The "Save this post as a draft?" and "Dismiss" dialogs can appear AFTER page load, blocking Create.
  const createBtn = page.locator('button').filter({ hasText: /^\s*Create\s*$/ }).first();
  const createDeadline = Date.now() + 30000;
  // Check Create button first. Only dismiss blocking dialogs if it's not visible.
  while (true) {
    if (await createBtn.isVisible({ timeout: 800 }).catch(() => false)) break;
    if (Date.now() > createDeadline) throw new Error('TIMEOUT: create-visible (30000ms)');
    // Create not visible — something is blocking it. Try to clear it.
    let cleared = false;
    if (await discardDraftDialog(page, 300)) cleared = true;
    const dismissOverlay = page.getByRole('button', { name: 'Dismiss' }).first();
    if (await dismissOverlay.isVisible({ timeout: 300 }).catch(() => false)) {
      await human.clickLocatorPage(page, dismissOverlay).catch(() => {});
      cleared = true;
    }
    await human.delay(cleared ? 600 : 800, cleared ? 900 : 1200);
  }
  log.info('[post] Create button ready');

  await createBtn.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => {});
  await human.delay(1500, 3000); // human reading-the-page pause
  await human.clickLocatorPage(page, createBtn);
  selectorStore.recordHit('linkedin', 'create-visible');
  log.success('✅ +Create');
  await human.delay(3500, 5500); // wait for menu to settle, mimic human

  // 3. Start a post
  const startPost = page.locator('a, button, li, [role="menuitem"]').filter({ hasText: 'Start a post' }).first();
  await safeStep('start-post-visible', () => startPost.waitFor({ state: 'visible', timeout: STEP_TIMEOUT }));
  await human.clickLocatorPage(page, startPost);
  selectorStore.recordHit('linkedin', 'start-post-visible');
  log.success('✅ Start a post');
  await human.delay(1500, 2500);

  // The ?share=true URL param can persist after Create→Start a post, but by
  // this point the composer dialog is open and any "Dismiss" button on screen
  // is the composer's DISCARD button — clicking it CLOSES the composer.
  // The share overlay was already dismissed before Create (see
  // dismissShareBannerIfPresent above), so this URL check is redundant and
  // actively harmful. Skip it. Just wait briefly for composer to settle.
  await human.delay(800, 1500);

  // 4. Upload image
  await hudUpdate({ type: 'step', person: realLinkedInName || person.name, step: 'Uploading image...' });
  if (person.imagePath) {
    // LinkedIn has varied this aria-label across versions — try all known alternatives
    const addMedia = page.locator(
      'button[aria-label="Add media"], button[aria-label*="photo or video" i], button[aria-label*="Add a photo" i], button[aria-label*="Upload media" i]'
    ).first();
    await safeStep('add-media-visible', () => addMedia.waitFor({ state: 'visible', timeout: STEP_TIMEOUT }));
    await human.clickLocatorPage(page, addMedia);
    await human.delay(2000, 2500);

    // Strategy 1: set file directly on hidden input (avoids OS dialog entirely)
    let uploaded = false;
    const fileInput = page.locator('#media-editor-file-selector__file-input');
    const inputReady = await fileInput.waitFor({ state: 'attached', timeout: 5000 }).then(() => true).catch(() => false);
    if (inputReady) {
      await fileInput.setInputFiles(person.imagePath);
      await page.evaluate(() => {
        const input = document.getElementById('media-editor-file-selector__file-input');
        if (input) {
          input.dispatchEvent(new Event('change', { bubbles: true }));
          input.dispatchEvent(new Event('input', { bubbles: true }));
        }
      });
      await human.delay(2500, 3500);
      // Confirm Next is enabled (file was accepted)
      const nextEnabled = await page.getByRole('button', { name: 'Next' }).isEnabled().catch(() => false);
      if (nextEnabled) {
        uploaded = true;
        log.success('✅ Image uploaded (direct input)');
      } else {
        log.warn('[upload] direct input: Next still disabled, trying filechooser...');
      }
    }

    // Strategy 2: intercept filechooser BEFORE clicking button
    if (!uploaded) {
      const uploadBtn = page.getByRole('button', { name: 'Upload from computer' });
      const btnVisible = await uploadBtn.isVisible().catch(() => false);
      if (btnVisible) {
        try {
          const [fileChooser] = await Promise.all([
            page.waitForEvent('filechooser', { timeout: 10000 }),
            uploadBtn.click(),
          ]);
          await fileChooser.setFiles(person.imagePath);
          uploaded = true;
          log.success('✅ Image uploaded (filechooser)');
          await human.delay(2500, 3500);
        } catch (e) {
          log.warn(`[upload] filechooser failed: ${e.message.slice(0, 60)}`);
          await page.keyboard.press('Escape').catch(() => {});
          await human.delay(800, 1200);
        }
      }
    }

    // Strategy 3: any image file input on the page (LinkedIn may have renamed the ID)
    if (!uploaded) {
      try {
        const anyInput = page.locator('input[type="file"]').first();
        const anyReady = await anyInput.waitFor({ state: 'attached', timeout: 3000 }).then(() => true).catch(() => false);
        if (anyReady) {
          await anyInput.setInputFiles(person.imagePath);
          await human.delay(2500, 3500);
          const nextEnabled3 = await page.getByRole('button', { name: 'Next' }).isEnabled().catch(() => false);
          if (nextEnabled3) {
            uploaded = true;
            log.success('✅ Image uploaded (any file input fallback)');
          }
        }
      } catch (_) {}
    }

    if (!uploaded) throw new Error('Image upload failed — all strategies exhausted');
    await human.delay(500, 1000);

    // 5. Tag
    const tagApplied = await tagPersonInImage(page, person.url, realLinkedInName, profileHeadline);
    if (!tagApplied) {
      // Only click Back if Next is actually hidden (we're still in tag panel)
      const nextVisible = await page.getByRole('button', { name: 'Next' }).isVisible({ timeout: 1500 }).catch(() => false);
      if (!nextVisible) await exitTagPanel(page);
    }

    // 6. Next — normal wait then JS force-click fallback
    await human.delay(500, 800);
    const nextBtn = page.getByRole('button', { name: 'Next' });
    const nextVisible = await nextBtn.isVisible({ timeout: 5000 }).catch(() => false);
    if (nextVisible) {
      await human.clickLocatorPage(page, nextBtn);
      log.success('✅ Next');
    } else {
      // Tag panel may still be overlaying Next — force click via JS
      const clicked = await page.evaluate(() => {
        const btn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Next');
        if (btn) { btn.click(); return true; }
        return false;
      });
      if (!clicked) throw new Error('Next button not found');
      log.success('✅ Next (force-clicked)');
    }
    await human.delay(1500, 2500);
  }

  // 7. Type caption
  // Use specific selectors for LinkedIn's post caption editor — NOT the generic first
  // contenteditable, which can match the tag search box or image editor if still open.
  await hudUpdate({ type: 'step', person: realLinkedInName || person.name, step: 'Typing caption...' });
  await checkLoopControl(page);

  // Verify we're in the caption editor (Post button visible = past image editor stage)
  const postBtnCheck = page.getByRole('button', { name: 'Post', exact: true });
  const inCaptionStage = await postBtnCheck.isVisible({ timeout: 5000 }).catch(() => false);
  if (!inCaptionStage) throw new Error('Caption stage not reached — Post button not visible');

  // LinkedIn caption editor: look for the share-box editor or any visible contenteditable
  // that is NOT the tag search (tag search is an <input>, not contenteditable div)
  const editor = page.locator(
    '.ql-editor[contenteditable="true"], ' +
    'div.editor-content[contenteditable="true"], ' +
    'div[data-placeholder][contenteditable="true"], ' +
    'div.share-creation-state__text-editor [contenteditable="true"]'
  ).first();
  const editorFound = await editor.isVisible({ timeout: 5000 }).catch(() => false);
  const activeEditor = editorFound ? editor : page.locator('[contenteditable="true"]').last();
  await safeStep('editor-visible', () => activeEditor.waitFor({ state: 'visible', timeout: STEP_TIMEOUT }));
  await checkCursorGuard(page);
  await human.clickLocatorPage(page, activeEditor);
  if (!person.caption) throw new Error('Caption is empty — check txt file');
  await human.typePage(page, person.caption);
  log.success('✅ Caption typed');
  await human.delay(1500, 2000);

  // 8. Post
  const postBtn = page.getByRole('button', { name: 'Post', exact: true });
  await safeStep('post-btn-visible', () => postBtn.waitFor({ state: 'visible', timeout: STEP_TIMEOUT }));
  await human.delay(1200, 2000);
  await hudUpdate({ type: 'step', person: realLinkedInName || person.name, step: 'Posting...' });
  await checkLoopControl(page);
  await checkCursorGuard(page);
  await human.clickLocatorPage(page, postBtn);
  selectorStore.recordHit('linkedin', 'post-btn-visible');
  log.info('✅ Post button clicked — verifying publish...');

  // Verify post actually published — wait for composer to close or success toast
  let verified = false;
  try {
    await Promise.race([
      page.locator('[role="dialog"]').waitFor({ state: 'hidden', timeout: 12000 }),
      page.waitForFunction(() => window.location.search.includes('share'), { timeout: 12000 }),
      page.locator('[data-test-artdeco-toast-item]').first().waitFor({ state: 'visible', timeout: 12000 }),
    ]);
    verified = true;
    log.success(`✅ POSTED & VERIFIED — ${person.name}`);
  } catch (_) {
    log.warn(`⚠️  Post unverified — check LinkedIn manually: ${person.name}`);
  }

  markPosted(person.url, person.name, person.folder, verified);
  await human.delay(2000, 3000);

  // 9. Read feed naturally after posting — variable scroll depth, occasional backtrack
  const scrollCount = 2 + Math.floor(Math.random() * 9);
  log.info(`Scrolling ${scrollCount}x...`);
  for (let i = 0; i < scrollCount; i++) {
    await human.scrollWheelPage(page, 80 + Math.random() * 160);
    await human.idleDriftPage(page, 800 + Math.random() * 1400);
    if (Math.random() < 0.3) {
      await human.scrollWheelPage(page, -(30 + Math.random() * 60));
      await human.delay(400, 900);
    }
  }

  // 10. Scroll back to top gradually (not an instant JS jump)
  const upScrolls = 3 + Math.floor(Math.random() * 4);
  for (let i = 0; i < upScrolls; i++) {
    await human.scrollWheelPage(page, -(140 + Math.random() * 100));
    await human.delay(150, 400);
  }
  log.success('✅ Back to top');
}

// ── Main loop ─────────────────────────────────────────────────────
async function run() {
  const browser = await chromium.connectOverCDP('http://localhost:9229');
  const page = browser.contexts().flatMap(c => c.pages()).find(p => p.url().includes('linkedin.com'));
  if (!page) return log.warn('LinkedIn not open. Open Agent Loop → click LinkedIn first.');

  _currentPage = page; // expose to hudUpdate → in-page banner
  await initCursorRef(); // baseline cursor position for guard

  // One-time click-based navigation: Home → Me → Tablon Community → Posts.
  // After this, the loop stays on the admin page and just clicks Create for
  // each post, instead of doing programmatic URL navigation between posts.
  await safeStep('init-nav', () => navigateToAdminViaClicks(page), 90000);

  // Count total unposted people for HUD progress bar
  const _todayFolder = path.join(POSTS_ROOT, new Date().toISOString().slice(0,10));
  _hudTotal  = fs.existsSync(_todayFolder)
    ? fs.readdirSync(_todayFolder).filter(f => f.endsWith('.txt') && !f.startsWith('00-')).length
    : 0;
  _hudPosted = 0;
  await hudUpdate({ type: 'start', person: 'Starting...', step: 'Loading today\'s posts' });

  let count            = 0;
  let skipped          = 0;
  let consecutiveFails = 0;
  const attempted = loadAttempted(); // survives restarts

  while (true) {
    const person = getNextPerson(attempted);
    if (!person) { log.success('\nAll posts done for today.'); break; }

    attempted.add(person.url);
    saveAttempted(attempted); // persist immediately — crash-safe
    count++;
    log.info(`\n${'─'.repeat(50)}`);
    log.info(`Post ${count}: ${person.name}`);

    try {
      await postPerson(page, person);
      consecutiveFails = 0;
      _hudPosted++;
    } catch (e) {
      skipped++;
      log.warn(`\n⚠️  SKIP: ${person.name} — ${e.message.slice(0, 120)}`);

      // ── CDP blip: page is gone — escalate to watchdog for reconnect ──
      if (isCDPBlip(e)) {
        log.warn('[cdp] Page context lost — watchdog will reconnect');
        throw e; // caught by watchdog → restarts run() with fresh CDP connection
      }

      consecutiveFails++;

      // ── Guard rail: stop if too many real failures ─────────────
      if (consecutiveFails >= MAX_CONSECUTIVE_FAILS) {
        log.error(`\n🛑 STOPPED: ${consecutiveFails} consecutive failures — something is systemically wrong.`);
        notify('🛑 Agent Loop stopped', `${consecutiveFails} consecutive failures — check LinkedIn`);
        break;
      }
      if (skipped >= MAX_TOTAL_SKIPS) {
        log.error(`\n🛑 STOPPED: ${skipped} total skips — too many errors, not continuing.`);
        notify('🛑 Agent Loop stopped', `${skipped} total skips — too many errors`);
        break;
      }

      // ── Diagnose + hard cleanup before next person ─────────────
      const stepLabel = e.message.match(/TIMEOUT: ([^\s(]+)/)?.[1] || 'unknown-step';
      await diagnose(page, stepLabel);

      // Force-close any open composer with double Escape + Discard
      try {
        await page.keyboard.press('Escape'); await human.delay(800, 1200);
        const discard = page.locator('button').filter({ hasText: /^Discard$/ }).first();
        if (await discard.isVisible({ timeout: 2000 }).catch(() => false))
          await human.clickLocatorPage(page, discard);
        await page.keyboard.press('Escape'); await human.delay(500, 800);
      } catch (_) {}

      try { await resetToAdminPage(page); } catch (_) {}
      await human.delay(15000, 25000);
      continue;
    }

    // Mid-session break every 15 successful posts
    const successCount = count - skipped;
    if (successCount > 0 && successCount % 15 === 0) {
      const breakMin = 3 + Math.random() * 1;
      const breakSec  = Math.round(breakMin * 60);
      log.info(`\n☕ Mid-session break: ${breakMin.toFixed(1)}min...`);
      await hudUpdate({ type: 'pause_between', person: '—', step: `☕ Mid-session break`, countdown: breakSec });
      const breakEnd = Date.now() + breakSec * 1000;
      while (Date.now() < breakEnd) {
        await human.delay(1000, 1000);
        await checkLoopControl(page);
      }
    }

    const pauseSec = Math.round(120 + Math.random() * 60);
    log.info(`Pausing ${pauseSec}s before next post...`);
    await hudUpdate({ type: 'pause_between', person: '—', step: 'Human pause', countdown: pauseSec });
    // Check for pause/stop every second during the between-post wait
    const pauseEnd = Date.now() + pauseSec * 1000;
    while (Date.now() < pauseEnd) {
      await human.delay(1000, 1000);
      await checkLoopControl(page);
    }
  }

  const donePosted = count - skipped;
  log.success(`\nDone. Posted ${donePosted} people. Skipped: ${skipped}.`);
  await hudUpdate({ type: 'done', person: 'All done!', step: `${donePosted} posted today`, posted: donePosted });
}

// ── Lock file: prevent multiple instances running at the same time ─
const LOCK_FILE = path.join(__dirname, '.post-loop.lock');
if (fs.existsSync(LOCK_FILE)) {
  const lockedPid = fs.readFileSync(LOCK_FILE, 'utf8').trim();
  // Check if the PID is actually alive
  let alive = false;
  try { process.kill(Number(lockedPid), 0); alive = true; } catch (_) {}
  if (alive) {
    log.error(`🔒 Another post-loop is already running (PID ${lockedPid}). Kill it first.`);
    process.exit(1);
  }
  log.warn(`[lock] Stale lock from PID ${lockedPid} — clearing`);
  fs.unlinkSync(LOCK_FILE);
}
fs.writeFileSync(LOCK_FILE, String(process.pid));
process.on('exit', () => { try { fs.unlinkSync(LOCK_FILE); } catch (_) {} });
process.on('SIGINT',  () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
log.info(`[lock] Acquired (PID ${process.pid})`);

// ── Watchdog: auto-restarts run() on CDP disconnects ──────────────
(async () => {
  let restarts = 0;
  while (true) {
    try {
      await run();
      break; // clean exit — all done or user stopped
    } catch (e) {
      const msg = e.message || String(e);
      if (isCDPBlip(e)) {
        restarts++;
        log.warn(`\n🔄 CDP disconnect — reconnecting in 12s (restart #${restarts})...\n${msg}`);
        notify('⚠️ Agent Loop reconnecting', `CDP disconnect — auto-restart #${restarts}`);
        await new Promise(r => setTimeout(r, 12000));
      } else if (/STOPPED by user/i.test(msg)) {
        log.info('Stopped by user.');
        break;
      } else {
        log.error(`\n💥 Fatal: ${msg}`);
        notify('🛑 Agent Loop crashed', msg.slice(0, 100));
        break;
      }
    }
  }
})();
