"use strict";

const fs = require("node:fs");
const path = require("node:path");

function getSecretsPath(dataDir) {
  return path.join(path.resolve(dataDir), "local-secrets.json");
}

function readLocalSecrets(dataDir) {
  const p = getSecretsPath(dataDir);
  if (!fs.existsSync(p)) return {};
  try {
    return JSON.parse(fs.readFileSync(p, "utf8")) || {};
  } catch {
    return {};
  }
}

function saveLocalDeepSeekKey(dataDir, apiKey) {
  const p = getSecretsPath(dataDir);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const cur = readLocalSecrets(dataDir);
  const trimmed = String(apiKey || "").trim();
  if (trimmed) cur.deepseekApiKey = trimmed;
  else delete cur.deepseekApiKey;
  fs.writeFileSync(p, JSON.stringify(cur, null, 2) + "\n", "utf8");
  return getSecretStatus(dataDir);
}

function resolveDeepSeekKey(dataDir) {
  const fromEnv = String(process.env.DEEPSEEK_API_KEY || "").trim();
  if (fromEnv) return { key: fromEnv, source: "env" };
  const fromLocal = String(readLocalSecrets(dataDir).deepseekApiKey || "").trim();
  if (fromLocal) return { key: fromLocal, source: "local_file" };
  return { key: "", source: "none" };
}

function maskKey(k) {
  if (!k) return "";
  if (k.length <= 10) return "****";
  return `${k.slice(0, 5)}...${k.slice(-4)}`;
}

function getSecretStatus(dataDir) {
  const { key, source } = resolveDeepSeekKey(dataDir);
  return {
    hasKey: Boolean(key),
    source,
    masked: maskKey(key)
  };
}

module.exports = {
  getSecretsPath,
  saveLocalDeepSeekKey,
  resolveDeepSeekKey,
  getSecretStatus
};
