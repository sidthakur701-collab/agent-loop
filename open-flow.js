const http = require('http');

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

async function run() {
  // Step 1: Go to Tablon B2B
  console.log('1. Navigating to Tablon B2B...');
  await send({ platform: 'linkedin', action: 'get_company_id', payload: { slug: '31243157' } });
  await sleep(3000);

  // Step 2: Human click +Create
  console.log('2. Clicking +Create...');
  const c1 = await send({ platform: 'linkedin', action: 'raw_inject', payload: { script: `
    (function() {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.innerText.trim() === 'Create');
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) };
    })()
  `}});
  if (!c1.result) return console.log('Create button not found');
  await send({ platform: 'linkedin', action: 'human_click', payload: { x: c1.result.x, y: c1.result.y, fromX: 700, fromY: 500 }});
  console.log('   Clicked at:', c1.result);
  await sleep(1800);

  // Step 3: Human click Start a post
  console.log('3. Clicking Start a post...');
  const c2 = await send({ platform: 'linkedin', action: 'raw_inject', payload: { script: `
    (function() {
      const a = Array.from(document.querySelectorAll('a')).find(e => e.innerText?.trim().startsWith('Start a post'));
      if (!a) return null;
      const r = a.getBoundingClientRect();
      return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) };
    })()
  `}});
  if (!c2.result) return console.log('Start a post not found');
  await sleep(400);
  await send({ platform: 'linkedin', action: 'human_click', payload: { x: c2.result.x, y: c2.result.y, fromX: c1.result.x, fromY: c1.result.y }});
  console.log('   Clicked at:', c2.result);
  await sleep(2500);

  // Verify
  const ed = await send({ platform: 'linkedin', action: 'raw_inject', payload: { script: `
    (function() {
      const eds = Array.from(document.querySelectorAll('[contenteditable="true"]'));
      const c = eds.find(e => e.getBoundingClientRect().width > 200);
      return { composerOpen: !!c, placeholder: c?.getAttribute('data-placeholder') };
    })()
  `}});
  console.log('Result:', ed.result);
}

run().catch(console.error);
