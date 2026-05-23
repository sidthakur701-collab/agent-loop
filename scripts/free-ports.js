#!/usr/bin/env node
// Fast pre-start helper: kill any zombie Loop process holding ports 9229 (CDP)
// or 3847 (command server). Stale processes after a crash hold these ports and
// break the next launch with "address already in use".
const { execSync } = require('child_process');

function freePort(port) {
  try {
    const pid = execSync(`lsof -ti :${port} 2>/dev/null`).toString().trim();
    if (pid) {
      execSync(`kill -9 ${pid} 2>/dev/null`);
      console.log(`[loop] freed port ${port} (killed PID ${pid})`);
    }
  } catch (_) {}
}
freePort(9229);
freePort(3847);
