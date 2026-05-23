const { contextBridge, ipcRenderer } = require('electron');
Object.defineProperty(navigator, 'webdriver', { get: () => undefined });

// HUD pill — same injection logic as preload.js
ipcRenderer.on('hud-pill-show', () => {
  if (document.getElementById('__loop_hud_pill')) return;
  const pill = document.createElement('div');
  pill.id = '__loop_hud_pill';
  Object.assign(pill.style, {
    position: 'fixed', bottom: '16px', right: '16px',
    width: '36px', height: '36px', borderRadius: '50%',
    background: 'rgba(6,14,4,0.9)',
    border: '1px solid rgba(74,222,128,0.3)',
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    cursor: 'pointer', zIndex: '2147483647',
    color: 'rgba(74,222,128,0.75)',
    boxShadow: '0 2px 12px rgba(0,0,0,0.5)',
    transition: 'border-color 0.18s',
  });
  pill.innerHTML = '<svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor"><rect x="5" y="0" width="2" height="12" rx="1"/><rect x="0" y="5" width="12" height="2" rx="1"/></svg>';
  pill.addEventListener('mouseenter', () => pill.style.borderColor = 'rgba(74,222,128,0.65)');
  pill.addEventListener('mouseleave', () => pill.style.borderColor = 'rgba(74,222,128,0.3)');
  pill.addEventListener('click', (e) => { e.stopPropagation(); ipcRenderer.send('hud-restore-from-page'); });
  (document.body || document.documentElement).appendChild(pill);
});
ipcRenderer.on('hud-pill-hide', () => {
  const p = document.getElementById('__loop_hud_pill');
  if (p) p.remove();
});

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
