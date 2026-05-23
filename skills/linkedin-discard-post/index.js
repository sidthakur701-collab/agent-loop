'use strict';
// linkedin-discard-post — recovery skill, idempotent.
// Closes any open LinkedIn composer and discards any in-progress draft.
// Safe to call when nothing is open. Always returns; never throws.
//
// Layers (each is a no-op if its target isn't visible):
//   1. Click composer "Dismiss"/close (×) button if present
//   2. Press Escape if a dialog is still open
//   3. Click "Discard" button on the "Save this post as a draft?" confirmation
//   4. Final Escape to clear any remaining overlay
//   5. Dismiss ?share=true success banner if it lingers after a partial post

async function run(page, context, h) {
  let actions = 0;

  // Step 1: try the composer's explicit close button
  const composerClose = page.locator(
    '[role="dialog"] button[aria-label*="Dismiss" i], [role="dialog"] button[aria-label*="Close" i]'
  ).first();
  if (await composerClose.isVisible({ timeout: 800 }).catch(() => false)) {
    await h.clickLocator(page, composerClose).catch(() => {});
    actions++;
    await h.delay(600, 1000);
  }

  // Step 2: Escape (closes most modals if step 1 didn't fire)
  try { await page.keyboard.press('Escape'); actions++; } catch (_) {}
  await h.delay(600, 1000);

  // Step 3: confirm Discard if "Save draft?" appeared
  const discardBtn = page.locator('button').filter({ hasText: /^\s*Discard\s*$/ }).first();
  if (await discardBtn.isVisible({ timeout: 2500 }).catch(() => false)) {
    await h.clickLocator(page, discardBtn).catch(() => {});
    actions++;
    await h.delay(800, 1200);
  }

  // Step 4: final Escape to clear any leftover overlay
  try { await page.keyboard.press('Escape'); } catch (_) {}
  await h.delay(400, 700);

  // Step 5: ?share=true success banner — LinkedIn appends this after a successful
  // post AND sometimes after a navigation glitch; either way, dismiss so the
  // next Create click isn't intercepted.
  const url = await page.url().catch(() => '');
  if (url.includes('share=true')) {
    const dismiss = page.getByRole('button', { name: 'Dismiss' }).first();
    if (await dismiss.isVisible({ timeout: 2000 }).catch(() => false)) {
      await h.clickLocator(page, dismiss).catch(() => {});
      actions++;
      await h.delay(1500, 2500);
    }
  }

  console.log(`[discard] cleanup done (${actions} action${actions === 1 ? '' : 's'})`);
  return true;
}

module.exports = { run };
