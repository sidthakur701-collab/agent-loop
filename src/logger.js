// src/logger.js — structured daily-rotating logger for Tablon Silk
// Pure Node.js — no Electron imports. Safe to require from any script or main process.
'use strict';

const fs   = require('fs');
const path = require('path');

const LOGS_DIR = path.join(__dirname, '..', 'logs');

// Ensure logs/ directory exists on first require
try {
  if (!fs.existsSync(LOGS_DIR)) fs.mkdirSync(LOGS_DIR, { recursive: true });
} catch (_) {}

// Purge log files older than 72 hours (runs once at startup)
try {
  const cutoff = Date.now() - 72 * 60 * 60 * 1000;
  for (const f of fs.readdirSync(LOGS_DIR)) {
    if (!/^\d{4}-\d{2}-\d{2}\.log$/.test(f)) continue;
    const full = path.join(LOGS_DIR, f);
    if (fs.statSync(full).mtimeMs < cutoff) fs.unlinkSync(full);
  }
} catch (_) {}

// ── Helpers ───────────────────────────────────────────────────────

function todayDate() {
  return new Date().toISOString().slice(0, 10); // YYYY-MM-DD
}

function timestamp() {
  const d = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function dailyLogPath() {
  return path.join(LOGS_DIR, `${todayDate()}.log`);
}

function errorsLogPath() {
  return path.join(LOGS_DIR, 'errors.log');
}

// Append a line to a file without ever throwing
function appendLine(filePath, line) {
  try {
    fs.appendFileSync(filePath, line + '\n', 'utf8');
  } catch (_) {}
}

// ── Core write ────────────────────────────────────────────────────

function write(level, msg) {
  const line = `[${timestamp()}] [${level}] ${msg}`;
  appendLine(dailyLogPath(), line);
  if (level === 'ERROR') appendLine(errorsLogPath(), line);
  // Mirror to terminal so existing behaviour is preserved
  if (level === 'ERROR') {
    console.error(line);
  } else {
    console.log(line);
  }
}

// ── Public API ────────────────────────────────────────────────────

const log = {
  info(msg)    { write('INFO',    String(msg)); },
  warn(msg)    { write('WARN',    String(msg)); },
  error(msg)   { write('ERROR',   String(msg)); },
  success(msg) { write('SUCCESS', String(msg)); },

  /** raw() — unformatted, for page dumps / diagnose() element lists */
  raw(msg) {
    const line = String(msg);
    appendLine(dailyLogPath(), line);
    console.log(line);
  },

  /** Returns today's full log file as a string, or '' on error */
  getToday() {
    try {
      const p = dailyLogPath();
      return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
    } catch (_) { return ''; }
  },

  /** Returns the last n lines of today's log */
  getLast(n) {
    try {
      const content = log.getToday();
      if (!content) return '';
      const lines = content.split('\n').filter(l => l.length > 0);
      return lines.slice(-n).join('\n');
    } catch (_) { return ''; }
  },
};

module.exports = log;
