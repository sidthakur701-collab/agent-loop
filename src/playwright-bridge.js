// Playwright bridge — connects Patchright to Agent Loop's LinkedIn window via CDP
const { chromium } = require('patchright');

let _browser = null;
let _connected = false;

async function getBrowser() {
  if (_browser && _connected) return _browser;
  try {
    _browser = await chromium.connectOverCDP('http://localhost:9229');
    _connected = true;
    _browser.on('disconnected', () => { _browser = null; _connected = false; });
    return _browser;
  } catch (err) {
    throw new Error(`Patchright CDP connection failed: ${err.message}. Is Agent Loop running?`);
  }
}

// Get the LinkedIn page from the Agent Loop browser
async function getLinkedInPage() {
  const browser = await getBrowser();
  const contexts = browser.contexts();
  for (const ctx of contexts) {
    const pages = ctx.pages();
    const page = pages.find(p => p.url().includes('linkedin.com'));
    if (page) return page;
  }
  throw new Error('LinkedIn page not found. Open LinkedIn in Agent Loop first.');
}

// Get any page by URL pattern
async function getPage(urlPattern) {
  const browser = await getBrowser();
  for (const ctx of browser.contexts()) {
    const page = ctx.pages().find(p => p.url().includes(urlPattern));
    if (page) return page;
  }
  return null;
}

module.exports = { getBrowser, getLinkedInPage, getPage };
