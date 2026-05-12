const { ipcRenderer } = require('electron');

// ── Anti-detection — runs before any page JS (preload context) ────
// SESSION_FP is passed from main.js via additionalArguments
let SESSION_FP = { pluginLen: 4, concurrency: 8, memory: 8 };
try {
  const fpArg = process.argv.find(a => a.startsWith('--silk-fp='));
  if (fpArg) SESSION_FP = JSON.parse(fpArg.slice('--silk-fp='.length));
} catch (_) {}

// Remove webdriver flag — most critical for bot detection
try {
  Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
} catch (_) {}
try {
  delete navigator.__proto__.webdriver;
} catch (_) {}

// Spoof plugins list
try {
  Object.defineProperty(navigator, 'plugins', {
    get: () => Array.from({ length: SESSION_FP.pluginLen }, (_, i) => ({
      name: 'Plugin ' + i, filename: 'plugin' + i + '.so',
    })),
  });
} catch (_) {}

// Spoof languages
try {
  Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] });
} catch (_) {}

// Spoof hardware concurrency
try {
  Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => SESSION_FP.concurrency });
} catch (_) {}

// Spoof device memory
try {
  Object.defineProperty(navigator, 'deviceMemory', { get: () => SESSION_FP.memory });
} catch (_) {}

// Spoof window.chrome — expected by bot-detection checks
try {
  window.chrome = { runtime: {}, loadTimes: () => ({}), csi: () => ({}) };
} catch (_) {}

// Spoof WebGL vendor/renderer — report common Intel GPU
try {
  const _glp = WebGLRenderingContext.prototype.getParameter;
  WebGLRenderingContext.prototype.getParameter = function(p) {
    if (p === 37445) return 'Intel Inc.';
    if (p === 37446) return 'Intel Iris OpenGL Engine';
    return _glp.call(this, p);
  };
} catch (_) {}
try {
  if (typeof WebGL2RenderingContext !== 'undefined') {
    const _gl2p = WebGL2RenderingContext.prototype.getParameter;
    WebGL2RenderingContext.prototype.getParameter = function(p) {
      if (p === 37445) return 'Intel Inc.';
      if (p === 37446) return 'Intel Iris OpenGL Engine';
      return _gl2p.call(this, p);
    };
  }
} catch (_) {}

// ── File input interception — inject queued file instead of OS dialog ──
document.addEventListener('click', async (e) => {
  const input = e.target.closest('input[type="file"]');
  if (!input) return;

  e.preventDefault();
  e.stopImmediatePropagation();

  const fileData = await ipcRenderer.invoke('get-queued-file');
  if (!fileData) return; // no file queued — ignore

  const { base64, filename, mime } = fileData;
  const byteStr = atob(base64);
  const arr = new Uint8Array(byteStr.length);
  for (let i = 0; i < byteStr.length; i++) arr[i] = byteStr.charCodeAt(i);
  const file = new File([arr.buffer], filename, { type: mime });
  const dt = new DataTransfer();
  dt.items.add(file);
  input.files = dt.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
}, true); // capture phase — fires before LinkedIn's own handlers
