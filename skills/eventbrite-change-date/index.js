'use strict';
// eventbrite-change-date — open one event's edit screen, set new start date,
// save. Expects:
//   context.event           = { id, title, manageUrl }
//   context.normalizedDate  = { start: Date, end?: Date }
//
// TODO (first-run iteration): Eventbrite's date inputs vary by event type
// (single, recurring, multi-day). Selectors here target the most common
// "single event basic info" layout. Tune after first run.

const STEP_TIMEOUT = 25000;

function pad(n) { return String(n).padStart(2, '0'); }

// Eventbrite's typeable format is usually MM/DD/YYYY for the date field
// and 12-hour h:mm AM/PM for time. We produce both.
function formatDate(d) {
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())}/${d.getFullYear()}`;
}
function formatTime(d) {
  let h = d.getHours();
  const m = d.getMinutes();
  const ampm = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  return `${h}:${pad(m)} ${ampm}`;
}

async function clearAndType(page, locator, value, h) {
  await h.clickLocator(page, locator);
  await h.delay(200, 400);
  // Select-all then type — works for both <input> and contenteditable.
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
  await h.delay(100, 200);
  await page.keyboard.press('Delete');
  await h.delay(150, 300);
  await h.typeText(page, value);
  await h.delay(200, 400);
  await page.keyboard.press('Tab');
  await h.delay(400, 700);
}

async function run(page, context, h) {
  const ev = context.event;
  if (!ev?.id) throw new Error('eventbrite-change-date: context.event.id missing');
  if (!context.normalizedDate?.start) throw new Error('eventbrite-change-date: context.normalizedDate.start missing');

  const start = context.normalizedDate.start;
  const end   = context.normalizedDate.end;

  console.log(`[change-date] → ${ev.title} (${ev.id})`);
  await page.evaluate(u => window.location.replace(u), ev.manageUrl);
  await h.delay(5000, 7000);

  // The event basic-info / details page may live at /details or /basic-info.
  // If we landed on a dashboard with an "Edit" CTA, click it.
  const editBtn = page.locator(
    'a:has-text("Edit"), button:has-text("Edit"), a[href*="/edit"]'
  ).first();
  if (await editBtn.isVisible({ timeout: 4000 }).catch(() => false)) {
    await h.clickLocator(page, editBtn);
    await h.delay(3500, 5000);
  }

  // Find the start-date input. Common patterns in Eventbrite's editor:
  //   input[name="start.date"], input[aria-label*="Start date" i], input[data-spec*="start-date"]
  const startDateInput = page.locator([
    'input[name="start.date"]',
    'input[name="startDate"]',
    'input[aria-label*="Start date" i]',
    'input[data-spec*="start-date" i]',
    'input[data-automation*="start-date" i]',
    'input[placeholder*="Start date" i]',
  ].join(', ')).first();

  const found = await startDateInput.isVisible({ timeout: STEP_TIMEOUT }).catch(() => false);
  if (!found) throw new Error('eventbrite-change-date: start-date input not found');

  await clearAndType(page, startDateInput, formatDate(start), h);
  console.log(`[change-date] start date → ${formatDate(start)}`);

  // Start-time (optional — only set if the source time has non-midnight)
  if (start.getHours() !== 0 || start.getMinutes() !== 0) {
    const startTimeInput = page.locator([
      'input[name="start.time"]',
      'input[name="startTime"]',
      'input[aria-label*="Start time" i]',
      'input[data-spec*="start-time" i]',
    ].join(', ')).first();
    if (await startTimeInput.isVisible({ timeout: 3000 }).catch(() => false)) {
      await clearAndType(page, startTimeInput, formatTime(start), h);
      console.log(`[change-date] start time → ${formatTime(start)}`);
    }
  }

  // End date (only if caller passed one — otherwise leave Eventbrite's default
  // end alone; it usually auto-shifts to keep duration).
  if (end) {
    const endDateInput = page.locator([
      'input[name="end.date"]',
      'input[name="endDate"]',
      'input[aria-label*="End date" i]',
      'input[data-spec*="end-date" i]',
    ].join(', ')).first();
    if (await endDateInput.isVisible({ timeout: 3000 }).catch(() => false)) {
      await clearAndType(page, endDateInput, formatDate(end), h);
      console.log(`[change-date] end date → ${formatDate(end)}`);
    }
  }

  // Save. Eventbrite labels this "Save changes" or "Save and continue".
  const saveBtn = page.locator([
    'button:has-text("Save changes")',
    'button:has-text("Save and continue")',
    'button:has-text("Save")',
    'button[type="submit"]',
  ].join(', ')).first();
  if (!(await saveBtn.isVisible({ timeout: 5000 }).catch(() => false))) {
    throw new Error('eventbrite-change-date: Save button not found');
  }
  await h.clickLocator(page, saveBtn);
  await h.delay(4000, 6000);

  // Verification: look for a toast or saved indicator. Best-effort — if absent,
  // we still consider it a tentative success but flag _verified=false.
  const toast = page.locator(
    '[role="status"]:has-text("saved"), [role="alert"]:has-text("saved"), :text("Changes saved")'
  ).first();
  const verified = await toast.isVisible({ timeout: 6000 }).catch(() => false);
  context._verified = verified;
  console.log(verified ? '[change-date] ✓ saved' : '[change-date] ⚠ saved (unverified)');
  return true;
}

module.exports = { run };
