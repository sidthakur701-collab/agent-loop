# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

# Tablon Silk

LinkedIn automation browser for posting daily member spotlight cards. Electron desktop app + Patchright CDP for automation.

---

## Start / Stop

```bash
npm start                   # launch Electron browser (opens Silk hub)
pkill -9 -f "electron"      # kill fully if stuck
killall -9 "Electron"       # backup if dock ghost remains
```

Silk must be running and LinkedIn loaded before running any automation scripts.

---

## Daily Posting Loop

```bash
# 1. Drop files in today's folder:
#    /Users/farooqc/Projects/linkedin-posts/YYYY-MM-DD/
#    Each person: Name.txt + Name.jpg
#
# 2. Start Silk + open LinkedIn (npm start)
#
# 3. Run the loop:
node post-loop.js

# Monitor:
cat /tmp/post-loop.log | tail -20
```

`post-loop.js` reads today's folder, skips already-posted people (via `posted-log.json`), posts each person with image + tag + caption, then moves to the next.

### txt file format
```
NAME: Full Name
TYPE: entrepreneur
LINKEDIN URL: https://www.linkedin.com/in/slug/
IMAGE FILE: Name.jpg

CAPTION:
We warmly welcome @Full Name on joining Tablon community 🎉
...
```

---

## Stack

- **Electron** — desktop browser with persistent LinkedIn session (`persist:linkedin` partition)
- **Patchright** — undetected Playwright, connects via CDP on port 9229
- **src/human.js** — human simulation: bezier mouse, random delays, char-by-char typing
- **HTTP server** — port 3847, CLI sends POST /command to Electron
- **cli.js** — Commander.js CLI (`sc` or `node cli.js`)

---

## Key Files

| File | Purpose |
|---|---|
| `post-loop.js` | Daily posting loop — reads today's folder, posts all unposted people |
| `posted-log.json` | Tracks posted LinkedIn URLs (prevents duplicates) |
| `src/human.js` | Anti-detection: bezier mouse, random delays, idle drift |
| `main.js` | Electron main — window, CDP server, auto-login |
| `preload.js` | Removes `navigator.webdriver` at earliest moment |
| `cli.js` | CLI entry point |
| `src/platforms/linkedin/actions.js` | LinkedIn action executor |

---

## Post Loop Architecture (`post-loop.js`)

Full flow per person:
1. **Profile fetch** — Voyager API (`/voyager/api/identity/dash/profiles?q=memberIdentity&memberIdentity=SLUG`) gets real name + headline. Falls back to txt NAME field.
2. **Reset to admin page** — `escapeOut()` discards open drafts, navigate via `window.location.replace()` to `https://www.linkedin.com/company/31243157/admin/page-posts/published/`
3. **Open composer** — Click Create → Start a post
4. **Upload image** — `setInputFiles` on `#media-editor-file-selector__file-input` + dispatch `change` event. No file dialog opened.
5. **Tag person** — See tagging section below
6. **Click Next** — moves from image editor to caption editor
7. **Type caption** — char-by-char via `page.keyboard.type()`
8. **Post** — click Post button
9. **Scroll feed** — 2–10 random scrolls (human behaviour)

---

## Image Tagging

**Priority order** (stops at first confident match):
1. **Slug in innerHTML** — check `htmls[i].includes(slug)` where slug = `/in/SLUG/` from URL
2. **Headline match** — Voyager API returns headline; match significant words (len>3) against result textContent. Tag if ≥2 words match.
3. **Unique 1st-degree connection** — only if exactly one result has name + "1st"
4. **Single result** — tag it directly

**NEVER use first-name-match fallback** — causes wrong tags for common names (e.g. multiple "Gurpreet Singh").

**Tag panel state rules:**
- `tagPersonInImage()` returns `true` = Add clicked → LinkedIn auto-closes panel → do NOT click Back
- `tagPersonInImage()` returns `false` = panel still open → call `exitTagPanel()` (1 Back click after clearing search)
- Wait **15 seconds** after typing name before reading results (LinkedIn is slow to load)
- The `Add` button stays disabled if tagging is restricted — proceed without tag, don't hang

---

## Navigation Rules

- Use `window.location.replace()`, NOT `page.goto()` — CDP navigation gets `ERR_ABORTED` from LinkedIn's SPA router
- After each post, LinkedIn redirects to `?share=true` which blocks Create button — navigate via **feed first** then admin:
  ```js
  await page.evaluate(() => window.location.replace('https://www.linkedin.com/feed/'));
  // wait 3-4s
  await page.evaluate((url) => window.location.replace(url), adminUrl);
  ```
- `escapeOut()` presses Escape then explicitly clicks **Discard** button if draft dialog appears (second Escape re-opens it without discarding)
- Create button timeout: **30s** (page renders slowly after navigation)
- Start a post selector: `a, button, li, [role="menuitem"]` — not just `<a>`

---

## LinkedIn Credentials

- **Company:** Tablon Community, ID `31243157`
- **Admin URL:** `https://www.linkedin.com/company/31243157/admin/page-posts/published/`
- **Email:** `ceo@mytablon.com`
- **Password keychain:** service=`LINKEDIN_USERS_PASS`, account=`linkedin - claude - ceo@mytablon.com`
- **Session:** persisted via `persist:linkedin` Electron partition

---

## Anti-Detection

- `navigator.webdriver` removed in `preload.js` at earliest moment
- `AutomationControlled` flag disabled in Electron
- All clicks via Patchright's Playwright API (isTrusted events)
- Random delays between every action via `human.delay(min, max)`
- Bezier mouse movement via `human.js`
- Char-by-char typing with random thinking pauses
- Post-posting scroll (2–10 random scrolls down + back to top)

---

## Company Info

- **Tablon Community** (also called Tablon B2B historically)
- Company ID: `31243157`
- LinkedIn posts folder: `/Users/farooqc/Projects/linkedin-posts/YYYY-MM-DD/`
