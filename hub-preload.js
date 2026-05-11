const { contextBridge, ipcRenderer } = require('electron');
Object.defineProperty(navigator, 'webdriver', { get: () => undefined });

contextBridge.exposeInMainWorld('silk', {
  openPlatform: (platform) => ipcRenderer.invoke('open-platform', platform),
  minimize: () => ipcRenderer.send('hub-minimize'),
  maximize: () => ipcRenderer.send('hub-maximize'),
});
