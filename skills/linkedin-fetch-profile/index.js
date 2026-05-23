'use strict';
// linkedin-fetch-profile — runs BEFORE path-executor (while page is still on /feed/).
// LinkedIn's Voyager API works reliably on /feed/ but often returns 403 once the
// composer is open and we're at /admin/.../?share=true. Fetch profile data early
// and stash it on context for the tag skill to consume.

const http = require('http');

function extractSlug(url) {
  if (!url) return null;
  const m = url.match(/linkedin\.com\/in\/([^/?&#\s/]+)/i);
  return m ? m[1].toLowerCase() : null;
}

function getCsrf() {
  return new Promise(resolve => {
    const body = JSON.stringify({ platform: 'linkedin', action: 'get_csrf' });
    const req  = http.request({
      hostname: '127.0.0.1', port: 3847, path: '/command', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, res => {
      let data = '';
      res.on('data', d => { data += d; });
      res.on('end', () => {
        try { resolve(JSON.parse(data).result?.csrfToken || ''); } catch (_) { resolve(''); }
      });
    });
    req.on('error', () => resolve(''));
    req.write(body); req.end();
  });
}

async function run(page, context, h) {
  const profileUrl = context.url;
  if (!profileUrl) return false;

  const slug = extractSlug(profileUrl);
  if (!slug) return false;

  // Brief delay so the page is fully settled before hitting Voyager
  await h.delay(800, 1500);

  const csrf = await getCsrf();
  if (!csrf) { console.log('[fetch-profile] CSRF unavailable'); return false; }

  try {
    const data = await page.evaluate(async ({ slug, csrf }) => {
      const fetchOnce = () => fetch(
        `/voyager/api/identity/dash/profiles?q=memberIdentity&memberIdentity=${slug}`,
        { credentials: 'include', headers: {
            'Accept':                    'application/vnd.linkedin.normalized+json+2.1',
            'csrf-token':                csrf,
            'x-restli-protocol-version': '2.0.0',
            'x-li-lang':                 'en_US',
        }}
      );
      try {
        let r = await fetchOnce();
        if (r.status === 429 || r.status === 503) {
          await new Promise(s => setTimeout(s, 3000));
          r = await fetchOnce();
        }
        if (!r.ok) return { error: r.status };
        const j = await r.json();
        const p = (j?.included || []).find(x => x.headline !== undefined);
        if (!p) return null;
        return { name: `${p.firstName || ''} ${p.lastName || ''}`.trim() || null, headline: p.headline || null };
      } catch (e) { return { error: e.message }; }
    }, { slug, csrf });

    if (data && !data.error && data.name) {
      console.log(`[fetch-profile] ✓ ${data.name}${data.headline ? ` | ${data.headline.slice(0, 60)}` : ''}`);
      context._voyagerName     = data.name;
      context._voyagerHeadline = data.headline;
      return true;
    }
    if (data?.error) console.log(`[fetch-profile] voyager error: ${data.error}`);
  } catch (e) {
    console.log(`[fetch-profile] exception: ${e.message.slice(0, 80)}`);
  }
  return false;
}

module.exports = { run };
