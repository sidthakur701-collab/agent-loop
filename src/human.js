// Human simulation layer — every interaction indistinguishable from a real user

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

    // Pause between drifts — like reading a line
    const pauseMs = Math.min(delay(300, 1200), end - Date.now());
    await pauseMs;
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

module.exports = {
  delay, clickDelay, typeDelay, navDelay,
  navDelayWithDrift, idleDrift,
  getCursor, setCursor,
  moveMouse, click, clickSelector, getElementRect,
  type, scrollTo,
};
