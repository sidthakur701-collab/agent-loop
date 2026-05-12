const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('hud', {
  onUpdate: (cb) => ipcRenderer.on('hud-update', (_, data) => cb(data)),
  control:  (action) => ipcRenderer.send('hud-control', action),
});
