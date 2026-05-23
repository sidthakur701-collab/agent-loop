'use strict';
// bridge.js — Patchright connection to Loop's Electron via CDP :9229.
// Reuses src/playwright-bridge for the underlying connection.

const pb = require('../src/playwright-bridge');

async function getActivePage(urlPattern = 'linkedin.com') {
  const page = await pb.getPage(urlPattern);
  if (page) return page;
  return pb.getLinkedInPage();
}

async function getPageByUrl(pattern) {
  return pb.getPage(pattern);
}

async function getBrowser() {
  return pb.getBrowser();
}

module.exports = { getActivePage, getPageByUrl, getBrowser };
