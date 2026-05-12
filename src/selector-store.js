// selector-store.js — persists working selectors and tracks misses for change detection
const fs   = require('fs');
const path = require('path');

const STORE_FILE     = path.join(__dirname, '..', 'selector-cache.json');
const MISS_THRESHOLD = 3; // consecutive misses before flagging a change

function load() {
  if (!fs.existsSync(STORE_FILE)) return {};
  try { return JSON.parse(fs.readFileSync(STORE_FILE, 'utf8')); } catch { return {}; }
}

function save(data) {
  fs.writeFileSync(STORE_FILE, JSON.stringify(data, null, 2));
}

// Get cached entry for a step
function get(platform, key) {
  return load()?.[platform]?.[key] || null;
}

// Record a successful selector hit — resets consecutive miss counter
function recordHit(platform, key) {
  const data = load();
  if (!data[platform])       data[platform] = {};
  if (!data[platform][key])  data[platform][key] = { hits: 0, consecutiveMisses: 0 };
  data[platform][key].hits++;
  data[platform][key].consecutiveMisses = 0;
  data[platform][key].lastSeen = new Date().toISOString().slice(0, 10);
  save(data);
}

// Record a miss — returns true if threshold reached (change detected)
function recordMiss(platform, key) {
  const data = load();
  if (!data[platform])       data[platform] = {};
  if (!data[platform][key])  data[platform][key] = { hits: 0, consecutiveMisses: 0 };
  data[platform][key].consecutiveMisses = (data[platform][key].consecutiveMisses || 0) + 1;
  data[platform][key].lastMiss = new Date().toISOString().slice(0, 10);
  save(data);
  return data[platform][key].consecutiveMisses >= MISS_THRESHOLD;
}

// Store or update a selector entry
function update(platform, key, selector, meta = {}) {
  const data = load();
  if (!data[platform]) data[platform] = {};
  data[platform][key] = {
    ...data[platform][key],
    selector,
    ...meta,
    lastUpdated: new Date().toISOString().slice(0, 10),
  };
  save(data);
}

// Reset miss counter (e.g. after manual fix)
function resetMisses(platform, key) {
  const data = load();
  if (data?.[platform]?.[key]) {
    data[platform][key].consecutiveMisses = 0;
    save(data);
  }
}

module.exports = { get, update, recordHit, recordMiss, resetMisses };
