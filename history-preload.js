const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('silkHistory', {
  getHistory:   () => ipcRenderer.invoke('get-history'),
  clearHistory: () => ipcRenderer.invoke('clear-history'),
  openUrl:      (url) => ipcRenderer.send('history-open-url', url),
  onUpdate:     (cb) => ipcRenderer.on('history-updated', (_, h) => cb(h)),
});
