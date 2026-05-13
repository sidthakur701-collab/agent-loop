// post-loop.js — full posting loop with human behaviour + safety timeouts
const { chromium } = require('patchright');
const human        = require('./src/human');
const pageReader   = require('./src/page-reader');
const selectorStore= require('./src/selector-store');
const log          = require('./src/logger');
const fs   = require('fs');
const path = require('path');

const LOG_FILE      = path.join(__dirname, 'posted-log.json');
const POSTS_ROOT    = process.env.POSTS_ROOT || path.join(require('os').homedir(), 'Projects', 'linkedin-posts');
const STEP_TIMEOUT  = 20000; // 20s per element wait — skip person if exceeded

const MAX_CONSECUTIVE_FAILS = 3;  // stop loop if 3 in a row fail
const MAX_TOTAL_SKIPS       = 6;  // stop loop if total skips hit this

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
  const slug = extractSlug(url);
  if (!slug) return false;
  return loadLog().posted.some(p => extractSlug(p.url) === slug);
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

// ── HTTP helper — talks to Electron command server ────────────────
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
    if (document.getElementById('silk-pause-banner')) return;
    const b = document.createElement('div');
    b.id = 'silk-pause-banner';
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
  await page.evaluate(() => document.getElementById('silk-pause-banner')?.remove()).catch(() => {});
}

async function checkCursorGuard(page) {
  try {
    const r = await sendCommand({ platform: 'linkedin', action: 'cursor_status' });
    if (!r.ok || !r.result?.cursor) return;
    const { x, y } = r.result.cursor;
    const b = r.result.bounds;

    // If cursor is outside the Silk window the user is in another app — no interference possible.
    // Update reference so we don't fire when they return, then bail.
    if (b && (x < b.x || x > b.x + b.width || y < b.y || y > b.y + b.height)) {
      _cursorRefX = x; _cursorRefY = y;
      return;
    }

    // Use automation's last known cursor position as reference — prevents
    // false positives where the guard mistakes automation mouse moves for human interference
    const lastAuto = human.getLastAutoCursor?.();
    const refX = lastAuto?.x ?? _cursorRefX;
    const refY = lastAuto?.y ?? _cursorRefY;

    if (refX === null) { _cursorRefX = x; _cursorRefY = y; return; }

    const moved = Math.hypot(x - refX, y - refY);
    if (moved < 60) { _cursorRefX = x; _cursorRefY = y; return; } // normal drift

    log.warn(`[cursor] User moved mouse ${Math.round(moved)}px — pausing`);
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

// ── Escape any open dialog/modal ──────────────────────────────────
async function escapeOut(page) {
  // First Escape — may open "Save draft / Discard?" dialog on open composer
  try { await page.keyboard.press('Escape'); await human.delay(800, 1200); } catch (_) {}
  // If "Discard" button appeared → click it (removes the draft, closes composer)
  const discardBtn = page.getByRole('button', { name: 'Discard' }).first();
  if (await discardBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
    await human.clickLocatorPage(page, discardBtn).catch(() => {});
    await human.delay(800, 1200);
    log.info('[reset] Discarded open draft');
  } else {
    // No discard dialog → second Escape for any other open modals
    try { await page.keyboard.press('Escape'); await human.delay(400, 700); } catch (_) {}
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

    // Priority 2 — Voyager headline word match (≥2 significant words)
    if (bestIdx === -1 && headline) {
      const headWords = headline.toLowerCase().split(/\s+/).filter(w => w.length > 3);
      for (let i = 0; i < texts.length; i++) {
        const t = texts[i].toLowerCase();
        if (!t.includes(nameLower)) continue;
        const matches = headWords.filter(w => t.includes(w)).length;
        if (matches >= Math.min(2, headWords.length)) {
          bestIdx = i; bestReason = `headline(${matches}/${headWords.length})`; break;
        }
      }
    }

    // Priority 3 — unique 1st-degree connection with name match
    if (bestIdx === -1) {
      const firstDeg = texts
        .map((t, i) => ({ t, i }))
        .filter(({ t }) => t.toLowerCase().includes(nameLower) && t.includes('1st'));
      if (firstDeg.length === 1) { bestIdx = firstDeg[0].i; bestReason = 'unique-1st'; }
    }

    // Priority 4 — single result with name match
    if (bestIdx === -1 && texts.length === 1 && texts[0].toLowerCase().includes(nameLower)) {
      bestIdx = 0; bestReason = 'single-result';
    }

    // Priority 5 — exactly one result has a degree badge (any degree) + name match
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
  // Click Back (←) once — search should be cleared before calling this
  // so we're at face-click state which needs exactly 1 Back to reach editor
  const backSel = 'button[aria-label="Back"], button[aria-label="Go back"]';
  await human.delay(600, 1000);
  const backBtn = page.locator(backSel).first();
  const visible = await backBtn.isVisible({ timeout: 2000 }).catch(() => false);
  if (visible) {
    await human.clickLocatorPage(page, backBtn).catch(() => {});
    log.info('[tag] Back → exited tag panel');
    await human.delay(1000, 1500);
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

  // 1. Ensure clean admin page
  await hudUpdate({ type: 'step', person: realLinkedInName || person.name, step: 'Navigating to admin...' });
  await checkLoopControl(page);
  await safeStep('reset-page', () => resetToAdminPage(page), 25000);

  // 2. Click +Create
  await hudUpdate({ type: 'step', person: realLinkedInName || person.name, step: 'Opening composer...' });
  await checkLoopControl(page);
  log.info(`[post] current URL: ${page.url().slice(0, 90)}`);
  const createBtn = page.locator('button').filter({ hasText: /^\s*Create\s*$/ }).first();
  await safeStep('create-visible', () => createBtn.waitFor({ state: 'visible', timeout: 30000 }), 30000);
  await createBtn.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => {});
  await human.delay(400, 700);
  await human.clickLocatorPage(page, createBtn);
  selectorStore.recordHit('linkedin', 'create-visible');
  log.success('✅ +Create');
  await human.delay(2000, 3000);

  // 3. Start a post
  const startPost = page.locator('a, button, li, [role="menuitem"]').filter({ hasText: 'Start a post' }).first();
  await safeStep('start-post-visible', () => startPost.waitFor({ state: 'visible', timeout: STEP_TIMEOUT }));
  await human.clickLocatorPage(page, startPost);
  selectorStore.recordHit('linkedin', 'start-post-visible');
  log.success('✅ Start a post');
  await human.delay(1500, 2500);

  // 4. Upload image
  await hudUpdate({ type: 'step', person: realLinkedInName || person.name, step: 'Uploading image...' });
  if (person.imagePath) {
    const addMedia = page.locator('button[aria-label="Add media"]');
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

    if (!uploaded) throw new Error('Image upload failed — both strategies exhausted');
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
  await hudUpdate({ type: 'step', person: realLinkedInName || person.name, step: 'Typing caption...' });
  await checkLoopControl(page);
  const editor = page.locator('[contenteditable="true"]').first();
  await safeStep('editor-visible', () => editor.waitFor({ state: 'visible', timeout: STEP_TIMEOUT }));
  await checkCursorGuard(page);
  await human.clickLocatorPage(page, editor);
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
  if (!page) return log.warn('LinkedIn not open. Open Silk → click LinkedIn first.');

  // Fetch window bounds so human.js can sync OS cursor to screen coordinates
  const boundsRes = await sendCommand({ platform: 'linkedin', action: 'get_bounds' });
  if (boundsRes.ok) {
    human.setWindowBounds(boundsRes.result);
    log.info(`[cursor] Window at (${boundsRes.result.x}, ${boundsRes.result.y}) — OS cursor sync active`);
  } else {
    log.warn('[cursor] Could not get window bounds — OS cursor sync disabled');
  }

  await initCursorRef(); // baseline cursor position for guard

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
      consecutiveFails++;
      log.warn(`\n⚠️  SKIP: ${person.name} — ${e.message.slice(0, 120)}`);

      // ── Guard rail: stop if too many failures ──────────────────
      if (consecutiveFails >= MAX_CONSECUTIVE_FAILS) {
        log.error(`\n🛑 STOPPED: ${consecutiveFails} consecutive failures — something is systemically wrong.`);
        log.error('Fix the issue manually in Silk then restart post-loop.js');
        break;
      }
      if (skipped >= MAX_TOTAL_SKIPS) {
        log.error(`\n🛑 STOPPED: ${skipped} total skips — too many errors, not continuing.`);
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

    // Mid-session break every 6 successful posts
    const successCount = count - skipped;
    if (successCount > 0 && successCount % 6 === 0) {
      const breakMin = 8 + Math.random() * 7;
      const breakSec  = Math.round(breakMin * 60);
      log.info(`\n☕ Mid-session break: ${breakMin.toFixed(1)}min...`);
      await hudUpdate({ type: 'pause_between', person: '—', step: `☕ Mid-session break`, countdown: breakSec });
      const breakEnd = Date.now() + breakSec * 1000;
      while (Date.now() < breakEnd) {
        await human.delay(1000, 1000);
        await checkLoopControl(page);
      }
    }

    const pauseSec = Math.round(30 + Math.random() * 30);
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

run().catch(e => log.error(e.message || String(e)));
