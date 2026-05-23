// wizard-preload.js — bridge for the New Loop wizard window
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('wizardBridge', {
  close:        () => ipcRenderer.send('wizard-close'),
  chooseFolder: () => ipcRenderer.invoke('wizard-choose-folder'),
});
