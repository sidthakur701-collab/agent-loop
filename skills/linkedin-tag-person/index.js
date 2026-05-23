'use strict';
// linkedin-tag-person — fetch Voyager profile (real name + headline),
// click Tag → click face → type name → wait → match (6 priorities) → Add.
// Always exits the tag panel and clicks Next before returning, so the
// downstream caption skill finds the caption editor regardless of outcome.

const http        = require('http');
const TAG_WAIT_MS = 20000;

function extractSlug(url) {
  if (!url) return null;
  const m = url.match(/linkedin\.com\/in\/([^/?&#\s/]+)/i);
  return m ? m[1].toLowerCase() : null;
}

// CSRF via Loop's :3847 — main.js reads HttpOnly JSESSIONID from persist:linkedin
function getCsrf() {
  return new Promise(resolve => {
    const body = JSON.stringify({ platform: 'linkedin', action: 'get_csrf' });
    const req  = http.request({
      hostname: '127.0.0.1', port: 3847, path: '/command', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, res => {
      let data = '';
      res.on('data', d => { data += d; });
      res.on('end', () => {
        try { resolve(JSON.parse(data).result?.csrfToken || ''); } catch (_) { resolve(''); }
      });
    });
    req.on('error', () => resolve(''));
    req.write(body);
    req.end();
  });
}

async function fetchVoyagerProfile(page, profileUrl) {
  const slug = extractSlug(profileUrl);
  if (!slug) return null;
  const csrf = await getCsrf();
  if (!csrf) { console.log('[tag] CSRF unavailable'); return null; }
  try {
    const data = await page.evaluate(async ({ slug, csrf }) => {
      const fetchOnce = () => fetch(
        `/voyager/api/identity/dash/profiles?q=memberIdentity&memberIdentity=${slug}`,
        { credentials: 'include', headers: {
            'Accept':                    'application/vnd.linkedin.normalized+json+2.1',
            'csrf-token':                csrf,
            'x-restli-protocol-version': '2.0.0',
            'x-li-lang':                 'en_US',
        }}
      );
      try {
        let r = await fetchOnce();
        if (r.status === 429 || r.status === 503) { await new Promise(s => setTimeout(s, 3000)); r = await fetchOnce(); }
        if (!r.ok) return { error: r.status };
        const j = await r.json();
        const p = (j?.included || []).find(x => x.headline !== undefined);
        if (!p) return null;
        return { name: `${p.firstName || ''} ${p.lastName || ''}`.trim() || null, headline: p.headline || null };
      } catch (e) { return { error: e.message }; }
    }, { slug, csrf });
    if (data && !data.error) return data;
    if (data?.error) console.log(`[tag] voyager error: ${data.error}`);
  } catch (e) {
    console.log(`[tag] voyager exception: ${e.message.slice(0, 80)}`);
  }
  return null;
}

async function exitTagPanel(page, h) {
  const nextBtn = page.getByRole('button', { name: 'Next' });
  for (let i = 0; i < 3; i++) {
    if (await nextBtn.isVisible({ timeout: 800 }).catch(() => false)) return;
    await h.delay(500, 800);
    const back = page.locator('button[aria-label="Back"], button[aria-label="Go back"]').first();
    if (!await back.isVisible({ timeout: 1500 }).catch(() => false)) break;
    await h.clickLocator(page, back);
    console.log(`[tag] Back ${i + 1} → exiting`);
    await h.delay(900, 1300);
  }
}

async function advanceToCaption(page, h) {
  const nextBtn = page.getByRole('button', { name: 'Next' });
  if (await nextBtn.isVisible({ timeout: 5000 }).catch(() => false)) {
    await h.clickLocator(page, nextBtn);
    console.log('[tag] ✓ Next');
  } else {
    const clicked = await page.evaluate(() => {
      const b = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Next');
      if (b) { b.click(); return true; } return false;
    });
    if (clicked) console.log('[tag] ✓ Next (force-clicked)');
    else throw new Error('linkedin-tag-person: Next not found');
  }
  await h.delay(1500, 2500);
}

async function run(page, context, h) {
  const profileUrl = context.url;
  let tagged = false;

  try {
    if (!profileUrl) return false;

    // 1. Profile data — prefer context (set by linkedin-fetch-profile pre-skill).
    // If missing, fall back to a Voyager fetch here (may 403 from composer state).
    let realName = context._voyagerName;
    let headline = context._voyagerHeadline;
    if (!realName) {
      const profile = await fetchVoyagerProfile(page, profileUrl);
      realName = profile?.name || context.name;
      headline = profile?.headline || null;
    }
    if (realName) {
      console.log(`[tag] Tagging: ${realName}${headline ? ` | ${headline.slice(0, 60)}` : ''}`);
    }
    if (!realName) return false;

    // 2. Click Tag button
    const tagBtn = page.locator('button').filter({ hasText: /^\s*Tag\s*$/ }).first();
    if (!await tagBtn.isVisible().catch(() => false)) return false;
    await h.clickLocator(page, tagBtn);
    await h.delay(1200, 1800);

    // 3. Click face area
    const imageEl = page.locator('img[class*="media"], canvas, .media-editor img').first();
    const imgBox  = await imageEl.boundingBox().catch(() => null);
    if (imgBox) {
      await h.clickAt(page, imgBox.x + imgBox.width * 0.45, imgBox.y + imgBox.height * 0.30);
      await h.delay(1200, 1800);
    }

    // 4. Type name in search
    //    Use locator.focus() (direct JS) instead of bezier mouse click — avoids
    //    the visible defocus/refocus blink from the cursor moving over other
    //    elements. Fall back to bezier click only if focus() somehow fails.
    const searchInput = page.locator('input[placeholder*="name"], input[placeholder*="Type"]').first();
    if (!await searchInput.isVisible().catch(() => false)) {
      await exitTagPanel(page, h);
      return false;
    }
    await searchInput.focus().catch(() => {});
    await h.delay(150, 300);
    const focused = await searchInput.evaluate(el => el === document.activeElement).catch(() => false);
    if (!focused) {
      console.log('[tag] focus() did not land — falling back to click');
      await h.clickLocator(page, searchInput);
      await h.delay(200, 400);
    }
    await h.typeText(page, realName);

    // 5. Wait 20s for results (LinkedIn is slow)
    await Promise.race([
      h.idleDrift(page, TAG_WAIT_MS),
      new Promise(r => setTimeout(r, TAG_WAIT_MS)),
    ]);

    // 6. Read results
    const resultSel = '[role="option"], li[class*="result"], li[class*="selectable"]';
    const results = await page.locator(resultSel).evaluateAll(els => els.map(el => ({
      text: el.textContent || '',
      html: el.innerHTML  || '',
    }))).catch(() => []);
    const texts = results.map(r => r.text);
    const htmls = results.map(r => r.html);
    console.log(`[tag] ${texts.length} result(s)`);

    if (texts.length === 0) {
      await searchInput.fill('').catch(() => {});
      await h.delay(500, 800);
      await exitTagPanel(page, h);
      return false;
    }

    const nameLower = realName.toLowerCase();
    const slug      = extractSlug(profileUrl);
    let bestIdx     = -1;
    let bestReason  = '';

    // P1: slug in innerHTML
    if (slug) {
      const idx = htmls.findIndex(html => html.includes(`/in/${slug}`));
      if (idx >= 0) { bestIdx = idx; bestReason = `slug(${slug})`; }
    }
    // P2: exact name (single match)
    if (bestIdx === -1) {
      const norm = nameLower.replace(/\s+/g, ' ').trim();
      const exact = [];
      for (let i = 0; i < texts.length; i++) {
        const t = texts[i].replace(/\s+/g, ' ').trim().toLowerCase();
        if (!t.startsWith(norm)) continue;
        const after = t.slice(norm.length).trimStart();
        if (!after || /^[^a-z]/.test(after)) exact.push(i);
      }
      if (exact.length === 1) { bestIdx = exact[0]; bestReason = 'exact-name'; }
    }
    // P3: headline word overlap
    if (bestIdx === -1 && headline) {
      const headWords  = headline.toLowerCase().split(/\s+/).filter(w => w.length > 3);
      const minMatches = Math.min(Math.max(4, Math.ceil(headWords.length * 0.25)), headWords.length);
      for (let i = 0; i < texts.length; i++) {
        const t = texts[i].toLowerCase();
        if (!t.includes(nameLower)) continue;
        const matches = headWords.filter(w => t.includes(w)).length;
        if (matches >= minMatches) { bestIdx = i; bestReason = `headline(${matches}/${headWords.length})`; break; }
      }
    }
    // P4: unique 1st-degree
    if (bestIdx === -1) {
      const firstDeg = texts.map((t, i) => ({ t, i }))
        .filter(({ t }) => t.toLowerCase().includes(nameLower) && t.includes('1st'));
      if (firstDeg.length === 1) { bestIdx = firstDeg[0].i; bestReason = 'unique-1st'; }
    }
    // P5: single result
    if (bestIdx === -1 && texts.length === 1 && texts[0].toLowerCase().includes(nameLower)) {
      bestIdx = 0; bestReason = 'single-result';
    }
    // P6: unique connected
    if (bestIdx === -1) {
      const connected = texts.map((t, i) => ({ t, i }))
        .filter(({ t }) => t.toLowerCase().includes(nameLower) && /\b(1st|2nd|3rd)\b/.test(t));
      if (connected.length === 1) { bestIdx = connected[0].i; bestReason = 'unique-connected'; }
    }

    if (bestIdx === -1) {
      console.log(`[tag] No confident match among ${texts.length} — skipping`);
      await searchInput.fill('').catch(() => {});
      await h.delay(500, 800);
      await exitTagPanel(page, h);
      return false;
    }

    console.log(`[tag] ✓ idx=${bestIdx} (${bestReason})`);

    // 7. Click result
    try {
      await h.clickLocator(page, page.locator(resultSel).nth(bestIdx));
    } catch (_) {
      await exitTagPanel(page, h);
      return false;
    }
    await h.delay(1000, 1500);

    // 8. Click Add
    const addBtn     = page.getByRole('button', { name: 'Add' });
    const addEnabled = await addBtn.isEnabled({ timeout: 8000 }).catch(() => false);
    if (addEnabled) {
      await h.clickLocator(page, addBtn);
      await h.delay(1000, 1500);
      tagged = true;
      console.log(`[tag] ✅ Tagged: ${realName}`);
    } else {
      console.log('[tag] Add disabled — restricted tagging');
      await exitTagPanel(page, h);
    }
  } catch (e) {
    console.log(`[tag] error: ${e.message.slice(0, 80)}`);
  } finally {
    // Whether tagged, skipped, or failed — caller expects the caption editor next.
    // upload-image left us in the media editor (hasTag=true), so click Next now.
    await advanceToCaption(page, h).catch(() => {});
  }

  return tagged;
}

module.exports = { run };
