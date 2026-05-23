'use strict';
// eventbrite-date-updater — bulk-update Eventbrite event dates via REST API.
//
// Config (eventbrite-date-updater.config.json):
//   {
//     "eventIds":        ["123...", "456..."],   // chosen in the wizard
//     "newDate":         "June 15 2026 6pm",     // any format
//     "speed":           "slow",
//     "maxEventsPerRun": "",                     // optional cap
//     "dryRun":          "false",                // "true" = list only
//     "titleFilter":     ""                      // legacy fallback (substring match)
//   }
//
// Credentials come from the main-process eventbrite-api module (reads
// macOS Keychain under the service named in {userData}/eventbrite.json).
// The loop subprocess can't access Electron's `app.getPath`, so when running
// detached we fall back to reading the settings file at a known path and
// shelling out to `security find-generic-password -s ... -w`.

const fs   = require('fs');
const path = require('path');
const os   = require('os');
const { execFile } = require('child_process');

const STEP_TIMEOUT     = 60000;
const MAX_CONSEC_FAILS = 3;
const MAX_TOTAL_SKIPS  = 6;

const API_BASE = 'https://www.eventbriteapi.com/v3';

// ── Lock file ────────────────────────────────────────────────────────────────
const LOCK_FILE = path.join(__dirname, '.eventbrite-date-updater.lock');
if (fs.existsSync(LOCK_FILE)) {
  const pid = fs.readFileSync(LOCK_FILE, 'utf8').trim();
  let alive = false;
  try { process.kill(Number(pid), 0); alive = true; } catch (_) {}
  if (alive) { console.error(`🔒 eventbrite-date-updater already running (PID ${pid})`); process.exit(1); }
  fs.unlinkSync(LOCK_FILE);
}
fs.writeFileSync(LOCK_FILE, String(process.pid));
process.on('exit', () => { try { fs.unlinkSync(LOCK_FILE); } catch (_) {} });

// ── Logs ─────────────────────────────────────────────────────────────────────
const LOGS_DIR = path.join(__dirname, '..', '..', 'logs');
function writeRunLog(entry) {
  const f = path.join(LOGS_DIR, 'eventbrite-run-log.json');
  fs.mkdirSync(LOGS_DIR, { recursive: true });
  let data = { runs: [] };
  try { if (fs.existsSync(f)) data = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) {}
  data.runs.unshift({ ...entry, ts: new Date().toISOString() });
  if (data.runs.length > 500) data.runs = data.runs.slice(0, 500);
  fs.writeFileSync(f, JSON.stringify(data, null, 2));
}

// ── Config + credentials ─────────────────────────────────────────────────────
function loadConfig() {
  const f = path.join(__dirname, 'eventbrite-date-updater.config.json');
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
}

function userDataDir() {
  // Mirror Electron's app.getPath('userData'). Product name is "Agent Loop"
  // per package.json build.productName.
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Agent Loop');
  }
  if (process.platform === 'win32') {
    const base = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(base, 'Agent Loop');
  }
  // Linux + others — XDG default
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdg, 'Agent Loop');
}

function loadEventbriteSettings() {
  const f = path.join(userDataDir(), 'eventbrite.json');
  if (!fs.existsSync(f)) throw new Error(`Eventbrite settings not found at ${f}`);
  const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
  // Legacy shape → wrap as single-org list
  if (!raw.orgs && raw.keychainService && raw.orgId) {
    return { orgs: [{ label: 'Default', keychainService: raw.keychainService, orgId: raw.orgId }] };
  }
  return raw;
}

// Cross-platform credential read.
//   macOS: shell out to `security` (works with any account name).
//   Windows / Linux: @napi-rs/keyring with account convention "agent-loop"
//     (or the per-org override in settings: org.keychainAccount).
const DEFAULT_KEYRING_ACCOUNT = 'agent-loop';

function readKeychainToken(service, account) {
  if (process.platform === 'darwin') {
    return new Promise((resolve, reject) => {
      execFile('security', ['find-generic-password', '-s', service, '-w'], (err, stdout, stderr) => {
        if (err) {
          const msg = (stderr || err.message || '').toString().trim();
          return reject(new Error(`Keychain read failed for service "${service}": ${msg.slice(0, 200)}`));
        }
        resolve(stdout.toString().replace(/\n$/, ''));
      });
    });
  }
  try {
    const { Entry } = require('@napi-rs/keyring');
    const entry = new Entry(service, account || DEFAULT_KEYRING_ACCOUNT);
    const pwd = entry.getPassword();
    if (!pwd) return Promise.reject(new Error(`Credential not found: service="${service}", account="${account || DEFAULT_KEYRING_ACCOUNT}"`));
    return Promise.resolve(pwd);
  } catch (err) {
    return Promise.reject(new Error(`Keyring read failed for "${service}": ${err.message}`));
  }
}

// Resolve credentials for a specific org. If orgId omitted, fall back to the
// first configured org (legacy single-org behavior).
async function getCredentials(orgId) {
  const s = loadEventbriteSettings();
  if (!s.orgs?.length) throw new Error('Eventbrite settings missing orgs[]');
  const org = orgId
    ? s.orgs.find(o => String(o.orgId) === String(orgId))
    : s.orgs[0];
  if (!org) throw new Error(`Eventbrite settings: org "${orgId}" not found`);
  const token = await readKeychainToken(org.keychainService, org.keychainAccount);
  return { token, orgId: org.orgId, label: org.label };
}

// ── Date normalization ───────────────────────────────────────────────────────
function normalizeDate(input) {
  if (!input) return null;
  const raw = String(input).trim();

  // Bare YYYY-MM-DD → local midnight (avoid UTC-midnight TZ drift)
  const bareIso = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (bareIso) {
    const d = new Date(Number(bareIso[1]), Number(bareIso[2]) - 1, Number(bareIso[3]));
    if (!Number.isNaN(d.getTime())) return { start: d };
  }

  const native = new Date(raw);
  if (!Number.isNaN(native.getTime()) && native.getFullYear() > 2000) {
    return { start: native };
  }

  const eu = raw.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})(?:\s+(\d{1,2})[:.](\d{2})\s*(am|pm)?)?$/i);
  if (eu) {
    const [, dd, mm, yyyyRaw, hh, min, ampm] = eu;
    const yyyy = yyyyRaw.length === 2 ? 2000 + Number(yyyyRaw) : Number(yyyyRaw);
    let hour = hh ? Number(hh) : 0;
    if (ampm) {
      if (/pm/i.test(ampm) && hour < 12) hour += 12;
      if (/am/i.test(ampm) && hour === 12) hour = 0;
    }
    const d = new Date(yyyy, Number(mm) - 1, Number(dd), hour, min ? Number(min) : 0);
    if (!Number.isNaN(d.getTime())) return { start: d };
  }

  const named = raw.match(/^([A-Za-z]+)\s+(\d{1,2})(?:,?\s+(\d{4}))?(?:\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?)?$/i);
  if (named) {
    const [, monthName, dayStr, yearStr, hStr, mStr, ampm] = named;
    const monthIdx = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec']
      .findIndex(m => monthName.toLowerCase().startsWith(m));
    if (monthIdx >= 0) {
      const year = yearStr ? Number(yearStr) : new Date().getFullYear();
      let hour = hStr ? Number(hStr) : 0;
      if (ampm) {
        if (/pm/i.test(ampm) && hour < 12) hour += 12;
        if (/am/i.test(ampm) && hour === 12) hour = 0;
      }
      const d = new Date(year, monthIdx, Number(dayStr), hour, mStr ? Number(mStr) : 0);
      if (!Number.isNaN(d.getTime())) return { start: d };
    }
  }

  return null;
}

// ── Eventbrite REST helpers (subprocess copy of core/eventbrite-api.js) ──────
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

async function listOrgEvents({ token, orgId }) {
  // Eventbrite's start_date.range_start filter rejects every format we tried;
  // status filter also leaks completed events. Filter client-side.
  const params = new URLSearchParams({
    order_by:  'start_asc',
    page_size: '200',
  });
  const all = [];
  let continuation = null;
  for (let i = 0; i < 20; i++) {
    if (continuation) params.set('continuation', continuation);
    const data = await apiFetch(`/organizations/${orgId}/events/?${params.toString()}`, {}, { token });
    for (const e of data.events || []) {
      all.push({
        id:       e.id,
        title:    e.name?.text || `(event ${e.id})`,
        startUtc: e.start?.utc,
        endUtc:   e.end?.utc,
        timezone: e.start?.timezone,
        status:   e.status,
      });
    }
    if (!data.pagination?.has_more_items || !data.pagination?.continuation) break;
    continuation = data.pagination.continuation;
  }
  const nowMs = Date.now();
  const excluded = new Set(['ended', 'completed', 'canceled']);
  return all.filter(e =>
    !excluded.has(e.status) &&
    (!e.startUtc || new Date(e.startUtc).getTime() >= nowMs)
  );
}

// Per-event datetime mutation.
//
// newDateStr — required, "YYYY-MM-DD"
// newTimeStr — optional, "HH:MM". If empty, the event keeps its current time-of-day.
//
// We work in each event's local timezone:
//   - Read current start.local + start.utc → derive the event's UTC offset.
//   - Build new local datetime from newDate + (newTime || current time-of-day).
//   - Apply the same offset to compute new UTC.
//   - End shifts by the same delta as start (duration preserved).
async function updateEventDate(eventId, { newDateStr, newTimeStr }, { token }) {
  const current = await apiFetch(`/events/${eventId}/`, {}, { token });
  const tz         = current.start?.timezone || 'UTC';
  const startLocal = current.start?.local;   // e.g. "2025-08-08T23:00:00"
  const startUtc   = current.start?.utc;     // e.g. "2025-08-08T17:30:00Z"
  if (!startLocal || !startUtc) throw new Error(`event ${eventId}: missing start.local/utc`);

  // Offset (ms) = local-as-if-utc minus real-utc. Positive east of UTC.
  const offsetMs = Date.parse(startLocal + 'Z') - Date.parse(startUtc);

  // Pick the time-of-day to use.
  let timePart;
  if (newTimeStr && /^\d{1,2}:\d{2}/.test(newTimeStr)) {
    const [hh, mm] = newTimeStr.split(':');
    timePart = `${String(hh).padStart(2,'0')}:${mm}:00`;
  } else {
    // Preserve event's current local time-of-day.
    timePart = startLocal.split('T')[1] || '00:00:00';
    if (timePart.length === 5) timePart += ':00';
  }

  const newLocal    = `${newDateStr}T${timePart}`;
  const newStartMs  = Date.parse(newLocal + 'Z') - offsetMs;
  if (!Number.isFinite(newStartMs)) throw new Error(`could not parse new datetime "${newLocal}"`);
  const startIso = new Date(newStartMs).toISOString().replace(/\.\d{3}Z$/, 'Z');

  // End: preserve original duration.
  let endIso;
  if (current.end?.utc) {
    const duration = new Date(current.end.utc).getTime() - new Date(startUtc).getTime();
    endIso = new Date(newStartMs + duration).toISOString().replace(/\.\d{3}Z$/, 'Z');
  } else {
    endIso = new Date(newStartMs + 60 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  }

  await apiFetch(`/events/${eventId}/`, {
    method: 'POST',
    body: JSON.stringify({
      event: {
        start: { utc: startIso, timezone: tz },
        end:   { utc: endIso,   timezone: tz },
      },
    }),
  }, { token });

  return { newLocal, newUtc: startIso, tz };
}

// ── Pauses ───────────────────────────────────────────────────────────────────
const SPEED = {
  fast: { min: 0,     max: 5000  },
  mid:  { min: 15000, max: 30000 },
  slow: { min: 45000, max: 90000 },
};
function jitter(min, max) { return new Promise(r => setTimeout(r, min + Math.random() * (max - min))); }

// ── Main ─────────────────────────────────────────────────────────────────────
async function run({ shouldStop, params = {} } = {}) {
  const cfg = { ...loadConfig(), ...params };
  if (!cfg.newDate) throw new Error('eventbrite-date-updater: cfg.newDate is required');

  // Accept either a bare YYYY-MM-DD or any parseable date — normalize to YYYY-MM-DD.
  let newDateStr;
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(cfg.newDate).trim())) {
    newDateStr = cfg.newDate.trim();
  } else {
    const parsed = normalizeDate(cfg.newDate);
    if (!parsed) throw new Error(`eventbrite-date-updater: could not parse newDate "${cfg.newDate}"`);
    const d = parsed.start;
    const pad = n => String(n).padStart(2, '0');
    newDateStr = `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
  }

  // Time is optional. Empty → preserve each event's existing time-of-day.
  const newTimeStr = (cfg.newTime || '').trim() || null;

  // Dry-run still honored if set in the config file (hidden from UI).
  const dryRun      = String(cfg.dryRun) === 'true';
  const titleFilter = (cfg.titleFilter || '').trim().toLowerCase();

  console.log(`\n[eventbrite-date-updater] ──────────────`);
  console.log(`[eventbrite-date-updater] New date:  ${newDateStr}`);
  console.log(`[eventbrite-date-updater] New time:  ${newTimeStr ?? "(preserve each event's current time-of-day)"}`);
  console.log(`[eventbrite-date-updater] Dry run:   ${dryRun}`);
  console.log(`[eventbrite-date-updater] Speed:     ${cfg.speed || 'slow'}`);

  const creds = await getCredentials(cfg.orgId);
  console.log(`[eventbrite-date-updater] Org:       ${creds.label} (${creds.orgId})\n`);

  // Source: explicit eventIds (from wizard) take priority. Fallback to a
  // title-substring filter over the full org listing.
  let targets;
  if (Array.isArray(cfg.eventIds) && cfg.eventIds.length) {
    targets = cfg.eventIds.map(id => ({ id, title: `(event ${id})` }));
    console.log(`[loop] ${targets.length} events selected from config`);
  } else {
    console.log('[loop] No eventIds in config — fetching org listing for filter match');
    const all = await listOrgEvents(creds);
    targets = titleFilter
      ? all.filter(e => (e.title || '').toLowerCase().includes(titleFilter))
      : all;
    console.log(`[loop] ${targets.length}/${all.length} events match`);
  }
  targets.forEach(e => console.log(`  • ${e.title}  (${e.id})`));

  if (!targets.length) {
    console.log('\n[loop] nothing to do');
    return { matched: 0, updated: 0 };
  }
  if (dryRun) {
    console.log('\n[dry-run] not editing.');
    writeRunLog({ status: 'dry-run', matched: targets.length });
    return { matched: targets.length, updated: 0, dryRun: true };
  }

  let consecFails  = 0;
  let totalSkipped = 0;
  let totalUpdated = 0;
  const maxN = parseInt(cfg.maxEventsPerRun, 10);

  for (const ev of targets) {
    if (shouldStop?.()) { console.log('\n[loop] stop requested'); break; }
    console.log(`\n${'─'.repeat(50)}`);
    console.log(`Next: ${ev.title}  (${ev.id})`);

    try {
      const result = await updateEventDate(ev.id, { newDateStr, newTimeStr }, creds);
      console.log(`✓ UPDATED: ${ev.id} → ${result.newLocal} ${result.tz} (utc ${result.newUtc})`);
      writeRunLog({ status: 'verified', title: ev.title, id: ev.id, newLocal: result.newLocal, newUtc: result.newUtc, tz: result.tz });
      consecFails = 0;
      totalUpdated++;

      if (Number.isFinite(maxN) && maxN > 0 && totalUpdated >= maxN) {
        console.log(`\n[loop] reached maxEventsPerRun=${maxN} — stopping`);
        break;
      }
    } catch (e) {
      consecFails++;
      totalSkipped++;
      console.error(`\n[FAIL] ${ev.id} — ${e.message.slice(0, 200)}`);
      writeRunLog({ status: 'failed', title: ev.title, id: ev.id, error: e.message });
      if (consecFails >= MAX_CONSEC_FAILS) { console.error(`\n[STOPPED] ${consecFails} consecutive failures`); break; }
      if (totalSkipped >= MAX_TOTAL_SKIPS)  { console.error(`\n[STOPPED] ${totalSkipped} skips`); break; }
      await jitter(5000, 8000);
      continue;
    }

    if (!shouldStop?.()) {
      const sp = SPEED[cfg.speed] || SPEED.slow;
      const ms = sp.min + Math.random() * (sp.max - sp.min);
      if (ms > 1000) console.log(`\nPausing ${Math.round(ms / 1000)}s (${cfg.speed || 'slow'})...`);
      await jitter(ms, ms);
    }
  }

  console.log(`\nDone. Updated ${totalUpdated} / ${targets.length} targets.`);
  return { matched: targets.length, updated: totalUpdated, skipped: totalSkipped };
}

module.exports = { run };
