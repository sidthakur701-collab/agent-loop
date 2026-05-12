#!/usr/bin/env node
require("dotenv").config();
const { Command } = require("commander");
const http = require("http");
const path = require("path");
const { execFile } = require("child_process");

const PORT = 3847;
const program = new Command();

program
  .name("sc")
  .description("social-cli — AI-powered social media automation")
  .version("0.1.0");

// ── sc start ──────────────────────────────────────────────────────
program
  .command("start")
  .description("Launch the browser (do this first)")
  .action(() => {
    console.log("Starting social-cli browser...");
    const electron = require("electron");
    const child = execFile(electron, [__dirname], { detached: true, stdio: "ignore" });
    child.unref();
    console.log("Browser launched. Log in to LinkedIn, then use 'sc post' commands.");
  });

// ── sc status ─────────────────────────────────────────────────────
program
  .command("status")
  .description("Check if browser is running")
  .option("-p, --platform <platform>", "Platform to check", "linkedin")
  .action(async (opts) => {
    const res = await send({ platform: opts.platform, action: "status" });
    if (res.ok) {
      console.log(`✅ ${opts.platform} is connected — ${res.result.url}`);
    } else {
      console.log(`❌ Browser not running. Run 'sc start' first.`);
    }
  });

// ── sc post ───────────────────────────────────────────────────────
program
  .command("post")
  .description("Post an image with AI-generated or custom caption")
  .option("-p, --platform <platform>", "Platform", "linkedin")
  .option("-i, --image <path>", "Path to image file")
  .option("-f, --folder <path>", "Folder to pick best image from")
  .option("-c, --caption <text>", "Caption text (use 'auto' for AI-generated)")
  .option("-t, --topic <text>", "Topic for AI caption generation")
  .option("--tag <query>", "Find and tag people matching this description")
  .action(async (opts) => {
    try {
      const ai = require("./src/ai");

      // Resolve image path
      let imagePath = opts.image ? path.resolve(opts.image) : null;
      const topic = opts.topic || opts.caption || "social media post";

      if (opts.folder && !imagePath) {
        console.log(`🔍 Picking best image from ${opts.folder}...`);
        imagePath = await ai.pickBestImage(path.resolve(opts.folder), topic);
        console.log(`📸 Selected: ${path.basename(imagePath)}`);
      }

      // Resolve caption
      let caption = opts.caption;
      if (!caption || caption === "auto") {
        console.log(`✍️  Generating caption for: "${topic}"...`);
        caption = await ai.generateCaption(topic);
        console.log(`\nCaption:\n${caption}\n`);
      }

      // Find people to tag
      let tags = [];
      if (opts.tag) {
        console.log(`🔎 Finding people to tag: "${opts.tag}"...`);
        const ai2 = require("./src/ai");
        const queries = await ai2.findTagCandidates(`${topic}. Tag context: ${opts.tag}`);

        for (const q of queries.slice(0, 2)) {
          const res = await send({
            platform: opts.platform,
            action: "search_people",
            payload: { query: q },
          });
          if (res.ok && res.result.results) {
            tags.push(...res.result.results.slice(0, 3));
          }
        }

        if (tags.length > 0) {
          console.log("People found to tag:");
          tags.forEach((t, i) => console.log(`  ${i + 1}. ${t.name} — ${t.title}`));
        }
      }

      // Post
      console.log(`📤 Posting to ${opts.platform}...`);
      const res = await send({
        platform: opts.platform,
        action: "post",
        payload: { imagePath, caption, tags },
      });

      if (res.ok) {
        console.log(`✅ Posted successfully!`);
      } else {
        console.error(`❌ Failed: ${res.error}`);
      }
    } catch (err) {
      console.error(`❌ Error: ${err.message}`);
      if (err.message.includes("ECONNREFUSED")) {
        console.error("Browser not running. Run 'sc start' first.");
      }
    }
  });

// ── sc search ─────────────────────────────────────────────────────
program
  .command("search <query>")
  .description("Search for people on a platform")
  .option("-p, --platform <platform>", "Platform", "linkedin")
  .action(async (query, opts) => {
    const res = await send({
      platform: opts.platform,
      action: "search_people",
      payload: { query },
    });

    if (res.ok && res.result.results) {
      console.log(`\nResults for "${query}":`);
      res.result.results.forEach((r, i) => {
        console.log(`  ${i + 1}. ${r.name} — ${r.title}`);
        if (r.profileUrl) console.log(`     ${r.profileUrl}`);
      });
    } else {
      console.error(`❌ ${res.error || "No results"}`);
    }
  });

// ── sc read-page ──────────────────────────────────────────────────
program
  .command('read-page')
  .description('Dump all visible interactive elements — helps Claude learn a new platform')
  .option('-p, --platform <platform>', 'Platform or custom ID (e.g. custom_1234567890)', 'linkedin')
  .option('--html', 'Also include full page HTML source')
  .action(async (opts) => {
    const res = await send({
      platform: opts.platform,
      action: 'read_page',
      payload: { includeHtml: !!opts.html },
    });
    if (res.ok) {
      console.log(`\nPage: ${res.result.url}`);
      console.log(`Title: ${res.result.title}`);
      console.log(`\nInteractive elements (${res.result.elements.length}):`);
      res.result.elements.forEach(el => {
        const label = el.ariaLabel || el.text || el.placeholder || '';
        console.log(`  [${el.tag}] ${label.slice(0, 60)}  (${el.x},${el.y})`);
      });
      if (res.result.html) {
        console.log('\n── HTML ──\n');
        console.log(res.result.html.slice(0, 4000) + (res.result.html.length > 4000 ? '\n... (truncated)' : ''));
      }
    } else {
      console.error(`❌ ${res.error || 'Failed'}`);
    }
  });

// ── HTTP sender ───────────────────────────────────────────────────
function send(cmd) {
  return new Promise((resolve) => {
    const body = JSON.stringify(cmd);
    const req = http.request(
      { hostname: "127.0.0.1", port: PORT, path: "/command", method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } },
      (res) => {
        let data = "";
        res.on("data", (d) => (data += d));
        res.on("end", () => {
          try { resolve(JSON.parse(data)); }
          catch { resolve({ ok: false, error: "Invalid response" }); }
        });
      }
    );
    req.on("error", (err) => resolve({ ok: false, error: err.message }));
    req.write(body);
    req.end();
  });
}

program.parse(process.argv);
