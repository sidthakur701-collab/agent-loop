'use strict';
// core/loop-runtime.js — boilerplate shared by every loop subprocess.
// Loops are forked Node children (see core/loop-worker.js). Each one needs the
// same scaffolding: a PID-aware lock file to prevent double-starts, a JSON
// run-log to persist outcomes across runs, and a timeout helper for the
// long-running steps inside their main loop body. Each loop defines its own
// SPEED constants (they're intentionally different per loop) so we don't try
// to share those.

const fs   = require('fs');
const path = require('path');

const LOGS_DIR = path.join(__dirname, '..', 'logs');

// acquireLock(loopName, lockDir) — writes a lock file at <lockDir>/.<loopName>.lock
// containing our PID. If a previous lock exists and the PID is still alive,
// throws (caller should exit with a friendly message). On graceful exit the
// lock is removed. Returns the lock-file path.
//
// We use file presence + PID liveness check (kill -0) rather than flock because
// flock semantics differ across platforms and the existing loops never used it.
function acquireLock(loopName, lockDir) {
  if (!loopName) throw new Error('acquireLock: loopName required');
  const lockFile = path.join(lockDir, `.${loopName}.lock`);
  if (fs.existsSync(lockFile)) {
    const pid = fs.readFileSync(lockFile, 'utf8').trim();
    let alive = false;
    try { process.kill(Number(pid), 0); alive = true; } catch (_) {}
    if (alive) {
      throw new Error(`🔒 ${loopName} already running (PID ${pid})`);
    }
    fs.unlinkSync(lockFile);  // stale lock from a crashed previous run
  }
  fs.writeFileSync(lockFile, String(process.pid));
  process.on('exit', () => { try { fs.unlinkSync(lockFile); } catch (_) {} });
  return lockFile;
}

// appendRunLog(logFilename, entry) — push `entry` onto logs/<logFilename>.runs[],
// auto-creating the file and the logs dir. Stamps `ts` automatically. Caps the
// array at 500 entries so the file stays bounded.
function appendRunLog(logFilename, entry) {
  fs.mkdirSync(LOGS_DIR, { recursive: true });
  const f = path.join(LOGS_DIR, logFilename);
  let data = { runs: [] };
  try { if (fs.existsSync(f)) data = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) {}
  data.runs.unshift({ ...entry, ts: new Date().toISOString() });
  if (data.runs.length > 500) data.runs = data.runs.slice(0, 500);
  fs.writeFileSync(f, JSON.stringify(data, null, 2));
}

// safeStep(label, fn, timeoutMs) — race `fn()` against a timeout. If `fn`
// doesn't resolve within `timeoutMs`, rejects with a labeled TIMEOUT error
// (no way to cancel the underlying work — fn keeps running until it returns,
// we just stop waiting). Use for individual loop steps (single skill, single
// API call) where the loop overall keeps going even if one step stalls.
function safeStep(label, fn, timeoutMs = 20000) {
  return Promise.race([
    fn(),
    new Promise((_, rej) => setTimeout(() => rej(new Error(`TIMEOUT: ${label} (${timeoutMs}ms)`)), timeoutMs)),
  ]);
}

// jitter(minMs, maxMs) — sleep a random duration in [min, max]. Used between
// loop iterations to mimic human pacing.
function jitter(minMs, maxMs) {
  const span = Math.max(0, maxMs - minMs);
  return new Promise(r => setTimeout(r, minMs + Math.random() * span));
}

module.exports = { acquireLock, appendRunLog, safeStep, jitter, LOGS_DIR };
