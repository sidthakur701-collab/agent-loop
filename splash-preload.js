const { contextBridge, ipcRenderer } = require('electron');
Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
contextBridge.exposeInMainWorld('silk', {
  enter: () => ipcRenderer.send('splash-continue'),
});
