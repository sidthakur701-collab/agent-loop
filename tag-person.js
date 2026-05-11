const { chromium } = require('patchright');
const human = require('./src/human');

async function run() {
  const browser = await chromium.connectOverCDP('http://localhost:9229');
  const page = browser.contexts().flatMap(c => c.pages()).find(p => p.url().includes('linkedin.com'));

  // Step 1: Fetch profile using LinkedIn auth session
  console.log('Fetching profile name...');
  const profileData = await page.evaluate(async () => {
    const res = await fetch('https://www.linkedin.com/in/amchetta', { headers: { Accept: 'text/html' } });
    const html = await res.text();
    const ogMatch = html.match(/property="og:title" content="([^"]+)"/);
    const titleMatch = html.match(/<title[^>]*>([^<|]+)/);
    return { og: ogMatch ? ogMatch[1].trim() : null, title: titleMatch ? titleMatch[1].trim() : null };
  });

  const rawTitle = profileData.og || profileData.title || '';
  const namePart = rawTitle.split(' - ')[0].split(' | ')[0].trim();
  const headlinePart = rawTitle.includes(' - ') ? (rawTitle.split(' - ')[1] || '').split(' | ')[0].trim() : '';

  console.log('Name:', namePart);
  console.log('Headline:', headlinePart);

  // Step 2: Click Tag button in image editor
  const tagBtn = page.locator('button').filter({ hasText: /^\s*Tag\s*$/ }).first();
  await tagBtn.waitFor({ state: 'visible', timeout: 6000 });
  await tagBtn.click();
  console.log('✅ Tag clicked');
  await human.delay(1500, 2000);

  // Step 3: Click on person's face in the image (center area)
  const imageArea = page.locator('.media-editor__image-container, img[alt], canvas').first();
  const box = await imageArea.boundingBox().catch(() => null);
  if (box) {
    await page.mouse.click(box.x + box.width * 0.45, box.y + box.height * 0.3);
    console.log('✅ Clicked on face area');
    await human.delay(1500, 2000);
  }

  // Step 4: Type name in search input
  const searchInput = page.locator('input[placeholder*="name"], input[placeholder*="Type"]').first();
  const searchVisible = await searchInput.isVisible().catch(() => false);
  if (searchVisible) {
    await searchInput.click();
    await page.keyboard.type(namePart, { delay: 80 });
    console.log('Typed:', namePart);
    await human.delay(2500, 3000);
  }

  // Step 5: Get all search results
  const results = await page.locator('[role="option"], li[class*="result"], li[class*="selectable"]').allTextContents().catch(() => []);
  console.log('Results found:', results.length);
  results.slice(0, 8).forEach((r, i) => console.log(i + 1 + '.', r.trim().slice(0, 80)));
}

run().catch(e => console.log('Error:', e.message));
