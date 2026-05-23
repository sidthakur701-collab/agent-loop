const { ipcRenderer } = require('electron');

// ── Anti-detection ──────────────────────────────────────────────────
// SESSION_FP is passed from main.js via additionalArguments
let SESSION_FP = { pluginLen: 4, concurrency: 8, memory: 8 };
try {
  const fpArg = process.argv.find(a => a.startsWith('--loop-fp='));
  if (fpArg) SESSION_FP = JSON.parse(fpArg.slice('--loop-fp='.length));
} catch (_) {}

// CRITICAL: with contextIsolation:true, anything we set on `navigator`
// from this preload only affects the ISOLATED world. The page's JS (and
// Google's OAuth detection) reads navigator from the MAIN world, so our
// spoofs were invisible to them. The fix: inject a <script> tag into
// the document so the override runs in the main world, before any page
// script executes.
const stealthSrc = `(function() {
  try {
    const safeDefine = (obj, prop, getter) => {
      try { Object.defineProperty(obj, prop, { get: getter, configurable: true }); } catch(_) {}
    };

    // ── navigator.webdriver ─────────────────────────────────────────
    safeDefine(navigator, 'webdriver', () => undefined);
    try { delete Navigator.prototype.webdriver; } catch(_) {}

    safeDefine(navigator, 'languages', () => ['en-US', 'en']);
    safeDefine(navigator, 'hardwareConcurrency', () => ${SESSION_FP.concurrency});
    safeDefine(navigator, 'deviceMemory', () => ${SESSION_FP.memory});

    // ── navigator.plugins (with proper prototype + mimeTypes) ───────
    safeDefine(navigator, 'plugins', () => {
      const fake = Array.from({length:${SESSION_FP.pluginLen}}, (_,i) => {
        const p = { name:'Plugin '+i, filename:'plugin'+i+'.so', description:'', length:0 };
        return p;
      });
      Object.setPrototypeOf(fake, PluginArray.prototype);
      return fake;
    });
    safeDefine(navigator, 'mimeTypes', () => {
      const fake = [];
      Object.setPrototypeOf(fake, MimeTypeArray.prototype);
      return fake;
    });

    // ── navigator.permissions — Google checks the notification state
    //    discrepancy between Notification.permission and permissions API.
    //    Real Chrome: both return 'default'. Electron leaks 'denied'.
    if (navigator.permissions && navigator.permissions.query) {
      const _origQuery = navigator.permissions.query.bind(navigator.permissions);
      navigator.permissions.query = (params) => {
        if (params && params.name === 'notifications') {
          return Promise.resolve({ state: Notification.permission === 'denied' ? 'prompt' : Notification.permission, onchange: null });
        }
        return _origQuery(params);
      };
    }

    // ── window.chrome — Google reads chrome.runtime, chrome.app, chrome.csi.
    //    Default Electron stub is empty objects. Real Chrome has rich
    //    structures with enums. Mimic them.
    const _chromeNow = Date.now();
    const chrome = window.chrome || {};
    chrome.app = chrome.app || {
      isInstalled: false,
      InstallState: { DISABLED:'disabled', INSTALLED:'installed', NOT_INSTALLED:'not_installed' },
      RunningState: { CANNOT_RUN:'cannot_run', READY_TO_RUN:'ready_to_run', RUNNING:'running' },
      getDetails: function() { return null; },
      getIsInstalled: function() { return false; },
      runningState: function() { return 'cannot_run'; },
    };
    chrome.runtime = chrome.runtime || {
      OnInstalledReason: {
        CHROME_UPDATE:'chrome_update', INSTALL:'install',
        SHARED_MODULE_UPDATE:'shared_module_update', UPDATE:'update',
      },
      OnRestartRequiredReason: { APP_UPDATE:'app_update', OS_UPDATE:'os_update', PERIODIC:'periodic' },
      PlatformArch: { ARM:'arm', ARM64:'arm64', MIPS:'mips', MIPS64:'mips64', X86_32:'x86-32', X86_64:'x86-64' },
      PlatformNaclArch: { ARM:'arm', MIPS:'mips', MIPS64:'mips64', X86_32:'x86-32', X86_64:'x86-64' },
      PlatformOs: { ANDROID:'android', CROS:'cros', LINUX:'linux', MAC:'mac', OPENBSD:'openbsd', WIN:'win' },
      RequestUpdateCheckStatus: { NO_UPDATE:'no_update', THROTTLED:'throttled', UPDATE_AVAILABLE:'update_available' },
      connect: function() {}, sendMessage: function() {}, id: undefined,
    };
    chrome.csi = function() {
      return { startE: _chromeNow, onloadT: _chromeNow + 281, pageT: 3947.235 + Math.random(), tran: 15 };
    };
    chrome.loadTimes = function() {
      return {
        commitLoadTime: _chromeNow/1000 - 0.5,
        connectionInfo: 'h2',
        finishDocumentLoadTime: _chromeNow/1000,
        finishLoadTime: _chromeNow/1000,
        firstPaintAfterLoadTime: 0,
        firstPaintTime: _chromeNow/1000 - 0.2,
        navigationType: 'Other',
        npnNegotiatedProtocol: 'h2',
        requestTime: _chromeNow/1000 - 1,
        startLoadTime: _chromeNow/1000 - 0.8,
        wasAlternateProtocolAvailable: false,
        wasFetchedViaSpdy: true,
        wasNpnNegotiated: true,
      };
    };
    window.chrome = chrome;

    // ── userAgentData — Google's primary OAuth secure-browser signal
    const m = (navigator.userAgent.match(/Chrome\\/([\\d.]+)/) || []);
    const chromeFull  = m[1] || '124.0.0.0';
    const chromeMajor = chromeFull.split('.')[0];
    const brands = [
      { brand: 'Chromium',      version: chromeMajor },
      { brand: 'Not.A/Brand',   version: '24' },
      { brand: 'Google Chrome', version: chromeMajor },
    ];
    const fullList = [
      { brand: 'Chromium',      version: chromeFull },
      { brand: 'Not.A/Brand',   version: '24.0.0.0' },
      { brand: 'Google Chrome', version: chromeFull },
    ];
    const platform = /Mac/.test(navigator.userAgent) ? 'macOS'
                   : /Win/.test(navigator.userAgent) ? 'Windows' : 'Linux';
    const uaData = {
      brands, mobile: false, platform,
      getHighEntropyValues: (hints) => Promise.resolve({
        brands, mobile:false, platform,
        platformVersion: '14.0.0', architecture: 'x86', bitness: '64',
        model: '', uaFullVersion: chromeFull, fullVersionList: fullList,
      }),
      toJSON: () => ({ brands, mobile:false, platform }),
    };
    safeDefine(navigator, 'userAgentData', () => uaData);

    // ── WebGL vendor/renderer ───────────────────────────────────────
    const glOverride = function(p) {
      if (p === 37445) return 'Intel Inc.';
      if (p === 37446) return 'Intel Iris OpenGL Engine';
      return this._orig_getParameter(p);
    };
    if (typeof WebGLRenderingContext !== 'undefined') {
      const proto = WebGLRenderingContext.prototype;
      if (!proto._orig_getParameter) {
        proto._orig_getParameter = proto.getParameter;
        proto.getParameter = glOverride;
      }
    }
    if (typeof WebGL2RenderingContext !== 'undefined') {
      const proto = WebGL2RenderingContext.prototype;
      if (!proto._orig_getParameter) {
        proto._orig_getParameter = proto.getParameter;
        proto.getParameter = glOverride;
      }
    }

    // ── iframe contentWindow — Patchright covers this; embedded
    //    OAuth pages may probe contentWindow.navigator.webdriver of an
    //    iframe and expect undefined. The iframe's own context is fresh,
    //    so we patch HTMLIFrameElement to ensure navigator.webdriver
    //    is undefined inside iframes too.
    try {
      const origContent = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentWindow');
      Object.defineProperty(HTMLIFrameElement.prototype, 'contentWindow', {
        get: function() {
          const win = origContent.get.call(this);
          try {
            if (win && win.navigator) {
              Object.defineProperty(win.navigator, 'webdriver', { get: () => undefined, configurable: true });
            }
          } catch(_) {}
          return win;
        },
        configurable: true,
      });
    } catch(_) {}
  } catch(e) { /* swallow — never break the page */ }
})();`;

// Inject the script INTO THE MAIN WORLD before any page script runs.
// At document_start (preload time), documentElement may not exist yet,
// so we set up an observer that fires the moment <html> appears.
function injectStealth() {
  try {
    if (document.getElementById('__loop_stealth_main')) return;
    const s = document.createElement('script');
    s.id = '__loop_stealth_main';
    s.textContent = stealthSrc;
    (document.documentElement || document.head || document).appendChild(s);
    s.remove();
  } catch (_) {}
}

if (document.documentElement) {
  injectStealth();
} else {
  const obs = new MutationObserver(() => {
    if (document.documentElement) {
      injectStealth();
      obs.disconnect();
    }
  });
  obs.observe(document, { childList: true, subtree: true });
}

// ── HUD pill — injected into Loop page when HUD is minimised ─────────
ipcRenderer.on('hud-pill-show', () => {
  if (document.getElementById('__loop_hud_pill')) return;
  const pill = document.createElement('div');
  pill.id = '__loop_hud_pill';
  Object.assign(pill.style, {
    position: 'fixed', bottom: '16px', right: '16px',
    width: '36px', height: '36px', borderRadius: '50%',
    background: 'rgba(6,14,4,0.9)',
    border: '1px solid rgba(74,222,128,0.3)',
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    cursor: 'pointer', zIndex: '2147483647',
    color: 'rgba(74,222,128,0.75)',
    boxShadow: '0 2px 12px rgba(0,0,0,0.5)',
    transition: 'border-color 0.18s',
  });
  pill.innerHTML = '<svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor"><rect x="5" y="0" width="2" height="12" rx="1"/><rect x="0" y="5" width="12" height="2" rx="1"/></svg>';
  pill.addEventListener('mouseenter', () => pill.style.borderColor = 'rgba(74,222,128,0.65)');
  pill.addEventListener('mouseleave', () => pill.style.borderColor = 'rgba(74,222,128,0.3)');
  pill.addEventListener('click', (e) => { e.stopPropagation(); ipcRenderer.send('hud-restore-from-page'); });
  (document.body || document.documentElement).appendChild(pill);
});

ipcRenderer.on('hud-pill-hide', () => {
  const p = document.getElementById('__loop_hud_pill');
  if (p) p.remove();
});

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
