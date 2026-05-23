const { Menu, MenuItem, dialog, app } = require('electron');
const path = require('path');
const fs = require('fs');

/**
 * Build and set the native macOS application menu.
 *
 * @param {Electron.App}            appInstance        – the Agent Loop app object
 * @param {Object}                  windows            – shared { linkedin, instagram, … } BrowserWindow map
 * @param {Function}                openLogViewer      – callback that opens the singleton log-viewer window
 * @param {Function}                openHistoryPanel   – callback that opens the singleton history panel
 * @param {Function}                openShortcutsPanel – callback that opens the keyboard shortcuts cheatsheet
 */
module.exports = function buildMenu(appInstance, windows, openLogViewer, openHistoryPanel, openShortcutsPanel) {
  // Read version + description from package.json once
  let pkgVersion = '0.1.0';
  let pkgDescription = 'Agent Loop — Tablon\'s AI-powered social media browser';
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    if (pkg.version)     pkgVersion     = pkg.version;
    if (pkg.description) pkgDescription = pkg.description;
  } catch (_) {}

  const template = [
    // ── Agent Loop (app menu) ─────────────────────────────────────
    {
      label: 'Agent Loop',
      submenu: [
        {
          label: 'About Agent Loop',
          click() {
            dialog.showMessageBox({
              type: 'none',
              title: 'About Agent Loop',
              message: 'Agent Loop',
              detail: `Version ${pkgVersion}\n\n${pkgDescription}\n\nBy Tablon`,
              buttons: ['OK'],
            });
          },
        },
        { type: 'separator' },
        {
          label: 'Preferences',
          accelerator: 'CmdOrCtrl+,',
          enabled: false, // noop for now
          click() {},
        },
        { type: 'separator' },
        { role: 'hide',      label: 'Hide Agent Loop' },
        { role: 'hideOthers' },
        { role: 'unhide',    label: 'Show All' },
        { type: 'separator' },
        { role: 'quit',      label: 'Quit Agent Loop' },
      ],
    },

    // ── File ──────────────────────────────────────────────────────
    {
      label: 'File',
      submenu: [
        {
          label: 'New Tab',
          accelerator: 'CmdOrCtrl+T',
          click() {
            // Open LinkedIn in its own window (mirrors hub "open platform" button)
            const { BrowserWindow } = require('electron');
            if (windows.linkedin && !windows.linkedin.isDestroyed()) {
              windows.linkedin.focus();
            } else {
              // Trigger creation via the main-process createWindow path by emitting
              // the same IPC the hub uses — but since we're already in the main process
              // we can require and call directly via the shared windows map.
              // We replicate the minimum needed here to avoid circular requires.
              const iconPath = path.join(__dirname, '..', 'loop-dock-icon.png');
              const win = new BrowserWindow({
                width: 1360,
                height: 900,
                title: 'Agent Loop — LinkedIn',
                icon: iconPath,
                titleBarStyle: 'hiddenInset',
                backgroundColor: '#080d05',
                webPreferences: {
                  preload: path.join(__dirname, '..', 'preload.js'),
                  contextIsolation: true,
                  partition: 'persist:linkedin',
                },
              });
              win.loadURL('https://www.linkedin.com/feed/');
              win.on('closed', () => { delete windows.linkedin; });
              windows.linkedin = win;
            }
          },
        },
        { type: 'separator' },
        { role: 'close', label: 'Close Window' },
      ],
    },

    // ── Edit ──────────────────────────────────────────────────────
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },

    // ── View ──────────────────────────────────────────────────────
    {
      label: 'View',
      submenu: [
        { role: 'reload',        label: 'Reload',        accelerator: 'CmdOrCtrl+R' },
        { role: 'forceReload',   label: 'Force Reload',  accelerator: 'CmdOrCtrl+Shift+R' },
        { type: 'separator' },
        { role: 'toggleDevTools', label: 'Toggle Developer Tools', accelerator: 'CmdOrCtrl+Alt+I' },
        { type: 'separator' },
        { role: 'resetZoom',     label: 'Actual Size',   accelerator: 'CmdOrCtrl+0' },
        { role: 'zoomIn',        label: 'Zoom In',       accelerator: 'CmdOrCtrl+=' },
        { role: 'zoomOut',       label: 'Zoom Out',      accelerator: 'CmdOrCtrl+-' },
        { type: 'separator' },
        {
          label: 'View Logs',
          accelerator: 'CmdOrCtrl+Shift+L',
          click() { openLogViewer(); },
        },
        {
          label: 'History',
          accelerator: 'CmdOrCtrl+Y',
          click() { if (typeof openHistoryPanel === 'function') openHistoryPanel(); },
        },
        { type: 'separator' },
        { role: 'togglefullscreen', label: 'Toggle Full Screen' },
      ],
    },

    // ── Window ────────────────────────────────────────────────────
    {
      label: 'Window',
      submenu: [
        { role: 'minimize', label: 'Minimize', accelerator: 'CmdOrCtrl+M' },
        { role: 'zoom' },
        { type: 'separator' },
        {
          label: 'LinkedIn',
          click() {
            if (windows.linkedin && !windows.linkedin.isDestroyed()) {
              windows.linkedin.show();
              windows.linkedin.focus();
            }
          },
        },
        {
          label: 'Instagram',
          click() {
            if (windows.instagram && !windows.instagram.isDestroyed()) {
              windows.instagram.show();
              windows.instagram.focus();
            }
          },
        },
        { type: 'separator' },
        { role: 'front', label: 'Bring All to Front' },
      ],
    },

    // ── Help ──────────────────────────────────────────────────────
    {
      role: 'help',
      label: 'Help',
      submenu: [
        { role: 'help' },
        { type: 'separator' },
        {
          label: 'Keyboard Shortcuts',
          accelerator: 'CmdOrCtrl+/',
          click() { if (typeof openShortcutsPanel === 'function') openShortcutsPanel(); },
        },
        { type: 'separator' },
        {
          label: 'Agent Loop Documentation',
          enabled: false, // noop for now
          click() {},
        },
      ],
    },
  ];

  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
};
