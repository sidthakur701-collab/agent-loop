'use strict';
// linkedin-poster — orchestrator for posting to a LinkedIn company page.
// Reads config (companyId, sourceFolder, speed, checkpoint+skills) and for
// each .txt file in the source folder: walks the site-memory tiny path to
// open the composer, runs the configured skill chain, logs result.

const fs   = require('fs');
const path = require('path');

const pathExecutor = require('../../core/path-executor');

const STEP_TIMEOUT     = 20000;
const MAX_CONSEC_FAILS = 3;
const MAX_TOTAL_SKIPS  = 6;

// ── Lock file ────────────────────────────────────────────────────────────────
const LOCK_FILE = path.join(__dirname, '.linkedin-poster.lock');
if (fs.existsSync(LOCK_FILE)) {
  const pid = fs.readFileSync(LOCK_FILE, 'utf8').trim();
  let alive = false;
  try { process.kill(Number(pid), 0); alive = true; } catch (_) {}
  if (alive) {
    console.error(`🔒 linkedin-poster already running (PID ${pid})`);
    process.exit(1);
  }
  fs.unlinkSync(LOCK_FILE);
}
fs.writeFileSync(LOCK_FILE, String(process.pid));
process.on('exit', () => { try { fs.unlinkSync(LOCK_FILE); } catch (_) {} });

// ── Config + log helpers ─────────────────────────────────────────────────────
const TODAY      = new Date().toISOString().slice(0, 10);
const LOGS_DIR   = path.join(__dirname, '..', '..', 'logs');
const ATTEMPTED  = path.join(LOGS_DIR, `.loop-attempted-${TODAY}.json`);

// Prune yesterday's attempted files
try {
  if (fs.existsSync(LOGS_DIR)) {
    fs.readdirSync(LOGS_DIR)
      .filter(f => f.startsWith('.loop-attempted-') && !f.includes(TODAY))
      .forEach(f => { try { fs.unlinkSync(path.join(LOGS_DIR, f)); } catch (_) {} });
  }
} catch (_) {}

function loadConfig() {
  const f = path.join(__dirname, 'linkedin-poster.config.json');
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
}

function resolveFolder(p) { return p.replace('{TODAY}', TODAY); }

function loadAttempted() {
  try {
    if (fs.existsSync(ATTEMPTED)) return new Set(JSON.parse(fs.readFileSync(ATTEMPTED, 'utf8')));
  } catch (_) {}
  return new Set();
}
function saveAttempted(set) {
  fs.mkdirSync(LOGS_DIR, { recursive: true });
  fs.writeFileSync(ATTEMPTED, JSON.stringify([...set]));
}

function slugOf(url) {
  if (!url) return null;
  const m = url.match(/linkedin\.com\/in\/([^/?&#\s]+)/i);
  return m ? m[1].toLowerCase() : null;
}
function normalizeUrl(url) {
  const s = slugOf(url);
  return s ? `https://www.linkedin.com/in/${s}/` : url;
}

function loadLog(file) {
  try { if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) {}
  return { posted: [] };
}
function isPosted(url, file) {
  const s = slugOf(url);
  return loadLog(file).posted.some(p => {
    if (s && slugOf(p.url) === s) return true;
    if (!s && normalizeUrl(p.url) === normalizeUrl(url)) return true;
    return false;
  });
}
function markPosted(url, name, folder, verified, file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const data = loadLog(file);
  data.posted.push({ url: normalizeUrl(url), name, postedAt: TODAY, folder, verified });
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
  console.log(`[log] Saved${verified ? '' : ' (UNVERIFIED)'}: ${name}`);
}
function writeRunLog(entry) {
  const f = path.join(LOGS_DIR, 'run-log.json');
  fs.mkdirSync(LOGS_DIR, { recursive: true });
  let data = { runs: [] };
  try { if (fs.existsSync(f)) data = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) {}
  data.runs.unshift({ ...entry, ts: new Date().toISOString() });
  if (data.runs.length > 500) data.runs = data.runs.slice(0, 500);
  fs.writeFileSync(f, JSON.stringify(data, null, 2));
}

// ── .txt parsing ─────────────────────────────────────────────────────────────
function parseTxt(file) {
  const content = fs.readFileSync(file, 'utf8');
  const url     = content.match(/LINKEDIN URL:\s*(https?:\/\/\S+)/i);
  const name    = content.match(/NAME:\s*(.+)/i);
  const caption = content.match(/CAPTION:\s*([\s\S]+?)(?=TAGGING:|$)/i);
  return {
    url:     url     ? url[1].trim()     : null,
    name:    name    ? name[1].trim()    : null,
    caption: caption ? caption[1].trim() : null,
  };
}

function getNextProfile(folder, attempted, logFile) {
  if (!fs.existsSync(folder)) return null;
  const files = fs.readdirSync(folder)
    .filter(f => f.endsWith('.txt') && !f.startsWith('00-'))
    .sort();
  for (const file of files) {
    const parsed = parseTxt(path.join(folder, file));
    if (!parsed.url) continue;
    if (isPosted(parsed.url, logFile)) { console.log(`[skip] posted: ${file}`); continue; }
    if (attempted.has(parsed.url))     { console.log(`[skip] attempted: ${file}`); continue; }
    const img = path.join(folder, file.replace('.txt', '.jpg'));
    return {
      name:      parsed.name,
      url:       parsed.url,
      caption:   parsed.caption || '',
      imagePath: fs.existsSync(img) ? img : null,
      folder,
      file,
    };
  }
  return null;
}

// ── Recovery ─────────────────────────────────────────────────────────────────
async function resetToAdmin(page, companyPageUrl, h) {
  try { await page.keyboard.press('Escape'); await h.delay(800, 1200); } catch (_) {}
  const discard = page.locator('button').filter({ hasText: /^Discard$/ }).first();
  if (await discard.isVisible({ timeout: 2000 }).catch(() => false)) {
    await h.clickLocator(page, discard);
    await h.delay(800, 1200);
  }
  try { await page.keyboard.press('Escape'); await h.delay(500, 800); } catch (_) {}
  await page.evaluate(() => window.location.replace('https://www.linkedin.com/feed/')).catch(() => {});
  await h.delay(3500, 5000);
  await page.evaluate(u => window.location.replace(u), companyPageUrl).catch(() => {});
  await h.delay(5000, 7000);
}

// ── Natural scroll between posts ─────────────────────────────────────────────
async function scrollFeed(page, h) {
  const count = 2 + Math.floor(Math.random() * 9);
  console.log(`[scroll] ${count}x...`);
  for (let i = 0; i < count; i++) {
    await h.scrollWheel(page, 80 + Math.random() * 160);
    await h.idleDrift(page, 800 + Math.random() * 1400);
    if (Math.random() < 0.3) {
      await h.scrollWheel(page, -(30 + Math.random() * 60));
      await h.delay(400, 900);
    }
  }
  const up = 3 + Math.floor(Math.random() * 4);
  for (let i = 0; i < up; i++) {
    await h.scrollWheel(page, -(140 + Math.random() * 100));
    await h.delay(150, 400);
  }
}

// ── Skill runner ─────────────────────────────────────────────────────────────
function safeStep(label, fn, ms = STEP_TIMEOUT) {
  return Promise.race([
    fn(),
    new Promise((_, rej) => setTimeout(() => rej(new Error(`TIMEOUT: ${label} (${ms}ms)`)), ms)),
  ]);
}

async function runSkills(page, context, skills, h) {
  // NOTE: no shouldStop check between skills — once a profile is in flight, we
  // ALWAYS complete the full skill chain. Half-finished chains leave LinkedIn
  // drafts open and corrupt the next attempt. Stop is honored only between
  // posts, in the outer while loop.
  for (const skillName of skills) {
    const dir = path.join(__dirname, '..', '..', 'skills', skillName);
    let skill;
    try { skill = require(dir); } catch (e) {
      console.warn(`[loop] skill missing: ${skillName} — ${e.message}`);
      continue;
    }
    if (typeof skill.run !== 'function') continue;
    console.log(`→ ${skillName}`);
    await safeStep(skillName, () => skill.run(page, context, h), 180000);
  }
}

// ── Main ─────────────────────────────────────────────────────────────────────
const SPEED = {
  fast: { min: 0,      max: 5000 },
  mid:  { min: 30000,  max: 60000 },
  slow: { min: 120000, max: 180000 },
};

async function run({ bridge, human, shouldStop, params = {} }) {
  const cfg = { ...loadConfig(), ...params };
  if (!cfg || !cfg.companyPageUrl) throw new Error('linkedin-poster: missing config');

  const companyPageUrl = cfg.companyPageUrl;
  const companyId      = cfg.companyId;
  const sourceFolder   = cfg.sourceFolder;
  const logFile        = cfg.logFile || path.join(__dirname, '..', '..', 'posted-log.json');
  const folder         = resolveFolder(sourceFolder);

  // Human helpers under the names skills use
  const h = require('../../skills/human-mimicry');

  console.log(`\n[linkedin-poster] ──────────────`);
  console.log(`[linkedin-poster] Checkpoint: ${cfg.checkpointLabel || cfg.checkpoint}`);
  console.log(`[linkedin-poster] Company:    ${companyPageUrl}`);
  console.log(`[linkedin-poster] Folder:     ${folder}`);
  console.log(`[linkedin-poster] Log:        ${logFile}`);
  console.log(`[linkedin-poster] Skills:     ${cfg.skills.join(' → ')}`);
  console.log(`[linkedin-poster] Speed:      ${cfg.speed || 'slow'}\n`);

  const page = await bridge.getActivePage('linkedin.com');
  let currentUrl = await page.url();
  if (!currentUrl.includes('linkedin.com')) {
    await page.goto('https://www.linkedin.com/feed/', { waitUntil: 'domcontentloaded' });
    await h.delay(3000, 4000);
    currentUrl = await page.url();
  }
  if (['/login', '/authwall', '/checkpoint', '/signup'].some(r => currentUrl.includes(r))) {
    throw new Error('Not logged in to LinkedIn. Open Agent Loop and log in, then re-run.');
  }

  const attempted   = loadAttempted();
  let consecFails   = 0;
  let totalSkipped  = 0;
  let totalPosted   = 0;
  // Self-healing — track per-step fail count + already-rediscovered set so
  // we only attempt rediscovery once per step per worker session.
  const stepFails       = new Map();   // stepName → consecutive fail count
  const rediscoveredSet = new Set();   // stepName already rediscovered (avoid loops)

  function classifyFailure(errMsg) {
    if (!errMsg) return null;
    // path-executor errors: "could not find <stepName>"
    const m1 = errMsg.match(/could not find "([^"]+)"/);
    if (m1) return { stepName: m1[1], expected: null };
    // upload-image error after Start a post click missed composer
    if (/composer dialog did not open/i.test(errMsg)) {
      return { stepName: 'Start a post', expected: '[role="dialog"] [contenteditable]' };
    }
    return null;
  }

  // Map step name → Playwright selector that should be visible after a
  // successful click (used by rediscovery to verify candidates).
  const EXPECTED_AFTER = {
    'Create button': '[role="menuitem"], a:has-text("Start a post"), button:has-text("Add a video")',
    'Start a post':  '[role="dialog"] [contenteditable]',
  };

  async function maybeRediscover(failedStep) {
    if (!failedStep) return false;
    if (rediscoveredSet.has(failedStep.stepName)) return false;
    const count = stepFails.get(failedStep.stepName) || 0;
    if (count < 2) return false;
    const expected = failedStep.expected || EXPECTED_AFTER[failedStep.stepName];
    if (!expected) return false;
    console.log(`[loop] ${count} fails on "${failedStep.stepName}" — invoking self-healing rediscovery`);
    rediscoveredSet.add(failedStep.stepName);
    try {
      const rediscover = require('../../skills/linkedin-rediscover-selector');
      const ok = await rediscover.run(page, {
        _rediscoverStep:     failedStep.stepName,
        _rediscoverExpected: expected,
        _rediscoverTask:     'post-to-company-page',
      }, h);
      return ok;
    } catch (e) {
      console.log(`[loop] rediscovery threw: ${e.message.slice(0, 80)}`);
      return false;
    }
  }

  while (true) {
    // Stop is checked here (between posts) — never mid-skill chain.
    if (shouldStop?.()) { console.log('\n[loop] stop requested — exiting before next post'); break; }
    const profile = getNextProfile(folder, attempted, logFile);
    if (!profile) { console.log('\n✓ All profiles done.'); break; }

    attempted.add(profile.url);
    saveAttempted(attempted);
    console.log(`\n${'─'.repeat(50)}`);
    console.log(`Next: ${profile.name}`);

    const context = {
      ...profile,
      domain:         'linkedin.com',
      taskName:       'post-to-company-page',
      companyId,
      companyPageUrl,
      hasTag:         !!cfg.hasTag,
      hasImage:       !!cfg.hasImage,
      hasCaption:     !!cfg.hasCaption,
    };

    try {
      // Prefetch phase — runs BEFORE path-executor so skills can use a clean /feed/
      // page context. LinkedIn's Voyager API returns 403 once the composer is open,
      // so profile fetches must happen here.
      if (cfg.prefetchSkills?.length) {
        await runSkills(page, context, cfg.prefetchSkills, h);
      }
      await safeStep('path', () => pathExecutor.run(page, context, human), 90000);
      await runSkills(page, context, cfg.skills, h);
      const verified = context._verified ?? false;
      markPosted(profile.url, profile.name, profile.folder, verified, logFile);
      writeRunLog({ status: verified ? 'verified' : 'unverified', name: profile.name, url: profile.url });
      console.log(verified ? `✓ POSTED: ${profile.name}` : `⚠ Unverified: ${profile.name}`);
      consecFails = 0;
      stepFails.clear(); // success → reset per-step fail tracking
      totalPosted++;
      await scrollFeed(page, h).catch(() => {});

      if (totalPosted % 15 === 0) {
        const breakSec = 180 + Math.floor(Math.random() * 60);
        console.log(`\n☕ break: ${Math.round(breakSec / 60)}min`);
        await h.delay(breakSec * 1000, breakSec * 1000);
      }

      if (shouldStop?.()) { console.log('\n[loop] stopped after post'); break; }

      // ── Stop-at-N: self-stop when maxPostsPerRun is reached ──────
      const maxN = parseInt(cfg.maxPostsPerRun, 10);
      if (Number.isFinite(maxN) && maxN > 0 && totalPosted >= maxN) {
        console.log(`\n[loop] reached maxPostsPerRun=${maxN} — stopping`);
        break;
      }
    } catch (e) {
      consecFails++;
      totalSkipped++;
      let diagUrl = '';
      try { diagUrl = (await page.url()).slice(0, 100); } catch (_) {}
      console.error(`\n[FAIL] ${profile.name} — ${e.message.slice(0, 120)}`);
      writeRunLog({ status: 'failed', name: profile.name, url: profile.url, error: e.message, failAt: diagUrl });

      // Self-healing — increment per-step fail count, maybe rediscover selector.
      const failClass = classifyFailure(e.message);
      if (failClass) {
        const n = (stepFails.get(failClass.stepName) || 0) + 1;
        stepFails.set(failClass.stepName, n);
      }

      if (consecFails >= MAX_CONSEC_FAILS) { console.error(`\n[STOPPED] ${consecFails} consecutive failures`); break; }
      if (totalSkipped >= MAX_TOTAL_SKIPS) { console.error(`\n[STOPPED] ${totalSkipped} skips`); break; }

      // Recovery skills — close composer, discard draft.
      if (cfg.recoverySkills?.length) {
        await runSkills(page, context, cfg.recoverySkills, h).catch(() => {});
      }
      try { await resetToAdmin(page, companyPageUrl, h); } catch (_) {}

      // After resetting to admin, try rediscovery — needs the menu reachable.
      // Skipping if it'd just hit the same broken state.
      if (failClass && (stepFails.get(failClass.stepName) || 0) >= 2 &&
          !rediscoveredSet.has(failClass.stepName)) {
        // Click Create so the menu/sidebar is open before rediscovery scans.
        if (failClass.stepName === 'Start a post') {
          try {
            await page.evaluate(() => {
              const b = [...document.querySelectorAll('button')].find(b => /^\s*Create\s*$/.test(b.textContent));
              if (b) b.click();
            });
            await h.delay(3000, 4000);
          } catch (_) {}
        }
        await maybeRediscover(failClass);
        try { await resetToAdmin(page, companyPageUrl, h); } catch (_) {}
      }

      await h.delay(15000, 25000);
      continue;
    }

    if (!shouldStop?.()) {
      const sp = SPEED[cfg.speed] || SPEED.slow;
      const pauseMs = sp.min + Math.random() * (sp.max - sp.min);
      if (pauseMs > 1000) console.log(`\nPausing ${Math.round(pauseMs / 1000)}s (${cfg.speed || 'slow'})...`);
      await h.delay(pauseMs, pauseMs);
    }
  }

  console.log(`\nDone. Posted ${totalPosted}.`);
  return { posted: totalPosted, skipped: totalSkipped };
}

module.exports = { run };
