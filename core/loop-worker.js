'use strict';
// loop-worker.js — runs a single loop in a forked child process.
// Talks to parent via process.send() / on('message'). Supports graceful stop.
// Auto-restarts main() on CDP disconnects (max 5x, 12s delay).

const { loopMain, params } = JSON.parse(process.env.LOOP_ARGS || '{}');

const bridge = require('./bridge');
const human  = require('./human');

let _stopRequested = false;
function shouldStop() { return _stopRequested; }

process.on('message', msg => {
  if (msg?.type === 'stop') {
    _stopRequested = true;
    console.log('[worker] Stop requested — will finish current step then exit');
  }
});

async function main() {
  if (!loopMain) throw new Error('loop-worker: LOOP_ARGS.loopMain missing');
  const mod = require(loopMain);
  const fn  = mod.run || mod.default || mod;
  if (typeof fn !== 'function') throw new Error('Loop does not export run()');
  return await fn({ bridge, human, params, shouldStop });
}

function isCDPBlip(err) {
  return /Target page|context or browser has been closed|Execution context was destroyed|net::ERR|cdp/i.test(err?.message || '');
}

(async () => {
  let restarts = 0;
  while (true) {
    try {
      const result = await main();
      try { process.send({ type: 'done', result }); } catch (_) {}
      // Forked Node processes keep IPC open and won't exit automatically.
      // Exit explicitly so the parent's _runningWorker tracker clears.
      process.exit(0);
    } catch (e) {
      if (isCDPBlip(e) && restarts < 5) {
        restarts++;
        console.warn(`[worker] CDP blip — reconnecting in 12s (restart #${restarts}): ${e.message.slice(0, 120)}`);
        await new Promise(r => setTimeout(r, 12000));
        continue;
      }
      try { process.send({ type: 'error', message: e.message }); } catch (_) {}
      process.exit(1);
    }
  }
})();
