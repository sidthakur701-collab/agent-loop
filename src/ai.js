require("dotenv").config();
const OpenAI = require("openai");
const fs = require("fs");
const path = require("path");

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// Generate a LinkedIn post caption from a topic/context
async function generateCaption(topic, tone = "professional") {
  const res = await openai.chat.completions.create({
    model: "gpt-4o",
    messages: [
      {
        role: "system",
        content: `You write LinkedIn post captions. Tone: ${tone}.
Keep it under 150 words. No hashtag spam — max 3 relevant hashtags at the end.
Do not use emojis unless the topic calls for it. Sound human, not corporate.`,
      },
      { role: "user", content: `Write a LinkedIn post caption about: ${topic}` },
    ],
    max_tokens: 300,
  });
  return res.choices[0].message.content.trim();
}

// Pick the best image from a folder for a given topic
async function pickBestImage(folderPath, topic) {
  const exts = [".jpg", ".jpeg", ".png", ".gif", ".webp"];
  const files = fs.readdirSync(folderPath)
    .filter((f) => exts.includes(path.extname(f).toLowerCase()))
    .map((f) => path.join(folderPath, f));

  if (files.length === 0) throw new Error(`No images found in ${folderPath}`);
  if (files.length === 1) return files[0];

  // Ask GPT to pick based on filenames (simple heuristic — no vision needed for MVP)
  const names = files.map((f, i) => `${i}: ${path.basename(f)}`).join("\n");
  const res = await openai.chat.completions.create({
    model: "gpt-4o",
    messages: [
      {
        role: "system",
        content: "You pick the most relevant image filename for a social media post. Reply with just the number.",
      },
      {
        role: "user",
        content: `Topic: "${topic}"\n\nImages:\n${names}\n\nWhich index (0-based) best fits the topic?`,
      },
    ],
    max_tokens: 5,
  });

  const idx = parseInt(res.choices[0].message.content.trim(), 10);
  return files[isNaN(idx) || idx >= files.length ? 0 : idx];
}

// Find people to tag — returns search queries for LinkedIn people search
async function findTagCandidates(context) {
  const res = await openai.chat.completions.create({
    model: "gpt-4o",
    messages: [
      {
        role: "system",
        content: "You generate LinkedIn people search queries to find relevant people to tag in a post. Return a JSON array of up to 3 search query strings.",
      },
      { role: "user", content: `Post context: ${context}\n\nReturn JSON array of search queries.` },
    ],
    response_format: { type: "json_object" },
    max_tokens: 100,
  });

  try {
    const parsed = JSON.parse(res.choices[0].message.content);
    return parsed.queries || parsed.results || [];
  } catch {
    return [];
  }
}

module.exports = { generateCaption, pickBestImage, findTagCandidates };
