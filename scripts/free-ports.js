#!/usr/bin/env node
// Fast pre-start helper: kill any zombie Loop process holding ports 9229 (CDP)
// or 3847 (command server). Stale processes after a crash hold these ports and
// break the next launch with "address already in use".
const { execSync } = require('child_process');

function freePortPosix(port) {
  try {
    const pid = execSync(`lsof -ti :${port} 2>/dev/null`).toString().trim();
    if (pid) {
      execSync(`kill -9 ${pid} 2>/dev/null`);
      console.log(`[loop] freed port ${port} (killed PID ${pid})`);
    }
  } catch (_) {}
}

function freePortWin(port) {
  try {
    const out = execSync(`netstat -ano -p tcp | findstr :${port}`, { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
    const pids = new Set();
    for (const line of out.split(/\r?\n/)) {
      const m = line.trim().match(/LISTENING\s+(\d+)/);
      if (m) pids.add(m[1]);
    }
    for (const pid of pids) {
      try {
        execSync(`taskkill /PID ${pid} /F`, { stdio: 'ignore' });
        console.log(`[loop] freed port ${port} (killed PID ${pid})`);
      } catch (_) {}
    }
  } catch (_) {}
}

const free = process.platform === 'win32' ? freePortWin : freePortPosix;
free(9229);
free(3847);
