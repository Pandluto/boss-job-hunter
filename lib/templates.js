"use strict";

const fs = require("node:fs");
const path = require("node:path");

const TEMPLATES_DIR = path.resolve(__dirname, "..", "templates", "profiles");

function listProfileTemplates() {
  if (!fs.existsSync(TEMPLATES_DIR)) return [];
  const files = fs.readdirSync(TEMPLATES_DIR).filter((f) => f.endsWith(".json")).sort();
  const out = [];
  for (const file of files) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(TEMPLATES_DIR, file), "utf8"));
      out.push({
        id: String(raw.id || file.replace(/\.json$/, "")),
        name: String(raw.name || file),
        description: String(raw.description || ""),
        profile: raw.profile || {}
      });
    } catch {
      // ignore malformed template
    }
  }
  return out;
}

function getProfileTemplate(templateId) {
  const id = String(templateId || "").trim();
  if (!id) return null;
  const list = listProfileTemplates();
  return list.find((t) => t.id === id) || null;
}

module.exports = {
  TEMPLATES_DIR,
  listProfileTemplates,
  getProfileTemplate
};
