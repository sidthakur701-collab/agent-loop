const { ipcRenderer } = require('electron');

// Remove automation fingerprints
Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
delete navigator.__proto__.webdriver;

// Intercept file input clicks — prevent native OS dialog, inject file from queued path instead
document.addEventListener('click', async (e) => {
  const input = e.target.closest('input[type="file"]');
  if (!input) return;

  e.preventDefault();
  e.stopImmediatePropagation();

  const fileData = await ipcRenderer.invoke('get-queued-file');
  if (!fileData) return; // no file queued — ignore

  const { base64, filename, mime } = fileData;
  const byteStr = atob(base64);
  const arr = new Uint8Array(byteStr.length);
  for (let i = 0; i < byteStr.length; i++) arr[i] = byteStr.charCodeAt(i);
  const file = new File([arr.buffer], filename, { type: mime });
  const dt = new DataTransfer();
  dt.items.add(file);
  input.files = dt.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
}, true); // capture phase — fires before LinkedIn's own handlers
