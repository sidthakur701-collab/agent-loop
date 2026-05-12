require("dotenv").config();
const { app, BrowserWindow, BrowserView, session, ipcMain, nativeImage, nativeTheme } = require("electron");
const path = require("path");
const http = require("http");
const fs = require("fs");
const buildMenu = require('./src/menu');

// ── Silk branding ─────────────────────────────────────────────────
app.setName('Silk');
nativeTheme.themeSource = 'dark'; // keep native macOS tab bar dark at all times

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

const PORT = 3847;
const SESSION_DIR = path.join(__dirname, "session-data");

if (!fs.existsSync(SESSION_DIR)) fs.mkdirSync(SESSION_DIR, { recursive: true });

// Randomised per-session fingerprint — generated once at startup, consistent within session
const SESSION_FP = {
  width:       1360 + Math.floor(Math.random() * 80),        // 1360–1440
  height:      860  + Math.floor(Math.random() * 60),         // 860–920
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
          favicon: w._silkFavicon || null,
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
  // opts.title     — override window title (default: `Silk — ${platformCapitalized}`)
  // opts.noCache   — if true, don't deduplicate via windows[platform] cache

  if (!opts.noCache && windows[platform]) {
    windows[platform].focus();
    return windows[platform];
  }

  const iconPath = path.join(__dirname, 'silk-dock-icon.png');
  const win = new BrowserWindow({
    width: SESSION_FP.width,
    height: SESSION_FP.height + TOOLBAR_H,
    title: opts.title || `Silk — ${platform.charAt(0).toUpperCase() + platform.slice(1)}`,
    icon: iconPath,
    titleBarStyle: 'hiddenInset',
    backgroundColor: '#080d05',
    webPreferences: { contextIsolation: true },
  });

  // ── Per-window tab state ──────────────────────────────────────
  win._tabs      = [];   // [{ id, contentView, wc, title, favicon }]
  win._activeIdx = 0;

  // ── Toolbar BrowserView — always on top at y:0 ───────────────
  const toolbarView = new BrowserView({
    webPreferences: { preload: path.join(__dirname, 'toolbar-preload.js'), contextIsolation: true },
  });
  win.addBrowserView(toolbarView);
  const tv = toolbarView.webContents;
  allToolbars.add(tv);
  tv.loadFile(path.join(__dirname, 'renderer', 'browser-toolbar.html'));
  tv.on('did-finish-load', () => { sendToolbarState({}); broadcastWinTabs(); });

  // ── Layout ────────────────────────────────────────────────────
  function repositionViews() {
    const [w, h] = win.getContentSize();
    toolbarView.setBounds({ x: 0, y: 0,         width: w, height: TOOLBAR_H });
    win._tabs.forEach((tab, i) => {
      if (i === win._activeIdx) {
        tab.contentView.setBounds({ x: 0, y: TOOLBAR_H, width: w, height: Math.max(0, h - TOOLBAR_H) });
      } else {
        tab.contentView.setBounds({ x: 0, y: 0, width: 0, height: 0 }); // hidden
      }
    });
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
        ...extra,
      });
    } catch (_) {}
  }

  // ── Per-window tab list broadcast ─────────────────────────────
  function broadcastWinTabs() {
    const tabs = win._tabs.map((t, i) => ({
      id:      t.id,
      title:   (t.wc.isDestroyed() ? t.title : t.wc.getTitle()) || t.title || 'New Tab',
      url:     t.wc.isDestroyed() ? t.url   : t.wc.getURL(),
      favicon: t.favicon || null,
      muted:   !t.wc.isDestroyed() && t.wc.isAudioMuted(),
      active:  i === win._activeIdx,
    }));
    try { tv.send('toolbar-tabs', tabs); } catch (_) {}
  }

  // ── Activate a tab by index ───────────────────────────────────
  function activateTab(idx) {
    win._activeIdx = idx;
    repositionViews();
    sendToolbarState({});
    broadcastWinTabs();
    win._contentWC = activeWC(); // keep handleCommand reference current
  }

  // ── Add a content BrowserView tab ────────────────────────────
  function addTab(tabUrl, tabPartition, tabTitle) {
    const tabId = `${platform}_t${Date.now()}`;
    const cv = new BrowserView({
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        partition: tabPartition || opts.partition || `persist:${platform}`,
        additionalArguments: [`--silk-fp=${JSON.stringify(SESSION_FP)}`],
      },
    });
    win.addBrowserView(cv);
    const wc = cv.webContents;
    const tab = { id: tabId, contentView: cv, wc, url: tabUrl, title: tabTitle || 'New Tab', favicon: null };
    win._tabs.push(tab);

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
          const dest = path.join(require('os').homedir(), 'Desktop', `silk-screenshot-${ts}.png`);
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

    wc.loadURL(tabUrl);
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
  win._addTab = (tabUrl) => {
    const t = addTab(tabUrl, opts.partition || `persist:${platform}`, 'New Tab');
    activateTab(win._tabs.indexOf(t));
  };
  win._closeTab = (tabId) => {
    const idx = win._tabs.findIndex(t => t.id === tabId);
    if (idx < 0) return;
    const tab = win._tabs[idx];
    win.removeBrowserView(tab.contentView);
    win._tabs.splice(idx, 1);
    if (win._tabs.length === 0) { win.close(); return; }
    activateTab(Math.min(win._activeIdx, win._tabs.length - 1));
    broadcastWinTabs();
  };

  // Load about:blank in the shell window so its CDP Runtime context initialises
  // immediately — prevents Patchright from hanging on an uninitialized target.
  win.loadURL('about:blank');

  // ── Create initial tab + layout ───────────────────────────────
  const firstTab = addTab(url, opts.partition || `persist:${platform}`, opts.title || platform);
  win._contentWC = firstTab.wc; // handleCommand default
  repositionViews();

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
// CLI sends POST /command with JSON body, Electron executes it

const PLATFORM_URLS = {
  linkedin: "https://www.linkedin.com/feed/",
  instagram: "https://www.instagram.com/",
  facebook: "https://www.facebook.com/",
};

async function handleCommand(cmd) {
  const { platform = "linkedin", action, payload = {} } = cmd;

  // queue_file is main-process only — stores file data for preload to consume on file input click
  if (action === "queue_file") {
    queuedFile = payload;
    return { queued: true, filename: payload.filename };
  }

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
  // and does not require OS focus or window visibility. User should never see Silk jump to front.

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

  // hud_update — post-loop sends status; opens HUD on first call
  if (action === "hud_update") {
    if (!hudWindow || hudWindow.isDestroyed()) openHUD();
    setTimeout(() => hudSend(payload), 300); // slight delay to let HUD finish loading
    return { ok: true };
  }

  // loop_control — post-loop polls for pause/stop signals from HUD
  if (action === "loop_control") {
    return { paused: loopControl.paused, stop: loopControl.stop };
  }

  // get_csrf — reads JSESSIONID from persist:linkedin partition (HttpOnly, inaccessible to JS)
  if (action === "get_csrf") {
    const ses = session.fromPartition('persist:linkedin');
    const cookies = await ses.cookies.get({ url: 'https://www.linkedin.com' });
    const jsession = cookies.find(c => c.name === 'JSESSIONID')?.value?.replace(/"/g, '') || '';
    return { csrfToken: jsession };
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
    if (req.method !== "POST" || req.url !== "/command") {
      res.writeHead(404);
      return res.end();
    }

    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", async () => {
      try {
        const cmd = JSON.parse(body);
        console.log(`[server] command received:`, cmd);
        const result = await handleCommand(cmd);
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
    console.log(`[social-cli] command server ready on port ${PORT}`);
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

  const iconPath = path.join(__dirname, 'silk-dock-icon.png');
  logViewerWindow = new BrowserWindow({
    width: 800,
    height: 600,
    title: 'Silk — Logs',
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

  const iconPath = path.join(__dirname, 'silk-dock-icon.png');
  historyWindow = new BrowserWindow({
    width: 700,
    height: 550,
    title: 'Silk — History',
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

  const iconPath = path.join(__dirname, 'silk-dock-icon.png');
  shortcutsWindow = new BrowserWindow({
    width: 460,
    height: 520,
    title: 'Silk — Keyboard Shortcuts',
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

// ── Loop control state (read by post-loop via HTTP) ───────────────
const loopControl = { paused: false, stop: false };
let   loopProcess  = null; // child process handle for post-loop.js

function startPostLoop() {
  const { spawn } = require('child_process');
  const postsRoot = path.join(require('os').homedir(), 'Projects', 'linkedin-posts');
  const today     = new Date().toISOString().slice(0, 10);
  const todayDir  = path.join(postsRoot, today);

  // ── Pre-flight checks ──────────────────────────────────────────
  // 1. LinkedIn window must be open and on linkedin.com
  const liWin = windows['linkedin'];
  const liUrl = liWin && !liWin.isDestroyed()
    ? (liWin._contentWC || liWin.webContents).getURL()
    : null;

  if (!liUrl || !liUrl.includes('linkedin.com')) {
    hudSend({ type: 'error', message: 'LinkedIn not connected — open LinkedIn first from the hub' });
    return { error: 'linkedin_not_open' };
  }

  // 2. Today's posts folder must exist
  if (!fs.existsSync(todayDir)) {
    hudSend({ type: 'error', message: `No posts folder for today (${today}) — add content first` });
    return { error: 'no_folder' };
  }

  // 3. Must have unposted txt files
  const files = fs.readdirSync(todayDir).filter(f => f.endsWith('.txt') && !f.startsWith('00-'));
  if (files.length === 0) {
    hudSend({ type: 'error', message: `No .txt files in today's folder — nothing to post` });
    return { error: 'no_files' };
  }

  // 4. Avoid double-start
  if (loopProcess && !loopProcess.killed) {
    hudSend({ type: 'error', message: 'Loop is already running' });
    return { error: 'already_running' };
  }

  // ── All good — spawn the loop ──────────────────────────────────
  loopControl.paused = false;
  loopControl.stop   = false;

  loopProcess = spawn('node', ['post-loop.js'], {
    cwd:   __dirname,
    stdio: 'pipe',
    env:   { ...process.env },
  });

  loopProcess.stdout.on('data', d => process.stdout.write(d));
  loopProcess.stderr.on('data', d => process.stderr.write(d));

  loopProcess.on('exit', (code) => {
    loopProcess = null;
    if (!loopControl.stop) hudSend({ type: 'stopped', message: 'Loop ended', posted: 0 });
  });

  console.log('[hud] post-loop.js spawned, PID:', loopProcess.pid);
  return { ok: true };
}

// ── HUD overlay window ────────────────────────────────────────────
let hudWindow = null;

function openHUD() {
  if (hudWindow && !hudWindow.isDestroyed()) { hudWindow.focus(); return; }

  const { screen: electronScreen } = require('electron');
  const { width } = electronScreen.getPrimaryDisplay().workAreaSize;
  const HUD_W = 430, HUD_H = 58;

  hudWindow = new BrowserWindow({
    width: HUD_W, height: HUD_H,
    x: Math.round((width - HUD_W) / 2), y: 16,
    frame: false, transparent: true,
    alwaysOnTop: true, resizable: false,
    skipTaskbar: true, hasShadow: false,
    webPreferences: {
      preload: path.join(__dirname, 'hud-preload.js'),
      contextIsolation: true,
    },
  });
  hudWindow.setAlwaysOnTop(true, 'floating');
  hudWindow.loadFile(path.join(__dirname, 'renderer', 'hud-overlay.html'));
  hudWindow.on('closed', () => { hudWindow = null; });
}

function hudSend(data) {
  if (hudWindow && !hudWindow.isDestroyed())
    hudWindow.webContents.send('hud-update', data);
}

ipcMain.on('hud-control', (_, action) => {
  if (action === 'start')  { startPostLoop(); }
  if (action === 'pause')  { loopControl.paused = true;  hudSend({ type: 'paused' });  }
  if (action === 'resume') { loopControl.paused = false; hudSend({ type: 'resumed' }); }
  if (action === 'stop')   {
    loopControl.stop = true;
    if (loopProcess && !loopProcess.killed) loopProcess.kill('SIGTERM');
    hudSend({ type: 'stopped' });
  }
});

// ── Hub window (platform selector) ───────────────────────────────
let hubWindow = null;

function openHub() {
  if (hubWindow && !hubWindow.isDestroyed()) { hubWindow.focus(); return; }

  const iconPath = path.join(__dirname, 'silk-dock-icon.png');
  hubWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    frame: false,
    transparent: false,
    center: true,
    resizable: true,
    icon: iconPath,
    backgroundColor: '#080d05',
    webPreferences: {
      preload: path.join(__dirname, 'hub-preload.js'),
      contextIsolation: true,
    },
  });
  hubWindow.loadFile(path.join(__dirname, 'renderer', 'hub.html'));
  hubWindow.on('closed', () => { hubWindow = null; });
}

// IPC: hub window controls
ipcMain.on('hub-minimize', () => hubWindow?.minimize());
ipcMain.on('hub-maximize', () => hubWindow?.isMaximized() ? hubWindow.unmaximize() : hubWindow?.maximize());

// IPC: hub clicks "open platform" button — open platform then close hub
ipcMain.handle('open-platform', (event, platform) => {
  const url = PLATFORM_URLS[platform];
  if (!url) return { error: 'Unknown platform' };
  createWindow(platform, url);
  if (hubWindow && !hubWindow.isDestroyed()) hubWindow.close();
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

ipcMain.handle('add-platform', (_, { name, url }) => {
  const list = loadCustomPlatforms();
  const id   = `custom_${Date.now()}`;
  list.push({ id, name, url, addedAt: Date.now() });
  saveCustomPlatforms(list);
  createWindow(id, url, { title: `Silk — ${name}` });
  if (hubWindow && !hubWindow.isDestroyed()) hubWindow.close();
  return { ok: true, id };
});

ipcMain.handle('open-custom-platform', (_, id) => {
  const p = loadCustomPlatforms().find(p => p.id === id);
  if (!p) return { error: 'Not found' };
  createWindow(id, p.url, { title: `Silk — ${p.name}` });
  if (hubWindow && !hubWindow.isDestroyed()) hubWindow.close();
  return { ok: true };
});

ipcMain.handle('delete-custom-platform', (_, id) => {
  saveCustomPlatforms(loadCustomPlatforms().filter(p => p.id !== id));
  return { ok: true };
});

app.whenReady().then(() => {
  const iconPath = path.join(__dirname, 'silk-dock-icon.png');
  if (process.platform === 'darwin' && fs.existsSync(iconPath)) {
    app.dock.setIcon(nativeImage.createFromPath(iconPath));
  }

  startCommandServer();
  buildMenu(app, windows, openLogViewer, openHistoryPanel, openShortcutsPanel);

  // ── Step 1: Splash screen (1.8s) ──────────────────────────────
  const splash = new BrowserWindow({
    width: 1440,
    height: 900,
    frame: false,
    center: true,
    resizable: false,
    icon: iconPath,
    backgroundColor: '#080d05',
    webPreferences: {
      preload: path.join(__dirname, 'splash-preload.js'),
      contextIsolation: true,
    },
  });
  splash.loadFile(path.join(__dirname, 'renderer', 'splash.html'));
  splash.once('ready-to-show', () => splash.show());

  // ── Step 2: Splash stays open until user clicks "Enter Silk" ──
  ipcMain.once('splash-continue', () => {
    openHub();           // open hub FIRST — ensures a window exists
    splash.destroy();    // THEN close splash — no zero-window gap
    setTimeout(() => openHUD(), 800); // HUD appears shortly after hub

    // Restore last session in the background — windows open but don't steal focus
    setTimeout(() => {
      try {
        if (fs.existsSync(SESSION_FILE)) {
          const session = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
          for (const { platform, url } of session) {
            if (PLATFORM_URLS[platform] && url) {
              const w = createWindow(platform, url);
              // Don't steal focus — user may have switched to another app
              w?.blur();
            }
          }
        }
      } catch (_) {}
    }, 2000);
  });

  app.on('activate', () => {
    // Only open hub if NO windows are open at all — don't interrupt active platform windows
    const hasOpenWindows = Object.values(windows).some(w => w && !w.isDestroyed());
    if (!hasOpenWindows && (!hubWindow || hubWindow.isDestroyed())) openHub();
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

// Quit completely on all platforms — no "Electron" ghost in dock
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
