// logs-preload.js — contextBridge for the log viewer window
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('loopLogs', {
  getLogs: (type) => ipcRenderer.invoke('get-logs', type),
});
