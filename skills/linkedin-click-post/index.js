'use strict';
// linkedin-click-post — click Post button and verify publish.
// Verification: composer dialog closes OR URL gains share param OR success toast.
// Writes context._verified for the loop to record.

const STEP_TIMEOUT = 20000;

function safeStep(label, fn, ms = STEP_TIMEOUT) {
  return Promise.race([
    fn(),
    new Promise((_, rej) => setTimeout(() => rej(new Error(`TIMEOUT: ${label} (${ms}ms)`)), ms)),
  ]);
}

async function run(page, context, h) {
  const postBtn = page.getByRole('button', { name: 'Post', exact: true });
  await safeStep('post-btn-visible', () => postBtn.waitFor({ state: 'visible', timeout: STEP_TIMEOUT }));

  await h.delay(1200, 2000);
  await h.clickLocator(page, postBtn);
  console.log('[post] clicked — verifying...');

  let verified = false;
  const VERIFY_MS = 25000; // bumped from 12s — LinkedIn UI is sometimes slow to close dialog / show toast
  try {
    await Promise.race([
      page.locator('[role="dialog"]').waitFor({ state: 'hidden', timeout: VERIFY_MS }),
      page.waitForFunction(() => window.location.search.includes('share'), { timeout: VERIFY_MS }),
      page.locator('[data-test-artdeco-toast-item]').first().waitFor({ state: 'visible', timeout: VERIFY_MS }),
    ]);
    verified = true;
  } catch (_) {
    verified = false;
  }

  await h.delay(2000, 3000);
  context._verified = verified;
  return verified;
}

module.exports = { run };
