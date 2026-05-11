// post-loop.js — full posting loop with human behaviour + safety timeouts
const { chromium } = require('patchright');
const human = require('./src/human');
const fs = require('fs');
const path = require('path');

const LOG_FILE = path.join(__dirname, 'posted-log.json');
const POSTS_ROOT = '/Users/farooqc/Projects/linkedin-posts';
const STEP_TIMEOUT = 20000; // 20s per element wait — skip person if exceeded

// ── Log helpers ───────────────────────────────────────────────────
function loadLog() {
  if (!fs.existsSync(LOG_FILE)) return { posted: [] };
  return JSON.parse(fs.readFileSync(LOG_FILE, 'utf8'));
}
function isPosted(url) { return loadLog().posted.some(p => p.url === url); }
function markPosted(url, name, folder) {
  const log = loadLog();
  log.posted.push({ url, name, postedAt: new Date().toISOString().slice(0,10), folder });
  fs.writeFileSync(LOG_FILE, JSON.stringify(log, null, 2));
  console.log(`[log] Saved: ${name}`);
}

// ── Safe step: wraps any async op, throws a labelled error on timeout ─
async function safeStep(label, fn, ms = STEP_TIMEOUT) {
  return Promise.race([
    fn(),
    new Promise((_, rej) => setTimeout(() => rej(new Error(`TIMEOUT: ${label} (${ms}ms)`)), ms)),
  ]);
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
    if (isPosted(url)) { console.log(`[skip] Already posted: ${file}`); continue; }
    if (attempted.has(url)) { console.log(`[skip] Already attempted this run: ${file}`); continue; }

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
    await discardBtn.click().catch(() => {});
    await human.delay(800, 1200);
    console.log('[reset] Discarded open draft');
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
  console.log(`[reset] landed: ${url.slice(0, 100)}`);
  await page.evaluate(() => window.scrollTo(0, 0));
  await human.delay(1000, 1500);
}

// ── Tag person in image ───────────────────────────────────────────
// Returns true if Add was successfully clicked (tag panel auto-closes → don't call exitTagPanel)
// Returns false if we're still in the tag panel (caller must call exitTagPanel)
async function tagPersonInImage(page, profileUrl, realName, headline) {
  try {
    if (!realName) { console.log('[tag] No name, skipping'); return false; }
    console.log(`[tag] Tagging: ${realName}`);

    const tagBtn = page.locator('button').filter({ hasText: /^\s*Tag\s*$/ }).first();
    if (!await tagBtn.isVisible().catch(() => false)) {
      console.log('[tag] Tag button not visible, skipping');
      return false;
    }
    await tagBtn.click();
    await human.delay(1200, 1800);

    // Click face area
    const imageEl = page.locator('img[class*="media"], canvas, .media-editor img').first();
    const imgBox = await imageEl.boundingBox().catch(() => null);
    if (imgBox) {
      await page.mouse.click(imgBox.x + imgBox.width * 0.45, imgBox.y + imgBox.height * 0.3);
      await human.delay(1200, 1800);
    }

    // Type name in search
    const searchInput = page.locator('input[placeholder*="name"], input[placeholder*="Type"]').first();
    if (!await searchInput.isVisible().catch(() => false)) {
      console.log('[tag] Search input not visible');
      return false; // still in tag panel → caller exits
    }
    await searchInput.click();
    await page.keyboard.type(realName, { delay: 80 });
    await human.delay(15000, 17000); // wait for LinkedIn to load correct profile results

    // Get ALL result texts + HTML in ONE batch call
    // textContent for name/headline matching, innerHTML for slug (appears in href attrs)
    const resultSel = '[role="option"], li[class*="result"], li[class*="selectable"]';
    const [texts, htmls] = await Promise.all([
      page.locator(resultSel).evaluateAll(els => els.map(el => el.textContent || '')).catch(() => []),
      page.locator(resultSel).evaluateAll(els => els.map(el => el.innerHTML || '')).catch(() => []),
    ]);
    console.log(`[tag] ${texts.length} result(s)`);

    if (texts.length === 0) {
      console.log('[tag] No results');
      return false; // still in tag panel
    }

    const slug = profileUrl.split('/in/')[1]?.replace(/\/+$/, '') || '';
    let bestIdx = -1;
    let bestReason = '';

    if (texts.length === 1) {
      // Only 1 result — tag it
      bestIdx = 0;
      bestReason = 'only-result';
    } else {
      const nameLower = realName.toLowerCase();

      // Priority 1: slug in innerHTML (unique per person)
      for (let i = 0; i < texts.length; i++) {
        if (slug && (htmls[i] || '').toLowerCase().includes(slug.toLowerCase())) {
          bestIdx = i; bestReason = 'slug'; break;
        }
      }

      // Priority 2: headline match — profile headline vs result text
      if (bestIdx === -1 && headline) {
        // Use significant words from headline (skip short/common words)
        const headWords = headline.toLowerCase().split(/\s+/).filter(w => w.length > 3);
        if (headWords.length > 0) {
          for (let i = 0; i < texts.length; i++) {
            const t = texts[i].toLowerCase();
            if (!t.includes(nameLower)) continue;
            // Count how many headline words appear in the result
            const matches = headWords.filter(w => t.includes(w)).length;
            if (matches >= Math.min(2, headWords.length)) {
              bestIdx = i; bestReason = `headline(${matches}/${headWords.length})`; break;
            }
          }
        }
      }

      // Priority 3: unique 1st-degree connection with name
      if (bestIdx === -1) {
        const firstDegreeMatches = texts.reduce((acc, t, i) => {
          if (t.includes('1st') && t.toLowerCase().includes(nameLower)) acc.push(i);
          return acc;
        }, []);
        if (firstDegreeMatches.length === 1) {
          bestIdx = firstDegreeMatches[0];
          bestReason = 'name+1st-unique';
        }
      }
    }

    if (bestIdx === -1) {
      console.log(`[tag] ${texts.length} results — no confident match, clearing search + exiting tag`);
      // Clear search so dropdown closes → puts us back at face-click state
      // Then ONE Back click returns to media editor (avoids double-Back overshoot)
      await searchInput.fill('').catch(() => {});
      await human.delay(500, 800);
      return false; // caller will call exitTagPanel (1 Back click = straight to editor)
    }
    console.log(`[tag] Match idx=${bestIdx} (${bestReason}) among ${texts.length} results`);

    // Click in browser context — avoids stale elements
    const clicked = await page.locator(resultSel).evaluateAll((els, idx) => {
      if (els[idx]) { els[idx].click(); return true; }
      return false;
    }, bestIdx).catch(() => false);
    if (!clicked) {
      console.log('[tag] Result click failed');
      return false;
    }
    await human.delay(1000, 1500);

    const addBtn = page.getByRole('button', { name: 'Add' });
    const addEnabled = await addBtn.isEnabled({ timeout: 8000 }).catch(() => false);
    if (addEnabled) {
      await addBtn.click({ timeout: 3000 }).catch(() => {});
      await human.delay(1000, 1500);
      console.log(`[tag] ✅ Tagged (${bestReason}):`, realName);
      // LinkedIn auto-closes tag panel after Add → return true (don't call exitTagPanel)
      return true;
    } else {
      console.log(`[tag] Add button disabled (restricted)`);
      return false; // still in tag panel → caller exits
    }
  } catch (e) {
    console.log('[tag] Error:', e.message.slice(0, 80));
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
    await backBtn.click({ timeout: 3000 }).catch(() => {});
    console.log('[tag] Back → exited tag panel');
    await human.delay(1000, 1500);
  }
}

// ── Post one person ───────────────────────────────────────────────
async function postPerson(page, person) {
  console.log(`\nPosting: ${person.name}`);

  // 0. Fetch real LinkedIn name + headline BEFORE opening composer (clean page context)
  // Normalize URL: linkedin.com → www.linkedin.com (avoids CORS block from www. page)
  const normalizedUrl = person.url.replace('https://linkedin.com/', 'https://www.linkedin.com/');
  let realLinkedInName = null;
  let profileHeadline = null;
  try {
    const profileData = await safeStep('fetch-profile', () => page.evaluate(async (url) => {
      // Try Voyager API first — returns structured data including headline
      const slug = url.split('/in/')[1]?.replace(/\//g, '') || '';
      const csrfToken = (document.cookie.match(/JSESSIONID="?([^";]+)/) || [])[1] || '';
      try {
        const apiRes = await fetch(`/voyager/api/identity/dash/profiles?q=memberIdentity&memberIdentity=${slug}`, {
          headers: {
            'Accept': 'application/vnd.linkedin.normalized+json+2.1',
            'csrf-token': csrfToken,
          }
        });
        if (apiRes.ok) {
          const data = await apiRes.json();
          const p = (data?.included || []).find(x => x.headline !== undefined);
          if (p) return { name: `${p.firstName || ''} ${p.lastName || ''}`.trim(), headline: p.headline || null };
        }
      } catch (_) {}
      // Fallback: fetch profile HTML and parse meta tags
      const res = await fetch(url, { headers: { Accept: 'text/html' } });
      const html = await res.text();
      const ogMatch = html.match(/property="og:title" content="([^"]+)"/);
      const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
      const titleRaw = (titleMatch ? titleMatch[1] : '').replace(/\s*\|\s*LinkedIn\s*$/i, '').trim();
      return {
        og: ogMatch ? ogMatch[1].trim() : null,
        title: titleRaw && titleRaw !== 'LinkedIn' ? titleRaw : null,
      };
    }, normalizedUrl), 10000);

    // Voyager API returns { name, headline } directly
    // HTML fallback returns { og, title } with format "Name - Headline | LinkedIn"
    if (profileData?.headline !== undefined) {
      realLinkedInName = profileData.name || null;
      profileHeadline = profileData.headline || null;
    } else {
      const rawFull = profileData?.og || profileData?.title || '';
      const ogParts = rawFull.split(' | ')[0].split(' - ');
      realLinkedInName = ogParts[0].trim() || null;
      profileHeadline = ogParts.slice(1).join(' - ').trim() || null;
    }

    if (realLinkedInName) console.log(`[name] ${realLinkedInName}${profileHeadline ? ` | ${profileHeadline}` : ''} (from LinkedIn URL)`);
    else {
      realLinkedInName = person.name || null;
      console.log(`[name] URL fetch empty, using txt name as fallback: ${realLinkedInName}`);
    }
  } catch (e) {
    // Fall back to txt NAME field so tagging still has a chance
    realLinkedInName = person.name || null;
    console.log(`[name] fetch failed (${e.message.slice(0,40)}), using txt name: ${realLinkedInName}`);
  }

  // 1. Ensure clean admin page
  await safeStep('reset-page', () => resetToAdminPage(page), 25000);

  // 2. Click +Create
  console.log(`[post] current URL: ${page.url().slice(0, 90)}`);
  const createBtn = page.locator('button').filter({ hasText: /^\s*Create\s*$/ }).first();
  await safeStep('create-visible', () => createBtn.waitFor({ state: 'visible', timeout: 30000 }), 30000);
  await createBtn.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => {});
  await human.delay(400, 700);
  await createBtn.click({ timeout: 5000 });
  console.log('✅ +Create');
  await human.delay(2000, 3000);

  // 3. Start a post
  const startPost = page.locator('a, button, li, [role="menuitem"]').filter({ hasText: 'Start a post' }).first();
  await safeStep('start-post-visible', () => startPost.waitFor({ state: 'visible', timeout: STEP_TIMEOUT }));
  const startBox = await startPost.boundingBox();
  await page.mouse.move(startBox.x + startBox.width/2, startBox.y + startBox.height/2, { steps: 6 });
  await human.delay(200, 400);
  await startPost.click();
  console.log('✅ Start a post');
  await human.delay(1500, 2500);

  // 4. Upload image
  if (person.imagePath) {
    const addMedia = page.locator('button[aria-label="Add media"]');
    await safeStep('add-media-visible', () => addMedia.waitFor({ state: 'visible', timeout: STEP_TIMEOUT }));
    await addMedia.click();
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
        console.log('✅ Image uploaded (direct input)');
      } else {
        console.log('[upload] direct input: Next still disabled, trying filechooser...');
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
          console.log('✅ Image uploaded (filechooser)');
          await human.delay(2500, 3500);
        } catch (e) {
          console.log('[upload] filechooser failed:', e.message.slice(0, 60));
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
      await nextBtn.click();
      console.log('✅ Next');
    } else {
      // Tag panel may still be overlaying Next — force click via JS
      const clicked = await page.evaluate(() => {
        const btn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Next');
        if (btn) { btn.click(); return true; }
        return false;
      });
      if (!clicked) throw new Error('Next button not found');
      console.log('✅ Next (force-clicked)');
    }
    await human.delay(1500, 2500);
  }

  // 7. Type caption
  const editor = page.locator('[contenteditable="true"]').first();
  await safeStep('editor-visible', () => editor.waitFor({ state: 'visible', timeout: STEP_TIMEOUT }));
  await editor.click();
  await page.keyboard.type(person.caption, { delay: 65 + Math.random() * 50 });
  console.log('✅ Caption typed');
  await human.delay(1500, 2000);

  // 8. Post
  const postBtn = page.getByRole('button', { name: 'Post', exact: true });
  await safeStep('post-btn-visible', () => postBtn.waitFor({ state: 'visible', timeout: STEP_TIMEOUT }));
  await human.delay(1200, 2000);
  await postBtn.click();
  console.log('✅ POSTED');
  markPosted(person.url, person.name, person.folder);
  await human.delay(2000, 3000);

  // 9. Scroll 2-10 times (human reads feed after posting)
  const scrollCount = 2 + Math.floor(Math.random() * 9);
  console.log(`Scrolling ${scrollCount}x...`);
  for (let i = 0; i < scrollCount; i++) {
    await page.mouse.wheel(0, 100 + Math.random() * 140);
    await human.delay(600, 1800);
  }

  // 10. Back to top
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'smooth' }));
  await human.delay(1000, 1500);
  console.log('✅ Back to top');
}

// ── Main loop ─────────────────────────────────────────────────────
async function run() {
  const browser = await chromium.connectOverCDP('http://localhost:9229');
  const page = browser.contexts().flatMap(c => c.pages()).find(p => p.url().includes('linkedin.com'));
  if (!page) return console.log('LinkedIn not open. Open Silk → click LinkedIn first.');

  let count = 0;
  let skipped = 0;
  const attempted = new Set(); // prevent retrying the same person after a failure

  while (true) {
    const person = getNextPerson(attempted);
    if (!person) { console.log('\nAll posts done for today.'); break; }

    attempted.add(person.url);
    count++;
    console.log(`\n${'─'.repeat(50)}`);
    console.log(`Post ${count}: ${person.name}`);

    try {
      await postPerson(page, person);
    } catch (e) {
      console.log(`\n⚠️  SKIP: ${person.name} — ${e.message.slice(0, 120)}`);
      skipped++;
      try { await resetToAdminPage(page); } catch (_) {}
      await human.delay(3000, 5000);
      continue;
    }

    // Human pause between posts
    const pause = 3000 + Math.random() * 5000;
    console.log(`Pausing ${Math.round(pause/1000)}s before next post...`);
    await new Promise(r => setTimeout(r, pause));
  }

  console.log(`\nDone. Posted ${count - skipped} people. Skipped: ${skipped}.`);
}

run().catch(console.error);
