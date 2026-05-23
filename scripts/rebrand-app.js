#!/usr/bin/env node
// Rebrands node_modules/electron's app bundle so macOS shows the configured
// display name (productName) in dock, Cmd+Tab, About menu, Activity Monitor.
//
// Handles fresh installs (Electron.app) and legacy states (Silk.app, Loop.app).
// Idempotent + sentinel-gated. Pass --force to re-run.

const fs   = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const plist = require('plist');

if (process.platform !== 'darwin') process.exit(0);

const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
const DISPLAY = pkg.productName || 'Agent Loop';
const SAFE_DISPLAY = DISPLAY.replace(/[^A-Za-z0-9 ]/g, '').trim();
if (!SAFE_DISPLAY) { console.log('[rebrand] productName missing'); process.exit(0); }

const electronPkg = path.join(__dirname, '..', 'node_modules', 'electron');
if (!fs.existsSync(electronPkg)) {
  console.log('[rebrand] electron not installed yet, skipping');
  process.exit(0);
}

const SENTINEL = path.join(electronPkg, `.rebranded-${SAFE_DISPLAY.replace(/\s+/g, '-').toLowerCase()}`);
const force = process.argv.includes('--force');
if (fs.existsSync(SENTINEL) && !force) process.exit(0);

// Wipe any older sentinel from prior brand renames so we don't stack stale flags.
for (const f of fs.readdirSync(electronPkg)) {
  if (/^\.(?:silk|loop)-?rebranded$/i.test(f) || /^\.rebranded-/.test(f)) {
    if (path.join(electronPkg, f) !== SENTINEL) {
      try { fs.rmSync(path.join(electronPkg, f), { force: true }); } catch (_) {}
    }
  }
}

const distDir   = path.join(electronPkg, 'dist');
const targetApp = path.join(distDir, `${SAFE_DISPLAY}.app`);

// Find existing bundle (current or legacy).
let srcApp = null;
if (fs.existsSync(targetApp)) {
  srcApp = targetApp;
} else {
  for (const name of fs.readdirSync(distDir)) {
    if (name.endsWith('.app')) {
      srcApp = path.join(distDir, name);
      break;
    }
  }
}
if (!srcApp) { console.log('[rebrand] no .app bundle found'); process.exit(0); }

function patchPlist(plistPath, mutator) {
  const obj = plist.parse(fs.readFileSync(plistPath, 'utf8'));
  mutator(obj);
  fs.writeFileSync(plistPath, plist.build(obj));
}

// ── 1) Patch main bundle Info.plist ──────────────────────────────
patchPlist(path.join(srcApp, 'Contents', 'Info.plist'), (obj) => {
  obj.CFBundleName        = SAFE_DISPLAY;
  obj.CFBundleDisplayName = SAFE_DISPLAY;
  obj.CFBundleExecutable  = SAFE_DISPLAY;
});

// ── 2) Rename main binary → SAFE_DISPLAY ─────────────────────────
const macosDir = path.join(srcApp, 'Contents', 'MacOS');
for (const f of fs.readdirSync(macosDir)) {
  const oldBin = path.join(macosDir, f);
  const newBin = path.join(macosDir, SAFE_DISPLAY);
  if (f !== SAFE_DISPLAY && fs.statSync(oldBin).isFile() && !fs.existsSync(newBin)) {
    fs.renameSync(oldBin, newBin);
  }
}

// ── 3) Strip stale signature on main bundle ──────────────────────
const mainSig = path.join(srcApp, 'Contents', '_CodeSignature');
if (fs.existsSync(mainSig)) fs.rmSync(mainSig, { recursive: true, force: true });

// ── 4) Rename bundle directory → <SAFE_DISPLAY>.app ──────────────
if (srcApp !== targetApp && !fs.existsSync(targetApp)) {
  fs.renameSync(srcApp, targetApp);
}

// ── 5) Update path.txt so electron's launcher finds the binary ───
fs.writeFileSync(path.join(electronPkg, 'path.txt'), `${SAFE_DISPLAY}.app/Contents/MacOS/${SAFE_DISPLAY}`);

// ── 6) Replace electron.icns with project icon ───────────────────
const srcIcns = path.join(__dirname, '..', 'loop.icns');
const srcPng  = path.join(__dirname, '..', 'loop-dock-icon.png');
const targetIcns = path.join(targetApp, 'Contents', 'Resources', 'electron.icns');
if (fs.existsSync(srcIcns)) {
  fs.copyFileSync(srcIcns, targetIcns);
} else if (fs.existsSync(srcPng)) {
  const iconset = path.join('/tmp', `iconset-${Date.now()}.iconset`);
  try {
    fs.mkdirSync(iconset, { recursive: true });
    const sizes = [
      [16,  'icon_16x16.png'],     [32,   'icon_16x16@2x.png'],
      [32,  'icon_32x32.png'],     [64,   'icon_32x32@2x.png'],
      [128, 'icon_128x128.png'],   [256,  'icon_128x128@2x.png'],
      [256, 'icon_256x256.png'],   [512,  'icon_256x256@2x.png'],
      [512, 'icon_512x512.png'],   [1024, 'icon_512x512@2x.png'],
    ];
    for (const [sz, name] of sizes) {
      execSync(`sips -z ${sz} ${sz} "${srcPng}" --out "${path.join(iconset, name)}"`, { stdio: 'pipe' });
    }
    execSync(`iconutil -c icns "${iconset}" -o "${targetIcns}"`, { stdio: 'pipe' });
    fs.rmSync(iconset, { recursive: true, force: true });
  } catch (e) {
    console.log('[rebrand] warning: icon swap failed:', e.message.split('\n')[0]);
  }
}

// ── 7) Rename + patch every helper bundle ────────────────────────
const HELPER_PREFIXES = ['Electron Helper', 'Silk Helper', 'Loop Helper'];
const frameworksDir = path.join(targetApp, 'Contents', 'Frameworks');
if (fs.existsSync(frameworksDir)) {
  for (const name of fs.readdirSync(frameworksDir)) {
    let match = null;
    for (const p of HELPER_PREFIXES) if (name.startsWith(p)) { match = p; break; }
    if (!match) continue;

    const oldPath = path.join(frameworksDir, name);
    const newHelperPrefix = `${SAFE_DISPLAY} Helper`;
    const newName = name.replace(new RegExp('^' + match), newHelperPrefix);
    const newPath = path.join(frameworksDir, newName);
    if (oldPath === newPath || fs.existsSync(newPath)) continue;

    const suffix = name.slice(match.length).replace(/\.app$/, ''); // "" / " (GPU)" / etc.
    const oldInnerBin = path.join(oldPath, 'Contents', 'MacOS', match + suffix);
    const newInnerBinName = newHelperPrefix + suffix;
    const newInnerBin = path.join(oldPath, 'Contents', 'MacOS', newInnerBinName);
    if (fs.existsSync(oldInnerBin) && !fs.existsSync(newInnerBin)) {
      fs.renameSync(oldInnerBin, newInnerBin);
    }

    const helperPlist = path.join(oldPath, 'Contents', 'Info.plist');
    if (fs.existsSync(helperPlist)) {
      const dispName = newName.replace(/\.app$/, '');
      patchPlist(helperPlist, (obj) => {
        obj.CFBundleName        = dispName;
        obj.CFBundleDisplayName = dispName;
        obj.CFBundleExecutable  = newInnerBinName;
      });
    }

    const helperSig = path.join(oldPath, 'Contents', '_CodeSignature');
    if (fs.existsSync(helperSig)) fs.rmSync(helperSig, { recursive: true, force: true });

    fs.renameSync(oldPath, newPath);
  }
}

// ── 8) Ad-hoc re-sign the whole bundle ───────────────────────────
try {
  execSync(`codesign --force --deep --sign - "${targetApp}"`, { stdio: 'pipe' });
} catch (e) {
  console.log('[rebrand] warning: ad-hoc codesign failed:', e.message.split('\n')[0]);
}

try { fs.writeFileSync(SENTINEL, String(Date.now())); } catch (_) {}

console.log(`[rebrand] ✓ Electron bundle rebranded to ${SAFE_DISPLAY}`);
