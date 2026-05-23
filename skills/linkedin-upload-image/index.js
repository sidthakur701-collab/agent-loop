'use strict';
// linkedin-upload-image — open Add media, set file via 3 strategies:
//   1. setInputFiles on the hidden #media-editor-file-selector__file-input
//   2. filechooser interceptor before clicking "Upload from computer"
//   3. setInputFiles on any input[type="file"] (selector drift fallback)
// Leaves the page in the media editor. If hasTag is false, clicks Next.

const STEP_TIMEOUT = 20000;

function safeStep(label, fn, ms = STEP_TIMEOUT) {
  return Promise.race([
    fn(),
    new Promise((_, rej) => setTimeout(() => rej(new Error(`TIMEOUT: ${label} (${ms}ms)`)), ms)),
  ]);
}

async function run(page, context, h) {
  const imagePath = context.imagePath;
  if (!imagePath) return false;

  // 1. Confirm composer dialog is actually open before hunting for Add media.
  //    LinkedIn's "Start a post" click occasionally fails to open the composer
  //    (menu closes mid-click). Recovery in 3 layers: (a) just wait, (b) retry
  //    "Start a post" if menu still visible, (c) reopen via Create → Start a post.
  const dialog = page.locator('[role="dialog"]').first();
  async function dialogVisible(ms) {
    return dialog.waitFor({ state: 'visible', timeout: ms }).then(() => true).catch(() => false);
  }
  let composerOpen = await dialogVisible(6000);

  if (!composerOpen) {
    const startPostSel = '[role="menuitem"]:has-text("Start a post"), li:has-text("Start a post"), a:has-text("Start a post"), button:has-text("Start a post")';
    const startPost = page.locator(startPostSel).first();
    if (await startPost.isVisible({ timeout: 1500 }).catch(() => false)) {
      console.log('[upload] composer not visible — retrying Start a post');
      await h.clickLocator(page, startPost);
      await h.delay(2000, 3000);
      composerOpen = await dialogVisible(8000);
    }
  }
  if (!composerOpen) {
    // Menu and composer both gone — full reopen via Create
    console.log('[upload] composer + menu gone — reopening via Create');
    const createBtn = page.locator('button').filter({ hasText: /^\s*Create\s*$/ }).first();
    if (await createBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
      await h.clickLocator(page, createBtn);
      await h.delay(2500, 3500);
      const startPost2 = page.locator(
        '[role="menuitem"]:has-text("Start a post"), li:has-text("Start a post"), a:has-text("Start a post"), button:has-text("Start a post")'
      ).first();
      if (await startPost2.isVisible({ timeout: 5000 }).catch(() => false)) {
        await h.clickLocator(page, startPost2);
        await h.delay(2500, 3500);
        composerOpen = await dialogVisible(8000);
      }
    }
  }
  if (!composerOpen) throw new Error('linkedin-upload-image: composer dialog did not open');

  // 2. Add media button — bumped to 30s (slower on heavier accounts/sessions)
  const addMedia = page.locator(
    'button[aria-label="Add media"], button[aria-label*="photo or video" i], ' +
    'button[aria-label*="Add a photo" i], button[aria-label*="Upload media" i]'
  ).first();
  await safeStep('add-media-visible', () => addMedia.waitFor({ state: 'visible', timeout: 30000 }), 30000);
  await h.clickLocator(page, addMedia);
  await h.delay(2500, 3500);

  // 3. Wait for the upload UI to actually appear before running strategies.
  //    LinkedIn occasionally takes 5-8s to render the file input after Add media
  //    click. Race: file input attached, "Upload from computer" button visible,
  //    OR any input[type=file] present. Whichever wins, we know we're ready.
  await Promise.race([
    page.locator('#media-editor-file-selector__file-input').waitFor({ state: 'attached', timeout: 10000 }).catch(() => null),
    page.getByRole('button', { name: 'Upload from computer' }).waitFor({ state: 'visible', timeout: 10000 }).catch(() => null),
    page.locator('input[type="file"]').first().waitFor({ state: 'attached', timeout: 10000 }).catch(() => null),
  ]);
  await h.delay(500, 1000);

  let uploaded = false;

  // Strategy 1: hidden input direct
  const fileInput = page.locator('#media-editor-file-selector__file-input');
  const inputReady = await fileInput.waitFor({ state: 'attached', timeout: 8000 }).then(() => true).catch(() => false);
  if (inputReady) {
    await fileInput.setInputFiles(imagePath);
    await page.evaluate(() => {
      const i = document.getElementById('media-editor-file-selector__file-input');
      if (i) {
        i.dispatchEvent(new Event('change', { bubbles: true }));
        i.dispatchEvent(new Event('input',  { bubbles: true }));
      }
    });
    await h.delay(2500, 3500);
    const nextEnabled = await page.getByRole('button', { name: 'Next' }).isEnabled().catch(() => false);
    if (nextEnabled) {
      uploaded = true;
      console.log('[upload] ✓ Strategy 1: direct input');
    }
  }

  // Strategy 2: filechooser interceptor
  if (!uploaded) {
    const uploadBtn = page.getByRole('button', { name: 'Upload from computer' });
    if (await uploadBtn.isVisible().catch(() => false)) {
      try {
        const [chooser] = await Promise.all([
          page.waitForEvent('filechooser', { timeout: 10000 }),
          uploadBtn.click(),
        ]);
        await chooser.setFiles(imagePath);
        await h.delay(2500, 3500);
        uploaded = true;
        console.log('[upload] ✓ Strategy 2: filechooser');
      } catch (e) {
        await page.keyboard.press('Escape').catch(() => {});
        await h.delay(800, 1200);
      }
    }
  }

  // Strategy 3: any file input on the page
  if (!uploaded) {
    try {
      const anyInput = page.locator('input[type="file"]').first();
      const ready = await anyInput.waitFor({ state: 'attached', timeout: 6000 }).then(() => true).catch(() => false);
      if (ready) {
        await anyInput.setInputFiles(imagePath);
        await h.delay(2500, 3500);
        const nextEnabled = await page.getByRole('button', { name: 'Next' }).isEnabled().catch(() => false);
        if (nextEnabled) {
          uploaded = true;
          console.log('[upload] ✓ Strategy 3: any input');
        }
      }
    } catch (_) {}
  }

  if (!uploaded) {
    // Diagnostic dump — capture page state so we can fix the underlying cause
    try {
      const diag = await page.evaluate(() => ({
        url:             location.href,
        dialogVisible:   !!document.querySelector('[role="dialog"]'),
        fileInputs:      document.querySelectorAll('input[type="file"]').length,
        targetFileInput: !!document.getElementById('media-editor-file-selector__file-input'),
        uploadButton:    !!Array.from(document.querySelectorAll('button')).find(b => /Upload from computer/i.test(b.textContent)),
        visibleButtons:  Array.from(document.querySelectorAll('button')).filter(b => b.offsetParent !== null).map(b => (b.getAttribute('aria-label') || b.textContent || '').trim().slice(0, 60)).filter(Boolean).slice(0, 20),
      }));
      console.log('[upload] DIAG:', JSON.stringify(diag));
    } catch (e) {
      console.log('[upload] DIAG capture failed:', e.message.slice(0, 80));
    }
    throw new Error('linkedin-upload-image: all strategies failed');
  }
  await h.delay(500, 1000);

  // If tagging is next, leave the page in the media editor for the tag skill.
  // Otherwise, advance to the caption editor now.
  if (!context.hasTag) {
    const nextBtn = page.getByRole('button', { name: 'Next' });
    if (await nextBtn.isVisible({ timeout: 5000 }).catch(() => false)) {
      await h.clickLocator(page, nextBtn);
    } else {
      const clicked = await page.evaluate(() => {
        const b = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Next');
        if (b) { b.click(); return true; } return false;
      });
      if (!clicked) throw new Error('linkedin-upload-image: Next not found after upload');
    }
    await h.delay(1500, 2500);
  }
  return true;
}

module.exports = { run };
