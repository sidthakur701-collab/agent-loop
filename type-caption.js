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
  // Full caption — \n for newlines, all special chars inline
  // Sent in ONE call so the editor never loses focus mid-typing
  const caption = 'We warmly welcome @Varsha Devaraj on joining Tablon community 🎉\n\nEntrepreneur on Tablon — the invite-only network for serious investors & entrepreneurs.\n\nJoin 3000+ members:\n→ https://lnkd.in/d8ZQ7G9y\n\n#Tablon #Meet #Investors #Entrepreneurs #Startup #UAE';

  // Click into editor first
  const edCoords = await send({ platform: 'linkedin', action: 'raw_inject', payload: { script: `
    (function() {
      const ed = Array.from(document.querySelectorAll('[contenteditable="true"]'))
        .find(e => e.getBoundingClientRect().width > 200);
      if (!ed) return null;
      const r = ed.getBoundingClientRect();
      return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) };
    })()
  ` }});

  if (!edCoords.result) return console.log('Editor not found');
  await send({ platform: 'linkedin', action: 'human_click',
    payload: { x: edCoords.result.x, y: edCoords.result.y, fromX: 700, fromY: 400 }
  });
  await sleep(500);

  console.log('Typing full caption via sendInputEvent...');
  await send({ platform: 'linkedin', action: 'type_text', payload: { text: caption } });
  console.log('Done. Check screen.');
}

run().catch(console.error);
