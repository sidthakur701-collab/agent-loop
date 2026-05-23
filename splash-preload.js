const { contextBridge, ipcRenderer } = require('electron');
Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
contextBridge.exposeInMainWorld('loop', {
  enter: () => ipcRenderer.send('splash-continue'),
});
