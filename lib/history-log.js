"use strict";

const fs = require("node:fs");
const path = require("node:path");

function getHistoryPath(dataDir) {
  return path.join(path.resolve(dataDir), "history.jsonl");
}

function appendHistory(dataDir, entry = {}) {
  const filePath = getHistoryPath(dataDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const record = {
    ts: new Date().toISOString(),
    date: new Date().toLocaleDateString("sv-SE"), // YYYY-MM-DD local
    ...entry
  };
  fs.appendFileSync(filePath, JSON.stringify(record) + "\n", "utf8");
  return record;
}

function readHistory(dataDir, limit = 120) {
  const filePath = getHistoryPath(dataDir);
  if (!fs.existsSync(filePath)) return [];
  const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/).filter(Boolean);
  const out = [];
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i -= 1) {
    try {
      out.push(JSON.parse(lines[i]));
    } catch {
      // ignore corrupted trailing line
    }
  }
  return out;
}

function summarizeHistory(dataDir, dateStr = new Date().toLocaleDateString("sv-SE")) {
  const all = readHistory(dataDir, 5000);
  const makeBucket = () => ({
    searches: 0,
    cardsScraped: 0,
    cardsInserted: 0,
    cardsPreFiltered: 0,
    cardsDuplicated: 0,
    judgedJobs: 0,
    inspectedJds: 0,
    appliedJobs: 0,
    aiCalls: 0,
    aiCostRmb: 0,
    gatesHit: 0
  });
  const today = makeBucket();
  const total = makeBucket();

  const add = (b, r) => {
    if (r.type === "search") {
      b.searches += 1;
      b.cardsScraped += Number(r.totalCards || 0);
      b.cardsInserted += Number(r.inserted || 0);
      b.cardsPreFiltered += Number(r.preFiltered || 0);
      b.cardsDuplicated += Number(r.duplicates || 0);
    } else if (r.type === "judge") {
      b.aiCalls += 1;
      b.judgedJobs += Number(r.count || 0);
      b.aiCostRmb += Number(r.costRmb || 0);
    } else if (r.type === "inspect") {
      b.inspectedJds += Number(r.inspected || 0);
    } else if (r.type === "apply") {
      b.appliedJobs += Number(r.applied || 0);
    } else if (r.type === "gate") {
      b.gatesHit += 1;
    }
  };

  for (const r of all) {
    add(total, r);
    if (r.date === dateStr) add(today, r);
  }
  today.aiCostRmb = Math.round(today.aiCostRmb * 1e6) / 1e6;
  total.aiCostRmb = Math.round(total.aiCostRmb * 1e6) / 1e6;
  return { filePath: getHistoryPath(dataDir), date: dateStr, today, total, recent: all.slice(0, 60) };
}

module.exports = {
  getHistoryPath,
  appendHistory,
  readHistory,
  summarizeHistory
};
