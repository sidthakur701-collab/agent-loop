'use strict';
// linkedin-type-caption — click caption editor, type caption. The composer
// must already be at the caption stage (Post button visible).
// Caption file format uses plain text — @mentions, if needed, are written
// as plain "@First Name" and not auto-resolved (Loop historically posts
// without LinkedIn @mention autocomplete inside the caption).

const STEP_TIMEOUT = 20000;

function safeStep(label, fn, ms = STEP_TIMEOUT) {
  return Promise.race([
    fn(),
    new Promise((_, rej) => setTimeout(() => rej(new Error(`TIMEOUT: ${label} (${ms}ms)`)), ms)),
  ]);
}

async function run(page, context, h) {
  const caption = context.caption;
  if (!caption) throw new Error('linkedin-type-caption: caption is empty');

  const postBtnCheck = page.getByRole('button', { name: 'Post', exact: true });
  const inCaptionStage = await postBtnCheck.isVisible({ timeout: 5000 }).catch(() => false);
  if (!inCaptionStage) throw new Error('linkedin-type-caption: caption stage not reached');

  const editor = page.locator(
    '.ql-editor[contenteditable="true"], ' +
    'div.editor-content[contenteditable="true"], ' +
    'div[data-placeholder][contenteditable="true"], ' +
    'div.share-creation-state__text-editor [contenteditable="true"]'
  ).first();
  const editorFound  = await editor.isVisible({ timeout: 5000 }).catch(() => false);
  const activeEditor = editorFound ? editor : page.locator('[contenteditable="true"]').last();

  await safeStep('editor-visible', () => activeEditor.waitFor({ state: 'visible', timeout: STEP_TIMEOUT }));
  await h.clickLocator(page, activeEditor);
  await h.delay(400, 700);
  await h.typeText(page, caption);
  console.log('[caption] ✅ typed');
  await h.delay(1500, 2000);
  return true;
}

module.exports = { run };
