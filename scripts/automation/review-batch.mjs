#!/usr/bin/env node
/**
 * 批量研判辅助（通用跨专业版，普通 Node，不操作浏览器）
 *   node scripts/automation/review-batch.mjs status
 *   node scripts/automation/review-batch.mjs prepare
 *   node scripts/automation/review-batch.mjs sheet
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const FLOW_DIR = process.env.BOSS_HUNTER_FLOW_DIR || path.join(ROOT, "data", "flow");
const DB_PATH = process.env.BOSS_HUNTER_DB || path.join(ROOT, "data", "boss_hunter.sqlite");
const { BossHunterDB, todayLocalDate } = require(path.join(ROOT, "lib", "db.js"));
const {
  normalizeProfile,
  hasCohortConflict,
  checkEducationConflict,
  evaluateBossActivity
} = require(path.join(ROOT, "lib", "rules.js"));

const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
const typeLabel = (t) => (t === "intern" ? "实习" : "正式/校招");
const readJson = (file, fallback = null) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; } };
const writeJson = (file, data) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(data, null, 2), "utf8"); };

/**
 * 面向任意专业的动态风险提示（严格遵循用户自己的学历/届别/自定义关键词配置）。
 */
export function riskHints(title, company, jdText, bossActive = "", rawProfile = {}) {
  const profile = normalizeProfile(rawProfile);
  const s = clean(`${title || ""} ${company || ""} ${jdText || ""}`);
  const sLower = s.toLowerCase();
  const out = [];

  // 1) 届别硬冲突（仅当用户设置了届别时检查）
  const cohort = hasCohortConflict(title, jdText, profile.candidateCohort);
  if (cohort.conflict) {
    out.push(`届别冲突(${cohort.where}:${cohort.found.join("/") || "不符"})`);
  }

  // 2) 学历门槛冲突（按用户自己的学历动态判定）
  const edu = checkEducationConflict(s, profile.candidateEducation);
  if (edu.conflict) {
    out.push(`学历门槛(${edu.required} > 本人${profile.candidateEducation})`);
  }

  // 3) 命中用户的自定义排除词或风险提示词
  for (const kw of profile.customJdRejectKeywords) {
    if (kw && sLower.includes(kw.toLowerCase())) {
      out.push(`排除词(${kw})`);
    }
  }
  for (const kw of profile.customRiskKeywords) {
    if (kw && sLower.includes(kw.toLowerCase())) {
      out.push(`自定义提示(${kw})`);
    }
  }

  // 4) 通用职场中性提示（不歧视任何专业）
  if (profile.enableDefaultRiskHints) {
    const generalRules = [
      ["外包/代招/驻场", /(驻场|外包|人力派遣|劳务派遣|猎头|代招)/],
      ["出勤/排班提示", /(单休|大小周|夜班|倒班|两班倒|三班倒|高频出差|长期出差|全国出差)/],
      ["院校硬门槛", /(仅限\s*985|仅限\s*211|985\s*\/\s*211|双一流|QS\s*前?\s*100)/i]
    ];
    for (const [label, re] of generalRules) {
      if (re.test(s)) out.push(label);
    }
  }

  // 5) Boss 活跃度检查
  const act = evaluateBossActivity(bossActive, profile.minBossActivity || "month");
  if (bossActive && !act.ok) {
    out.push(`活跃度偏低(${act.label})`);
  }

  return [...new Set(out)];
}

export function runReviewBatch({ mode = "status", flowDir = FLOW_DIR, dbPath = DB_PATH } = {}) {
  if (!fs.existsSync(flowDir)) fs.mkdirSync(flowDir, { recursive: true });
  const db = new BossHunterDB(dbPath);
  try {
    const today = todayLocalDate();
    if (mode === "status") {
      const s = db.getStats(today);
      return {
        date: s.date,
        profileConfigured: s.profileConfigured,
        profileName: s.profileName,
        jobMode: s.jobMode,
        todayApplied: s.todayApplied,
        todayReserved: s.todayReserved,
        dailyCap: s.dailyCap,
        dailyCapMode: s.dailyCapMode,
        dailyCapRange: [s.dailyCapMin, s.dailyCapMax],
        dailyCapSource: s.dailyCapSource,
        remainingQuota: s.remainingQuota,
        mixRatio: s.mixRatio,
        mixTargets: s.mixTargets,
        mixApplied: s.mixApplied,
        mixReserved: s.mixReserved,
        mixRemaining: s.mixRemaining,
        nextPreferredType: s.nextPreferredType,
        llmToday: s.llmToday,
        counts: s.counts,
        captchaStopped: s.captchaStopped,
        limitReached: s.limitReached,
        uncertainStreak: s.uncertainStreak
      };
    }

    if (mode === "prepare") {
      const page = readJson(path.join(flowDir, "page.json"));
      if (!Array.isArray(page?.cards)) throw new Error("缺少 data/flow/page.json，请先运行 scripts/automation/search.mjs");
      const rows = db.listJobs({ status: "shortlisted", limit: 500 });
      const byUrl = new Map(page.cards.map((c) => [c.job_url, c]));
      const byName = new Map(page.cards.map((c) => [`${c.company}::${c.title}`, c]));
      const wanted = [];
      const elsewhere = [];
      for (const row of rows) {
        const card = byUrl.get(row.job_url) || byName.get(`${row.company}::${row.title}`);
        if (card) {
          wanted.push({
            idx: card.page_index,
            job_key: row.job_key,
            job_url: row.job_url,
            external_job_id: row.external_job_id || card.external_job_id || "",
            company: row.company,
            title: row.title,
            job_type: row.job_type || "unknown",
            llm_score: row.llm_score
          });
        } else {
          elsewhere.push({ job_key: row.job_key, company: row.company, title: row.title, job_type: row.job_type || "unknown" });
        }
      }
      const out = {
        generatedAt: new Date().toISOString(),
        pageUrl: page.url,
        filterReceipt: page.filterReceipt || null,
        wanted,
        shortlistedElsewhere: elsewhere
      };
      writeJson(path.join(flowDir, "review-request.json"), out);
      return out;
    }

    if (mode === "sheet") {
      const req = readJson(path.join(flowDir, "review-request.json"));
      const details = readJson(path.join(flowDir, "details.json"), []);
      if (!req?.wanted?.length) throw new Error("缺少 review-request.json，请先执行 prepare");
      const detMap = new Map(details.map((d) => [d.job_key, d]));
      const stats = db.getStats(today);
      const cfg = db.getConfig();
      const merged = [];
      for (const item of req.wanted) {
        const job = db.getJob(item.job_key);
        if (!job || job.status !== "shortlisted") continue;
        const det = detMap.get(item.job_key) || null;
        const fullText = det?.text || job.jd_text || "";
        const bossActive = det?.bossActive || job.boss_active || "";
        const hints = riskHints(job.title, job.company, fullText, bossActive, cfg);
        if (job.greeting_warning) hints.push(`招呼语提醒(${job.greeting_warning})`);
        merged.push({
          idx: item.idx,
          job_key: job.job_key,
          external_job_id: det?.external_job_id || job.external_job_id || "",
          job_type: job.job_type || "unknown",
          typeLabel: typeLabel(job.job_type),
          company: job.company,
          title: job.title,
          salary: det?.salary || job.salary_text || "",
          chatText: det?.chatText || "",
          bossActive,
          llm_score: job.llm_score,
          llm_track: job.llm_track,
          llm_reason: job.llm_reason,
          jd_quote: job.jd_quote || "",
          resume_quote: job.resume_quote || "",
          quote_verified: Boolean(job.quote_verified),
          custom_greeting: job.custom_greeting || "",
          greeting_warning: job.greeting_warning || "",
          jdAvailable: Boolean(det && det.matched && fullText),
          riskHints: hints,
          jdText: fullText.slice(0, 5000),
          job_url: job.job_url
        });
      }
      const sheet = {
        generatedAt: new Date().toISOString(),
        date: today,
        profileName: cfg.profileName,
        filterReceipt: req.filterReceipt || null,
        stats: {
          todayApplied: stats.todayApplied,
          todayReserved: stats.todayReserved,
          dailyCap: stats.dailyCap,
          dailyCapRange: [stats.dailyCapMin, stats.dailyCapMax],
          dailyCapSource: stats.dailyCapSource,
          remainingQuota: stats.remainingQuota,
          jobMode: stats.jobMode,
          mixRatio: stats.mixRatio,
          mixTargets: stats.mixTargets,
          mixApplied: stats.mixApplied,
          mixReserved: stats.mixReserved,
          mixRemaining: stats.mixRemaining,
          nextPreferredType: stats.nextPreferredType
        },
        expectedKeys: merged.map((m) => m.job_key),
        jobs: merged
      };
      writeJson(path.join(flowDir, "review-sheet.json"), sheet);

      const lines = [
        `# 批量研判单（${today} · ${cfg.profileName}）`,
        "",
        `- 每日上限：**${stats.dailyCap}**（规则 ${stats.dailyCapMin}~${stats.dailyCapMax}，来源 ${stats.dailyCapSource}）；今日已投 ${stats.todayApplied}/${stats.dailyCap}（预占 ${stats.todayReserved}），剩余 ${stats.remainingQuota}`,
        `- 投递模式（${stats.mixRatio}）：目标 正式 ${stats.mixTargets.formal} / 实习 ${stats.mixTargets.intern}；已投 正式 ${stats.mixApplied.formal} / 实习 ${stats.mixApplied.intern}；下一优先：**${stats.nextPreferredType ? typeLabel(stats.nextPreferredType) : "-"}**`,
        `- 网页筛选栏回读：${req.filterReceipt ? `${req.filterReceipt.city || "?"} / 词=${req.filterReceipt.query || "-"} / 薪资=${req.filterReceipt.salaryFilter || "-"} / 经验=${req.filterReceipt.experienceFilter || "-"} / 类型=${req.filterReceipt.jobTypeFilter || "-"}` : "无"}`,
        `- 本批待研判 **${merged.length}** 条：正式 ${merged.filter((m) => m.job_type !== "intern").length} / 实习 ${merged.filter((m) => m.job_type === "intern").length}`,
        "",
        "| idx | 类型 | 分数 | 引用核验 | 公司 | 岗位 | 薪资/筛选 | 活跃度 | 按钮 | 风险提示 |",
        "|---:|---|---:|---|---|---|---|---|---|---|"
      ];
      for (const m of merged) {
        lines.push(`| ${m.idx} | ${m.typeLabel} | ${m.llm_score} | ${m.quote_verified ? "OK" : "-"} | ${clean(m.company).replace(/\|/g, "/")} | ${clean(m.title).replace(/\|/g, "/")} | ${clean(m.salary)} | ${m.bossActive || "-"} | ${m.chatText || "-"} | ${m.riskHints.join("、") || "-"} |`);
      }
      for (const m of merged) {
        lines.push(
          "",
          `## [${m.idx}] ${m.company}｜${m.title}`,
          "",
          `- key: \`${m.job_key}\`｜jobId: \`${m.external_job_id || "-"}\`｜类型: **${m.typeLabel}**｜薪资: **${m.salary || "未取到"}**｜按钮: ${m.chatText || "未取到"}｜Boss: ${m.bossActive || "未标注"}`,
          `- AI 评分: ${m.llm_score} 分 / ${m.llm_track}；${m.llm_reason}`,
          `- 原文依据(${m.quote_verified ? "已逐字核验" : "待复核"})：JD「${m.jd_quote || "-"}」↔ 简历「${m.resume_quote || "-"}」`,
          `- 规则提示: ${m.riskHints.join("、") || "无风险词命中（仍需阅读完整 JD）"}`,
          "",
          m.jdAvailable ? m.jdText : "（未取到完整 JD——禁止 approve，请标 reject 或重新 inspect）"
        );
      }
      fs.writeFileSync(path.join(flowDir, "review-sheet.md"), lines.join("\n") + "\n", "utf8");
      return { count: merged.length, sheetPath: path.join(flowDir, "review-sheet.md"), jsonPath: path.join(flowDir, "review-sheet.json") };
    }

    throw new Error(`未知子命令 ${mode}，可用 status | prepare | sheet`);
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const mode = process.argv[2] || "status";
  const res = runReviewBatch({ mode });
  if (mode === "status") {
    console.log(JSON.stringify(res, null, 2));
  } else if (mode === "prepare") {
    const formal = res.wanted.filter((w) => w.job_type !== "intern").length;
    const intern = res.wanted.filter((w) => w.job_type === "intern").length;
    console.log(`prepared review batch: currentPage=${res.wanted.length} formal=${formal} intern=${intern} otherPages=${res.shortlistedElsewhere.length}`);
  } else if (mode === "sheet") {
    console.log(`review sheet written: ${res.count} jobs -> ${res.sheetPath}`);
    console.log(`next batch decision file: ${path.join(FLOW_DIR, "decisions.json")}`);
  }
}
