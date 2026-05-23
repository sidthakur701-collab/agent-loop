'use strict';
// human-mimicry — universal skill. Re-exports core/human.js with friendly names.
// All clicks/types/scrolls in every skill go through these. Never raw Playwright.

const human = require('../../core/human');

module.exports = {
  delay:        (min, max) => human.delay(min, max),
  clickLocator: (page, loc) => human.clickLocatorPage(page, loc),
  clickAt:      (page, x, y) => human.clickPage(page, x, y),
  typeText:     (page, text) => human.typePage(page, text),
  scrollWheel:  (page, dy) => human.scrollWheelPage(page, dy),
  idleDrift:    (page, ms) => human.idleDriftPage(page, ms),
  // legacy aliases used by skills already on this naming
  clickLocatorPage: (page, loc) => human.clickLocatorPage(page, loc),
  clickPage:        (page, x, y) => human.clickPage(page, x, y),
  typePage:         (page, text) => human.typePage(page, text),
  scrollWheelPage:  (page, dy) => human.scrollWheelPage(page, dy),
  idleDriftPage:    (page, ms) => human.idleDriftPage(page, ms),
};
