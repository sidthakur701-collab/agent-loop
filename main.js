require("dotenv").config();
const { app, BrowserWindow, BrowserView, session, ipcMain, nativeImage, nativeTheme } = require("electron");
const path = require("path");
const http = require("http");
const fs = require("fs");
const buildMenu = require('./src/menu');

// ── Single instance lock — second launch focuses existing window ───────
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit(); // second instance: just quit
} else {
  app.on('second-instance', () => {
    // A second npm start was run — bring existing Loop to front
    if (hubWindow && !hubWindow.isDestroyed()) { hubWindow.show(); hubWindow.focus(); return; }
    const openWin = Object.values(windows).find(w => w && !w.isDestroyed());
    if (openWin) { openWin.show(); openWin.focus(); }
  });
}

// ── Agent Loop branding ───────────────────────────────────────────
app.setName('Agent Loop');
if (process.platform === 'win32') app.setAppUserModelId('com.tablon.agent-loop'); // Windows taskbar name
nativeTheme.themeSource = 'dark';

// File queue — CLI sets this before clicking Add media
let queuedFile = null;
ipcMain.handle('get-queued-file', () => {
  const f = queuedFile;
  queuedFile = null;
  return f;
});

// Remove automation fingerprints before anything loads
app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');
// Expose CDP so Patchright can connect and control pages
app.commandLine.appendSwitch('remote-debugging-port', '9229');

// Keep background tabs full-speed — Chromium otherwise throttles timers 4×
// after 5s and pauses renderers in occluded windows. We need LinkedIn to keep
// running while Loop is in the background during post-loop runs.
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

// Strip "Agent Loop" and "Electron" from the user-agent + Sec-CH-UA headers.
// Google OAuth runs a "secure browser" check on BOTH the UA string and the
// Sec-CH-UA client-hint headers; if either contains "Electron" / "HeadlessChrome"
// / "Agent Loop", login is blocked with "This browser or app may not be secure".
const _osChunk = process.platform === 'darwin'
  ? 'Macintosh; Intel Mac OS X 10_15_7'
  : process.platform === 'win32'
    ? 'Windows NT 10.0; Win64; x64'
    : 'X11; Linux x86_64';
const CHROME_VERSION      = process.versions.chrome;
const CHROME_MAJOR        = CHROME_VERSION.split('.')[0];
const CLEAN_USER_AGENT    =
  `Mozilla/5.0 (${_osChunk}) AppleWebKit/537.36 (KHTML, like Gecko) ` +
  `Chrome/${CHROME_VERSION} Safari/537.36`;
const CLEAN_SEC_CH_UA     = `"Chromium";v="${CHROME_MAJOR}", "Not.A/Brand";v="24", "Google Chrome";v="${CHROME_MAJOR}"`;
const CLEAN_SEC_CH_UA_FULL= `"Chromium";v="${CHROME_VERSION}", "Not.A/Brand";v="24.0.0.0", "Google Chrome";v="${CHROME_VERSION}"`;
const CLEAN_SEC_CH_UA_PLATFORM = process.platform === 'darwin' ? '"macOS"' : process.platform === 'win32' ? '"Windows"' : '"Linux"';

app.userAgentFallback = CLEAN_USER_AGENT;

// Rewrite request headers on a given partition so the Sec-CH-UA family
// reports as Google Chrome instead of leaking Electron / Loop. Idempotent
// per-partition so we can call it safely on every tab creation.
const _patchedSessions = new Set();
function installCleanRequestHeaders(partitionName) {
  if (_patchedSessions.has(partitionName)) return;
  _patchedSessions.add(partitionName);
  try {
    const ses = session.fromPartition(partitionName);
    ses.webRequest.onBeforeSendHeaders((details, callback) => {
      const h = details.requestHeaders;
      h['User-Agent']                 = CLEAN_USER_AGENT;
      h['Sec-CH-UA']                  = CLEAN_SEC_CH_UA;
      h['sec-ch-ua']                  = CLEAN_SEC_CH_UA;
      h['Sec-CH-UA-Mobile']           = '?0';
      h['sec-ch-ua-mobile']           = '?0';
      h['Sec-CH-UA-Platform']         = CLEAN_SEC_CH_UA_PLATFORM;
      h['sec-ch-ua-platform']         = CLEAN_SEC_CH_UA_PLATFORM;
      // Strip headers that leak the embedder
      delete h['X-DevTools-Emulate-Network-Conditions-Client-Id'];
      callback({ requestHeaders: h });
    });
  } catch (_) {}
}

const PORT = 3847;
const SESSION_DIR = path.join(__dirname, "session-data");

// ── Loop runner — registry + active worker ──────────────────────────
const { fork } = require('child_process');
const loopRegistry = require('./core/registry');
const siteMemoryStore = require('./core/site-memory');
let _runningWorker = null;
let _runningLoopName = null;

function readLoopConfig(name) {
  const loop = loopRegistry.findLoop(name);
  if (!loop) throw new Error(`Loop "${name}" not found`);
  const f = path.join(loop.dir, `${name}.config.json`);
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {};
}

function writeLoopConfig(name, cfg) {
  const loop = loopRegistry.findLoop(name);
  if (!loop) throw new Error(`Loop "${name}" not found`);
  const out = { ...cfg };
  // Normalise companyId → companyPageUrl
  if (out.companyId) {
    const raw = String(out.companyId).trim();
    const m = raw.match(/linkedin\.com\/company\/([^/?&#\s]+)/i);
    const clean = m ? m[1] : raw.replace(/^https?:\/\//i, '').replace(/\/$/, '').split('/').filter(Boolean).pop() || raw;
    out.companyId      = clean;
    out.companyPageUrl = `https://www.linkedin.com/company/${clean}/admin/page-posts/published/`;
  }
  // Normalise sourceFolder → always ends with /{TODAY}/
  if (out.sourceFolder) {
    let folder = out.sourceFolder.trim()
      .replace(/\{TODAY\}.*$/i, '')
      .replace(/\d{4}[-_]\d{2}[-_]\d{2}\/?$/, '')
      .replace(/[/\\]+$/, '');
    out.sourceFolder = folder + '/{TODAY}/';
  }
  // Derive skills + flags from checkpoint via requirements.json
  if (out.checkpoint) {
    const req = loop.requirements;
    const opt = req?.inputs?.find(i => i.key === 'checkpoint')?.options?.find(o => o.value === out.checkpoint);
    if (opt) {
      out.checkpointLabel = opt.label;
      out.skills          = opt.skills;
      out.hasImage        = opt.hasImage;
      out.hasCaption      = opt.hasCaption;
      out.hasTag          = opt.hasTag;
    }
  }
  if (!out.speed) out.speed = 'slow';
  if (!out.logFile) out.logFile = path.join(__dirname, 'posted-log.json');
  fs.writeFileSync(path.join(loop.dir, `${name}.config.json`), JSON.stringify(out, null, 2));
  return out;
}

function saveLoopDraft(manifest) {
  if (!manifest || typeof manifest !== 'object') throw new Error('manifest required');
  const draftsDir = path.join(__dirname, 'loops', '_drafts');
  if (!fs.existsSync(draftsDir)) fs.mkdirSync(draftsDir, { recursive: true });
  const rawName = manifest.name || manifest.intent?.name || 'untitled';
  const safeName = String(rawName).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'untitled';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const filename = `${safeName}.${stamp}.draft.json`;
  const fullPath = path.join(draftsDir, filename);
  fs.writeFileSync(fullPath, JSON.stringify({ savedAt: new Date().toISOString(), manifest }, null, 2));
  return { path: fullPath, name: safeName, file: filename };
}

function listLoopDrafts() {
  const draftsDir = path.join(__dirname, 'loops', '_drafts');
  if (!fs.existsSync(draftsDir)) return { drafts: [] };
  const files = fs.readdirSync(draftsDir).filter(f => f.endsWith('.draft.json'));
  const drafts = files.map(f => {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(draftsDir, f), 'utf8'));
      return { file: f, savedAt: data.savedAt, manifest: data.manifest };
    } catch (_) { return null; }
  }).filter(Boolean).sort((a, b) => (b.savedAt || '').localeCompare(a.savedAt || ''));
  return { drafts };
}

function deleteLoopDraft(file) {
  if (!file || /[/\\]/.test(file)) throw new Error('invalid file');
  const fullPath = path.join(__dirname, 'loops', '_drafts', file);
  if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
  return { deleted: file };
}

// ── Per-site login status (cookie-based; no network call) ────────
// Each site declares which cookie indicates "logged in". Extend this map
// as more sites get supported.
const LOGIN_COOKIE_RULES = {
  'linkedin.com':   { partition: 'persist:linkedin',   url: 'https://www.linkedin.com',   cookie: 'li_at' },
  'eventbrite.com': { partition: 'persist:eventbrite', url: 'https://www.eventbrite.com', cookie: 'mgrefby' },
};

async function getSiteLoginStatus(domain) {
  const rule = LOGIN_COOKIE_RULES[domain];
  if (!rule) return { domain, status: 'unknown', loggedIn: null };
  try {
    const ses = session.fromPartition(rule.partition);
    const cookies = await ses.cookies.get({ url: rule.url });
    const hit = cookies.find(c => c.name === rule.cookie && c.value);
    return {
      domain,
      status: hit ? 'logged-in' : 'logged-out',
      loggedIn: !!hit,
      checkedAt: new Date().toISOString(),
    };
  } catch (e) {
    return { domain, status: 'error', loggedIn: null, error: String(e).slice(0, 120) };
  }
}

// ── Promote a draft manifest to a runnable loop directory ─────────
// Today this only supports the `post-to-company-page` use case on LinkedIn —
// it copies the linkedin-poster orchestrator with the loop name rewritten.
// Other use cases need their own templates; promote refuses them.
function promoteLoopDraft(file) {
  if (!file || /[/\\]/.test(file)) throw new Error('invalid file');
  const draftPath = path.join(__dirname, 'loops', '_drafts', file);
  if (!fs.existsSync(draftPath)) throw new Error('draft not found');

  const draft = JSON.parse(fs.readFileSync(draftPath, 'utf8'));
  const m = draft.manifest || {};
  if (!m.name) throw new Error('manifest is missing a name');

  // Today's only supported use case
  if (m.useCase !== 'post-to-company-page') {
    throw new Error(`Use case "${m.useCase}" has no runnable template yet. Only "post-to-company-page" can be promoted today.`);
  }
  if (m.site !== 'linkedin.com') {
    throw new Error(`Site "${m.site}" has no runnable template yet.`);
  }

  // Sanitize name; must not collide with existing loop dir
  const newName = String(m.name).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!newName) throw new Error('manifest name produced an empty slug');
  if (newName === 'linkedin-poster') throw new Error('cannot overwrite the built-in linkedin-poster loop');
  const newDir = path.join(__dirname, 'loops', newName);
  if (fs.existsSync(newDir)) throw new Error(`A loop named "${newName}" already exists`);

  // ── Copy linkedin-poster/index.js with name rewritten ─────────
  const templateDir   = path.join(__dirname, 'loops', 'linkedin-poster');
  const templateIndex = fs.readFileSync(path.join(templateDir, 'index.js'), 'utf8');
  const newIndex      = templateIndex.replace(/linkedin-poster/g, newName);

  fs.mkdirSync(newDir, { recursive: true });
  fs.writeFileSync(path.join(newDir, 'index.js'), newIndex);

  // ── package.json ──────────────────────────────────────────────
  const templatePkg = JSON.parse(fs.readFileSync(path.join(templateDir, 'package.json'), 'utf8'));
  fs.writeFileSync(path.join(newDir, 'package.json'), JSON.stringify({
    ...templatePkg,
    name:        newName,
    description: m.description || `Promoted from draft on ${new Date().toISOString().slice(0, 10)} — ${m.useCase} on ${m.site}`,
    main:        'index.js',
  }, null, 2));

  // ── requirements.json (copy template; values stay the same) ───
  const reqSrc = path.join(templateDir, 'requirements.json');
  if (fs.existsSync(reqSrc)) {
    fs.copyFileSync(reqSrc, path.join(newDir, 'requirements.json'));
  }

  // ── <name>.config.json (map manifest → config keys) ───────────
  // The manifest's `source.folder` is the user-typed folder; the existing
  // writeLoopConfig() normaliser appends /{TODAY}/ if missing. We use the
  // raw value here and let the user re-save from the hub to normalise.
  const speed = (m.settings && m.settings.speed) || 'slow';
  fs.writeFileSync(path.join(newDir, `${newName}.config.json`), JSON.stringify({
    companyId:       '',   // user must fill in via hub
    sourceFolder:    (m.source && m.source.folder) || '',
    speed,
    checkpoint:      '3',  // default = Photo + caption + tag (the full chain)
    logFile:         path.join(__dirname, 'posted-log.json'),
  }, null, 2));

  // ── Remove the draft (it's been promoted) ─────────────────────
  fs.unlinkSync(draftPath);

  return { name: newName, dir: newDir };
}

// ── Live loop state (parsed from worker stdout for hub display) ──
let _runningLoopState = null;

function resetLoopState(name) {
  _runningLoopState = {
    name,
    step:                 'starting',
    currentProfile:       null,
    postedThisRun:        0,
    skippedThisRun:       0,
    pauseStartedAt:       null,
    pauseTotalSeconds:    0,
    lastEventAt:          Date.now(),
    lastMessage:          '',
  };
}

function parseLoopEvent(text) {
  if (!_runningLoopState) return;
  for (const raw of String(text).split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    let m;
    if ((m = line.match(/Next:\s*(.+)/))) {
      _runningLoopState.currentProfile = m[1].trim();
      _runningLoopState.step           = 'navigating';
      _runningLoopState.pauseStartedAt = null;
    } else if (line.includes('[path]'))                          _runningLoopState.step = 'navigating';
    else if (line.includes('[upload]'))                          _runningLoopState.step = 'uploading-image';
    else if (line.includes('[tag]'))                             _runningLoopState.step = 'tagging';
    else if (line.includes('[caption]'))                         _runningLoopState.step = 'typing-caption';
    else if (line.includes('[post]'))                            _runningLoopState.step = 'publishing';
    else if (/✓ POSTED:/.test(line))                             _runningLoopState.postedThisRun++;
    else if (/\[FAIL\]|\[STOPPED\]|SKIP:/.test(line))            _runningLoopState.skippedThisRun++;
    else if ((m = line.match(/Pausing (\d+)s/))) {
      _runningLoopState.step              = 'pausing';
      _runningLoopState.pauseTotalSeconds = parseInt(m[1], 10);
      _runningLoopState.pauseStartedAt    = Date.now();
    }
    _runningLoopState.lastEventAt = Date.now();
    _runningLoopState.lastMessage = line.slice(0, 160);
  }
}

function runLoop(name, params = {}) {
  if (_runningWorker) throw new Error('A loop is already running');
  const loop = loopRegistry.findLoop(name);
  if (!loop) throw new Error(`Loop "${name}" not found`);
  resetLoopState(name);
  const worker = fork(path.join(__dirname, 'core', 'loop-worker.js'), [], {
    env: { ...process.env, LOOP_ARGS: JSON.stringify({ loopMain: loop.main, params }) },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  _runningWorker  = worker;
  _runningLoopName = name;
  worker.stdout.on('data', d => { process.stdout.write(`[${name}] ${d}`); parseLoopEvent(d); });
  worker.stderr.on('data', d => { process.stderr.write(`[${name}] ${d}`); parseLoopEvent(d); });
  worker.on('exit', (code, signal) => {
    console.log(`[loop] ${name} exited code=${code} signal=${signal || 'none'}`);
    _runningWorker = null;
    _runningLoopName = null;
    _runningLoopState = null;
  });
  return { running: true, name };
}

function getLoopState() {
  if (!_runningLoopState) return { running: false };
  const s = { ..._runningLoopState };
  if (s.pauseStartedAt && s.pauseTotalSeconds) {
    const elapsed = Math.floor((Date.now() - s.pauseStartedAt) / 1000);
    s.pauseSecondsRemaining = Math.max(0, s.pauseTotalSeconds - elapsed);
  }
  s.running = true;
  return s;
}

function stopLoop() {
  if (!_runningWorker) return { stopped: false, reason: 'not running' };
  try { _runningWorker.send({ type: 'stop' }); } catch (_) {}
  return { stopped: true, name: _runningLoopName };
}

if (!fs.existsSync(SESSION_DIR)) fs.mkdirSync(SESSION_DIR, { recursive: true });

// Randomised per-session fingerprint — generated once at startup, consistent within session.
// Width is intentionally 1600+ so we clear common responsive breakpoints
// (Facebook reflows < 1500 and pushes content over the column divider).
const SESSION_FP = {
  width:       1600 + Math.floor(Math.random() * 80),         // 1600–1680
  height:      900  + Math.floor(Math.random() * 60),         // 900–960
  concurrency: [4, 6, 8, 10, 12][Math.floor(Math.random() * 5)],
  memory:      [4, 8, 16][Math.floor(Math.random() * 3)],
  pluginLen:   3 + Math.floor(Math.random() * 4),             // 3–6
};

// One window per platform
const windows = {};

// ── Browsing history ──────────────────────────────────────────────
const browsingHistory = []; // { url, title, timestamp, platform }
const MAX_HISTORY = 500;

// ── Closed-tabs stack (for Cmd+Shift+T restore) ───────────────────
const closedTabs = []; // { url, platform }

// ── Session file path ─────────────────────────────────────────────
const SESSION_FILE = path.join(__dirname, 'session-data', 'last-session.json');

// ── Toolbar height constant ────────────────────────────────────────
const TOOLBAR_H = 76; // row 1: tab strip (36px) + row 2: nav bar (40px)

// ── Tab registry — tracks all active toolbar webContents ──────────
const allToolbars = new Set();

function broadcastTabList() {
  const tabs = Object.entries(windows)
    .filter(([, w]) => w && !w.isDestroyed())   // skip windows already destroyed
    .map(([platform, w]) => {
      try {
        const wc = w._contentWC || w.webContents;
        return {
          platform,
          title:   wc.getTitle() || platform,
          url:     wc.getURL(),
          favicon: w._loopFavicon || null,
          muted:   wc.isAudioMuted(),
        };
      } catch (_) { return null; }
    })
    .filter(Boolean);
  for (const tv of allToolbars) {
    if (tv.isDestroyed()) { allToolbars.delete(tv); continue; }
    try { tv.send('toolbar-tabs', tabs); } catch (_) {}
  }
}

function createWindow(platform, url, opts = {}) {
  // opts.partition — override session partition (default: `persist:${platform}`)
  // opts.title     — override window title (default: `Agent Loop — ${platformCapitalized}`)
  // opts.noCache   — if true, don't deduplicate via windows[platform] cache

  if (!opts.noCache && windows[platform]) {
    windows[platform].focus();
    return windows[platform];
  }

  const iconPath = path.join(__dirname, 'loop-dock-icon.png');

  // Open at the screen's full work area (excludes dock + menu bar) so the
  // user never has to manually expand the window to fit their laptop screen.
  const { screen: electronScreen } = require('electron');
  const { width: screenW, height: screenH } = electronScreen.getPrimaryDisplay().workAreaSize;

  const win = new BrowserWindow({
    width: screenW,
    height: screenH,
    x: 0, y: 0,
    title: opts.title || `Agent Loop — ${platform.charAt(0).toUpperCase() + platform.slice(1)}`,
    icon: iconPath,
    titleBarStyle: 'hiddenInset',
    backgroundColor: '#080d05',
    show: false,
    acceptFirstMouse: true,
    webPreferences: { contextIsolation: true },
  });
  // Load about:blank into the shell so it has a real renderer process.
  // Without this the shell's CDP target has an empty URL, never fires
  // Page.lifecycleEvent, and Patchright's connectOverCDP times out waiting
  // on Page.enable for that session. The shell is never visible (BrowserViews
  // cover it) so about:blank has no visual effect.
  win.webContents.loadURL('about:blank');
  // Do NOT bind to ready-to-show here — that fires on the shell webContents,
  // which is empty. We defer win.show() until the content tab's dom-ready
  // fires (set up after addTab below) so users never see a black flash.

  // ── Per-window tab state ──────────────────────────────────────
  win._tabs      = [];   // [{ id, contentView, wc, title, favicon }]
  win._activeIdx = 0;

  // ── Toolbar BrowserView — always on top at y:0 ───────────────
  const toolbarView = new BrowserView({
    webPreferences: { preload: path.join(__dirname, 'toolbar-preload.js'), contextIsolation: true },
  });
  toolbarView.setBackgroundColor('#0a0f07'); // match toolbar bg, avoid white flash
  win.addBrowserView(toolbarView);
  const tv = toolbarView.webContents;
  allToolbars.add(tv);
  tv.loadFile(path.join(__dirname, 'renderer', 'browser-toolbar.html'));
  tv.on('did-finish-load', () => { sendToolbarState({}); broadcastWinTabs(); });

  // ── Layout ────────────────────────────────────────────────────
  function repositionViews() {
    const [w, h] = win.getContentSize();
    try { toolbarView.setBounds({ x: 0, y: 0, width: w, height: TOOLBAR_H }); } catch (_) {}
    // Only the active tab is attached to the window; size it under the toolbar.
    // Inactive tabs are detached (removeBrowserView) so their bounds are irrelevant.
    const active = win._tabs[win._activeIdx];
    if (active) {
      try { active.contentView.setBounds({ x: 0, y: TOOLBAR_H, width: w, height: Math.max(0, h - TOOLBAR_H) }); } catch (_) {}
    }
  }
  win.on('resize', repositionViews);

  // ── Active tab accessor ───────────────────────────────────────
  const activeWC  = () => win._tabs[win._activeIdx]?.wc;
  const activeTab = () => win._tabs[win._activeIdx];

  // ── Toolbar state ─────────────────────────────────────────────
  function sendToolbarState(extra) {
    const t = activeTab();
    if (!t) return;
    try {
      tv.send('toolbar-state', {
        url:          t.wc.getURL(),
        canGoBack:    t.wc.canGoBack(),
        canGoForward: t.wc.canGoForward(),
        loading:      false,
        platform,
        tabId:        t.id,
        isPanel:      !!t.isPanel,
        ...extra,
      });
    } catch (_) {}
  }

  // ── Per-window tab list broadcast ─────────────────────────────
  function broadcastWinTabs() {
    const tabs = win._tabs.map((t, i) => ({
      id:      t.id,
      title:   t.isPanel ? 'Panel' : ((t.wc.isDestroyed() ? t.title : t.wc.getTitle()) || t.title || 'New Tab'),
      url:     t.wc.isDestroyed() ? t.url   : t.wc.getURL(),
      favicon: t.favicon || null,
      muted:   !t.wc.isDestroyed() && t.wc.isAudioMuted(),
      active:  i === win._activeIdx,
      isPanel: !!t.isPanel,
    }));
    try { tv.send('toolbar-tabs', tabs); } catch (_) {}
  }

  // ── Activate a tab by index ───────────────────────────────────
  // ONE content BrowserView attached at a time. Detach inactive ones so
  // they can't intercept clicks on macOS where z-order routing is unreliable.
  function activateTab(idx) {
    win._activeIdx = idx;
    // Detach every content view first
    win._tabs.forEach(t => { try { win.removeBrowserView(t.contentView); } catch (_) {} });
    // Re-attach only the active one
    const active = win._tabs[idx];
    if (active) {
      try { win.addBrowserView(active.contentView); } catch (_) {}
    }
    repositionViews();
    // Toolbar stays attached throughout — re-promote to ensure it's on top
    try { win.setTopBrowserView(toolbarView); } catch (_) {}
    sendToolbarState({});
    broadcastWinTabs();
    win._contentWC = activeWC(); // keep handleCommand reference current
  }

  // ── Add a content BrowserView tab ────────────────────────────
  // tabOpts.isPanel — render the Loop panel (hub.html) instead of a web URL.
  //                   Uses hub-preload.js (window.loop API) and a fixed
  //                   in-app partition. Skip browser-only behaviour like UA
  //                   spoofing and auto-login.
  function addTab(tabUrl, tabPartition, tabTitle, tabOpts = {}) {
    const isPanel = !!tabOpts.isPanel;
    const tabId = `${platform}_t${Date.now()}`;
    const effectivePartition = isPanel
      ? 'persist:loop-panel'
      : (tabPartition || opts.partition || `persist:${platform}`);
    const cv = new BrowserView({
      webPreferences: {
        preload: path.join(__dirname, isPanel ? 'hub-preload.js' : 'preload.js'),
        contextIsolation: true,
        partition: effectivePartition,
        additionalArguments: [`--loop-fp=${JSON.stringify(SESSION_FP)}`],
      },
    });
    // Match Loop's brand bg so any pre-paint flash isn't black/white
    cv.setBackgroundColor('#080d05');
    // Pre-size to hidden BEFORE adding to window — prevents the default
    // full-window bounds from covering the toolbar in the moment between
    // addBrowserView and the subsequent activateTab→repositionViews.
    cv.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    win.addBrowserView(cv);
    // Re-promote toolbar to top of z-stack immediately so its clicks win.
    try { win.setTopBrowserView(toolbarView); } catch (_) {}
    const wc = cv.webContents;
    if (!isPanel) {
      // Force the clean Chrome UA on browser tabs — userAgentFallback only
      // applies when no UA is explicitly set, and some internal flows set their
      // own. Belt-and-braces: also set it on the partition's session.
      wc.setUserAgent(CLEAN_USER_AGENT);
      installCleanRequestHeaders(effectivePartition);
    }
    const tab = { id: tabId, contentView: cv, wc, url: tabUrl, title: tabTitle || 'New Tab', favicon: null, isPanel, partition: effectivePartition };
    win._tabs.push(tab);

    // ── Popup webContents (Google OAuth, etc.) inherit our partition via
    // setWindowOpenHandler below, but their UA defaults again — re-apply.
    wc.on('did-create-window', (newWin) => {
      try {
        newWin.webContents.setUserAgent(CLEAN_USER_AGENT);
      } catch (_) {}
    });

    // ── window.open / target=_blank handler ──────────────────────────
    // Without this, popups (Google OAuth, "Sign in with X", target=_blank
    // links) open as fresh windows with NO partition, so the user is logged
    // out and OAuth callbacks fail. Route OAuth flows as real popups (they
    // need window.opener + postMessage) using the SAME partition; route
    // everything else as a new tab inside this window.
    wc.setWindowOpenHandler(({ url, disposition }) => {
      const isOAuth = /accounts\.google\.com|appleid\.apple\.com|github\.com\/login|login\.microsoftonline\.com|facebook\.com\/(dialog|login)|x\.com\/i\/oauth|api\.linkedin\.com\/oauth|linkedin\.com\/oauth|login\.live\.com/.test(url);

      if (isOAuth) {
        // Only override webPreferences (partition + preload) — let the
        // popup's width/height/features pass through unchanged. Real
        // Chrome popups have the exact dimensions the opener requested;
        // forcing different ones is one of the signals Google detects.
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            webPreferences: {
              preload: path.join(__dirname, 'preload.js'),
              contextIsolation: true,
              partition: effectivePartition,
              additionalArguments: [`--loop-fp=${JSON.stringify(SESSION_FP)}`],
            },
          },
        };
      }

      // All other window.open calls / target=_blank → open as new tab in this window
      setImmediate(() => { try { win._addTab(url); } catch (_) {} });
      return { action: 'deny' };
    });

    // ── Events for this tab ──
    wc.on('did-navigate', (_, navUrl) => {
      tab.url = navUrl;
      if (activeTab() === tab) {
        sendToolbarState({ url: navUrl, loading: false });
        if (navUrl && navUrl !== 'about:blank') {
          browsingHistory.unshift({ url: navUrl, title: wc.getTitle(), timestamp: Date.now(), platform });
          if (browsingHistory.length > MAX_HISTORY) browsingHistory.length = MAX_HISTORY;
        }
      }
      broadcastWinTabs();
    });
    wc.on('did-navigate-in-page', (_, navUrl) => {
      tab.url = navUrl;
      if (activeTab() === tab) sendToolbarState({ url: navUrl, loading: false });
    });
    wc.on('did-start-loading', () => {
      if (activeTab() === tab) try { tv.send('toolbar-state', { loading: true }); } catch (_) {}
    });
    wc.on('did-stop-loading',  () => {
      if (activeTab() === tab) sendToolbarState({ loading: false });
    });
    wc.on('page-title-updated', (_, title) => {
      tab.title = title;
      broadcastWinTabs();
    });
    wc.on('page-favicon-updated', (_, favicons) => {
      tab.favicon = favicons?.[0] || null;
      if (activeTab() === tab) sendToolbarState({ favicon: tab.favicon });
      broadcastWinTabs();
    });
    wc.on('zoom-changed', (_, dir) => {
      if (activeTab() !== tab) return;
      const lvl = wc.getZoomLevel() + (dir === 'in' ? 0.5 : -0.5);
      wc.setZoomLevel(lvl);
      sendToolbarState({ zoomLevel: lvl });
    });
    wc.on('found-in-page', (_, result) => {
      if (activeTab() === tab) try { tv.send('toolbar-state', { findResult: result }); } catch (_) {}
    });
    wc.on('did-finish-load', () => {
      if (activeTab() === tab) repositionViews();
    });

    // Keyboard shortcuts
    wc.on('before-input-event', (event, input) => {
      if (activeTab() !== tab) return;
      if ((!input.meta && !input.control) || input.type !== 'keyDown') return;
      const meta = input.meta || input.control;
      const { key, shift, alt } = input;
      if (meta && !shift && !alt && key === 'r') { event.preventDefault(); wc.reload(); return; }
      if (meta && !shift && !alt && (key === '[' || key === 'ArrowLeft'))  { event.preventDefault(); if (wc.canGoBack()) wc.goBack(); return; }
      if (meta && !shift && !alt && (key === ']' || key === 'ArrowRight')) { event.preventDefault(); if (wc.canGoForward()) wc.goForward(); return; }
      if (meta && !shift && !alt && (key === '=' || key === '+')) { event.preventDefault(); wc.setZoomLevel(wc.getZoomLevel() + 0.5); return; }
      if (meta && !shift && !alt && key === '-') { event.preventDefault(); wc.setZoomLevel(wc.getZoomLevel() - 0.5); return; }
      if (meta && !shift && !alt && key === '0') { event.preventDefault(); wc.setZoomLevel(0); return; }
      if (meta && alt  && !shift && (key === 'i' || key === 'I')) { event.preventDefault(); wc.toggleDevTools(); return; }
      if (meta && !shift && !alt && key === 'f') { event.preventDefault(); try { tv.send('toolbar-state', { openFind: true }); } catch (_) {} return; }
      if (meta && !shift && !alt && key === 'p') { event.preventDefault(); wc.print(); return; }
      if (meta && shift && !alt && (key === 's' || key === 'S')) {
        event.preventDefault();
        wc.capturePage().then(img => {
          const ts   = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
          const dest = path.join(require('os').homedir(), 'Desktop', `loop-screenshot-${ts}.png`);
          fs.writeFileSync(dest, img.toPNG());
          require('electron').shell.showItemInFolder(dest);
        }).catch(() => {});
        return;
      }
      if (meta && !shift && !alt && key === '/') { event.preventDefault(); openShortcutsPanel(); return; }
      if (meta && !shift && !alt && key === 't') { event.preventDefault(); openNewTabInWin(win); return; }
      if (meta && shift && !alt && (key === 't' || key === 'T')) {
        event.preventDefault();
        const last = closedTabs.pop();
        if (last) openNewTabInWin(win, last.url);
        return;
      }
      if (meta && !shift && !alt && key === 'w') {
        event.preventDefault();
        closeTabById(win, tab.id);
        return;
      }
    });
    wc.on('before-input-event', (event, input) => {
      if (activeTab() !== tab) return;
      if (input.type === 'keyDown' && input.key === 'Escape') wc.stopFindInPage('clearSelection');
    });

    // Right-click context menu
    wc.on('context-menu', (_, params) => {
      if (activeTab() !== tab) return;
      const { Menu, MenuItem } = require('electron');
      const menu = new Menu();
      if (params.linkURL) {
        menu.append(new MenuItem({ label: 'Open Link in New Tab', click: () => openNewTabInWin(win, params.linkURL) }));
        menu.append(new MenuItem({ label: 'Copy Link', click: () => require('electron').clipboard.writeText(params.linkURL) }));
        menu.append(new MenuItem({ type: 'separator' }));
      }
      if (params.mediaType === 'image') {
        menu.append(new MenuItem({ label: 'Copy Image URL', click: () => require('electron').clipboard.writeText(params.srcURL) }));
        menu.append(new MenuItem({ label: 'Save Image As…', click: () => wc.downloadURL(params.srcURL) }));
        menu.append(new MenuItem({ type: 'separator' }));
      }
      if (params.selectionText) {
        menu.append(new MenuItem({ label: 'Copy', role: 'copy' }));
        menu.append(new MenuItem({ label: `Search Google for "${params.selectionText.slice(0, 20)}"`, click: () => wc.loadURL(`https://www.google.com/search?q=${encodeURIComponent(params.selectionText)}`) }));
        menu.append(new MenuItem({ type: 'separator' }));
      }
      menu.append(new MenuItem({ label: 'Reload', accelerator: 'CmdOrCtrl+R', click: () => wc.reload() }));
      menu.append(new MenuItem({ label: 'Save Page As…', click: () => wc.savePage(path.join(require('os').homedir(), 'Downloads', 'page.html'), 'HTMLComplete') }));
      menu.append(new MenuItem({ type: 'separator' }));
      menu.append(new MenuItem({ label: 'Inspect Element', click: () => wc.inspectElement(params.x, params.y) }));
      if (menu.items.length > 0) menu.popup({ window: win });
    });

    // Auto-login
    wc.on('did-finish-load', async () => {
      const u = wc.getURL();
      if (!u.includes('linkedin.com/login') && !u.includes('linkedin.com/uas/login') && !u.includes('linkedin.com/checkpoint')) return;
      const email = process.env.LINKEDIN_EMAIL, password = process.env.LINKEDIN_PASSWORD;
      if (!email || !password) return;
      console.log('[auto-login] LinkedIn session expired — logging in...');
      const human = require('./src/human');
      await human.delay(1500, 2500);
      try {
        await human.clickSelector(wc, '#username'); await human.delay(300, 600);
        await human.type(wc, email);                await human.delay(400, 800);
        await human.clickSelector(wc, '#password'); await human.delay(300, 600);
        await human.type(wc, password);             await human.delay(600, 1200);
        await human.clickSelector(wc, 'button[type="submit"]');
        console.log('[auto-login] Credentials submitted');
      } catch (err) { console.error('[auto-login] Failed:', err.message); }
    });

    if (isPanel) {
      wc.loadFile(path.join(__dirname, 'renderer', 'hub.html'));
    } else {
      wc.loadURL(tabUrl);
    }
    return tab;
  }

  // ── IPC — scoped to this window via tv.id ─────────────────────
  ipcMain.on('toolbar-back',     (e) => { if (e.sender.id === tv.id) activeWC()?.goBack(); });
  ipcMain.on('toolbar-forward',  (e) => { if (e.sender.id === tv.id) activeWC()?.goForward(); });
  ipcMain.on('toolbar-reload',   (e) => { if (e.sender.id === tv.id) activeWC()?.reload(); });
  ipcMain.on('toolbar-devtools', (e) => { if (e.sender.id === tv.id) activeWC()?.toggleDevTools(); });

  ipcMain.on('toolbar-find', (e, { text, forward }) => {
    if (e.sender.id !== tv.id) return;
    const wc = activeWC(); if (!wc) return;
    if (!text) { wc.stopFindInPage('clearSelection'); return; }
    wc.findInPage(text, { findNext: true, forward: forward !== false });
  });
  ipcMain.on('toolbar-stop-find', (e) => {
    if (e.sender.id === tv.id) activeWC()?.stopFindInPage('clearSelection');
  });
  ipcMain.on('toolbar-mute-toggle', (e) => {
    if (e.sender.id !== tv.id) return;
    const wc = activeWC(); if (!wc) return;
    wc.setAudioMuted(!wc.isAudioMuted());
    sendToolbarState({ muted: wc.isAudioMuted() });
    broadcastWinTabs();
  });
  ipcMain.on('toolbar-navigate', (e, inputUrl) => {
    if (e.sender.id !== tv.id) return;
    let target = inputUrl.trim();
    if (!target.startsWith('http://') && !target.startsWith('https://'))
      target = /\.\w{2,}/.test(target) && !target.includes(' ') ? 'https://' + target : `https://www.google.com/search?q=${encodeURIComponent(target)}`;

    // ── Route known-platform domains to the correct session partition ──
    // BrowserView partitions are fixed at creation; if the current tab is on
    // the wrong partition (e.g. user typed linkedin.com in a fresh "+" tab
    // backed by persist:main), the user appears logged out. Swap to a fresh
    // tab on the right partition so the existing session cookies apply.
    let domain = '';
    try { domain = new URL(target).hostname.replace(/^www\./, '').toLowerCase(); } catch (_) {}
    const domainToPlatformKey = {
      'linkedin.com':   'linkedin',
      'eventbrite.com': 'eventbrite',
      'instagram.com':  'instagram',
      'facebook.com':   'facebook',
      'x.com':          'twitter',
      'twitter.com':    'twitter',
      'youtube.com':    'youtube',
      'web.whatsapp.com': 'whatsapp',
    };
    const platformKey = domainToPlatformKey[domain];
    const desiredPartition = platformKey ? `persist:${platformKey}` : null;
    const active = activeTab();
    if (desiredPartition && active && !active.isPanel && active.partition !== desiredPartition) {
      // ── In-place tab swap ──
      // Partitions are fixed per BrowserView, but the USER experience should be
      // "type URL → tab navigates" — not "third tab appears." We:
      //   1. Create a new BrowserView on the correct partition (addTab pushes it
      //      to the end of _tabs).
      //   2. Move the new tab object into the OLD tab's slot in _tabs (so the
      //      visual tab-pill keeps its position).
      //   3. Activate the moved tab.
      //   4. Detach + drop the old (wrong-partition) tab from _tabs.
      const titleHint = platformKey.charAt(0).toUpperCase() + platformKey.slice(1);
      const oldTab = active;
      const oldIdx = win._activeIdx;
      const newTab = addTab(target, desiredPartition, titleHint);

      // Swap positions: place newTab at oldIdx, push oldTab to where newTab was
      const newIdxBeforeSwap = win._tabs.indexOf(newTab); // last index
      win._tabs[oldIdx]            = newTab;
      win._tabs[newIdxBeforeSwap]  = oldTab;

      // Activate the new tab at the old position
      activateTab(oldIdx);

      // Drop the old tab (now sitting at newIdxBeforeSwap)
      try { win.removeBrowserView(oldTab.contentView); } catch (_) {}
      try { oldTab.wc.close?.(); } catch (_) {}
      win._tabs.splice(newIdxBeforeSwap, 1);
      broadcastWinTabs();
      return;
    }

    activeWC()?.loadURL(target);
  });
  ipcMain.on('toolbar-new-tab', (e) => {
    if (e.sender.id === tv.id) openNewTabInWin(win);
  });
  ipcMain.on('toolbar-focus-tab', (e, tabId) => {
    if (e.sender.id !== tv.id) return;
    const idx = win._tabs.findIndex(t => t.id === tabId);
    if (idx >= 0) activateTab(idx);
  });
  ipcMain.on('toolbar-close-tab', (e, tabId) => {
    if (e.sender.id === tv.id) closeTabById(win, tabId);
  });

  // ── Expose tab helpers on win for external callers ───────────
  win._addTab = (tabUrl, tabPartition, tabTitle) => {
    const t = addTab(
      tabUrl,
      tabPartition || opts.partition || `persist:${platform}`,
      tabTitle || 'New Tab'
    );
    activateTab(win._tabs.indexOf(t));
  };
  win._addPanelTab = () => {
    const t = addTab('panel://hub', 'persist:loop-panel', 'Panel', { isPanel: true });
    activateTab(win._tabs.indexOf(t));
    return t;
  };
  win._closeTab = (tabId) => {
    const idx = win._tabs.findIndex(t => t.id === tabId);
    if (idx < 0) return;
    const tab = win._tabs[idx];
    if (tab.isPanel) return; // Panel tab is fixed — never close it
    win.removeBrowserView(tab.contentView);
    win._tabs.splice(idx, 1);
    if (win._tabs.length === 0) { win.close(); return; }
    activateTab(Math.min(win._activeIdx, win._tabs.length - 1));
    broadcastWinTabs();
  };

  // ── Create initial tab + layout ───────────────────────────────
  // opts.panel — first tab is the Loop Panel (hub.html). User opens other
  // platforms FROM the panel — they become additional tabs in this window.
  const firstTab = opts.panel
    ? addTab('panel://hub', 'persist:loop-panel', 'Panel', { isPanel: true })
    : addTab(url, opts.partition || `persist:${platform}`, opts.title || platform);
  win._contentWC = firstTab.wc; // handleCommand default
  repositionViews();

  // Show the window only once LinkedIn's DOM is parsed — kills the multi-
  // second black flash. dom-ready fires before first paint completes but
  // after the document tree exists, so the user sees content immediately.
  let shown = false;
  const showOnce = () => {
    if (shown) return; shown = true;
    win.show();
    setTimeout(() => { try { repositionViews(); } catch (_) {} }, 50);
  };
  firstTab.wc.once('dom-ready', showOnce);
  // Safety net: if dom-ready never fires (network failure, etc.), show after 3s
  setTimeout(showOnce, 3000);

  win.on('closed', () => {
    allToolbars.delete(tv);
    try {
      const t = win._tabs[win._activeIdx];
      const lastUrl = t?.wc.getURL();
      if (lastUrl && lastUrl !== 'about:blank') {
        closedTabs.push({ url: lastUrl, platform });
        if (closedTabs.length > 10) closedTabs.shift();
      }
    } catch (_) {}
    delete windows[platform];
  });

  windows[platform] = win;
  return win;
}

// ── Open a new tab inside an existing window ──────────────────────
function openNewTabInWin(win, url) {
  const newtabUrl = url || `file://${path.join(__dirname, 'renderer', 'newtab.html')}`;
  // addTab is defined in the createWindow closure — access via win._addTab
  win._addTab(newtabUrl);
}

// ── Close a tab by id inside a window ────────────────────────────
function closeTabById(win, tabId) {
  win._closeTab(tabId);
}

// ── Command server ──────────────────────────────────────────────
// CLI sends POST /command with JSON body, Loop executes it

const PLATFORM_URLS = {
  linkedin:  "https://www.linkedin.com/feed/",
  instagram: "https://www.instagram.com/",
  facebook:  "https://www.facebook.com/",
  twitter:   "https://x.com/home",
  youtube:   "https://www.youtube.com/",
  whatsapp:  "https://web.whatsapp.com/",
};

async function handleCommand(cmd) {
  const { platform = "linkedin", action, payload = {} } = cmd;

  // ── Commands that don't need a browser window — checked FIRST ────
  // (these must not call createWindow or they'll open/focus LinkedIn unexpectedly)

  if (action === "queue_file") {
    queuedFile = payload;
    return { queued: true, filename: payload.filename };
  }

  if (action === "show_hud") {
    openHUD();
    if (hudWindow && !hudWindow.isDestroyed()) hudWindow.showInactive();
    return { ok: true };
  }

  if (action === "hud_update") {
    if (!hudWindow || hudWindow.isDestroyed()) {
      openHUD();
      hudWindow.webContents.once('did-finish-load', () => hudSend(payload));
    } else {
      hudSend(payload);
    }
    return { ok: true };
  }

  if (action === "loop_control") {
    return { paused: loopControl.paused, stop: loopControl.stop };
  }

  if (action === "reload_hud") {
    if (hudWindow && !hudWindow.isDestroyed()) hudWindow.webContents.reload();
    return { ok: true };
  }

  if (action === "pause_loop") {
    loopControl.paused = true;
    hudSend({ type: 'paused' });
    return { ok: true, paused: true };
  }

  if (action === "resume_loop") {
    loopControl.paused = false;
    hudSend({ type: 'resumed' });
    return { ok: true, paused: false };
  }

  if (action === "get_csrf") {
    const ses = session.fromPartition('persist:linkedin');
    const cookies = await ses.cookies.get({ url: 'https://www.linkedin.com' });
    const jsession = cookies.find(c => c.name === 'JSESSIONID')?.value?.replace(/"/g, '') || '';
    return { csrfToken: jsession };
  }

  // ── status — never opens a window, just reports current state ───────
  if (action === "status") {
    // New tab-based architecture: find a tab whose URL matches the platform
    // domain across all windows. Fallback to legacy per-platform window cache.
    const domainOf = (p) => ({
      linkedin: 'linkedin.com', instagram: 'instagram.com',
      facebook: 'facebook.com', twitter: 'x.com', youtube: 'youtube.com',
      whatsapp: 'web.whatsapp.com',
    }[p] || p);
    const domain = domainOf(platform);
    for (const w of Object.values(windows)) {
      if (!w || w.isDestroyed() || !w._tabs) continue;
      for (const t of w._tabs) {
        try {
          const u = t.wc && !t.wc.isDestroyed() ? t.wc.getURL() : '';
          if (u && u.includes(domain)) return { ready: true, url: u };
        } catch (_) {}
      }
    }
    // Legacy fallback
    const w = windows[platform];
    if (!w || w.isDestroyed()) return { ready: false, url: null };
    const wc = w._contentWC || w.webContents;
    const currentUrl = wc && !wc.isDestroyed() ? wc.getURL() : null;
    return { ready: !!currentUrl, url: currentUrl };
  }

  // ── Commands below need a browser window ─────────────────────────
  const url = PLATFORM_URLS[platform];
  if (!url) throw new Error(`Unknown platform: ${platform}`);

  const win = createWindow(platform, url);
  const cwc = win._contentWC || win.webContents; // content webContents

  // Wait for page to be ready
  await new Promise((res) => {
    if (cwc.isLoading()) {
      cwc.once("did-finish-load", res);
    } else {
      res();
    }
  });

  // Never steal focus — Patchright CDP sends events directly to the browser's internal state
  // and does not require OS focus or window visibility. User should never see Loop jump to front.

  // get_profile_name — opens hidden window, loads profile, extracts name, closes
  if (action === "get_profile_name") {
    const { profileUrl } = payload;
    return new Promise((resolve) => {
      const profileWin = new BrowserWindow({
        width: 1200, height: 800, show: false,
        webPreferences: { partition: `persist:linkedin`, contextIsolation: true }
      });
      profileWin.loadURL(profileUrl);
      profileWin.webContents.once('did-finish-load', async () => {
        await new Promise(r => setTimeout(r, 4000)); // wait for React to hydrate

        // Try h1 first, fall back to page title
        const name = await profileWin.webContents.executeJavaScript(`
          (function() {
            const h1 = document.querySelector('h1.text-heading-xlarge') || document.querySelector('h1');
            if (h1 && h1.innerText.trim()) return h1.innerText.trim();
            // Fall back to page title: "Name - Profession | LinkedIn"
            const title = document.title;
            const match = title.match(/^(.+?)\\s*[\\-|]/);
            return match ? match[1].trim() : title.trim();
          })()
        `).catch(() => null);

        const headline = await profileWin.webContents.executeJavaScript(`
          document.querySelector('.text-body-medium.break-words')?.innerText?.trim() || null
        `).catch(() => null);

        profileWin.destroy();
        resolve({ name, headline, url: profileUrl });
      });
      setTimeout(() => { profileWin.destroy(); resolve({ error: 'timeout' }); }, 15000);
    });
  }

  // get_bounds returns window screen position for osascript clicking
  if (action === "get_bounds") {
    const b = win.getBounds();
    return { x: b.x, y: b.y, width: b.width, height: b.height };
  }

  // cursor_status — returns OS cursor position + window bounds for cursor guard
  if (action === "cursor_status") {
    const { screen: electronScreen } = require('electron');
    const cursor = electronScreen.getCursorScreenPoint();
    const bounds = win.getBounds();
    return { cursor, bounds };
  }


  // read_page — works on ANY platform, returns visible interactive elements
  // Used by Claude to understand new/custom platforms before writing automation
  if (action === "read_page") {
    const { chromium } = require('patchright');
    const browser  = await chromium.connectOverCDP('http://localhost:9229');
    const pages    = browser.contexts().flatMap(c => c.pages());
    const page     = pages.find(p => p.url().includes(new URL(cmd.payload?.matchUrl || cwc.getURL()).hostname))
                  || pages[0];
    if (!page) return { error: 'No page found' };
    const reader   = require('./src/page-reader');
    const elements = await reader.readPage(page);
    const html     = payload.includeHtml
      ? await page.content()
      : null;
    return { ...elements, ...(html ? { html } : {}) };
  }

  // Route to platform-specific action handler
  try {
    const handler = require(`./src/platforms/${platform}/actions`);
    return handler.execute(cwc, action, payload);
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND') throw new Error(`No action handler for platform "${platform}" — use read_page to inspect it first`);
    throw err;
  }
}

function startCommandServer() {
  const server = http.createServer(async (req, res) => {
    // GET routes
    if (req.method === "GET") {
      if (req.url === "/skills") {
        res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
        return res.end(JSON.stringify(loadSkills()));
      }
      if (req.url === "/loop/list") {
        res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
        return res.end(JSON.stringify({ ok: true, loops: loopRegistry.getLoops(), running: _runningLoopName }));
      }
      if (req.url === "/skill/list") {
        res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
        return res.end(JSON.stringify({ ok: true, skills: loopRegistry.getSkills() }));
      }
      if (req.url === "/memory/list") {
        res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
        return res.end(JSON.stringify({ ok: true, memories: siteMemoryStore.listMemories() }));
      }
    }

    if (req.method !== "POST") {
      res.writeHead(404);
      return res.end();
    }

    // Loop routes (POST)
    const LOOP_ROUTES = new Set(['/loop/run', '/loop/stop', '/loop/state', '/loop/config/read', '/loop/config/save', '/loop/draft/save', '/loop/drafts/list', '/loop/drafts/delete', '/loop/drafts/promote', '/site/login-status', '/eventbrite/credentials/meta', '/eventbrite/credentials/save', '/eventbrite/credentials/clear', '/eventbrite/events/list', '/eventbrite/orgs/list']);
    const isLoopRoute = LOOP_ROUTES.has(req.url);
    if (req.url !== "/command" && !isLoopRoute) {
      res.writeHead(404);
      return res.end();
    }

    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", async () => {
      try {
        const payload = body ? JSON.parse(body) : {};
        let result;
        if (req.url === "/command") {
          console.log(`[server] command:`, payload);
          result = await handleCommand(payload);
        } else if (req.url === "/loop/run") {
          result = runLoop(payload.name, payload.params || {});
        } else if (req.url === "/loop/stop") {
          result = stopLoop();
        } else if (req.url === "/loop/state") {
          result = getLoopState();
        } else if (req.url === "/loop/config/read") {
          result = readLoopConfig(payload.name);
        } else if (req.url === "/loop/config/save") {
          result = writeLoopConfig(payload.name, payload.config || {});
        } else if (req.url === "/loop/draft/save") {
          result = saveLoopDraft(payload.manifest || {});
        } else if (req.url === "/loop/drafts/list") {
          result = listLoopDrafts();
        } else if (req.url === "/loop/drafts/delete") {
          result = deleteLoopDraft(payload.file);
        } else if (req.url === "/loop/drafts/promote") {
          result = promoteLoopDraft(payload.file);
        } else if (req.url === "/site/login-status") {
          result = await getSiteLoginStatus(payload.domain);
        } else if (req.url === "/eventbrite/credentials/meta") {
          result = await require('./core/eventbrite-api').getCredentialsMeta();
        } else if (req.url === "/eventbrite/credentials/save") {
          result = require('./core/eventbrite-api').saveCredentials(payload || {});
        } else if (req.url === "/eventbrite/credentials/clear") {
          result = require('./core/eventbrite-api').clearCredentials();
        } else if (req.url === "/eventbrite/orgs/list") {
          result = await require('./core/eventbrite-api').listOrgsWithStatus();
        } else if (req.url === "/eventbrite/events/list") {
          result = await require('./core/eventbrite-api').listEvents(payload || {});
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, result }));
      } catch (err) {
        console.error(`[server] error:`, err.message);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });
  });

  server.listen(PORT, "127.0.0.1", () => {
    console.log(`[loop] command server ready on port ${PORT}`);
  });
}

// ── Log viewer window (singleton) ────────────────────────────────
let logViewerWindow = null;

function openLogViewer() {
  if (logViewerWindow && !logViewerWindow.isDestroyed()) {
    logViewerWindow.focus();
    return;
  }

  const logsHtmlPath = path.join(__dirname, 'renderer', 'logs.html');
  // Fail gracefully if logs.html hasn't been created yet
  if (!fs.existsSync(logsHtmlPath)) {
    console.warn('[openLogViewer] renderer/logs.html not found — skipping');
    return;
  }

  const iconPath = path.join(__dirname, 'loop-dock-icon.png');
  logViewerWindow = new BrowserWindow({
    width: 800,
    height: 600,
    title: 'Agent Loop — Logs',
    icon: iconPath,
    titleBarStyle: 'hiddenInset',
    backgroundColor: '#080d05',
    webPreferences: {
      preload: path.join(__dirname, 'logs-preload.js'),
      contextIsolation: true,
    },
  });

  logViewerWindow.loadFile(logsHtmlPath);
  logViewerWindow.on('closed', () => { logViewerWindow = null; });
}

ipcMain.on('open-log-viewer', () => openLogViewer());

// ── History panel (singleton) ─────────────────────────────────────
let historyWindow = null;

function openHistoryPanel() {
  if (historyWindow && !historyWindow.isDestroyed()) {
    historyWindow.focus();
    return;
  }

  const histHtmlPath = path.join(__dirname, 'renderer', 'history.html');
  if (!fs.existsSync(histHtmlPath)) {
    console.warn('[openHistoryPanel] renderer/history.html not found — skipping');
    return;
  }

  const iconPath = path.join(__dirname, 'loop-dock-icon.png');
  historyWindow = new BrowserWindow({
    width: 700,
    height: 550,
    title: 'Agent Loop — History',
    icon: iconPath,
    titleBarStyle: 'hiddenInset',
    backgroundColor: '#080d05',
    webPreferences: {
      preload: path.join(__dirname, 'history-preload.js'),
      contextIsolation: true,
    },
  });

  historyWindow.loadFile(histHtmlPath);
  historyWindow.on('closed', () => { historyWindow = null; });
}

ipcMain.handle('get-history', () => browsingHistory.slice(0, 200));
ipcMain.handle('clear-history', () => { browsingHistory.length = 0; return true; });
ipcMain.on('history-open-url', (_, url) => {
  const win = Object.values(windows).find(w => w && !w.isDestroyed());
  if (win) (win._contentWC || win.webContents).loadURL(url);
});

// ── Shortcuts panel (singleton) ───────────────────────────────────
let shortcutsWindow = null;

function openShortcutsPanel() {
  if (shortcutsWindow && !shortcutsWindow.isDestroyed()) {
    shortcutsWindow.focus();
    return;
  }

  const scHtmlPath = path.join(__dirname, 'renderer', 'shortcuts.html');
  if (!fs.existsSync(scHtmlPath)) {
    console.warn('[openShortcutsPanel] renderer/shortcuts.html not found — skipping');
    return;
  }

  const iconPath = path.join(__dirname, 'loop-dock-icon.png');
  shortcutsWindow = new BrowserWindow({
    width: 460,
    height: 520,
    title: 'Agent Loop — Keyboard Shortcuts',
    icon: iconPath,
    titleBarStyle: 'hiddenInset',
    backgroundColor: '#080d05',
    resizable: false,
    webPreferences: {
      contextIsolation: true,
    },
  });

  shortcutsWindow.loadFile(scHtmlPath);
  shortcutsWindow.on('closed', () => { shortcutsWindow = null; });
}

// ── New-Loop wizard window ────────────────────────────────────────
let wizardWindow = null;

function openLoopWizard(editName) {
  if (wizardWindow && !wizardWindow.isDestroyed()) { wizardWindow.show(); wizardWindow.focus(); return; }

  const iconPath = path.join(__dirname, 'loop-dock-icon.png');
  wizardWindow = new BrowserWindow({
    width: 1100,
    height: 760,
    minWidth: 880,
    minHeight: 600,
    title: editName ? `Agent Loop — Clone ${editName}` : 'Agent Loop — New Loop',
    icon: iconPath,
    titleBarStyle: 'hiddenInset',
    backgroundColor: '#060e07',
    webPreferences: {
      preload: path.join(__dirname, 'wizard-preload.js'),
      contextIsolation: true,
    },
  });

  const loadOpts = editName ? { query: { edit: editName } } : undefined;
  wizardWindow.loadFile(path.join(__dirname, 'renderer', 'wizard.html'), loadOpts);
  wizardWindow.on('closed', () => { wizardWindow = null; });
}

ipcMain.handle('open-loop-wizard', (_e, editName) => openLoopWizard(editName));
ipcMain.on('wizard-close', () => {
  if (wizardWindow && !wizardWindow.isDestroyed()) wizardWindow.close();
});
ipcMain.handle('wizard-choose-folder', async () => {
  if (!wizardWindow || wizardWindow.isDestroyed()) return null;
  const { dialog } = require('electron');
  const r = await dialog.showOpenDialog(wizardWindow, {
    properties: ['openDirectory', 'createDirectory'],
    title: 'Choose source folder for this loop',
  });
  return (!r.canceled && r.filePaths[0]) ? r.filePaths[0] : null;
});

// ── Loop control state (read by post-loop via HTTP) ───────────────
const loopControl = { paused: false, stop: false };

// ── HUD overlay window ────────────────────────────────────────────
// Set to false to globally disable the HUD overlay + on-page pill.
const HUD_ENABLED = false;
let hudWindow = null;

function openHUD() {
  if (!HUD_ENABLED) return;
  if (hudWindow && !hudWindow.isDestroyed()) { hudWindow.focus(); return; }

  const { screen: electronScreen } = require('electron');
  const { width } = electronScreen.getPrimaryDisplay().workAreaSize;
  const HUD_W = 480, HUD_H = 58;

  const { height: screenH } = electronScreen.getPrimaryDisplay().workAreaSize;

  hudWindow = new BrowserWindow({
    title: 'Agent Loop',
    width: HUD_W, height: HUD_H,
    x: Math.round((width - HUD_W) / 2),
    y: screenH - HUD_H - 24,
    frame: false, transparent: true,
    alwaysOnTop: true, resizable: false,
    skipTaskbar: true, hasShadow: false,
    focusable: false,
    // `type: 'panel'` is the canonical macOS pattern for floating overlays —
    // the window NEVER becomes the key window, so every click on it is
    // dispatched to webContents without consuming activation. Replaces the
    // older `acceptFirstMouse` workaround which only catches the first click.
    type: process.platform === 'darwin' ? 'panel' : undefined,
    acceptFirstMouse: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'hud-preload.js'),
      contextIsolation: true,
    },
  });
  hudWindow.setAlwaysOnTop(true, 'floating');
  hudWindow.setVisibleOnAllWorkspaces(false, { visibleOnFullScreen: false });
  hudWindow.once('ready-to-show', () => hudWindow.showInactive());
  hudWindow.loadFile(path.join(__dirname, 'renderer', 'hud-overlay.html'));
  hudWindow.on('closed', () => { hudWindow = null; hudVisible = false; broadcastHudState(); });
  hudVisible = true;
  setTimeout(() => broadcastHudState(), 500); // give toolbar time to load
}

// ── HUD toggle — triggered by –/+ button in toolbar ──────────────────
let hudVisible = false;

function broadcastHudState() {
  for (const tv of allToolbars) {
    if (tv.isDestroyed()) { allToolbars.delete(tv); continue; }
    try { tv.send('hud-state', { visible: hudVisible }); } catch (_) {}
  }
}

ipcMain.on('hud-toggle', () => {
  if (hudVisible) {
    if (hudWindow && !hudWindow.isDestroyed()) hudWindow.hide();
    hudVisible = false;
  } else {
    if (hudWindow && !hudWindow.isDestroyed()) hudWindow.showInactive();
    else openHUD();
    hudVisible = true;
  }
  broadcastHudState();
});

// ── HUD minimize → small pill pinned to active Loop window's bottom-right ──


function broadcastToLoopPages(channel, data) {
  // Platform tabs (LinkedIn, Instagram, etc.)
  for (const w of Object.values(windows)) {
    if (!w || w.isDestroyed()) continue;
    for (const tab of (w._tabs || [])) {
      try { if (!tab.wc.isDestroyed()) tab.wc.send(channel, data); } catch (_) {}
    }
  }
  // Hub window (shown when no platform is open)
  try { if (hubWindow && !hubWindow.isDestroyed()) hubWindow.webContents.send(channel, data); } catch (_) {}
}

ipcMain.on('hud-minimize-pill', () => {
  if (!hudWindow || hudWindow.isDestroyed()) return;
  hudWindow.hide();
  broadcastToLoopPages('hud-pill-show');
});

ipcMain.on('hud-restore-from-page', () => {
  broadcastToLoopPages('hud-pill-hide');
  if (hudWindow && !hudWindow.isDestroyed()) {
    hudWindow.showInactive();
    hudWindow.webContents.send('hud-restore');
  } else {
    openHUD();
  }
});

ipcMain.on('hud-hide', () => {
  if (hudWindow && !hudWindow.isDestroyed()) hudWindow.hide();
  hudVisible = false; broadcastHudState();
});
ipcMain.on('hud-show', () => {
  if (hudWindow && !hudWindow.isDestroyed()) hudWindow.showInactive();
  else openHUD();
  hudVisible = true; broadcastHudState();
});

function hudSend(data) {
  if (hudWindow && !hudWindow.isDestroyed())
    hudWindow.webContents.send('hud-update', data);
}

ipcMain.on('hud-control', (_, action) => {
  if (action === 'start') {
    hudSend({ type: 'cli_hint' }); // HUD shows the CLI instruction
  }
  if (action === 'pause')  { loopControl.paused = true;  hudSend({ type: 'paused' });  }
  if (action === 'resume') { loopControl.paused = false; hudSend({ type: 'resumed' }); }
  if (action === 'stop')   { loopControl.stop = true;    hudSend({ type: 'stopped' }); }
});

// ── Hub window (platform selector) ───────────────────────────────
let hubWindow = null;

function openHub() {
  if (hubWindow && !hubWindow.isDestroyed()) { hubWindow.focus(); return; }

  const iconPath = path.join(__dirname, 'loop-dock-icon.png');
  const { screen: electronScreen } = require('electron');
  const { width: hubW, height: hubH } = electronScreen.getPrimaryDisplay().workAreaSize;
  hubWindow = new BrowserWindow({
    title: 'Agent Loop',
    width: hubW,
    height: hubH,
    x: 0, y: 0,
    frame: false,
    transparent: false,
    resizable: true,
    show: false,
    acceptFirstMouse: true, // first click on inactive window registers (not just activates)
    icon: iconPath,
    backgroundColor: '#080d05',
    webPreferences: {
      preload: path.join(__dirname, 'hub-preload.js'),
      contextIsolation: true,
    },
  });
  hubWindow.once('ready-to-show', () => hubWindow.show());
  hubWindow.loadFile(path.join(__dirname, 'renderer', 'hub.html'));
  hubWindow.on('closed', () => { hubWindow = null; });
}

// IPC: hub window controls
ipcMain.on('hub-minimize', () => hubWindow?.minimize());
ipcMain.on('hub-maximize', () => hubWindow?.isMaximized() ? hubWindow.unmaximize() : hubWindow?.maximize());

// IPC: panel clicks "open platform" — add a tab to the main window.
// The panel itself stays as tab 0; the new platform opens as a normal tab.
ipcMain.handle('open-platform', (event, platform) => {
  const url = PLATFORM_URLS[platform];
  if (!url) return { error: 'Unknown platform' };
  const mainWin = windows['main'];
  if (mainWin && !mainWin.isDestroyed()) {
    mainWin._addTab(url, `persist:${platform}`, platform.charAt(0).toUpperCase() + platform.slice(1));
    return { ok: true };
  }
  // Fallback (shouldn't normally hit): no main window — create one with panel
  // then add the platform tab.
  const win = createWindow('main', null, { panel: true, title: 'Agent Loop' });
  setTimeout(() => { try { win._addTab(url, `persist:${platform}`, platform); } catch (_) {} }, 500);
  return { ok: true };
});

// ── Custom platforms (user-added via "+" in hub) ──────────────────
const CUSTOM_PLATFORMS_FILE = path.join(__dirname, 'session-data', 'custom-platforms.json');

function loadCustomPlatforms() {
  try {
    if (fs.existsSync(CUSTOM_PLATFORMS_FILE))
      return JSON.parse(fs.readFileSync(CUSTOM_PLATFORMS_FILE, 'utf8'));
  } catch (_) {}
  return [];
}

function saveCustomPlatforms(list) {
  fs.writeFileSync(CUSTOM_PLATFORMS_FILE, JSON.stringify(list, null, 2));
}

ipcMain.handle('get-custom-platforms', () => loadCustomPlatforms());

// ── Skills registry ────────────────────────────────────────────────
const SKILLS_DIR = path.join(__dirname, 'skills');
function loadSkills() {
  try {
    if (!fs.existsSync(SKILLS_DIR)) return [];
    return fs.readdirSync(SKILLS_DIR)
      .filter(f => f.endsWith('.json'))
      .map(f => {
        try { return JSON.parse(fs.readFileSync(path.join(SKILLS_DIR, f), 'utf8')); }
        catch (_) { return null; }
      })
      .filter(Boolean);
  } catch (_) { return []; }
}
ipcMain.handle('get-skills', () => loadSkills());

function closeHubWhenWindowVisible(win) {
  const closeHub = () => {
    if (hubWindow && !hubWindow.isDestroyed()) hubWindow.close();
  };
  if (win && !win.isDestroyed() && !win.isVisible()) {
    win.once('show', closeHub);
    setTimeout(closeHub, 4000); // safety net
  } else {
    closeHub();
  }
}

ipcMain.handle('add-platform', (_, { name, url }) => {
  const list = loadCustomPlatforms();
  const id   = `custom_${Date.now()}`;
  list.push({ id, name, url, addedAt: Date.now() });
  saveCustomPlatforms(list);
  const mainWin = windows['main'];
  if (mainWin && !mainWin.isDestroyed()) {
    mainWin._addTab(url, `persist:${id}`, name);
  } else {
    const win = createWindow('main', null, { panel: true, title: 'Agent Loop' });
    setTimeout(() => { try { win._addTab(url, `persist:${id}`, name); } catch (_) {} }, 500);
  }
  return { ok: true, id };
});

ipcMain.handle('open-custom-platform', (_, id) => {
  const p = loadCustomPlatforms().find(p => p.id === id);
  if (!p) return { error: 'Not found' };
  const mainWin = windows['main'];
  if (mainWin && !mainWin.isDestroyed()) {
    mainWin._addTab(p.url, `persist:${id}`, p.name);
  } else {
    const win = createWindow('main', null, { panel: true, title: 'Agent Loop' });
    setTimeout(() => { try { win._addTab(p.url, `persist:${id}`, p.name); } catch (_) {} }, 500);
  }
  return { ok: true };
});

ipcMain.handle('delete-custom-platform', (_, id) => {
  saveCustomPlatforms(loadCustomPlatforms().filter(p => p.id !== id));
  return { ok: true };
});


app.whenReady().then(() => {
  // Run as an accessory app on macOS — no dock icon, doesn't grab the
  // foreground when its BrowserView receives CDP synthetic clicks. The user
  // can still see Loop's windows; they just don't steal focus from whatever
  // app the user is working in. HUD (panel-type window) stays visible.
  if (process.platform === 'darwin' && app.setActivationPolicy) {
    app.setActivationPolicy('accessory');
  }
  const iconPath = path.join(__dirname, 'loop-dock-icon.png');
  if (process.platform === 'darwin' && fs.existsSync(iconPath)) {
    try { app.dock.setIcon(nativeImage.createFromPath(iconPath)); } catch (_) {}
  }

  startCommandServer();
  buildMenu(app, windows, openLogViewer, openHistoryPanel, openShortcutsPanel);

  // Splash is a one-time intro. After first launch we skip straight to the Hub.
  const SPLASH_SEEN_FILE = path.join(__dirname, 'session-data', 'splash-seen');
  const splashSeen = fs.existsSync(SPLASH_SEEN_FILE);

  // Shared "after splash" routine — opens one main window with the Panel as
  // the leftmost tab, then sets up the HUD pill. Platforms the user opens
  // from the panel are added as additional tabs in this same window.
  function enterLoop() {
    createWindow('main', null, { panel: true, title: 'Agent Loop' });
    if (HUD_ENABLED) {
      setTimeout(() => {
        openHUD();
        setTimeout(() => {
          if (hudWindow && !hudWindow.isDestroyed()) hudWindow.hide();
          broadcastToLoopPages('hud-pill-show');
        }, 800);
      }, 3000);
    }
  }

  if (splashSeen) {
    // Returning user — skip splash entirely
    enterLoop();
  } else {
    // First launch — show splash, mark seen on continue
    const splash = new BrowserWindow({
      title: 'Agent Loop',
      width: 1440, height: 900,
      frame: false, center: true, resizable: false,
      icon: iconPath, backgroundColor: '#080d05',
      webPreferences: {
        preload: path.join(__dirname, 'splash-preload.js'),
        contextIsolation: true,
      },
    });
    splash.loadFile(path.join(__dirname, 'renderer', 'splash.html'));
    splash.once('ready-to-show', () => splash.show());

    ipcMain.once('splash-continue', () => {
      try { fs.writeFileSync(SPLASH_SEEN_FILE, String(Date.now())); } catch (_) {}
      enterLoop();
      splash.destroy();
    });
  }

  app.on('activate', () => {
    // Only open a new main window if NO windows exist — don't disrupt anything active.
    const hasOpenWindows = Object.values(windows).some(w => w && !w.isDestroyed());
    if (!hasOpenWindows) createWindow('main', null, { panel: true, title: 'Agent Loop' });
  });
});

// IPC: read log files for log viewer
ipcMain.handle('get-logs', async (_, type = 'today') => {
  const log = require('./src/logger');
  if (type === 'today') return log.getToday();
  if (type === 'errors') {
    const errFile = require('path').join(__dirname, 'logs', 'errors.log');
    return require('fs').existsSync(errFile) ? require('fs').readFileSync(errFile, 'utf8') : '';
  }
  return '';
});

// Quit completely on all platforms — no ghost in dock
app.on("window-all-closed", () => app.quit());

// Also handle dock right-click Quit
app.on("before-quit", () => {
  if (hubWindow && !hubWindow.isDestroyed()) hubWindow.destroy();

  // Save session — restore on next launch
  try {
    const session = Object.entries(windows)
      .filter(([, w]) => w && !w.isDestroyed())
      .map(([platform, w]) => ({
        platform, url: (w._contentWC || w.webContents).getURL()
      })).filter(s => s.url && s.url !== 'about:blank');
    fs.writeFileSync(SESSION_FILE, JSON.stringify(session, null, 2));
  } catch (_) {}
});
