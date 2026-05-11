require("dotenv").config();
const { app, BrowserWindow, session, ipcMain, nativeImage } = require("electron");
const path = require("path");
const http = require("http");
const fs = require("fs");

// ── Silk branding ─────────────────────────────────────────────────
app.setName('Silk');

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

// One window per platform
const windows = {};

function createWindow(platform, url) {
  if (windows[platform]) {
    windows[platform].focus();
    return windows[platform];
  }

  const iconPath = path.join(__dirname, 'silk-dock-icon.png');
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    title: `Silk — ${platform.charAt(0).toUpperCase() + platform.slice(1)}`,
    icon: iconPath,
    titleBarStyle: 'hiddenInset', // premium macOS look
    backgroundColor: '#080d05',   // matches Silk dark background
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      partition: `persist:${platform}`,
    },
  });

  // Inject anti-detection script before any page JS runs
  win.webContents.on('did-start-loading', () => {
    win.webContents.executeJavaScript(`
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
      Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
      Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] });
      window.chrome = { runtime: {} };
    `).catch(() => {});
  });

  // Auto-login when LinkedIn session expires
  win.webContents.on('did-finish-load', async () => {
    const url = win.webContents.getURL();
    if (!url.includes('linkedin.com/login') && !url.includes('linkedin.com/uas/login') && !url.includes('linkedin.com/checkpoint')) return;

    const email = process.env.LINKEDIN_EMAIL;
    const password = process.env.LINKEDIN_PASSWORD;
    if (!email || !password) return;

    console.log('[auto-login] LinkedIn session expired — logging in...');
    const human = require('./src/human');
    await human.delay(1500, 2500);

    try {
      // Type email
      await human.clickSelector(win.webContents, '#username');
      await human.delay(300, 600);
      await human.type(win.webContents, email);
      await human.delay(400, 800);

      // Type password
      await human.clickSelector(win.webContents, '#password');
      await human.delay(300, 600);
      await human.type(win.webContents, password);
      await human.delay(600, 1200);

      // Click Sign in
      await human.clickSelector(win.webContents, 'button[type="submit"]');
      console.log('[auto-login] Credentials submitted');
    } catch (err) {
      console.error('[auto-login] Failed:', err.message);
    }
  });

  win.loadURL(url);
  win.on("closed", () => delete windows[platform]);
  windows[platform] = win;
  return win;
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

  // Wait for page to be ready
  await new Promise((res) => {
    if (win.webContents.isLoading()) {
      win.webContents.once("did-finish-load", res);
    } else {
      res();
    }
  });

  // Bring window to front and focus for sendInputEvent reliability
  win.show();
  win.focus();
  win.setAlwaysOnTop(true);
  win.webContents.focus();
  win.setAlwaysOnTop(false);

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

  // Route to platform-specific action handler
  const handler = require(`./src/platforms/${platform}/actions`);
  return handler.execute(win.webContents, action, payload);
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

// IPC: hub clicks "open platform" button
ipcMain.handle('open-platform', (event, platform) => {
  const url = PLATFORM_URLS[platform];
  if (!url) return { error: 'Unknown platform' };
  createWindow(platform, url);
  return { ok: true };
});

app.whenReady().then(() => {
  const iconPath = path.join(__dirname, 'silk-dock-icon.png');
  if (process.platform === 'darwin' && fs.existsSync(iconPath)) {
    app.dock.setIcon(nativeImage.createFromPath(iconPath));
  }

  startCommandServer();

  // ── Step 1: Splash screen (1.8s) ──────────────────────────────
  const splash = new BrowserWindow({
    width: 1440,
    height: 900,
    frame: false,
    alwaysOnTop: true,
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
  });

  app.on('activate', () => {
    if (!hubWindow || hubWindow.isDestroyed()) openHub();
  });
});

// Quit completely on all platforms — no "Electron" ghost in dock
app.on("window-all-closed", () => app.quit());

// Also handle dock right-click Quit
app.on("before-quit", () => {
  if (hubWindow && !hubWindow.isDestroyed()) hubWindow.destroy();
});
