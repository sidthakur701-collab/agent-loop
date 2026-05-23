'use strict';
// eventbrite-list-events — scrape the organizer events admin listing.
// Returns context.events = [{ id, title, manageUrl }, ...]
//
// TODO (first-run iteration): the selectors below are best-effort guesses for
// Eventbrite's organizer events table. Run once, inspect the page, then tune.
// Eventbrite uses a React app — event cards are usually <a href="/manage/events/{id}/...">.

const STEP_TIMEOUT = 20000;

async function run(page, context, h) {
  // Make sure we're on the organizer events page. Path-executor should have
  // landed us here, but be defensive.
  const url = await page.url();
  if (!/eventbrite\.com\/(organizations|organizer)\/events/i.test(url)) {
    console.log(`[list-events] not on organizer events page (${url.slice(0, 60)}…) — navigating`);
    await page.evaluate(() => window.location.replace('https://www.eventbrite.com/organizations/events/'));
    await h.delay(5000, 7000);
  }

  // Wait for at least one event link to appear. The listing renders client-side.
  await page.waitForFunction(
    () => !!document.querySelector('a[href*="/manage/events/"]'),
    null,
    { timeout: STEP_TIMEOUT }
  ).catch(() => { throw new Error('eventbrite-list-events: no event links rendered'); });

  // Auto-scroll to force the list to paginate / lazy-load any virtualized rows.
  for (let i = 0; i < 6; i++) {
    await h.scrollWheel(page, 600);
    await h.delay(400, 700);
  }
  await page.evaluate(() => window.scrollTo(0, 0));
  await h.delay(400, 700);

  const events = await page.evaluate(() => {
    const seen = new Map();
    const links = document.querySelectorAll('a[href*="/manage/events/"]');
    for (const a of links) {
      const m = a.href.match(/\/manage\/events\/(\d+)/);
      if (!m) continue;
      const id = m[1];
      if (seen.has(id)) continue;

      // The link text is sometimes the title, sometimes a generic "Manage"
      // button. Walk up to find a card root and read the most title-like text.
      let title = (a.textContent || '').trim();
      if (!title || /^manage$/i.test(title) || title.length < 3) {
        const card = a.closest('[data-testid], li, article, div[role="row"]') || a.parentElement;
        if (card) {
          const candidate = card.querySelector('h1, h2, h3, [data-testid*="title" i], [class*="title" i]');
          if (candidate) title = (candidate.textContent || '').trim();
        }
      }

      seen.set(id, {
        id,
        title: title || `(event ${id})`,
        manageUrl: `https://www.eventbrite.com/manage/events/${id}/details`,
      });
    }
    return [...seen.values()];
  });

  console.log(`[list-events] found ${events.length} events`);
  context.events = events;
  return true;
}

module.exports = { run };
