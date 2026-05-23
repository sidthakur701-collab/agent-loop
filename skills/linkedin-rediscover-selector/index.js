'use strict';
// linkedin-rediscover-selector — self-healing.
//
// When a path-executor step fails repeatedly (e.g. "Start a post" can't be
// clicked because LinkedIn changed the DOM), this skill:
//   1. Finds all visible elements whose textContent === stepName
//   2. Clicks each via page-side .click(), checks the expected post-state
//   3. Persists the winning selector + fallback to site-memory
//
// Inputs (via context):
//   _rediscoverStep:      the step.name to re-find (e.g. "Start a post")
//   _rediscoverExpected:  Playwright selector that should become visible
//                         after a successful click
//   _rediscoverTask:      task name in site-memory (e.g. "post-to-company-page")
//
// Output: returns true on successful rediscovery (memory updated), false otherwise.

const fs   = require('fs');
const path = require('path');

const MEMORY_FILE = path.join(__dirname, '..', '..', 'site-memories', 'linkedin.com.memory.json');

// Generate a stable CSS selector for an element identified by its tag + text.
// Strategy: prefer tag-based exact-text selector that path-executor can use.
function generateSelector(tag, text) {
  const safeTag = (tag || 'a').toLowerCase();
  const escaped = text.replace(/"/g, '\\"');
  return `${safeTag}:has-text("${escaped}")`;
}

function generateFallback(tag, text) {
  const safeTag = (tag || 'a').toLowerCase();
  const escaped = text.replace(/'/g, "\\'");
  return `[...document.querySelectorAll('${safeTag}, a, button, [role="menuitem"]')].find(el => /^\\s*${escaped.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$/.test((el.textContent||'').trim()))`;
}

async function findCandidates(page, stepName) {
  return page.evaluate((name) => {
    const visible = (el) => el.offsetParent !== null;
    const exactMatch = (el) => {
      const t = (el.textContent || '').trim();
      return t === name;
    };
    return [...document.querySelectorAll('a, button, [role="menuitem"], li')]
      .filter(visible)
      .filter(exactMatch)
      .slice(0, 8)
      .map((el, idx) => ({
        idx,
        tag: el.tagName.toLowerCase(),
        role: el.getAttribute('role') || null,
        ariaLabel: el.getAttribute('aria-label') || null,
        // Index path so we can re-find this exact element later
        // (used by the trial click loop)
      }));
  }, stepName);
}

async function clickCandidateByIndex(page, stepName, idx) {
  return page.evaluate(({ name, idx }) => {
    const visible = (el) => el.offsetParent !== null;
    const exactMatch = (el) => (el.textContent || '').trim() === name;
    const candidates = [...document.querySelectorAll('a, button, [role="menuitem"], li')]
      .filter(visible).filter(exactMatch);
    const el = candidates[idx];
    if (!el) return false;
    el.click();
    return true;
  }, { name: stepName, idx });
}

function writeMemoryUpdate(taskName, stepName, newSelector, newFallback) {
  const mem = JSON.parse(fs.readFileSync(MEMORY_FILE, 'utf8'));
  const task = mem?.tiny?.tasks?.find(t => t.name === taskName);
  if (!task) return false;
  let updated = false;
  for (const level of task.path || []) {
    for (const step of level.navigateTo || []) {
      if (step.name === stepName) {
        step.selector = newSelector;
        step.fallback = newFallback;
        updated = true;
      }
    }
  }
  if (!updated) return false;
  mem.lastUpdated = new Date().toISOString();
  mem.version = (mem.version || 0) + 1;
  fs.writeFileSync(MEMORY_FILE, JSON.stringify(mem, null, 2));
  return true;
}

async function run(page, context, h) {
  const stepName = context._rediscoverStep;
  const expected = context._rediscoverExpected;
  const taskName = context._rediscoverTask || 'post-to-company-page';

  if (!stepName || !expected) {
    console.log('[rediscover] missing context — need _rediscoverStep + _rediscoverExpected');
    return false;
  }

  console.log(`[rediscover] looking for new selector for "${stepName}"`);

  const candidates = await findCandidates(page, stepName);
  if (!candidates.length) {
    console.log(`[rediscover] no exact-text candidates found for "${stepName}"`);
    return false;
  }
  console.log(`[rediscover] ${candidates.length} candidate(s):`, candidates.map(c => `${c.tag}${c.role ? `[role=${c.role}]` : ''}`).join(', '));

  for (const cand of candidates) {
    console.log(`[rediscover] trying candidate ${cand.idx} — ${cand.tag}${cand.role ? `[role=${cand.role}]` : ''}`);
    const clicked = await clickCandidateByIndex(page, stepName, cand.idx);
    if (!clicked) continue;
    await h.delay(2000, 3000);

    // Check expected post-state
    const expectedVisible = await page.locator(expected).first()
      .isVisible({ timeout: 5000 }).catch(() => false);

    if (expectedVisible) {
      const newSelector = generateSelector(cand.tag, stepName);
      const newFallback = generateFallback(cand.tag, stepName);
      const saved = writeMemoryUpdate(taskName, stepName, newSelector, newFallback);
      console.log(`[rediscover] ✓ winner: ${cand.tag} — saved=${saved}`);
      console.log(`[rediscover] new selector: ${newSelector}`);
      return true;
    }

    console.log(`[rediscover] candidate ${cand.idx} did not produce expected state — undoing`);
    // Undo: press Escape, dismiss any draft, navigate back
    try { await page.keyboard.press('Escape'); } catch (_) {}
    await h.delay(600, 1000);
    const discard = page.locator('button').filter({ hasText: /^Discard$/ }).first();
    if (await discard.isVisible({ timeout: 1500 }).catch(() => false)) {
      await page.evaluate(() => {
        const b = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Discard');
        if (b) b.click();
      }).catch(() => {});
      await h.delay(800, 1200);
    }
    try { await page.keyboard.press('Escape'); } catch (_) {}
    await h.delay(800, 1200);
  }

  console.log(`[rediscover] no candidate produced expected state`);
  return false;
}

module.exports = { run };
