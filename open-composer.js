// Simple step-by-step composer opener using osascript for real clicks
const http = require('http');
const { execSync } = require('child_process');

function send(cmd) {
  return new Promise((resolve) => {
    const body = JSON.stringify(cmd);
    const req = http.request({ hostname: '127.0.0.1', port: 3847, path: '/command', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, res => { let d=''; res.on('data',c=>d+=c); res.on('end',()=>resolve(JSON.parse(d))); });
    req.on('error', e => resolve({ ok: false, error: e.message }));
    req.write(body); req.end();
  });
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// Click at real screen coordinates using osascript
function osClick(screenX, screenY) {
  execSync(`osascript -e 'tell application "System Events" to click at {${Math.round(screenX)}, ${Math.round(screenY)}}'`);
}

async function run() {
  // Step 1: Get window bounds
  const bounds = await send({ platform: 'linkedin', action: 'get_bounds', payload: {} });
  const win = bounds.result;
  const offsetY = win.y + 28; // window top + macOS title bar
  const offsetX = win.x;
  console.log('Window:', win, '| Offsets:', offsetX, offsetY);

  // Step 2: Navigate to company admin page
  console.log('1. Navigating to Tablon B2B...');
  await send({ platform: 'linkedin', action: 'get_company_id', payload: { slug: '31243157' } });
  await sleep(3000);

  // Step 3: Scroll slightly
  await send({ platform: 'linkedin', action: 'raw_inject', payload: { script: 'window.scrollBy(0, 80)' }});
  await sleep(600);

  // Step 4: Find Create button coords
  const c1 = await send({ platform: 'linkedin', action: 'raw_inject', payload: { script: `
    (function() {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.innerText.trim() === 'Create');
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) };
    })()
  `}});
  console.log('2. Create button at:', c1.result);
  if (!c1.result) return console.log('Create button not found');

  // Step 5: osascript click on Create
  const createScreenX = offsetX + c1.result.x;
  const createScreenY = offsetY + c1.result.y;
  console.log('   Clicking at screen:', createScreenX, createScreenY);
  osClick(createScreenX, createScreenY);
  await sleep(2000);

  // Step 6: Find Start a post link
  const c2 = await send({ platform: 'linkedin', action: 'raw_inject', payload: { script: `
    (function() {
      const a = Array.from(document.querySelectorAll('a')).find(e => e.innerText?.trim().startsWith('Start a post'));
      if (!a) return null;
      const r = a.getBoundingClientRect();
      return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) };
    })()
  `}});
  console.log('3. Start a post at:', c2.result);
  if (!c2.result) return console.log('Start a post not found');

  // Step 7: osascript click on Start a post
  const startScreenX = offsetX + c2.result.x;
  const startScreenY = offsetY + c2.result.y;
  console.log('   Clicking at screen:', startScreenX, startScreenY);
  osClick(startScreenX, startScreenY);
  await sleep(2500);

  // Step 8: Check editor
  const ed = await send({ platform: 'linkedin', action: 'raw_inject', payload: { script: `
    (function() {
      const eds = Array.from(document.querySelectorAll('[contenteditable="true"]'));
      const composer = eds.find(ed => {
        const r = ed.getBoundingClientRect();
        return r.width > 200 && r.height > 50;
      });
      return {
        found: !!composer,
        placeholder: composer?.getAttribute('data-placeholder'),
        rect: composer ? (() => { const r = composer.getBoundingClientRect(); return { top: Math.round(r.top), h: Math.round(r.height), w: Math.round(r.width) }; })() : null
      };
    })()
  `}});
  console.log('4. Editor:', JSON.stringify(ed.result));
}

run().catch(console.error);
