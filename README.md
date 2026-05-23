# Agent Loop

Tablon's AI-powered social media browser. An Electron app that runs loops to automate browser-based tasks (LinkedIn posting) and API-based tasks (Eventbrite event date updates) across multiple organizations.

## Requirements

- macOS, Windows, or Linux
- Node.js 18+
- npm
- Credential storage: macOS Keychain, Windows Credential Manager, or libsecret (Linux). The app uses [`@napi-rs/keyring`](https://www.npmjs.com/package/@napi-rs/keyring) — no native build step required.

## Install

```bash
git clone <repo-url> agent-loop
cd agent-loop
npm install
npm start
```

Agent Loop opens with a Hub listing your installed loops on the left and embedded site browsers on the right.

## Configuring loops

Each loop in `loops/*/` ships with `<name>.config.example.json`. Copy it to `<name>.config.json` and fill in your own values, **or** open the Hub and configure via the UI (it writes the same file). Real configs are gitignored so each teammate keeps their own.

### linkedin-poster

Posts daily photo+caption+tag content to a LinkedIn company page.

1. Copy `loops/linkedin-poster/linkedin-poster.config.example.json` → `linkedin-poster.config.json`.
2. Replace `companyId` and `companyPageUrl` with your LinkedIn admin URL.
3. Point `sourceFolder` at a folder containing `NAME.txt` + `NAME.jpg` pairs (one per post).
4. Log into LinkedIn inside the embedded browser, then hit Run.

### eventbrite-date-updater (multi-org, API-driven)

Bulk-updates event dates across one or more Eventbrite organizations via the REST API. No browser session needed.

**One-time setup per org:**

Pick the section for your OS.

#### macOS

1. Open **Keychain Access** → File → New Password Item.
2. **Keychain Item Name** and **Where** (both = the keychain "service"): `<UPPERCASE_LABEL>_EVENTBRITE_ACCOUNT_<orgId>` — e.g. `MARKETING_EVENTBRITE_ACCOUNT_1234567890`.
3. **Account Name**: anything.
4. **Password**: your Eventbrite private token from https://www.eventbrite.com/platform/api-keys.
5. Repeat for every org. Agent Loop auto-discovers any entry matching `*_EVENTBRITE_ACCOUNT_<digits>`.

**Optional**: copy `eventbrite-settings.example.json` to `~/Library/Application Support/Agent Loop/eventbrite.json` to curate org labels. Auto-discovery works without it.

#### Windows

1. Open **Control Panel → Credential Manager → Windows Credentials → Add a generic credential**.
2. **Internet or network address**: `<UPPERCASE_LABEL>_EVENTBRITE_ACCOUNT_<orgId>`
3. **User name**: `agent-loop` (this is the convention the app reads — keep it exactly).
4. **Password**: your Eventbrite private token.
5. Repeat per org.
6. Auto-discovery isn't supported on Windows, so list each org explicitly in the settings file:
   - Copy `eventbrite-settings.example.json` to `%APPDATA%\Agent Loop\eventbrite.json`
   - For each org add `{ "label": "...", "keychainService": "<the name above>", "orgId": "<id>" }`. The optional `keychainAccount` field overrides the default `agent-loop` username.

#### Linux

Same as Windows, but the secret store is libsecret (Seahorse / GNOME Keyring / KWallet). Use `secret-tool store --label="..." service "<NAME>" account "agent-loop"` from the command line, or your distro's keyring GUI. Settings file lives at `~/.config/Agent Loop/eventbrite.json`.

**Run it:**

1. Open Agent Loop → Hub → expand the `eventbrite-date-updater` card.
2. First Run triggers a macOS Keychain prompt — click **Always Allow**.
3. Pick an organization from the dropdown → events auto-load.
4. Filter by title, tick events, set a new date (calendar picker), optionally set a time (empty = preserve each event's existing time-of-day).
5. Save is automatic. Hit **Run**.

## Architecture

- `main.js` — Electron main process. Spawns the BrowserView shell, runs an HTTP server on `127.0.0.1:3847` for loop commands, manages the loop worker subprocess.
- `core/` — shared logic: `bridge.js` (Patchright CDP connection), `human.js` (human-like input via `src/human.js`), `loop-worker.js` (subprocess host), `path-executor.js` (walks site-memory paths), `eventbrite-api.js` (REST + Keychain).
- `loops/<name>/` — one folder per loop, each with `index.js` (`run({bridge, human, shouldStop, params})`), `package.json`, `requirements.json` (UI schema), and optional `<name>.config.json` (user values, gitignored).
- `skills/<name>/` — composable actions a loop chains together. Each exports `run(page, context, h)`.
- `site-memories/<domain>.memory.json` — recorded click paths from each site's homepage to its workspace, plus selector fallbacks.
- `renderer/hub.html` — the loop list + per-loop config UI.
- `renderer/wizard.html` — guided new-loop builder.

## Secrets policy

Nothing sensitive is committed:

- Eventbrite tokens — live in macOS Keychain, never in the repo.
- Personal config (LinkedIn company ID, Eventbrite org IDs, source folders, selected event IDs) — `loops/*/*.config.json` is gitignored.
- Browser sessions, cookies — `session-data/` gitignored.
- Activity logs — `logs/`, `posted-log.json` gitignored.

If you accidentally commit a token, **rotate it immediately** at the provider and force-push a removal.
