const { chromium } = require('patchright');
const human = require('./src/human');

async function run() {
  const browser = await chromium.connectOverCDP('http://localhost:9229');
  const page = browser.contexts().flatMap(c => c.pages()).find(p => p.url().includes('linkedin.com'));

  // Caption from txt file
  const caption = `We warmly welcome @Abdelmalek Chetta  on joining Tablon community 🎉

Investor on Tablon — the exclusive network for serious investors & entrepreneurs.

→ app.mytablon.com/profile/abdelmalek-chetta-sbl

#Tablon #Meet #Investors #Entrepreneurs #Startup #UAE`;

  // Click Next to get to caption editor
  const nextBtn = page.getByRole('button', { name: 'Next' });
  await nextBtn.waitFor({ state: 'visible', timeout: 8000 });
  await nextBtn.click();
  console.log('✅ Next clicked');
  await human.delay(1500, 2500);

  // Click editor and type caption
  const editor = page.locator('[contenteditable="true"]').first();
  await editor.waitFor({ state: 'visible', timeout: 8000 });
  await editor.click();
  await page.keyboard.type(caption, { delay: 65 + Math.random() * 50 });
  console.log('✅ Caption typed');
  await human.delay(1500, 2000);

  // Click Post
  const postBtn = page.getByRole('button', { name: 'Post', exact: true });
  await postBtn.waitFor({ state: 'visible', timeout: 8000 });
  await human.delay(1200, 2000);
  await postBtn.click();
  console.log('✅ POSTED');
  await human.delay(2000, 3000);

  // Scroll after posting
  for (let i = 0; i < 2 + Math.floor(Math.random() * 3); i++) {
    await page.mouse.wheel(0, 80 + Math.random() * 100);
    await human.delay(600, 1400);
  }
  console.log('Done.');
}

run().catch(e => console.log('Error:', e.message));
