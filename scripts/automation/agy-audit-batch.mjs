#!/usr/bin/env node
/**
 * 投前全文汇总 + 可选 AGY CLI 语义复审器（通用版，完全由用户个人画像驱动）
 *   node scripts/automation/agy-audit-batch.mjs               # 汇总 review-sheet.json，按 5 条/批调本机 agy CLI 审一遍
 *   node scripts/automation/agy-audit-batch.mjs --dry-run     # 只生成 data/flow/agy-audit-bundle.md，不调 AGY
 *   node scripts/automation/agy-audit-batch.mjs --chunk 6     # 自定义每批条数
 *   node scripts/automation/agy-audit-batch.mjs --timeout 300 # 每批超时秒数
 *   node scripts/automation/agy-audit-batch.mjs --all-applied --dry-run
 *
 * 注意：不写死任何单一专业/届别/城市，完全从 SQLite 中用户自己配置的求职画像读取要求。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const FLOW_DIR = path.resolve(process.env.BOSS_HUNTER_FLOW_DIR || path.join(ROOT, "data", "flow"));
const DB_PATH = path.resolve(process.env.BOSS_HUNTER_DB || path.join(ROOT, "data", "boss_hunter.sqlite"));
const { BossHunterDB, todayLocalDate } = require(path.join(ROOT, "lib", "db.js"));
const { callAgyCliJson, DEFAULT_AGY_MODEL, DEFAULT_AGY_EFFORT } = require(path.join(ROOT, "lib", "agy-cli.js"));
const { detectOffTargetRole, scrubPii } = require(path.join(ROOT, "lib", "rules.js"));

const AUDIT_SCHEMA = Object.freeze({
  type: "object",
  properties: {
    verdicts: {
      type: "array",
      items: {
        type: "object",
        properties: {
          job_key: { type: "string" },
          verdict: { type: "string", enum: ["approve", "reject"] },
          company_quality: { type: "string", enum: ["good", "questionable", "bad"] },
          red_flags: { type: "array", items: { type: "string" } },
          reason: { type: "string" }
        },
        required: ["job_key", "verdict", "company_quality", "red_flags", "reason"]
      }
    }
  },
  required: ["verdicts"]
});

function buildAuditSystem(cfg = {}) {
  const tracks = (cfg.tracks || []).length ? cfg.tracks.join("；") : "（按候选人简历经历判断）";
  const mustHave = (cfg.customJdMustHave || []).length ? cfg.customJdMustHave.join("；") : "无额外必看项";
  const rejectKw = (cfg.customJdRejectKeywords || []).length ? cfg.customJdRejectKeywords.join("、") : "无额外雷区词";
  const statusDesc = cfg.candidateStatus === "experienced"
    ? `社招/在职，约 ${cfg.candidateYearsExp || 0} 年经验，学历：${cfg.candidateEducation || "不限"}`
    : `在校/应届，学历：${cfg.candidateEducation || "不限"}${cfg.candidateCohort ? `，20${cfg.candidateCohort}届` : ""}`;

  return [
    "你是一名严谨、反套路的求职审核官。下面会把候选岗位的【全部原文信息】（公司名、岗位名、薪资、招聘者、完整 JD）汇在一起给你看。",
    `请站在当前求职者（${statusDesc}）的真实视角，严格对照其自行配置的岗位方向与 JD 规则，刷掉挂羊头卖狗肉、与画像不符或明显存在套路的公司和岗位：`,
    `- 简历摘要：${scrubPii(cfg.candidateSummary || "（未填写）")}`,
    `- 目标方向：${tracks}`,
    `- JD 必看/加分条件：${mustHave}`,
    `- 明确排除雷区词：${rejectKw}`,
    `- 公司偏好：${cfg.companyPreference || "优先正规、业务清晰的企业"}${cfg.allowProxy ? "（允许猎头/代招）" : "（严禁猎头/代招/外包/驻场）"}`,
    "审核原则：",
    "1. 严格剔除不符合学历/届别/经验硬门槛、或命中用户雷区词的岗位。",
    "2. 识别隐性货不对板、空洞模板凑数、长期不活跃招聘者（>=2个月）、疑似培训/收费/画饼套路。",
    "3. 宁缺毋滥：拿不准或明显偏离用户目标方向的一律 reject。",
    "严格只输出符合 schema 的 JSON 对象，不要解释。"
  ].join("\n");
}

function parseArgs(argv) {
  const out = { dryRun: false, allApplied: false, chunk: 5, timeoutSec: 300 };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--dry-run") out.dryRun = true;
    else if (a === "--all-applied") out.allApplied = true;
    else if (a === "--chunk") out.chunk = Math.max(1, Math.min(20, Number(argv[++i]) || 5));
    else if (a === "--timeout") out.timeoutSec = Math.max(60, Math.min(900, Number(argv[++i]) || 300));
  }
  return out;
}

function buildBundleMarkdown(items, sourceLabel, cfg) {
  const lines = [
    `# AGY 全文语义复审汇总（${sourceLabel} / ${items.length} 条）`,
    "",
    "> 使用说明：把下面全部文字一次性交给 AI 审视公司调性与岗位实质，不要只看关键词或正则。",
    ""
  ];
  items.forEach((j, idx) => {
    const hard = detectOffTargetRole({ title: j.title, company: j.company, jd_text: j.jdText || j.jd_text || "" }, cfg);
    lines.push(
      `---`,
      `## [${idx + 1}] ${j.company} ｜ ${j.title}`,
      `- key: \`${j.job_key}\` ｜ 类型: ${j.job_type || "-"} ｜ 城市: ${j.city || "-"} ｜ 薪资: ${j.salary || j.salary_text || "-"} ｜ 活跃: ${j.bossActive || j.boss_active || "-"}`,
      `- 黑名单初检: ${hard.blocked ? `**拦截(${hard.reason})**` : "未命中（仍须语义核查公司与JD）"}`,
      "",
      scrubPii(String(j.jdText || j.jd_text || "（无 JD 原文）")),
      ""
    );
  });
  return lines.join("\n");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  fs.mkdirSync(FLOW_DIR, { recursive: true });
  const db = new BossHunterDB(DB_PATH);
  let cfg;
  let items = [];
  let sourceLabel = "";

  try {
    cfg = db.getConfig();
    if (!cfg.profileConfigured) {
      throw new Error("尚未配置求职画像，请先在网页端或 CLI 完成初始化配置。");
    }
    if (args.allApplied) {
      sourceLabel = "历史全部已投";
      items = db.db.prepare(`
        SELECT job_key, city, job_type, company, title, salary_text, boss_active, jd_text, applied_date
        FROM jobs WHERE status = 'applied' ORDER BY applied_date DESC, applied_at ASC
      `).all();
    } else {
      const sheetPath = path.join(FLOW_DIR, "review-sheet.json");
      if (!fs.existsSync(sheetPath)) {
        throw new Error(`缺少 ${sheetPath}，请先运行 review-batch.mjs sheet 或加 --all-applied`);
      }
      const sheet = JSON.parse(fs.readFileSync(sheetPath, "utf8"));
      sourceLabel = `当前批次 ${sheet.date || todayLocalDate()}`;
      items = Array.isArray(sheet.jobs) ? sheet.jobs : [];
    }
  } finally {
    db.close();
  }

  const bundlePath = path.join(FLOW_DIR, "agy-audit-bundle.md");
  fs.writeFileSync(bundlePath, buildBundleMarkdown(items, sourceLabel, cfg), "utf8");
  console.log(`bundle written: ${items.length} jobs -> ${bundlePath}`);

  if (args.dryRun) {
    console.log("dry-run mode: skipped invoking agy CLI.");
    return;
  }

  const model = String(cfg.agyModel || DEFAULT_AGY_MODEL).trim();
  const effort = String(cfg.agyEffort || DEFAULT_AGY_EFFORT).trim();
  const agyBin = String(cfg.agyBin || "").trim();
  const system = buildAuditSystem(cfg);

  const allVerdicts = [];
  for (let i = 0; i < items.length; i += args.chunk) {
    const slice = items.slice(i, i + args.chunk);
    console.log(`auditing chunk ${Math.floor(i / args.chunk) + 1}/${Math.ceil(items.length / args.chunk)} (${slice.length} jobs) via ${model} (${effort})...`);
    const payload = JSON.stringify({
      count: slice.length,
      jobs: slice.map((j) => ({
        job_key: j.job_key,
        company: scrubPii(j.company || ""),
        title: scrubPii(j.title || ""),
        city: j.city || "",
        job_type: j.job_type || "",
        salary: j.salary || j.salary_text || "",
        boss_active: j.bossActive || j.boss_active || "",
        full_jd_text: scrubPii(String(j.jdText || j.jd_text || ""))
      }))
    });
    const res = await callAgyCliJson({
      agyBin,
      model,
      effort,
      system,
      userMessage: payload,
      schema: AUDIT_SCHEMA,
      timeoutMs: args.timeoutSec * 1000,
      sandboxBaseDir: path.join(ROOT, "data")
    });
    const parsed = JSON.parse(res.text);
    for (const v of parsed.verdicts || []) allVerdicts.push(v);
  }

  const resultPath = path.join(FLOW_DIR, "agy-audit-result.json");
  fs.writeFileSync(resultPath, JSON.stringify({
    auditedAt: new Date().toISOString(),
    model,
    effort,
    count: allVerdicts.length,
    verdicts: allVerdicts
  }, null, 2) + "\n", "utf8");

  const draftDecisions = {
    waitBeforeFirst: true,
    decisions: allVerdicts.map((v) => ({
      job_key: v.job_key,
      decision: v.verdict === "approve" ? "approve" : "reject",
      reason: v.reason
    }))
  };
  const draftPath = path.join(FLOW_DIR, "decisions.draft.json");
  fs.writeFileSync(draftPath, JSON.stringify(draftDecisions, null, 2) + "\n", "utf8");

  const approveCnt = allVerdicts.filter((v) => v.verdict === "approve").length;
  console.log(`audit done: approve=${approveCnt} reject=${allVerdicts.length - approveCnt} -> ${resultPath} & ${draftPath}`);
}

main().catch((err) => {
  console.error("AUDIT ERROR:", err?.message || err);
  process.exit(1);
});
