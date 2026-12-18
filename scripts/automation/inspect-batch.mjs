/**
 * 批量展开搜索页右侧完整 JD（ego-browser 运行时）
 * 每张卡片展开前检测人机验证/掉登录，按随机间隔礼貌读取，并回写完整 JD 与 Boss 活跃度到 SQLite。
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import {
  openFlowTask,
  detectHitlGate,
  sanitizeSalaryDisplay,
  sleep,
  randMs
} from "./boss-guard.mjs";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const FLOW_DIR = path.join(ROOT, "data", "flow");
const DB_PATH = path.join(ROOT, "data", "boss_hunter.sqlite");
const { BossHunterDB, extractExternalJobId } = require(path.join(ROOT, "lib", "db.js"));

async function readJson(file, fallback = null) {
  try { return JSON.parse(await fs.readFile(file, "utf8")); } catch { return fallback; }
}
async function writeJson(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(data, null, 2), "utf8");
}

const req = await readJson(path.join(FLOW_DIR, "review-request.json"));
const pageSnap = await readJson(path.join(FLOW_DIR, "page.json"), {});
if (!Array.isArray(req?.wanted) || !req.wanted.length) {
  throw new Error("缺少 data/flow/review-request.json，请先运行 review-batch.mjs prepare");
}

const task = await openFlowTask();
const page = task.page("p1");
const db = new BossHunterDB(DB_PATH);
const cfg = db.getConfig();
const minMs = Number(cfg.inspectDelayMinMs) || 1800;
const maxMs = Number(cfg.inspectDelayMaxMs) || 3600;
const salaryFallback = pageSnap?.filterReceipt?.salaryFilter || "";

const results = [];
let stoppedGate = null;

try {
  const domCount = await page.evaluate(() => document.querySelectorAll("li.job-card-box, .job-card-box").length);
  if (domCount < 1) throw new Error(`当前页面只有 ${domCount} 张卡片，请先运行 search.mjs 加载对应搜索页`);

  for (let k = 0; k < req.wanted.length; k += 1) {
    const item = req.wanted[k];
    const gate = await detectHitlGate(page);
    if (gate) {
      stoppedGate = gate;
      await task.handOff?.().catch(() => {});
      if (gate.kind === "captcha") db.recordResult({ job_key: "", status: "captcha_blocked", reason: `inspect:${gate.detail}` });
      break;
    }

    const idx = Number(item.idx);
    const card = await page.evaluate((i) => {
      const c = document.querySelectorAll("li.job-card-box, .job-card-box")[i];
      if (!c) return null;
      const href = c.querySelector("a.job-name, a[href*='job_detail']")?.getAttribute("href") || "";
      return {
        title: (c.querySelector(".job-name")?.textContent || "").trim(),
        company: (c.querySelector(".boss-name, .company-name")?.textContent || "").trim(),
        href
      };
    }, idx);
    if (!card) {
      results.push({ ...item, error: "card-not-found" });
      continue;
    }

    await page.evaluate((i) => {
      document.querySelectorAll("li.job-card-box, .job-card-box")[i]?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, idx);
    await sleep(randMs(400, 750));

    try {
      await page.click(`loc=css:li.job-card-box >> nth=${idx}`);
    } catch {
      await page.evaluate((i) => { document.querySelectorAll("li.job-card-box, .job-card-box")[i]?.click(); }, idx);
    }

    let matched = true;
    await page.waitForFunction((t) => {
      const n = document.querySelector(".job-detail-container .job-detail-info .job-name, .job-detail-box .job-name");
      return n && n.textContent.trim() === t;
    }, card.title, { timeout: 8000 }).catch(() => { matched = false; });
    await sleep(randMs(700, 1200));

    const detail = await page.evaluate(() => {
      const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
      const box = document.querySelector(".job-detail-container .job-detail-box, .job-detail-box");
      const raw = clean(box?.querySelector(".job-salary")?.textContent || "");
      const chat = document.querySelector(".job-detail-container .op-btn-chat, .job-detail-box .op-btn-chat");
      const full = clean(box?.innerText);
      const cut = full.indexOf("去App");
      const text = cut > 0 ? full.slice(0, cut).trim() : full;
      const activity = full.match(/(当前在线|刚刚活跃|刚刚在线|今日活跃|今天活跃|昨日活跃|昨天活跃|\d+(?:分钟|小时|日|天)内活跃|\d+(?:分钟|小时)前活跃|本周活跃|本月活跃|3日内活跃|\d+周内活跃|\d+月内活跃|\d+个月前活跃|近半年活跃|半年前活跃|在线)/);
      const detailLink = box?.querySelector("a[href*='job_detail']")?.getAttribute("href") || "";
      return {
        title: clean(box?.querySelector(".job-detail-info .job-name, .job-name")?.textContent),
        salaryRaw: raw,
        chatText: clean(chat?.textContent),
        text,
        bossActive: activity ? activity[1] : "",
        detailLink
      };
    });

    const isDaily = /元\s*\/\s*天|\/\s*天/.test(detail.salaryRaw);
    const salaryDisplay = sanitizeSalaryDisplay(detail.salaryRaw, isDaily ? "" : salaryFallback);
    const extId = extractExternalJobId(card.href || detail.detailLink || item.job_url);

    if (matched && detail.text) {
      db.db.prepare(`
        UPDATE jobs
        SET jd_text = CASE WHEN length(?) > length(jd_text) THEN ? ELSE jd_text END,
            boss_active = CASE WHEN ? != '' THEN ? ELSE boss_active END,
            external_job_id = CASE WHEN external_job_id = '' AND ? != '' THEN ? ELSE external_job_id END,
            updated_at = ?
        WHERE job_key = ?
      `).run(detail.text, detail.text, detail.bossActive, detail.bossActive, extId, extId, new Date().toISOString(), item.job_key);
    }

    results.push({
      ...item,
      matched,
      external_job_id: extId,
      ...detail,
      salary: salaryDisplay
    });
    console.log(`inspected ${results.length}/${req.wanted.length}: idx=${idx} ${item.company} | ${item.title} | ${salaryDisplay || "-"} | ${detail.bossActive || "-"} | ${detail.chatText}`);

    if (k < req.wanted.length - 1) {
      await sleep(randMs(minMs, maxMs));
    }
  }
} finally {
  db.close();
}

await writeJson(path.join(FLOW_DIR, "details.json"), results);
console.log(JSON.stringify({
  ok: !stoppedGate,
  inspected: results.length,
  stoppedGate,
  detailsPath: path.join(FLOW_DIR, "details.json")
}, null, 2));
