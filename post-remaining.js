// Runs post-next.js sequentially until all people in today's folder are posted
const { execSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const LOG_FILE = path.join(__dirname, 'posted-log.json');
const POSTS_ROOT = '/Users/farooqc/Projects/linkedin-posts';

function loadLog() { return JSON.parse(fs.readFileSync(LOG_FILE, 'utf8')); }
function isPosted(url) { return loadLog().posted.some(p => p.url === url); }

function getRemaining() {
  const today = new Date().toISOString().slice(0,10);
  const folders = [today, ...fs.readdirSync(POSTS_ROOT).filter(f => /^\d{4}-\d{2}-\d{2}$/.test(f)).sort().reverse()];
  for (const d of folders) {
    const folder = path.join(POSTS_ROOT, d);
    if (!fs.existsSync(folder)) continue;
    const files = fs.readdirSync(folder).filter(f => f.endsWith('.txt') && !f.startsWith('00-')).sort();
    const remaining = files.filter(f => {
      const content = fs.readFileSync(path.join(folder, f), 'utf8');
      const url = content.match(/LINKEDIN URL:\s*(https?:\/\/\S+)/i)?.[1]?.trim();
      return url && !isPosted(url);
    });
    if (remaining.length) return remaining.length;
    break;
  }
  return 0;
}

async function run() {
  let count = 0;
  while (getRemaining() > 0) {
    count++;
    console.log(`\n${'═'.repeat(50)}`);
    console.log(`Running post ${count}...`);
    try {
      execSync('node post-next.js', { cwd: __dirname, stdio: 'inherit', timeout: 120000 });
    } catch(e) {
      console.log('Error or abort:', e.message);
      break;
    }
    // Pause between posts — human behaviour
    const pause = 3000 + Math.random() * 5000;
    console.log(`Pausing ${Math.round(pause/1000)}s before next post...`);
    await new Promise(r => setTimeout(r, pause));
  }
  console.log(`\nAll done. Posted ${count} people.`);
}

run();
