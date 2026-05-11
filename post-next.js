// post-next.js — picks next unposted person from today's folder and posts
const http = require('http');
const fs = require('fs');
const path = require('path');

const LOG_FILE = path.join(__dirname, 'posted-log.json');
const POSTS_ROOT = '/Users/farooqc/Projects/linkedin-posts';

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

// ── Log helpers ───────────────────────────────────────────────────

function loadLog() {
  if (!fs.existsSync(LOG_FILE)) return { posted: [] };
  return JSON.parse(fs.readFileSync(LOG_FILE, 'utf8'));
}

function markPosted(url, name, folder) {
  const log = loadLog();
  log.posted.push({ url, name, postedAt: new Date().toISOString().slice(0,10), folder });
  fs.writeFileSync(LOG_FILE, JSON.stringify(log, null, 2));
  console.log(`Logged as posted: ${name}`);
}

function isPosted(url) {
  const log = loadLog();
  return log.posted.some(p => p.url === url);
}

// ── Find next unposted person ─────────────────────────────────────

function findNextPerson() {
  // Get today's folder
  const today = new Date().toISOString().slice(0,10);
  const folder = path.join(POSTS_ROOT, today);
  if (!fs.existsSync(folder)) {
    // Fall back to latest available folder
    const folders = fs.readdirSync(POSTS_ROOT).filter(f => /^\d{4}-\d{2}-\d{2}$/.test(f)).sort().reverse();
    if (!folders.length) return null;
    return findInFolder(path.join(POSTS_ROOT, folders[0]));
  }
  return findInFolder(folder);
}

function findInFolder(folder) {
  const txtFiles = fs.readdirSync(folder)
    .filter(f => f.endsWith('.txt') && !f.startsWith('00-'))
    .sort();

  for (const file of txtFiles) {
    const content = fs.readFileSync(path.join(folder, file), 'utf8');
    const urlMatch = content.match(/LINKEDIN URL:\s*(https?:\/\/\S+)/i);
    if (!urlMatch) continue;
    const url = urlMatch[1].trim();
    if (isPosted(url)) {
      console.log(`Skipping ${file} — already posted`);
      continue;
    }
    // Parse the text file
    const nameMatch = content.match(/NAME:\s*(.+)/i);
    const captionMatch = content.match(/CAPTION:\s*([\s\S]+?)(?=TAGGING:|$)/i);
    const imgFile = file.replace('.txt', '.jpg');
    const imgPath = path.join(folder, imgFile);
    return {
      name: nameMatch?.[1]?.trim(),
      url,
      caption: captionMatch?.[1]?.trim(),
      imagePath: fs.existsSync(imgPath) ? imgPath : null,
      folder,
      file
    };
  }
  return null;
}

// ── Post flow ─────────────────────────────────────────────────────

async function post(person) {
  console.log(`\nPosting: ${person.name}`);
  console.log(`URL: ${person.url}`);
  console.log(`Image: ${person.imagePath}`);

  // Step 1: Open composer
  console.log('\n1. Opening composer...');
  const c1 = await send({ platform: 'linkedin', action: 'raw_inject', payload: { script: `
    (function() {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.innerText.trim() === 'Create');
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) };
    })()
  `}});
  if (!c1.result) {
    // Navigate to company page first
    await send({ platform: 'linkedin', action: 'get_company_id', payload: { slug: '31243157' } });
    await sleep(3000);
  }

  // Click Create
  const createCoords = await send({ platform: 'linkedin', action: 'raw_inject', payload: { script: `
    (function() {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.innerText.trim() === 'Create');
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) };
    })()
  `}});
  if (!createCoords.result) return console.log('Create not found');
  await send({ platform: 'linkedin', action: 'human_click', payload: { ...createCoords.result, fromX: 700, fromY: 500 }});
  await sleep(1800);

  // Click Start a post
  const startCoords = await send({ platform: 'linkedin', action: 'raw_inject', payload: { script: `
    (function() {
      const a = Array.from(document.querySelectorAll('a')).find(e => e.innerText?.trim().startsWith('Start a post'));
      if (!a) return null;
      const r = a.getBoundingClientRect();
      return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) };
    })()
  `}});
  if (!startCoords.result) return console.log('Start a post not found');
  await sleep(400);
  await send({ platform: 'linkedin', action: 'human_click', payload: { ...startCoords.result, fromX: createCoords.result.x, fromY: createCoords.result.y }});
  await sleep(2500);
  console.log('   Composer open');

  // Step 2: Upload image — REQUIRED, abort if fails
  if (person.imagePath) {
    console.log('\n2. Uploading image...');
    const b64 = fs.readFileSync(person.imagePath).toString('base64');
    await send({ action: 'queue_file', payload: { base64: b64, filename: path.basename(person.imagePath), mime: 'image/jpeg' }});

    const mediaCoords = await send({ platform: 'linkedin', action: 'raw_inject', payload: { script: `
      (function() {
        const btn = document.querySelector('button[aria-label="Add media"]');
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        return { x: Math.round(r.left+r.width/2), y: Math.round(r.top+r.height/2) };
      })()
    `}});
    if (!mediaCoords.result) { console.log('ABORT: Add media button not found'); return; }

    await send({ platform: 'linkedin', action: 'human_click', payload: { ...mediaCoords.result, fromX: startCoords.result.x, fromY: startCoords.result.y }});
    console.log('   Waiting for image to upload...');
    await sleep(5000); // wait longer for upload + image editor to appear

    // Find Next — wait up to 8s with retries
    let nextCoords = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      const r = await send({ platform: 'linkedin', action: 'raw_inject', payload: { script: `
        (function() {
          const btn = Array.from(document.querySelectorAll('button')).find(b => b.innerText.trim() === 'Next' || b.getAttribute('aria-label') === 'Next');
          if (!btn) return null;
          const r = btn.getBoundingClientRect();
          return { x: Math.round(r.left+r.width/2), y: Math.round(r.top+r.height/2) };
        })()
      `}});
      if (r.result) { nextCoords = r.result; break; }
      console.log(`   Next not found yet, waiting... (${attempt + 1}/4)`);
      await sleep(2000);
    }
    if (!nextCoords) { console.log('ABORT: Next button not found after image upload'); return; }

    await send({ platform: 'linkedin', action: 'human_click', payload: { ...nextCoords, fromX: mediaCoords.result.x, fromY: mediaCoords.result.y }});
    await sleep(2000);
    console.log('   ✅ Image uploaded and Next clicked');
  }

  // Step 3: Type caption
  console.log('\n3. Typing caption...');
  const edCoords = await send({ platform: 'linkedin', action: 'raw_inject', payload: { script: `
    (function() {
      const ed = Array.from(document.querySelectorAll('[contenteditable="true"]')).find(e => e.getBoundingClientRect().width > 200);
      if (!ed) return null;
      const r = ed.getBoundingClientRect();
      return { x: Math.round(r.left+r.width/2), y: Math.round(r.top+r.height/2) };
    })()
  `}});
  if (!edCoords.result) return console.log('Editor not found');
  await send({ platform: 'linkedin', action: 'human_click', payload: { ...edCoords.result, fromX: 700, fromY: 400 }});
  await sleep(500);
  await send({ platform: 'linkedin', action: 'type_text', payload: { text: person.caption }});
  console.log('   Caption typed');

  // Step 4: Post
  console.log('\n4. Posting...');
  await sleep(1500);
  const postCoords = await send({ platform: 'linkedin', action: 'raw_inject', payload: { script: `
    (function() {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.innerText.trim() === 'Post' && !b.disabled);
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: Math.round(r.left+r.width/2), y: Math.round(r.top+r.height/2) };
    })()
  `}});
  if (!postCoords.result) return console.log('Post button not found');
  await send({ platform: 'linkedin', action: 'human_click', payload: { ...postCoords.result, fromX: 700, fromY: 400 }});
  await sleep(2000);
  console.log('   POSTED!');

  // Step 5: Log it
  markPosted(person.url, person.name, person.folder);

  // Step 6: Navigate to company page and scroll
  console.log('\n5. Post-posting scroll...');
  await send({ platform: 'linkedin', action: 'get_company_id', payload: { slug: '31243157' } });
  await sleep(3000);
  const scrollResult = await send({ platform: 'linkedin', action: 'scroll_page', payload: {} });
  console.log('   Scrolled:', scrollResult.result);
}

// ── Main ──────────────────────────────────────────────────────────

async function run() {
  const person = findNextPerson();
  if (!person) {
    console.log('No unposted people found for today.');
    return;
  }
  console.log(`Next up: ${person.name} — ${person.url}`);
  await post(person);
}

run().catch(console.error);
