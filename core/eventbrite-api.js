'use strict';
// eventbrite-api — main-process module for Eventbrite REST API across
// multiple organizations.
//
// Credentials live in macOS Keychain. Settings file at:
//   {userData}/eventbrite.json
//
// Settings shape (multi-org):
//   { "orgs": [
//       { "label": "Community", "keychainService": "...", "orgId": "..." },
//       ...
//   ] }
//
// Auto-discovery: services matching `*_EVENTBRITE_ACCOUNT_<digits>` in the
// login keychain are surfaced even if not listed in the settings file.
// Discovered orgs get a label derived from the prefix (titlecase).

const fs   = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { app } = require('electron');

const API_BASE = 'https://www.eventbriteapi.com/v3';

function settingsFile() {
  return path.join(app.getPath('userData'), 'eventbrite.json');
}

function readSettings() {
  const f = settingsFile();
  if (!fs.existsSync(f)) return null;
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return null; }
}

function writeSettings(obj) {
  const f = settingsFile();
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(obj, null, 2), { mode: 0o600 });
}

// Migrate legacy single-org settings { keychainService, orgId } → { orgs: [...] }
function migrateLegacy(raw) {
  if (!raw || raw.orgs) return raw;
  if (raw.keychainService && raw.orgId) {
    return {
      orgs: [{
        label: 'Default',
        keychainService: raw.keychainService,
        orgId: raw.orgId,
      }],
    };
  }
  return raw;
}

// ── Keychain helpers (cross-platform) ────────────────────────────────────────
// macOS: use the `security` CLI (works with the user's existing entries
//        regardless of what account name they used).
// Windows / Linux: use @napi-rs/keyring (Windows Credential Manager / libsecret).
//        Teammates create credentials with account = "agent-loop" by convention,
//        OR override the account per-org via settings (org.keychainAccount).
//
// Auto-discovery (dumpEventbriteServices) is darwin-only — there's no portable
// "list all credentials matching a pattern" on Windows. Non-macOS users must
// list orgs explicitly in {userData}/eventbrite.json.

const DEFAULT_KEYRING_ACCOUNT = 'agent-loop';

function readKeychainViaSecurity(service) {
  return new Promise((resolve, reject) => {
    execFile('security', ['find-generic-password', '-s', service, '-w'], (err, stdout, stderr) => {
      if (err) return reject(new Error(`Keychain read failed for "${service}": ${(stderr || err.message).toString().trim().slice(0, 200)}`));
      resolve(stdout.toString().replace(/\n$/, ''));
    });
  });
}

function readKeychainViaKeyring(service, account = DEFAULT_KEYRING_ACCOUNT) {
  try {
    const { Entry } = require('@napi-rs/keyring');
    const entry = new Entry(service, account);
    const pwd = entry.getPassword();
    if (!pwd) return Promise.reject(new Error(`Credential not found: service="${service}", account="${account}"`));
    return Promise.resolve(pwd);
  } catch (err) {
    return Promise.reject(new Error(`Keyring read failed for "${service}": ${err.message}`));
  }
}

function readKeychain(service, account) {
  if (process.platform === 'darwin') return readKeychainViaSecurity(service);
  return readKeychainViaKeyring(service, account);
}

function keychainEntryExists(service, account) {
  if (process.platform === 'darwin') {
    return new Promise((resolve) => {
      execFile('security', ['find-generic-password', '-s', service], (err) => resolve(!err));
    });
  }
  try {
    const { Entry } = require('@napi-rs/keyring');
    const entry = new Entry(service, account || DEFAULT_KEYRING_ACCOUNT);
    return Promise.resolve(!!entry.getPassword());
  } catch (_) {
    return Promise.resolve(false);
  }
}

// Scan login keychain for services matching `*_EVENTBRITE_ACCOUNT_<digits>`.
// macOS only — Windows/Linux users must list orgs in the settings file.
function dumpEventbriteServices() {
  if (process.platform !== 'darwin') return Promise.resolve([]);
  return new Promise((resolve) => {
    execFile('security', ['dump-keychain'], { maxBuffer: 20 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve([]);
      const seen = new Map();
      const re = /"svce"<blob>="([A-Z0-9_]+_EVENTBRITE_ACCOUNT_(\d{4,}))"/g;
      let m;
      while ((m = re.exec(stdout))) {
        if (seen.has(m[1])) continue;
        const namePart = m[1].replace(/_EVENTBRITE_ACCOUNT_\d+$/, '');
        const label = namePart.split('_').map(s => s.charAt(0) + s.slice(1).toLowerCase()).join(' ');
        seen.set(m[1], { keychainService: m[1], orgId: m[2], label });
      }
      resolve([...seen.values()]);
    });
  });
}

// ── Org list ─────────────────────────────────────────────────────────────────
async function listOrgs() {
  const raw = migrateLegacy(readSettings());
  const fromSettings = (raw?.orgs || []).filter(o => o && o.keychainService && o.orgId);
  const fromKeychain = await dumpEventbriteServices();

  // Merge: settings entries take priority on label; keychain-discovered fills gaps.
  const byKey = new Map();
  for (const o of fromKeychain) byKey.set(o.keychainService, { ...o, source: 'keychain' });
  for (const o of fromSettings) {
    const existing = byKey.get(o.keychainService) || {};
    byKey.set(o.keychainService, { ...existing, ...o, source: 'settings' });
  }
  return [...byKey.values()];
}

async function listOrgsWithStatus() {
  const orgs = await listOrgs();
  const out = [];
  for (const o of orgs) {
    out.push({ ...o, keychainEntryFound: await keychainEntryExists(o.keychainService, o.keychainAccount) });
  }
  return out;
}

async function getOrg(orgId) {
  const orgs = await listOrgs();
  const found = orgs.find(o => String(o.orgId) === String(orgId));
  if (!found) throw new Error(`Eventbrite org "${orgId}" not configured`);
  return found;
}

// ── Credentials meta (used by hub login pill) ────────────────────────────────
async function getCredentialsMeta() {
  const orgs = await listOrgsWithStatus();
  return {
    configured: orgs.length > 0,
    orgs,
    // Aggregate flag — true only if at least one org's keychain entry is reachable.
    keychainEntryFound: orgs.some(o => o.keychainEntryFound),
  };
}

function clearCredentials() {
  try { fs.unlinkSync(settingsFile()); } catch (_) {}
  return { ok: true };
}

// Save / replace the org list explicitly.
function saveCredentials({ orgs }) {
  if (!Array.isArray(orgs) || !orgs.length) throw new Error('orgs[] required');
  writeSettings({ orgs });
  return { ok: true };
}

// ── REST helper ──────────────────────────────────────────────────────────────
async function apiFetch(urlPath, opts, { token }) {
  const url = urlPath.startsWith('http') ? urlPath : `${API_BASE}${urlPath}`;
  const res = await fetch(url, {
    ...opts,
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type':  'application/json',
      ...(opts && opts.headers || {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Eventbrite ${res.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : {};
}

// ── Public: per-org list + update ────────────────────────────────────────────
async function listEvents({ orgId, futureOnly = true, pageSize = 200 } = {}) {
  if (!orgId) throw new Error('listEvents: orgId is required');
  const org = await getOrg(orgId);
  const token = await readKeychain(org.keychainService, org.keychainAccount);

  const params = new URLSearchParams({
    order_by:  'start_asc',
    page_size: String(pageSize),
  });
  const all = [];
  let continuation = null;
  for (let i = 0; i < 20; i++) {
    if (continuation) params.set('continuation', continuation);
    const data = await apiFetch(`/organizations/${org.orgId}/events/?${params.toString()}`, {}, { token });
    for (const e of data.events || []) {
      all.push({
        id:         e.id,
        title:      e.name?.text || `(event ${e.id})`,
        startUtc:   e.start?.utc || null,
        startLocal: e.start?.local || null,
        timezone:   e.start?.timezone || null,
        endUtc:     e.end?.utc || null,
        endLocal:   e.end?.local || null,
        status:     e.status,
        url:        e.url,
        manageUrl:  `https://www.eventbrite.com/manage/events/${e.id}/details`,
        orgId:      org.orgId,
        orgLabel:   org.label,
      });
    }
    if (!data.pagination?.has_more_items || !data.pagination?.continuation) break;
    continuation = data.pagination.continuation;
  }

  const nowMs = Date.now();
  const excluded = new Set(['ended', 'completed', 'canceled']);
  return all.filter(e => !excluded.has(e.status) && (!futureOnly || !e.startUtc || new Date(e.startUtc).getTime() >= nowMs));
}

// Backwards-compatible exports for the loop subprocess (which has its own
// keychain reader and doesn't go through this module at runtime).
async function getToken(orgId) {
  const org = await getOrg(orgId);
  return readKeychain(org.keychainService, org.keychainAccount);
}

module.exports = {
  listOrgs,
  listOrgsWithStatus,
  getOrg,
  getCredentialsMeta,
  saveCredentials,
  clearCredentials,
  listEvents,
  getToken,
};
