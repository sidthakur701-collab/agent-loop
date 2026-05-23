const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('hud', {
  onUpdate: (cb) => ipcRenderer.on('hud-update', (_, data) => cb(data)),
  control:  (action) => ipcRenderer.send('hud-control', action),
  minimize: () => ipcRenderer.send('hud-minimize-pill'),
});

// Main tells HUD to show capsule again after restore
ipcRenderer.on('hud-restore', () => {
  const c = document.getElementById('capsule');
  if (c) c.style.display = 'flex';
});
