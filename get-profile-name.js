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

async function run() {
  const profileUrl = 'https://www.linkedin.com/in/varsha-devaraj-2ab2252b2/';

  // Fetch profile using LinkedIn's auth session already in browser
  const script = `
    (async function() {
      const res = await fetch(${JSON.stringify(profileUrl)}, { headers: { Accept: 'text/html' } });
      const html = await res.text();
      const titleMatch = html.match(/<title[^>]*>([^<|]+)/);
      const ogMatch = html.match(/property="og:title" content="([^"]+)"/);
      return {
        pageTitle: titleMatch ? titleMatch[1].trim() : null,
        ogTitle: ogMatch ? ogMatch[1].trim() : null
      };
    })()
  `;

  const result = await send({ platform: 'linkedin', action: 'raw_inject', payload: { script } });
  console.log('Profile name data:', JSON.stringify(result.result, null, 2));
}

run().catch(console.error);
