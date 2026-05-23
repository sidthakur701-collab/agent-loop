const { contextBridge, ipcRenderer } = require('electron');
Object.defineProperty(navigator, 'webdriver', { get: () => undefined });

contextBridge.exposeInMainWorld('loop', {
  openPlatform:         (platform)    => ipcRenderer.invoke('open-platform', platform),
  minimize:             ()            => ipcRenderer.send('hub-minimize'),
  maximize:             ()            => ipcRenderer.send('hub-maximize'),
  viewLogs:             ()            => ipcRenderer.send('open-log-viewer'),
  getCustomPlatforms:   ()            => ipcRenderer.invoke('get-custom-platforms'),
  addPlatform:          (name, url)   => ipcRenderer.invoke('add-platform', { name, url }),
  openCustomPlatform:   (id)          => ipcRenderer.invoke('open-custom-platform', id),
  deleteCustomPlatform: (id)          => ipcRenderer.invoke('delete-custom-platform', id),
  getSkills:            ()            => ipcRenderer.invoke('get-skills'),
  openLoopWizard:       (editName)    => ipcRenderer.invoke('open-loop-wizard', editName),
});
