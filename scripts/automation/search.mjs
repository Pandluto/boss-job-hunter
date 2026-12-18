/**
 * 批量搜索/翻页抓取（ego-browser 运行时）
 * 输入：data/flow/search-request.json（可用 `node bin/boss-cli.mjs build-search ... --write` 一键生成）
 * 输出：data/flow/page.json、data/flow/search-result.json、data/flow/search-page-top.png
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import {
  openFlowTask,
  detectHitlGate,
  readSearchFilterReceipt,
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

const req = await readJson(path.join(FLOW_DIR, "search-request.json"));
if (!req?.url) throw new Error("缺少 data/flow/search-request.json（请先运行 `node bin/boss-cli.mjs build-search --city ... --query ... --write`）");
const targetCards = Math.max(15, Math.min(60, Number(req.targetCards) || 30));

const task = await openFlowTask();
const page = task.page("p1");
await page.goto(req.url, { waitUntil: "domcontentloaded" });
await sleep(randMs(2200, 3400));

let gate = await detectHitlGate(page);
if (gate) {
  await task.handOff?.().catch(() => {});
  const db = new BossHunterDB(req.dbPath || DB_PATH);
  try {
    if (gate.kind === "captcha") db.recordResult({ job_key: "", status: "captcha_blocked", reason: `search:${gate.detail}` });
    else if (gate.kind === "platform_limit") db.recordResult({ job_key: "", status: "limit_reached", reason: `search:${gate.detail}` });
  } finally { db.close(); }
  const out = { ok: false, stopped: true, stopReason: gate.kind === "login" ? "LOGIN_REQUIRED" : "CAPTCHA_CIRCUIT_BREAKER", gate };
  await writeJson(path.join(FLOW_DIR, "search-result.json"), out);
  console.log(JSON.stringify(out, null, 2));
} else {
  let loaded = true;
  await page.waitForFunction(
    () => document.querySelectorAll("li.job-card-box, li.job-card-wrapper, .job-card-box").length > 0,
    undefined,
    { timeout: 18000 }
  ).catch(() => { loaded = false; });
  await sleep(randMs(1400, 2200));

  const filterReceipt = await readSearchFilterReceipt(page);
  const shotTop = path.join(FLOW_DIR, "search-page-top.png");
  await page.screenshot({ path: shotTop }).catch(() => {});

  let prevCount = 0;
  let stable = 0;
  let seenCount = 0;
  for (let step = 0; step < 45; step += 1) {
    seenCount = await page.evaluate(() => {
      window.scrollBy(0, Math.round(window.innerHeight * 0.65));
      return document.querySelectorAll("li.job-card-box, .job-card-box").length;
    });
    await sleep(randMs(900, 1500));
    if (step % 4 === 3) {
      gate = await detectHitlGate(page);
      if (gate) break;
    }
    const nowCount = await page.evaluate(() => document.querySelectorAll("li.job-card-box, .job-card-box").length);
    if (nowCount >= targetCards) { seenCount = nowCount; break; }
    if (nowCount === prevCount) { stable += 1; if (stable >= 4) break; } else { stable = 0; }
    prevCount = nowCount;
  }

  if (gate) {
    await task.handOff?.().catch(() => {});
    const db = new BossHunterDB(req.dbPath || DB_PATH);
    try {
      if (gate.kind === "captcha") db.recordResult({ job_key: "", status: "captcha_blocked", reason: `search_scroll:${gate.detail}` });
    } finally { db.close(); }
    const out = { ok: false, stopped: true, stopReason: "CAPTCHA_CIRCUIT_BREAKER", gate };
    await writeJson(path.join(FLOW_DIR, "search-result.json"), out);
    console.log(JSON.stringify(out, null, 2));
  } else {
    await page.evaluate(() => window.scrollTo(0, 0));
    await sleep(400);

    const rawData = await page.evaluate((city, queryTag) => {
      const cards = [...document.querySelectorAll("li.job-card-box, li.job-card-wrapper, .job-card-box")];
      const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
      const DEG = /^(初中及以下|高中|中专\/中技|大专|本科|硕士|博士|学历不限)$/;
      return {
        url: location.href,
        title: document.title,
        cards: cards.map((c, i) => {
          const tags = [...c.querySelectorAll(".tag-list li")].map((n) => clean(n.textContent)).filter(Boolean);
          const edu = tags.find((t) => DEG.test(t)) || "";
          const rest = tags.filter((t) => t !== edu);
          let href = c.querySelector("a.job-name")?.getAttribute("href") || c.querySelector("a[href*='job_detail']")?.getAttribute("href") || "";
          if (href && href.startsWith("/")) href = "https://www.zhipin.com" + href;
          const textAll = clean(c.innerText);
          const salRaw = clean(c.querySelector(".job-salary")?.textContent);
          return {
            title: clean(c.querySelector(".job-name")?.textContent),
            company: clean(c.querySelector(".boss-name, .company-name")?.textContent),
            salary_raw: salRaw,
            experience_tag: rest.join(" / "),
            education_tag: edu,
            company_scale: "",
            location: clean(c.querySelector(".company-location")?.textContent),
            city,
            query_tag: queryTag,
            job_url: href,
            is_proxy: /猎头|代招|外包|驻场|人力派遣|劳务派遣/.test(textAll),
            page_index: i
          };
        })
      };
    }, String(req.city || filterReceipt.city || ""), String(req.queryTag || ""));

    const salaryFallback = filterReceipt.salaryFilter || "";
    const cards = rawData.cards.map((c) => {
      const isDaily = /元\s*\/\s*天|\/\s*天/.test(c.salary_raw);
      const isMonthly = /[kK]/.test(c.salary_raw);
      const salaryText = sanitizeSalaryDisplay(c.salary_raw, isDaily ? "" : salaryFallback);
      const inferredType = isDaily || /实习|intern/i.test(c.title) || /\d+天\/周|\d+个月/.test(c.experience_tag)
        ? "intern"
        : isMonthly || filterReceipt.jobTypeFilter === "全职"
          ? "formal"
          : "";
      return {
        ...c,
        external_job_id: extractExternalJobId(c.job_url),
        salary_text: salaryText,
        job_type: inferredType
      };
    });

    const pageDoc = {
      url: rawData.url,
      title: rawData.title,
      capturedAt: new Date().toISOString(),
      filterReceipt,
      screenshotTop: shotTop,
      cards
    };
    await writeJson(path.join(FLOW_DIR, "page.json"), pageDoc);

    if (req.ingest !== false) {
      const db = new BossHunterDB(req.dbPath || DB_PATH);
      try {
        const ingest = db.ingestPage(cards, { city: String(req.city || filterReceipt.city || ""), query_tag: String(req.queryTag || "") });
        const compact = {
          ok: true,
          url: rawData.url,
          title: rawData.title,
          loaded,
          filterReceipt,
          screenshotTop: shotTop,
          visibleCards: seenCount >= 15 ? seenCount : cards.length,
          total: cards.length,
          insertedCount: ingest.insertedCount,
          preFilteredCount: ingest.preFilteredCount,
          duplicateCount: ingest.duplicateCount,
          inserted: ingest.inserted,
          preFiltered: ingest.preFiltered
        };
        await writeJson(path.join(FLOW_DIR, "search-result.json"), compact);
        console.log(JSON.stringify(compact, null, 2));
      } finally {
        db.close();
      }
    } else {
      console.log(JSON.stringify({ ok: true, url: rawData.url, filterReceipt, total: cards.length, ingest: false }, null, 2));
    }
  }
}
