// Human simulation layer — every interaction indistinguishable from a real user

// ── OS cursor sync (robotjs) ──────────────────────────────────────
// Translates BrowserView page coords → screen coords and moves the real cursor.
// This makes Bezier moves visible on screen without affecting Patchright's CDP events.

let robot = null;
try { robot = require('robotjs'); robot.setMouseDelay(0); } catch (_) {}

// Window bounds supplied by post-loop.js at startup — updated once per session
let _winBounds = null; // { x, y, width, height }
const TOOLBAR_H = 76;

function setWindowBounds(bounds) { _winBounds = bounds; }

let _lastAutoCursorX = null, _lastAutoCursorY = null;
let _focusCache = { focused: false, at: 0 };

function isSilkFocused() {
  const now = Date.now();
  if (now - _focusCache.at < 200) return _focusCache.focused;
  try {
    const val = require('fs').readFileSync(require('path').join(require('os').tmpdir(), 'silk_focused'), 'utf8').trim();
    _focusCache = { focused: val === '1', at: now };
  } catch (_) { _focusCache = { focused: false, at: now }; }
  return _focusCache.focused;
}

function syncCursor(pageX, pageY) {
  if (!robot || !_winBounds || !isSilkFocused()) return;
  try {
    const sx = Math.round(_winBounds.x + pageX);
    const sy = Math.round(_winBounds.y + TOOLBAR_H + pageY);
    robot.moveMouse(sx, sy);
    _lastAutoCursorX = sx;
    _lastAutoCursorY = sy;
  } catch (_) {}
}

// Returns where automation last moved the OS cursor — used by cursor guard
// so it doesn't mistake automation movements for human interference
function getLastAutoCursor() {
  return _lastAutoCursorX !== null ? { x: _lastAutoCursorX, y: _lastAutoCursorY } : null;
}

// ── Delays ────────────────────────────────────────────────────────

function delay(min = 300, max = 900) {
  const rand = (Math.random() + Math.random() + Math.random()) / 3; // gaussian
  return new Promise(r => setTimeout(r, min + rand * (max - min)));
}

function clickDelay()  { return delay(80, 220); }
function typeDelay()   { return delay(40, 140); }
function navDelay()    { return delay(1800, 3500); }

// ── Idle mouse drift — called during long waits ───────────────────
// Humans move their mouse aimlessly while reading/waiting

let _cursorX = 600;
let _cursorY = 400;

function getCursor()               { return { x: _cursorX, y: _cursorY }; }
function setCursor(x, y)           { _cursorX = x; _cursorY = y; }

async function idleDrift(webContents, durationMs) {
  const end = Date.now() + durationMs;
  while (Date.now() < end) {
    // Random small drift (humans don't move far while reading)
    const dx = (Math.random() - 0.5) * 120;
    const dy = (Math.random() - 0.5) * 80;
    const tx = Math.max(100, Math.min(1340, _cursorX + dx));
    const ty = Math.max(80,  Math.min(820,  _cursorY + dy));

    // Move in small steps
    const steps = 4 + Math.floor(Math.random() * 5);
    for (let i = 1; i <= steps; i++) {
      const x = Math.round(_cursorX + (tx - _cursorX) * (i / steps));
      const y = Math.round(_cursorY + (ty - _cursorY) * (i / steps));
      webContents.sendInputEvent({ type: 'mouseMove', x, y });
      await delay(15, 40);
    }
    _cursorX = Math.round(tx);
    _cursorY = Math.round(ty);

    // Pause between drifts — like reading a line (cap at remaining time)
    const remaining = end - Date.now();
    if (remaining <= 0) break;
    const pauseMs = Math.min(300 + Math.random() * 900, remaining);
    await new Promise(r => setTimeout(r, pauseMs));
  }
}

// navDelay WITH idle drift
async function navDelayWithDrift(webContents) {
  const ms = 1800 + Math.random() * 1700;
  await idleDrift(webContents, ms);
}

// ── Mouse movement ────────────────────────────────────────────────

async function moveMouse(webContents, fromX, fromY, toX, toY) {
  const steps = 8 + Math.floor(Math.random() * 8);
  const midX = (fromX + toX) / 2 + (Math.random() - 0.5) * 50;
  const midY = (fromY + toY) / 2 + (Math.random() - 0.5) * 50;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const x = Math.round((1-t)*(1-t)*fromX + 2*(1-t)*t*midX + t*t*toX);
    const y = Math.round((1-t)*(1-t)*fromY + 2*(1-t)*t*midY + t*t*toY);
    webContents.sendInputEvent({ type: 'mouseMove', x, y });
    await delay(8, 25);
  }
  _cursorX = toX;
  _cursorY = toY;
}

// ── Click ─────────────────────────────────────────────────────────

async function getElementRect(webContents, selector) {
  return webContents.executeJavaScript(`
    (function() {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) };
    })()
  `);
}

async function click(webContents, x, y) {
  await moveMouse(webContents, _cursorX, _cursorY, x, y);
  await clickDelay();
  webContents.sendInputEvent({ type: 'mouseDown', button: 'left', x, y, clickCount: 1 });
  await delay(60, 160);
  webContents.sendInputEvent({ type: 'mouseUp', button: 'left', x, y, clickCount: 1 });
  await clickDelay();
  setCursor(x, y);
}

async function clickSelector(webContents, selector) {
  const rect = await getElementRect(webContents, selector);
  if (!rect) throw new Error(`Element not found: ${selector}`);
  await click(webContents, rect.x, rect.y);
}

// ── Typing ────────────────────────────────────────────────────────

// Type full text via sendInputEvent only — handles \n, emojis, special chars
// Send entire text in one call so focus never drops between HTTP requests
async function type(webContents, text) {
  let wordCount = 0;
  for (const char of text) {
    if (char === '\n') {
      // Enter key — no execCommand, no scroll trigger
      webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
      webContents.sendInputEvent({ type: 'keyUp',   keyCode: 'Return' });
      await delay(100, 200);
    } else {
      // All other chars including emojis, →, —, & etc via char event
      webContents.sendInputEvent({ type: 'keyDown', keyCode: char });
      webContents.sendInputEvent({ type: 'char',    keyCode: char });
      webContents.sendInputEvent({ type: 'keyUp',   keyCode: char });
      await typeDelay();
      // Thinking pause every 6-10 words
      if (char === ' ') {
        wordCount++;
        if (wordCount > 0 && wordCount % (6 + Math.floor(Math.random() * 4)) === 0) {
          await delay(300, 900);
        }
      }
      // Natural pause after punctuation
      if (char === '.' || char === '!' || char === '?') {
        await delay(150, 400);
      }
    }
  }
}

// ── Scroll ────────────────────────────────────────────────────────

async function scrollTo(webContents, targetY, currentY = 0) {
  const distance = targetY - currentY;
  const steps = 6 + Math.floor(Math.random() * 6);
  const scrollX = 380 + Math.floor(Math.random() * 80);
  const scrollY = 350 + Math.floor(Math.random() * 100);
  for (let i = 0; i < steps; i++) {
    const delta = Math.round((distance / steps) * (0.7 + Math.random() * 0.6));
    webContents.sendInputEvent({ type: 'mouseWheel', x: scrollX, y: scrollY, deltaX: 0, deltaY: -delta });
    await delay(80, 180);
  }
  await delay(300, 700);
}

// Playwright/Patchright variant of idleDrift — takes a page object instead of webContents
async function idleDriftPage(page, durationMs) {
  const end = Date.now() + durationMs;
  let cx = 400 + Math.random() * 200;
  let cy = 300 + Math.random() * 200;
  while (Date.now() < end) {
    const tx = Math.max(100, Math.min(1300, cx + (Math.random() - 0.5) * 120));
    const ty = Math.max(80,  Math.min(800,  cy + (Math.random() - 0.5) * 80));
    const steps = 3 + Math.floor(Math.random() * 5);
    for (let i = 1; i <= steps; i++) {
      const ix = cx + (tx - cx) * (i / steps);
      const iy = cy + (ty - cy) * (i / steps);
      await page.mouse.move(ix, iy);
      syncCursor(ix, iy);
      await delay(20, 50);
    }
    cx = tx; cy = ty;
    const pause = delay(150, 700);
    if (Date.now() + 150 >= end) break;
    await pause;
  }
}

// ── Playwright/Patchright page variants (used by post-loop.js) ────
// These mirror the webContents functions but use page.mouse / page.keyboard

let _pageX = 600, _pageY = 400; // tracked cursor position for page-based calls

// Bezier mouse move — visible in Silk when focused, invisible when user is in another app
async function moveMousePage(page, fromX, fromY, toX, toY) {
  const steps = 8 + Math.floor(Math.random() * 8);
  const midX  = (fromX + toX) / 2 + (Math.random() - 0.5) * 60;
  const midY  = (fromY + toY) / 2 + (Math.random() - 0.5) * 60;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const x = (1-t)*(1-t)*fromX + 2*(1-t)*t*midX + t*t*toX;
    const y = (1-t)*(1-t)*fromY + 2*(1-t)*t*midY + t*t*toY;
    await page.mouse.move(x, y);
    syncCursor(x, y);
    await delay(8, 22);
  }
  _pageX = toX; _pageY = toY;
}

// Bezier move to (x, y) then click
async function clickPage(page, x, y) {
  await moveMousePage(page, _pageX, _pageY, x, y);
  await clickDelay();
  await page.mouse.down();
  await delay(60, 140);
  await page.mouse.up();
  await clickDelay();
  _pageX = x; _pageY = y;
}

// Bezier move to center of a Playwright locator then click
async function clickLocatorPage(page, locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error('clickLocatorPage: element has no bounding box');
  const x = box.x + box.width  / 2 + (Math.random() - 0.5) * Math.min(6, box.width  * 0.2);
  const y = box.y + box.height / 2 + (Math.random() - 0.5) * Math.min(4, box.height * 0.2);
  await clickPage(page, x, y);
}

// Char-by-char typing with random delays (Playwright page)
// Uses Intl.Segmenter to keep emoji/multi-codepoint clusters intact.
// Handles \n as Enter key (mirrors webContents type() behaviour).
async function typePage(page, text) {
  if (!text) return;
  let wordCount = 0;
  // Segment by grapheme cluster so emoji (e.g. 🎉) aren't split mid-codepoint
  const segments = typeof Intl !== 'undefined' && Intl.Segmenter
    ? [...new Intl.Segmenter().segment(text)].map(s => s.segment)
    : [...text]; // fallback: iterate code-points (handles most emoji via for..of)
  for (const char of segments) {
    if (char === '\n') {
      await page.keyboard.press('Enter');
      await delay(100, 200);
    } else {
      await page.keyboard.type(char);
      await typeDelay();
      if (char === ' ') {
        wordCount++;
        if (wordCount % (6 + Math.floor(Math.random() * 4)) === 0) await delay(300, 900);
      }
      if (char === '.' || char === '!' || char === '?') await delay(150, 400);
    }
  }
}

// Smooth scroll via mouse wheel (Playwright page)
async function scrollWheelPage(page, deltaY) {
  const steps = 3 + Math.floor(Math.random() * 4);
  const perStep = deltaY / steps;
  for (let i = 0; i < steps; i++) {
    await page.mouse.wheel(0, perStep * (0.75 + Math.random() * 0.5));
    await delay(55, 130);
  }
  await delay(120, 320);
}

module.exports = {
  delay, clickDelay, typeDelay, navDelay,
  navDelayWithDrift, idleDrift, idleDriftPage,
  getCursor, setCursor,
  moveMouse, click, clickSelector, getElementRect,
  type, scrollTo,
  // Playwright/Patchright page variants
  moveMousePage, clickPage, clickLocatorPage, typePage, scrollWheelPage,
  // OS cursor sync
  setWindowBounds, getLastAutoCursor,
};
