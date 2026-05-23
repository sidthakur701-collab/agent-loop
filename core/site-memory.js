'use strict';
// site-memory.js — read/write per-domain memory files.
// In-repo storage so the app ships with site knowledge baked in.

const fs   = require('fs');
const path = require('path');

const MEMORIES_DIR = path.join(__dirname, '..', 'site-memories');

function ensureDir() {
  if (!fs.existsSync(MEMORIES_DIR)) fs.mkdirSync(MEMORIES_DIR, { recursive: true });
}

function filePath(domain) {
  return path.join(MEMORIES_DIR, `${domain}.memory.json`);
}

function getMemory(domain) {
  const f = filePath(domain);
  if (!fs.existsSync(f)) return null;
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return null; }
}

function getTinyPath(domain, taskName) {
  const mem = getMemory(domain);
  return mem?.tiny?.tasks?.find(t => t.name === taskName)?.path || null;
}

function saveMemory(domain, data) {
  ensureDir();
  data.domain      = domain;
  data.lastUpdated = new Date().toISOString();
  data.version     = (data.version || 0) + 1;
  fs.writeFileSync(filePath(domain), JSON.stringify(data, null, 2));
  return data;
}

function listDomains() {
  ensureDir();
  return fs.readdirSync(MEMORIES_DIR)
    .filter(f => f.endsWith('.memory.json'))
    .map(f => f.replace('.memory.json', ''));
}

function listMemories() {
  ensureDir();
  return fs.readdirSync(MEMORIES_DIR)
    .filter(f => f.endsWith('.memory.json'))
    .map(f => {
      const domain = f.replace('.memory.json', '');
      const data   = getMemory(domain);
      return {
        domain,
        name:        data?.name        || domain,
        description: data?.description || '',
        version:     data?.version     || 0,
        lastUpdated: data?.lastUpdated || null,
        tasks:       (data?.tiny?.tasks || []).map(t => ({
          name:        t.name,
          label:       t.label       || t.name,
          description: t.description || '',
          status:      t.status      || (Array.isArray(t.path) && t.path.length ? 'ready' : 'stub'),
        })),
        tiers: {
          tinyTasks: data?.tiny?.tasks?.length || 0,
        },
      };
    });
}

module.exports = { getMemory, getTinyPath, saveMemory, listDomains, listMemories, MEMORIES_DIR };
