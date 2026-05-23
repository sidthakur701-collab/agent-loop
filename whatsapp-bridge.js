// whatsapp-bridge.js — WhatsApp → Claude → Agent Loop automation bridge
// Usage: node whatsapp-bridge.js
// On first run: scan the QR code with WhatsApp → session saved, auto-reconnects after

require('dotenv').config();
const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode        = require('qrcode-terminal');
const QRCode        = require('qrcode');
const os            = require('os');
const OpenAI  = require('openai');
const http    = require('http');
const { spawn } = require('child_process');
const path    = require('path');

const openai  = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const SILK_PORT = 3847;

// Track bodies of messages sent by the bridge — prevents processing our own replies
const _sentBodies = new Set();
// Only process messages received AFTER the bridge started — ignore replayed history
const BRIDGE_START_TS = Math.floor(Date.now() / 1000);

// ── Authorised numbers (only these can control Agent Loop) ────────
// Add your WhatsApp number in international format, e.g. '971501234567@c.us'
const ALLOWED = (process.env.WHATSAPP_ALLOWED_NUMBERS || '').split(',').map(n => n.trim()).filter(Boolean);

// ── System prompt — tells GPT-4o what Agent Loop can do ───────────
const SYSTEM_PROMPT = `You are the AI brain of Agent Loop — a LinkedIn automation browser.
You receive WhatsApp messages from the owner and must translate them into one of the following actions.

AVAILABLE ACTIONS (respond with ONLY valid JSON, no markdown):

1. Run today's posting loop (posts all pending people from today's folder):
{"action":"post_loop"}

2. Post a single item:
{"action":"loop_command","command":{"platform":"linkedin","action":"post","payload":{"caption":"TEXT","imagePath":"PATH"}}}

3. Search LinkedIn people:
{"action":"loop_command","command":{"platform":"linkedin","action":"search","payload":{"query":"KEYWORD"}}}

4. Check Agent Loop / LinkedIn status:
{"action":"loop_command","command":{"platform":"linkedin","action":"status"}}

5. Send connection requests (specify keyword and count):
{"action":"connect","keyword":"KEYWORD","count":NUMBER,"degree":"2nd"}

6. Just reply with text (for questions, status updates, anything else):
{"action":"reply","message":"YOUR RESPONSE"}

RULES:
- Today's posts folder: /Users/farooqc/Projects/linkedin-posts/${new Date().toISOString().slice(0,10)}/
- Company: Tablon Community (ID 31243157)
- Always respond with valid JSON only — no extra text
- For greetings or unclear messages, use action "reply"
- If user asks what you can do, list the available actions in the reply message`;

// ── Send command to Agent Loop HTTP server ────────────────────────
function sendToLoop(command) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(command);
    const req  = http.request({
      hostname: '127.0.0.1',
      port:     SILK_PORT,
      path:     '/command',
      method:   'POST',
      headers:  { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, (res) => {
      let data = '';
      res.on('data', d => data += d);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch { resolve({ ok: false, error: 'Invalid response from Agent Loop' }); }
      });
    });
    req.on('error', err => reject(err));
    req.setTimeout(30000, () => { req.destroy(); reject(new Error('Agent Loop timeout')); });
    req.write(body);
    req.end();
  });
}

// ── Spawn post-loop.js and stream output back ──────────────────────
function runPostLoop(replyFn) {
  return new Promise((resolve) => {
    replyFn('🚀 Starting today\'s posting loop...');
    const child = spawn('node', [path.join(__dirname, 'post-loop.js')], {
      cwd: __dirname,
      env: process.env,
    });

    let lastMsg = '';
    const summarise = (line) => {
      if (line.includes('POSTED'))  return `✅ ${line.match(/Post \d+: (.+)/)?.[1] || 'Posted'}`;
      if (line.includes('SKIP'))    return `⏭️  ${line.match(/SKIP: (.+?) —/)?.[1] || 'Skipped'}`;
      if (line.includes('All posts done')) return '🎉 All posts done for today!';
      if (line.includes('Mid-session break')) return '☕ Taking a break...';
      return null;
    };

    child.stdout.on('data', (data) => {
      data.toString().split('\n').forEach(line => {
        const msg = summarise(line.trim());
        if (msg && msg !== lastMsg) { replyFn(msg); lastMsg = msg; }
      });
    });

    child.on('close', (code) => {
      replyFn(code === 0 ? '✅ Post loop finished.' : `⚠️ Post loop exited (code ${code})`);
      resolve();
    });
  });
}

// ── Run connection requests ────────────────────────────────────────
async function runConnections(keyword, count, degree, replyFn) {
  await replyFn(`🔍 Searching "${keyword}" (${degree})...`);
  const { chromium } = require('patchright');
  const human = require('./src/human');

  const degreeMap = { '1st': 'F', '2nd': 'S', '3rd': 'O' };
  const network   = degreeMap[degree] || 'S';

  const browser = await chromium.connectOverCDP('http://localhost:9229');
  const page    = browser.contexts().flatMap(c => c.pages()).find(p => p.url().includes('linkedin.com'));
  if (!page) { await replyFn('❌ LinkedIn not open in Agent Loop.'); return; }

  // Navigate to search
  const searchUrl = `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(keyword)}&network=%5B%22${network}%22%5D`;
  await page.evaluate(url => window.location.replace(url), searchUrl);
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  await human.delay(4000, 5000);
  await human.idleDriftPage(page, 2000);

  let sent = 0;
  let pageNum = 1;
  const maxPages = 5;

  while (sent < count && pageNum <= maxPages) {
    // Scroll through entire page to load all results
    for (let s = 0; s < 4; s++) {
      await human.scrollWheelPage(page, 300 + Math.random() * 200);
      await human.delay(600, 1000);
    }
    await human.idleDriftPage(page, 1500);

    const links = page.locator('a[aria-label*="to connect"]');
    const linkCount = await links.count();
    console.log(`[connect] Page ${pageNum}: ${linkCount} connect links`);

    if (linkCount > 0) {
      // Send up to `count` requests from this page
      for (let i = 0; i < linkCount && sent < count; i++) {
        const freshLinks = page.locator('a[aria-label*="to connect"]');
        if (await freshLinks.count() === 0) break;

        const name = (await freshLinks.first().getAttribute('aria-label') || '')
          .replace('Invite ', '').replace(' to connect', '');

        await freshLinks.first().scrollIntoViewIfNeeded().catch(() => {});
        await human.delay(500, 800);
        await human.clickLocatorPage(page, freshLinks.first());
        await human.delay(2000, 3000);

        const sendWithout = page.getByRole('button', { name: 'Send without a note' });
        const sendBtn     = page.getByRole('button', { name: 'Send', exact: true });
        const connectBtn  = page.getByRole('button', { name: 'Connect', exact: true });

        if (await sendWithout.isVisible({ timeout: 3000 }).catch(() => false)) {
          await human.clickLocatorPage(page, sendWithout);
          await replyFn(`✅ Connected: ${name}`);
          sent++;
        } else if (await connectBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
          await human.clickLocatorPage(page, connectBtn);
          await human.delay(1000, 1500);
          const sw2 = page.getByRole('button', { name: 'Send without a note' });
          if (await sw2.isVisible({ timeout: 2000 }).catch(() => false)) await human.clickLocatorPage(page, sw2);
          await replyFn(`✅ Connected: ${name}`);
          sent++;
        } else if (await sendBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
          await human.clickLocatorPage(page, sendBtn);
          await replyFn(`✅ Connected: ${name}`);
          sent++;
        } else {
          await page.keyboard.press('Escape').catch(() => {});
        }

        await human.delay(4000, 6000);
      }
    }

    if (sent < count) {
      // Try next page
      await human.scrollWheelPage(page, 500);
      await human.delay(1000, 1500);
      const nextBtn = page.locator('button[aria-label="Next"]');
      if (await nextBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
        await human.clickLocatorPage(page, nextBtn);
        await human.delay(4000, 5000);
        pageNum++;
      } else {
        break; // no more pages
      }
    }
  }

  await replyFn(`🎉 Done — ${sent}/${count} connection request${sent !== 1 ? 's' : ''} sent.`);
  await browser.close();
}

// ── Process incoming WhatsApp message ─────────────────────────────
async function handleMessage(msg, replyFn) {
  const text = msg.body?.trim();
  if (!text) return;

  console.log(`[whatsapp] Message: ${text}`);

  // Ask GPT-4o to parse intent
  let parsed;
  try {
    const response = await openai.chat.completions.create({
      model:    'gpt-4o',
      messages: [
        { role: 'system',  content: SYSTEM_PROMPT },
        { role: 'user',    content: text },
      ],
      max_tokens:   300,
      temperature:  0.1,
      response_format: { type: 'json_object' },
    });
    parsed = JSON.parse(response.choices[0].message.content);
  } catch (e) {
    return replyFn(`❌ Could not understand that: ${e.message}`);
  }

  console.log(`[whatsapp] Parsed:`, parsed);

  switch (parsed.action) {
    case 'post_loop':
      await runPostLoop(replyFn);
      break;

    case 'connect':
      await runConnections(parsed.keyword, parsed.count || 5, parsed.degree || '2nd', replyFn);
      break;

    case 'loop_command':
      try {
        const result = await sendToLoop(parsed.command);
        replyFn(result.ok ? `✅ Done: ${JSON.stringify(result.result)}` : `❌ Agent Loop error: ${result.error}`);
      } catch (e) {
        replyFn(`❌ Agent Loop not running: ${e.message}. Start with: npm start`);
      }
      break;

    case 'reply':
      replyFn(parsed.message);
      break;

    default:
      replyFn(`❓ Unknown action: ${parsed.action}`);
  }
}

// ── WhatsApp client setup ──────────────────────────────────────────
const client = new Client({
  authStrategy: new LocalAuth({ dataPath: path.join(__dirname, 'session-data', 'whatsapp') }),
  puppeteer: { headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] },
});

client.on('qr', async (qr) => {
  console.log('\n📱 Scan this QR code with WhatsApp:\n');
  qrcode.generate(qr, { small: true });

  // Also save as PNG to Desktop so it's easy to scan
  const qrPath = path.join(os.homedir(), 'Desktop', 'loop-whatsapp-qr.png');
  await QRCode.toFile(qrPath, qr, { width: 400, margin: 2 }).catch(() => {});
  console.log(`\n✅ QR saved to Desktop: loop-whatsapp-qr.png`);
  console.log('Open WhatsApp → Settings → Linked Devices → Link a Device\n');
});

client.on('ready', () => {
  console.log('✅ WhatsApp connected — Agent Loop is ready to receive commands');
  console.log(`📋 Allowed numbers: ${ALLOWED.length ? ALLOWED.join(', ') : 'ALL (set WHATSAPP_ALLOWED_NUMBERS in .env to restrict)'}`);
});

// ── One active request at a time — no concurrent processing ──────
let _busy = false;

async function processMessage(msg, replyFn) {
  if (_busy) return; // drop if already handling a command
  _busy = true;
  try {
    await handleMessage(msg, replyFn);
  } catch (e) {
    console.error('[whatsapp] Error:', e.message);
    await replyFn(`❌ Error: ${e.message}`).catch(() => {});
  } finally {
    _busy = false;
  }
}

// Regular incoming messages (from others)
client.on('message', async (msg) => {
  if (msg.from.includes('@g.us')) return;
  if ((msg.timestamp || 0) < BRIDGE_START_TS) return;
  if (ALLOWED.length > 0 && !ALLOWED.includes(msg.from)) return;
  console.log(`[whatsapp] Incoming: ${msg.body?.slice(0, 60)}`);
  await processMessage(msg, (text) => msg.reply(text).catch(console.error));
});

// Self-messages — "Message yourself" chat
client.on('message_create', async (msg) => {
  if (!msg.fromMe) return;
  if (msg.from.includes('@g.us') || msg.to.includes('@g.us')) return;
  if ((msg.timestamp || 0) < BRIDGE_START_TS) return; // ignore history on reconnect

  // Skip messages sent BY the bridge (body already in _sentBodies)
  const bodyKey = (msg.body || '').slice(0, 200);
  if (_sentBodies.has(bodyKey)) return;

  console.log(`[whatsapp] Self-command: ${msg.body?.slice(0, 60)}`);

  const replyFn = async (text) => {
    const key = text.slice(0, 200);
    _sentBodies.add(key);                            // register BEFORE sending
    setTimeout(() => _sentBodies.delete(key), 60000); // expire after 60s
    await client.sendMessage(msg.from, text).catch(console.error);
  };

  await processMessage(msg, replyFn);
});

client.on('disconnected', (reason) => {
  console.log('[whatsapp] Disconnected:', reason);
});

client.initialize();
