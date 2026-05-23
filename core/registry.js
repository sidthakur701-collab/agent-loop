'use strict';
// registry.js — discovers in-repo loops and skills.

const fs   = require('fs');
const path = require('path');

const LOOPS_DIR  = path.join(__dirname, '..', 'loops');
const SKILLS_DIR = path.join(__dirname, '..', 'skills');

function readDir(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .map(name => {
      const itemDir = path.join(dir, name);
      const pkgFile = path.join(itemDir, 'package.json');
      if (!fs.statSync(itemDir).isDirectory()) return null;
      if (!fs.existsSync(pkgFile))             return null;
      try {
        const p = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
        const reqFile = path.join(itemDir, 'requirements.json');
        const requirements = fs.existsSync(reqFile)
          ? JSON.parse(fs.readFileSync(reqFile, 'utf8')) : null;
        let configured = true;
        if (requirements) {
          const cfgFile = path.join(itemDir, `${p.name || name}.config.json`);
          if (!fs.existsSync(cfgFile)) {
            configured = false;
          } else {
            try {
              const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
              configured = (requirements.inputs || [])
                .filter(i => i.required)
                .every(i => cfg[i.key] != null && cfg[i.key] !== '');
            } catch (_) { configured = false; }
          }
        }
        return {
          name:        p.name        || name,
          description: p.description || '',
          version:     p.version     || '0.0.0',
          main:        path.join(itemDir, p.main || 'index.js'),
          dir:         itemDir,
          requirements,
          configured,
        };
      } catch (_) { return null; }
    })
    .filter(Boolean);
}

function getLoops()  { return readDir(LOOPS_DIR); }
function getSkills() { return readDir(SKILLS_DIR); }
function findLoop(name)  { return getLoops().find(l => l.name === name); }
function findSkill(name) { return getSkills().find(s => s.name === name); }

module.exports = { getLoops, getSkills, findLoop, findSkill };
