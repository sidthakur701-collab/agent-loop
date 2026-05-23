const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('loopToolbar', {
  goBack:       () => ipcRenderer.send('toolbar-back'),
  goForward:    () => ipcRenderer.send('toolbar-forward'),
  reload:       () => ipcRenderer.send('toolbar-reload'),
  openDevTools: () => ipcRenderer.send('toolbar-devtools'),
  find:         (text, forward) => ipcRenderer.send('toolbar-find', { text, forward: forward === undefined ? true : !forward }),
  stopFind:     () => ipcRenderer.send('toolbar-stop-find'),
  newTab:       () => ipcRenderer.send('toolbar-new-tab'),
  onUpdate:     (cb) => ipcRenderer.on('toolbar-state', (_, state) => cb(state)),
  muteToggle:   () => ipcRenderer.send('toolbar-mute-toggle'),
  navigate:     (url) => ipcRenderer.send('toolbar-navigate', url),
  focusTab:     (platform) => ipcRenderer.send('toolbar-focus-tab', platform),
  closeTab:     (platform) => ipcRenderer.send('toolbar-close-tab', platform),
  onTabs:       (cb) => ipcRenderer.on('toolbar-tabs', (_, tabs) => cb(tabs)),
  hudToggle:    () => ipcRenderer.send('hud-toggle'),
  onHudState:   (cb) => ipcRenderer.on('hud-state', (_, s) => cb(s)),
});
