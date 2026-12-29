/**
 * 批量投递执行器（ego-browser 运行时，通用版）
 * - 使用 allowedJobKeys 隔离当前已审批次，按用户配置的投递模式与城市优先级出队
 * - 发前调用 reserveAttempt() 预占名额，未确认弹窗标为 uncertain 锁死防重发
 * - 点卡片前/中/后三段执行 detectHitlGate，命中验证码/掉登录/上限立即 handOff 并熔断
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
const { BossHunterDB, todayLocalDate, extractExternalJobId } = require(path.join(ROOT, "lib", "db.js"));

async function readJson(file, fallback = null) { try { return JSON.parse(await fs.readFile(file, "utf8")); } catch { return fallback; } }
async function writeJson(file, data) { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, JSON.stringify(data, null, 2), "utf8"); }
const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();

const decisionDoc = await readJson(path.join(FLOW_DIR, "decisions.json"));
if (!decisionDoc) throw new Error("缺少 data/flow/decisions.json，请先批量研判整批岗位并写入 approve/reject");
const rawDecisions = Array.isArray(decisionDoc) ? decisionDoc : decisionDoc.decisions;
if (!Array.isArray(rawDecisions)) throw new Error("decisions.json 需要 decisions 数组");
const options = { ...(decisionDoc.options || {}), ...((await readJson(path.join(FLOW_DIR, "apply-options.json"), {})) || {}) };
if (decisionDoc.maxApply !== undefined && options.maxApply === undefined) options.maxApply = decisionDoc.maxApply;
if (decisionDoc.waitBeforeFirst !== undefined && options.waitBeforeFirst === undefined) options.waitBeforeFirst = decisionDoc.waitBeforeFirst;

const sheet = await readJson(path.join(FLOW_DIR, "review-sheet.json"));
const reviewReq = await readJson(path.join(FLOW_DIR, "review-request.json"));
const expectedKeys = Array.isArray(sheet?.expectedKeys) ? sheet.expectedKeys : (reviewReq?.wanted || []).map((w) => w.job_key);
if (!expectedKeys.length) throw new Error("缺少 review-sheet.json / review-request.json，无法校验批量决策完整性");

const normalizeDecision = (v) => {
  const s = String(v || "").trim().toLowerCase();
  if (["approve", "approved", "pass", "yes", "投", "通过"].includes(s)) return "approve";
  if (["reject", "rejected", "skip", "no", "不投", "跳过"].includes(s)) return "reject";
  return "";
};
const decisionMap = new Map();
const invalid = [];
for (const d of rawDecisions) {
  const key = String(d?.job_key || "").trim();
  const decision = normalizeDecision(d?.decision);
  if (!key || !decision) { invalid.push(d); continue; }
  decisionMap.set(key, { ...d, job_key: key, decision, reason: clean(d.reason) });
}
if (invalid.length) throw new Error(`decisions.json 存在无效项: ${JSON.stringify(invalid).slice(0, 500)}`);
const missing = expectedKeys.filter((k) => !decisionMap.has(k));
if (missing.length) throw new Error(`决策不完整：还有 ${missing.length} 个本批岗位没有 approve/reject，禁止开始投递。缺失: ${missing.slice(0, 8).join(", ")}`);

const db = new BossHunterDB(DB_PATH);
const startedAt = new Date().toISOString();
const log = { startedAt, options, rejected: [], outcomes: [], stop: null, finalStats: null };
const persistLog = async () => writeJson(path.join(FLOW_DIR, "apply-log.json"), log);

try {
  const approved = new Map();
  const rejected = [];
  for (const [key, dec] of decisionMap) {
    const job = db.getJob(key);
    if (!job) throw new Error(`决策中的 job_key 不在 SQLite: ${key}`);
    if (dec.decision === "approve") {
      if (job.status !== "shortlisted") throw new Error(`approve 的岗位状态不是 shortlisted（${job.status}）: ${key} ${job.title}`);
      approved.set(key, dec);
    } else {
      rejected.push({ key, dec, job });
    }
  }

  for (const { key, dec, job } of rejected) {
    if (job.status === "shortlisted") {
      db.recordResult({ job_key: key, status: "skipped", reason: `batch_review:${dec.reason || "批量研判不投"}` });
      log.rejected.push({ job_key: key, company: job.company, title: job.title, reason: dec.reason || "" });
    }
  }
  await persistLog();

  if (!approved.size) {
    log.stop = { stopReason: "NOTHING_APPROVED", message: "本批全部为 reject，没有需要执行的投递。" };
    log.finalStats = db.getStats(todayLocalDate());
    await persistLog();
    console.log(JSON.stringify({ ok: true, applied: 0, rejected: log.rejected.length, stop: log.stop, stats: log.finalStats }, null, 2));
  } else {
    const maxApply = Math.min(approved.size, Math.max(1, Number(options.maxApply) || approved.size));
    const waitBeforeFirst = options.waitBeforeFirst !== false;
    const pageData = await readJson(path.join(FLOW_DIR, "page.json"));
    if (!Array.isArray(pageData?.cards)) throw new Error("缺少 data/flow/page.json，无法映射卡片位置");
    const salaryFallback = pageData?.filterReceipt?.salaryFilter || "";

    let task = null;
    let page = null;
    const allowedJobKeys = () => [...approved.keys()];
    let pick = db.nextCandidate({ allowedJobKeys: allowedJobKeys() });
    let appliedCount = 0;
    let attempted = 0;
    let firstAction = true;

    while (appliedCount < maxApply && attempted < approved.size + 8) {
      if (!pick.canContinue) { log.stop = { stopReason: pick.stopReason, message: pick.message }; break; }
      if (!pick.candidate) { log.stop = { stopReason: pick.stopReason || "QUEUE_EMPTY_FOR_MIX", message: pick.message }; break; }
      const cand = pick.candidate;
      const card = pageData.cards.find((c) => c.job_url && c.job_url === cand.job_url)
        || pageData.cards.find((c) => c.title === cand.title && c.company === cand.company);
      if (!card) {
        log.stop = { stopReason: "CARD_NOT_IN_CURRENT_PAGE", message: `候选不在当前搜索页缓存中：${cand.company}｜${cand.title}` };
        break;
      }
      if (!page) { task = await openFlowTask(); page = task.page("p1"); }
      attempted += 1;

      const preGate = await detectHitlGate(page);
      if (preGate) {
        await task.handOff?.().catch(() => {});
        if (preGate.kind === "captcha") db.recordResult({ job_key: "", status: "captcha_blocked", reason: `apply_pre:${preGate.detail}` });
        else if (preGate.kind === "platform_limit") db.recordResult({ job_key: "", status: "limit_reached", reason: `apply_pre:${preGate.detail}` });
        log.stop = { stopReason: preGate.kind === "login" ? "LOGIN_REQUIRED" : preGate.kind === "platform_limit" ? "PLATFORM_LIMIT_REACHED" : "CAPTCHA_CIRCUIT_BREAKER", message: preGate.detail };
        break;
      }

      const waitSec = pick.isCoffeeBreak
        ? Math.round((Number(pick.recommendedWaitSec) || 60) * (Number(options.coffeeBreakScale) || 1))
        : Math.round((Number(pick.recommendedWaitSec) || 18) * (Number(options.waitScale) || 1));
      if (waitBeforeFirst || !firstAction) {
        console.log(`waiting ${waitSec}s before [${appliedCount + 1}/${maxApply}] ${pick.appliedType} | ${cand.company} | ${cand.title}${pick.isCoffeeBreak ? " (coffee break)" : ""}`);
        await sleep(Math.max(0, waitSec) * 1000);
      }
      firstAction = false;

      const idx = Number(card.page_index);
      const outcome = {
        at: new Date().toISOString(),
        job_key: cand.job_key,
        idx,
        company: cand.company,
        title: cand.title,
        expectedType: pick.appliedType || cand.job_type,
        status: "pending"
      };
      try {
        await page.evaluate((i) => { document.querySelectorAll("li.job-card-box, .job-card-box")[i]?.scrollIntoView({ behavior: "smooth", block: "center" }); }, idx);
        await sleep(randMs(350, 650));
        try { await page.click(`loc=css:li.job-card-box >> nth=${idx}`); }
        catch { await page.evaluate((i) => { document.querySelectorAll("li.job-card-box, .job-card-box")[i]?.click(); }, idx); }

        let matched = true;
        await page.waitForFunction((t) => {
          const n = document.querySelector(".job-detail-container .job-detail-info .job-name, .job-detail-box .job-name");
          return n && n.textContent.trim() === t;
        }, cand.title, { timeout: 8000 }).catch(() => { matched = false; });
        await sleep(randMs(650, 1050));

        const midGate = await detectHitlGate(page);
        if (midGate) {
          await task.handOff?.().catch(() => {});
          if (midGate.kind === "captcha") db.recordResult({ job_key: "", status: "captcha_blocked", reason: `apply_mid:${midGate.detail}` });
          outcome.status = midGate.kind;
          log.outcomes.push(outcome);
          log.stop = { stopReason: midGate.kind === "login" ? "LOGIN_REQUIRED" : "CAPTCHA_CIRCUIT_BREAKER", message: midGate.detail };
          break;
        }

        const info = await page.evaluate((i) => {
          const cleanFn = (s) => (s || "").replace(/\s+/g, " ").trim();
          const box = document.querySelector(".job-detail-container .job-detail-box, .job-detail-box");
          const chats = [...document.querySelectorAll(".job-detail-container .op-btn-chat, .job-detail-box .op-btn-chat")]
            .filter((el) => el.getBoundingClientRect().width > 0);
          const chat = chats.length === 1 ? chats[0] : null;
          const full = cleanFn(box?.innerText);
          const cut = full.indexOf("去App");
          const cardEl = document.querySelectorAll("li.job-card-box, .job-card-box")[i];
          const cardHref = cardEl?.querySelector("a.job-name, a[href*='job_detail']")?.getAttribute("href") || "";
          const detailHref = box?.querySelector("a[href*='job_detail']")?.getAttribute("href") || "";
          return {
            rightTitle: cleanFn(box?.querySelector(".job-detail-info .job-name, .job-name")?.textContent),
            salaryRaw: cleanFn(box?.querySelector(".job-salary")?.textContent || ""),
            chatText: cleanFn(chat?.textContent),
            chatUnique: chats.length === 1,
            cardHref,
            detailHref,
            full,
            text: cut > 0 ? full.slice(0, cut).trim() : full
          };
        }, idx);

        if (!matched || info.rightTitle !== cand.title) {
          outcome.status = "error";
          outcome.detail = `右栏标题不匹配: want=${cand.title} got=${info.rightTitle}`;
          log.outcomes.push(outcome);
          log.stop = { stopReason: "TITLE_MISMATCH", message: outcome.detail };
          break;
        }
        const expectedJobId = cand.external_job_id || extractExternalJobId(cand.job_url);
        const liveJobId = extractExternalJobId(info.detailHref || info.cardHref);
        if (expectedJobId && liveJobId && expectedJobId !== liveJobId) {
          outcome.status = "error";
          outcome.detail = `jobId 不匹配: want=${expectedJobId} got=${liveJobId}`;
          log.outcomes.push(outcome);
          log.stop = { stopReason: "JOB_ID_MISMATCH", message: outcome.detail };
          break;
        }

        const isDaily = /元\s*\/\s*天|\/\s*天/.test(info.salaryRaw);
        outcome.salary = sanitizeSalaryDisplay(info.salaryRaw, isDaily ? "" : salaryFallback);
        const activity = info.full.match(/(当前在线|刚刚活跃|刚刚在线|今日活跃|今天活跃|昨日活跃|昨天活跃|\d+(?:分钟|小时|日|天)内活跃|\d+(?:分钟|小时)前活跃|本周活跃|本月活跃|3日内活跃|\d+周内活跃|\d+月内活跃|\d+个月前活跃|近半年活跃|半年前活跃|在线)/);
        outcome.bossActive = activity ? activity[1] : "";
        outcome.chatBefore = info.chatText;

        if (!info.chatUnique || info.chatText !== "立即沟通") {
          db.recordResult({ job_key: cand.job_key, status: "skipped", reason: `batch_flow:按钮状态为「${info.chatText || "不唯一/未知"}」，不重复发送` });
          approved.delete(cand.job_key);
          outcome.status = "skipped";
          log.outcomes.push(outcome);
          await persistLog();
          console.log(`SKIP not-open ${cand.company} | ${cand.title} button=${info.chatText}`);
          pick = db.nextCandidate({ allowedJobKeys: allowedJobKeys() });
          continue;
        }

        const reserved = db.reserveAttempt(cand.job_key, todayLocalDate());
        if (!reserved.ok) {
          outcome.status = "skipped";
          outcome.detail = reserved.reason || "未能完成发前预占（状态已变更或已达同公司上限）";
          approved.delete(cand.job_key);
          log.outcomes.push(outcome);
          pick = db.nextCandidate({ allowedJobKeys: allowedJobKeys() });
          continue;
        }

        // 若顶部城市筛选下拉层（city-area-dropdown）意外悬停遮挡按钮，先移开鼠标并按 Escape 关闭再点击
        const obstructed = await page.evaluate(() => {
          const btn = document.querySelector(".job-detail-container .op-btn-chat");
          if (!btn) return false;
          const r = btn.getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return Boolean(hit && hit !== btn && !btn.contains(hit));
        }).catch(() => false);
        if (obstructed) {
          await page.mouse.move(10, 500).catch(() => {});
          await page.keyboard.press("Escape").catch(() => {});
          await page.evaluate(() => { window.scrollBy(0, 120); }).catch(() => {});
          await sleep(randMs(450, 700));
        }

        await page.click("loc=css:.job-detail-container .op-btn-chat");
        let popup = true;
        await page.waitForFunction(() => /已向BOSS发送消息/.test(document.body?.innerText || ""), undefined, { timeout: 12000 }).catch(() => { popup = false; });

        if (popup) {
          await sleep(randMs(450, 750));
          const confirm = await page.evaluate(() => {
            const cleanFn = (s) => (s || "").replace(/\s+/g, " ").trim();
            const all = cleanFn(document.body?.innerText);
            const i = all.indexOf("已向BOSS发送消息");
            return {
              greeting: i >= 0 ? all.slice(i, i + 140) : "",
              buttons: [...document.querySelectorAll(".zp-start-chat-greet-btn")].map((b) => cleanFn(b.textContent))
            };
          });
          outcome.greeting = confirm.greeting;
          db.recordResult({
            job_key: cand.job_key,
            status: "applied",
            reason: "batch_flow:页面已确认「已向BOSS发送消息」",
            jd_text: info.text,
            boss_active: outcome.bossActive,
            salary_text: outcome.salary
          });
          approved.delete(cand.job_key);
          outcome.status = "applied";
          appliedCount += 1;
          if (confirm.buttons[0] === "留在此页") {
            await page.click("loc=css:.zp-start-chat-greet-btn >> nth=0").catch(() => {});
            await sleep(randMs(700, 1100));
          }
          log.outcomes.push(outcome);
          await persistLog();
          console.log(`APPLIED ${appliedCount}/${maxApply} | ${pick.appliedType} | ${cand.company} | ${cand.title} | ${outcome.salary || "-"} | ${outcome.bossActive || "未知活跃"}`);
          pick = db.nextCandidate({ allowedJobKeys: allowedJobKeys() });
        } else {
          const postGate = await detectHitlGate(page);
          if (postGate?.kind === "captcha" || postGate?.kind === "login") {
            await task.handOff?.().catch(() => {});
            db.recordResult({ job_key: cand.job_key, status: "captcha_blocked", reason: `batch_flow:${postGate.detail}` });
            approved.delete(cand.job_key);
            outcome.status = "captcha_blocked";
            outcome.overlay = postGate.detail;
            log.outcomes.push(outcome);
            log.stop = { stopReason: postGate.kind === "login" ? "LOGIN_REQUIRED" : "CAPTCHA_CIRCUIT_BREAKER", message: postGate.detail };
            break;
          }
          if (postGate?.kind === "platform_limit") {
            db.recordResult({ job_key: cand.job_key, status: "limit_reached", reason: `batch_flow:${postGate.detail}` });
            approved.delete(cand.job_key);
            outcome.status = "limit_reached";
            outcome.overlay = postGate.detail;
            log.outcomes.push(outcome);
            log.stop = { stopReason: "PLATFORM_LIMIT_REACHED", message: postGate.detail };
            break;
          }
          const shot = path.join(FLOW_DIR, `apply-uncertain-${Date.now()}.png`);
          await page.screenshot({ path: shot }).catch(() => {});
          db.recordResult({
            job_key: cand.job_key,
            status: "uncertain",
            reason: `batch_flow:点击后未出现确认弹窗，已锁定防重发并截图(${path.basename(shot)})`
          });
          approved.delete(cand.job_key);
          outcome.status = "uncertain";
          outcome.detail = "点击后未出现确认弹窗；已标为 uncertain 并计入预占额度，严禁重发，已保存截图待人工核对。";
          outcome.screenshot = shot;
          log.outcomes.push(outcome);
          log.stop = { stopReason: "APPLY_CONFIRMATION_UNCERTAIN", message: outcome.detail };
          break;
        }
      } catch (err) {
        if (db.getJob(cand.job_key)?.status === "applying") {
          db.recordResult({ job_key: cand.job_key, status: "uncertain", reason: `batch_flow_err:${String(err?.message || err).slice(0, 120)}` });
        }
        outcome.status = "error";
        outcome.detail = String(err?.message || err);
        log.outcomes.push(outcome);
        log.stop = { stopReason: "UNEXPECTED_ERROR", message: outcome.detail };
        break;
      }
    }

    if (!log.stop) {
      const tail = db.nextCandidate({ allowedJobKeys: allowedJobKeys() });
      if (!tail.canContinue) log.stop = { stopReason: tail.stopReason, message: tail.message };
      else if (appliedCount >= maxApply) log.stop = { stopReason: "BATCH_MAX_APPLY_REACHED", message: `已完成本轮 maxApply=${maxApply} 目标。` };
      else if (!tail.candidate) log.stop = { stopReason: tail.stopReason || "BATCH_APPROVALS_EXHAUSTED", message: tail.message };
      else log.stop = { stopReason: "BATCH_APPROVALS_EXHAUSTED", message: `本批已批准并成功投递 ${appliedCount} 个。` };
    }
    log.finalStats = db.getStats(todayLocalDate());
    await persistLog();
    console.log(JSON.stringify({
      ok: true,
      appliedThisRun: appliedCount,
      rejectedThisRun: log.rejected.length,
      skippedThisRun: log.outcomes.filter((o) => o.status === "skipped").length,
      uncertainThisRun: log.outcomes.filter((o) => o.status === "uncertain").length,
      stop: log.stop,
      todayApplied: log.finalStats.todayApplied,
      todayReserved: log.finalStats.todayReserved,
      dailyCap: log.finalStats.dailyCap,
      mixApplied: log.finalStats.mixApplied,
      mixTargets: log.finalStats.mixTargets,
      log: path.join(FLOW_DIR, "apply-log.json")
    }, null, 2));
  }
} finally {
  db.close();
}
